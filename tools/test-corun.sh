#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# Co-run check for two lanes that carry a coRunShare in models.json. Through the gateway: the
# first lane answers a question, the second starts beside it and reviews the answer, the first
# reviews the review. Checks that both lanes are up together, that a lane without a share gets
# model_busy, and that the host's available memory never falls under COR_MIN_FREE_GIB (10).
# Under COR_KILL_GIB (4) both lanes are killed.
# Both lanes are stopped afterwards, unless --keep.
# Bodies stay in tmp/test-corun/<a>+<b>/, the OK and FAIL lines in
# tmp/test-corun/summary-<time>.txt, the memory samples in mem.log beside the bodies.
#
#   bash tools/test-corun.sh [--keep] <model-a> <model-b>
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

require_cmd docker jq curl node

usage() { echo "usage: test-corun.sh [--keep] <model-a> <model-b>" >&2; exit 2; }
KEEP=0
MODELS=()
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    -*) usage ;;
    *) MODELS+=("$arg") ;;
  esac
done
[[ "${#MODELS[@]}" -eq 2 && "${MODELS[0]}" != "${MODELS[1]}" ]] || usage
A="${MODELS[0]}"
B="${MODELS[1]}"

GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:8009}"
# The first request of each lane includes its cold start.
REQUEST_TIMEOUT_SECONDS="${REQUEST_TIMEOUT_SECONDS:-2700}"
MIN_FREE_GIB="${COR_MIN_FREE_GIB:-10}"
OUT_ROOT="$WORKSPACE_TMP_DIR/test-corun"
OUT="$OUT_ROOT/$A+$B"
rm -rf "$OUT"
mkdir -p "$OUT"
SUMMARY="$OUT_ROOT/summary-$(date -u +%Y%m%dT%H%M%SZ).txt"

