#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# The live part of a lane's bring-up, unattended: steps 6 to 10 of skills/model-bring-up.
#
#   1. first start under the memory guard (run-variant.sh, with --mem-limit except on ds4), then
#      the committed shape
#   2. test-lane.sh: gateway capabilities per the lane's models.json flags
#   3. smoke-errors.sh, with SPEC_MODEL for a speculative lane
#   4. context soak near the lane's context limit at production shape: no client max_tokens
#   5. bench-lane.mjs: speed, prefill, throughput and quality at 8-way, quality cases allowed
#      as many tokens as the lane's clients get (opencode.json limit.output)
#
# Each step has its own time limit and goes on after a failure, except a failed first start.
# Available memory is sampled throughout. Other main lanes are stopped first; the lane is
# stopped at the end. Results in tmp/validate-lane/<model-id>/<time>/: summary.tsv (step,
# status, seconds), one log per step, mem.log, bench.json.
#
#   bash tools/validate-lane.sh [--no-first-start] [--soak-tokens N] [--steps 1,2,3,4,5] <model-id>
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() { echo "usage: validate-lane.sh [--no-first-start] [--soak-tokens N] [--steps 1,2,3,4,5] <model-id>" >&2; exit 2; }
MODEL=""
SOAK_TOKENS=""
STEPS="1,2,3,4,5"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-first-start) STEPS="${STEPS//1,/}"; shift ;;
    --soak-tokens) SOAK_TOKENS="${2:-}"; [[ "$SOAK_TOKENS" =~ ^[0-9]+$ ]] || usage; shift 2 ;;
    --steps) STEPS="${2:-}"; [[ "$STEPS" =~ ^[1-5](,[1-5])*$ ]] || usage; shift 2 ;;
    -*) usage ;;
    *) [[ -z "$MODEL" ]] || usage; MODEL="$1"; shift ;;
  esac
done
[[ -n "$MODEL" ]] || usage
require_cmd docker jq curl node timeout
jq -e --arg m "$MODEL" 'has($m)' "$MODELS_FILE" >/dev/null || { echo "Unknown model id: $MODEL" >&2; exit 2; }
want() { [[ ",$STEPS," == *",$1,"* ]]; }

OUT="$WORKSPACE_TMP_DIR/validate-lane/$MODEL/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT"
SUMMARY="$OUT/summary.tsv"
TMP_DIR="$(make_workspace_tmp_dir validate-lane)"
SAMPLER_PID=""
cleanup() {
  if [[ -n "$SAMPLER_PID" ]]; then kill "$SAMPLER_PID" 2>/dev/null || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
render_active_compose_json "$TMP_DIR/compose.json"
SERVICE_JSON="$(resolve_service_json "$TMP_DIR/compose.json" "$MODEL")"
SERVICE="$(jq -r .serviceName <<<"$SERVICE_JSON")"
field() { jq -r --arg m "$MODEL" --arg f "$1" '.[$m][$f] // ""' "$MODELS_FILE"; }
MAX_LEN="$(field maxModelLen)"
model_weights_present "$SERVICE_JSON" || { echo "MISSING WEIGHTS: $MODEL. Run: bash tools/download-weights.sh $MODEL" >&2; exit 1; }

API_KEY="${VLLM_API_KEY:-$(infer_api_key_from_compose_json "$TMP_DIR/compose.json")}"
API_KEY="${API_KEY:-$DEFAULT_API_KEY}"
export VLLM_API_KEY="$API_KEY"

# Other main lanes would make the starts here fail with model_busy.
for other in $(jq -r --arg m "$MODEL" 'to_entries[] | select(.key != $m and .value.lifecycle != "utility") | .key' "$MODELS_FILE"); do
  if container_is_running "$(jq -r --arg m "$other" '.[$m].container' "$MODELS_FILE")"; then
    compose_cmd --profile models -f "$ROOT_COMPOSE_FILE" stop "$(resolve_service_json "$TMP_DIR/compose.json" "$other" | jq -r .serviceName)" >/dev/null 2>&1 || true
  fi
done

( while :; do echo "$(date -u +%H:%M:%S) $(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"; sleep 5; done ) > "$OUT/mem.log" &
SAMPLER_PID=$!

printf 'step\tstatus\tseconds\n' > "$SUMMARY"
FAILURES=0
# run_step <name> <timeout seconds> <command...>: output in <name>.log.
run_step() {
  local name="$1" limit="$2" start status rc
  shift 2
  start="$(date +%s)"
  echo "== $MODEL: $name (limit ${limit}s)"
  set +e
  timeout --kill-after=60 "$limit" "$@" > "$OUT/$name.log" 2>&1
  rc=$?
  set -e
  case "$rc" in
    0) status=ok ;;
    124|137) status=timeout ;;
    *) status="fail($rc)" ;;
  esac
  [[ "$status" == ok ]] || FAILURES=$((FAILURES + 1))
  printf '%s\t%s\t%s\n' "$name" "$status" "$(( $(date +%s) - start ))" | tee -a "$SUMMARY"
  [[ "$status" == ok ]]
}