TMP_DIR="$(make_workspace_tmp_dir test-corun)"
SAMPLER_PID=""
cleanup() {
  if [[ -n "$SAMPLER_PID" ]]; then kill "$SAMPLER_PID" 2>/dev/null || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
render_active_compose_json "$TMP_DIR/compose.json"

API_KEY="${VLLM_API_KEY:-$(infer_api_key_from_compose_json "$TMP_DIR/compose.json")}"
API_KEY="${API_KEY:-$DEFAULT_API_KEY}"
if [[ "$API_KEY" == "__MULTIPLE__" ]]; then
  echo "Multiple distinct VLLM_API_KEY values are present in compose; export VLLM_API_KEY." >&2
  exit 1
fi

field() { jq -r --arg m "$1" --arg f "$2" '.[$m][$f] // ""' "$MODELS_FILE"; }
for m in "$A" "$B"; do
  jq -e --arg m "$m" 'has($m)' "$MODELS_FILE" >/dev/null || { echo "Unknown model id: $m" >&2; exit 2; }
  if [[ -z "$(field "$m" coRunShare)" ]]; then
    echo "$m has no coRunShare in models.json: it runs alone." >&2
    exit 2
  fi
  if ! model_weights_present "$(resolve_service_json "$TMP_DIR/compose.json" "$m")"; then
    echo "MISSING WEIGHTS: $m. Run: bash tools/download-weights.sh $m" >&2
    exit 1
  fi
done
# A main lane that is already up would turn the first start into a 429, or use the budget.
for busy in $(jq -r 'to_entries[] | select(.value.lifecycle != "utility") | .key' "$MODELS_FILE"); do
  if container_is_running "$(field "$busy" container)"; then
    echo "$busy is running; stop it first: docker compose --profile models stop $(resolve_service_json "$TMP_DIR/compose.json" "$busy" | jq -r .serviceName)" >&2
    exit 1
  fi
done

CHECKS=0
FAILURES=0
pass() { CHECKS=$((CHECKS + 1)); echo "OK: $1" | tee -a "$SUMMARY"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL: $1" | tee -a "$SUMMARY" >&2; }

# Available memory in MiB every 2 s, for the floor. GPU and RAM are one pool here, so under
# COR_KILL_GIB (4) both lanes are killed before the host runs out.
KILL_GIB="${COR_KILL_GIB:-4}"
mem_available_mib() { awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo; }
CONTAINERS="$(field "$A" container) $(field "$B" container)"
( while :; do
    m="$(mem_available_mib)"
    echo "$(date -u +%H:%M:%S) $m"
    if (( m < KILL_GIB * 1024 )); then
      echo "$(date -u +%H:%M:%S) KILLED: available memory under $KILL_GIB GiB" >> "$OUT/mem.log"
      # shellcheck disable=SC2086
      docker kill $CONTAINERS >/dev/null 2>&1 || true
    fi
    sleep 2
  done ) > "$OUT/mem.log" &
SAMPLER_PID=$!

# ask <model> <outfile> <prompt>: prints the HTTP status. Headers land beside the body.
ask() {
  local extra='{}' body
  # Keep it short on lanes that think long by default.
  [[ "$(field "$1" reasoningEffort)" == graded ]] && extra='{"reasoning_effort":"low"}'
  body="$(jq -nc --arg m "$1" --arg p "$3" --argjson x "$extra" '{model: $m, messages: [{role: "user", content: $p}], max_tokens: 16384} + $x')"
  curl -sS -m "$REQUEST_TIMEOUT_SECONDS" -o "$2" -D "$2.headers" -w '%{http_code}' \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    "$GATEWAY_URL/v1/chat/completions" --data "$body" || true
}
# The waker can give up on a cold start before the lane is ready: wait for it and ask again.
ask_cold() {
  local st
  st="$(ask "$@")"
  if [[ "$st" == 503 ]] && jq -e '.error.code == "model_health_timeout"' "$2" >/dev/null 2>&1; then
    wait_for_container_health "$(field "$1" container)" "$REQUEST_TIMEOUT_SECONDS" >/dev/null || true
    st="$(ask "$@")"
  fi
  echo "$st"
}
content() { jq -r '.choices[0].message.content // ""' "$1" 2>/dev/null; }
answered() { [[ "$1" == 200 && -n "$(content "$2" | tr -d '[:space:]')" ]]; }
describe() { jq -r '"finish=\(.choices[0].finish_reason // .error.code // "?")"' "$1" 2>/dev/null || echo "unparsable body"; }

QUESTION='In three sentences, explain why a hash table lookup is O(1) on average and when it is not.'

st="$(ask_cold "$A" "$OUT/1-answer-$A.json" "$QUESTION")"
if answered "$st" "$OUT/1-answer-$A.json"; then
  pass "$A answers alone"
else
  fail "$A answers alone: status $st, $(describe "$OUT/1-answer-$A.json")"
fi

st="$(ask_cold "$B" "$OUT/2-review-$B.json" "Review this answer for errors and omissions, in at most five sentences.

Question: $QUESTION

Answer: $(content "$OUT/1-answer-$A.json")")"
if answered "$st" "$OUT/2-review-$B.json"; then
  pass "$B starts beside $A and reviews its answer"
else
  fail "$B starts beside $A: status $st, $(describe "$OUT/2-review-$B.json")"
fi

both=yes
for m in "$A" "$B"; do
  container_is_running "$(field "$m" container)" || both=no
done
if [[ "$both" == yes ]]; then pass "$A and $B are up together"; else fail "$A and $B are not both running"; fi

st="$(ask "$A" "$OUT/3-reply-$A.json" "A reviewer said this about your answer. Reply in at most three sentences: accept or rebut each point.

Your answer: $(content "$OUT/1-answer-$A.json")

Review: $(content "$OUT/2-review-$B.json")")"
if answered "$st" "$OUT/3-reply-$A.json"; then
  pass "$A answers the review while $B stays up"
else
  fail "$A answers the review: status $st, $(describe "$OUT/3-reply-$A.json")"
fi

# A lane without a share must not start beside them.
# The waker reports missing weights before a busy GPU, so pick a lane whose weights are here.
OTHER=""
for candidate in $(jq -r 'to_entries[] | select((.value.lifecycle // "normal") == "normal" and .value.coRunShare == null) | .key' "$MODELS_FILE"); do
  if model_weights_present "$(resolve_service_json "$TMP_DIR/compose.json" "$candidate")"; then OTHER="$candidate"; break; fi
done
if [[ -n "$OTHER" && "$both" == yes ]]; then
  st="$(ask "$OTHER" "$OUT/4-busy-$OTHER.json" "ok")"
  code="$(jq -r '.error.code // ""' "$OUT/4-busy-$OTHER.json" 2>/dev/null || true)"
  blocker="$(tr -d '\r' < "$OUT/4-busy-$OTHER.json.headers" | awk 'tolower($1) == "x-dgx-busy-model:" { print $2 }')"
  if [[ "$st" == 429 && "$code" == model_busy && ( "$blocker" == "$A" || "$blocker" == "$B" ) ]]; then
    pass "$OTHER, which has no share, is refused with model_busy naming $blocker"
  else
    fail "$OTHER beside the pair: status $st, code '$code', busy model '$blocker'"
  fi
fi

kill "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=""
if grep -q KILLED "$OUT/mem.log"; then fail "the pair was killed: available memory fell under $KILL_GIB GiB"; fi
floor_mib="$(awk '$2 ~ /^[0-9]+$/ && (n++ == 0 || $2 < min) { min = $2 } END { print min + 0 }' "$OUT/mem.log")"
if (( floor_mib >= MIN_FREE_GIB * 1024 )); then
  pass "available memory stayed at or above $MIN_FREE_GIB GiB (floor $((floor_mib / 1024)).$(((floor_mib % 1024) * 10 / 1024)) GiB)"
else
  fail "available memory fell to $((floor_mib / 1024)).$(((floor_mib % 1024) * 10 / 1024)) GiB, under $MIN_FREE_GIB GiB"
fi

if [[ "$KEEP" -eq 0 ]]; then
  for m in "$A" "$B"; do
    compose_cmd --profile models -f "$ROOT_COMPOSE_FILE" stop "$(resolve_service_json "$TMP_DIR/compose.json" "$m" | jq -r .serviceName)" >/dev/null 2>&1 || true
  done
fi

echo
echo "Summary: $SUMMARY"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "FAILED: $FAILURES of $CHECKS co-run checks" >&2
  exit 1
fi
echo "OK: $CHECKS co-run checks passed"