CONTAINER="$(field container)"
# A restore recreates the container and drops its log: keep it first.
save_container_log() { docker logs "$CONTAINER" > "$OUT/container-$1.log" 2>&1 || true; }

if want 1; then
  # A cgroup limit counts mapped weight files: a ds4 engine maps its 100 GB of weights, so it
  # starts under run-variant.sh's free-memory guard alone.
  mem_limit=(--mem-limit 100g)
  [[ "$(field backend)" == ds4 ]] && mem_limit=()
  # Production keeps no container logs; the first start keeps a rotating one for this run.
  if ! DOCKER_LOG_DRIVER="${DOCKER_LOG_DRIVER:-local}" run_step first-start 3900 bash "$SCRIPT_DIR/run-variant.sh" "${mem_limit[@]}" "$MODEL" first-start '.'; then
    save_container_log first-start
    bash "$SCRIPT_DIR/run-variant.sh" --restore "$MODEL" >/dev/null 2>&1 || true
    compose_cmd --profile models -f "$ROOT_COMPOSE_FILE" stop "$SERVICE" >/dev/null 2>&1 || true
    echo "First start failed; the other steps are skipped. Log: $OUT/first-start.log" >&2
    exit 1
  fi
  save_container_log first-start
  bash "$SCRIPT_DIR/run-variant.sh" --restore "$MODEL" >/dev/null 2>&1 || true
fi

if want 2; then
  run_step test-lane 5400 bash "$SCRIPT_DIR/test-lane.sh" --keep "$MODEL" || true
fi

if want 3; then
  spec=()
  [[ "$(field speculativeDecoding)" == true ]] && spec=(env "SPEC_MODEL=$MODEL")
  run_step smoke-errors 900 "${spec[@]}" bash "$SCRIPT_DIR/smoke-errors.sh" || true
fi

if want 4; then
  # Near the window: room for the answer and the template, as the 27B soak at 246930 of 262144.
  soak="${SOAK_TOKENS:-$(( MAX_LEN * 9 / 10 ))}"
  run_step soak 7200 docker run --rm --network host -u "$(id -u):$(id -g)" -e VLLM_API_KEY \
    -v "$REPO_DIR":/workspace -w /workspace node:22-bookworm \
    node tools/soak-context.mjs --model "$MODEL" --target-prompt-tokens "$soak" --concurrency 2 --requests 2 \
    --max-tokens auto \
    --request-timeout-seconds 3600 || true
fi

if want 5; then
  # Prefill sizes that fit the window.
  sizes=""
  for s in 1000 32000 128000; do
    if (( s + 8192 <= MAX_LEN )); then sizes+="$s,"; fi
  done
  # Quality cases may use as many tokens as the lane's clients get (opencode.json limit.output,
  # else 8192), so a truncation is one a real client would hit.
  client_max="$(jq -r --arg m "$MODEL" '.provider.dgx.models[$m].limit.output // 8192' "$REPO_DIR/opencode.json" 2>/dev/null)"
  [[ "$client_max" =~ ^[0-9]+$ ]] || client_max=8192
  run_step bench 10800 node "$SCRIPT_DIR/bench-lane.mjs" --model "$MODEL" --prefill-sizes "${sizes%,}" \
    --quality-max-tokens "$client_max" --request-timeout-seconds 3600 --label validate --out "$OUT/bench.json" || true
fi

save_container_log end
compose_cmd --profile models -f "$ROOT_COMPOSE_FILE" stop "$SERVICE" >/dev/null 2>&1 || true
kill "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=""
floor="$(awk '$2 ~ /^[0-9]+$/ && (n++ == 0 || $2 < min) { min = $2 } END { printf "%.1f", min / 1024 }' "$OUT/mem.log")"
printf 'memory-floor-gib\t%s\t-\n' "$floor" | tee -a "$SUMMARY"
echo "Results: $OUT"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "FAILED: $FAILURES step(s) for $MODEL" >&2
  exit 1
fi
echo "OK: $MODEL passed every step run"
