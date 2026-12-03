#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# Live regression for a lane on ds4-dfm-rs (custom-docker-containers/vllm-node-ds4): what its
# wrapper promises, checked on the running lane through the gateway.
#   - nothing about a request reaches a log, the disk or ./models (a canary string in a prompt,
#     in an answer and in tool arguments);
#   - the container is hardened and cannot call out; the engine listens on loopback only;
#   - only the lane's routes answer, the key is required, a prompt over the context is a 400
#     the clients recognise;
#   - a text-only lane refuses images; a multimodal one answers a PNG and refuses what its
#     wrapper checks (a truncated image, an image by URL, a WAV whose header lies, video);
#   - an abandoned stream frees the lane, a second request waits for the first, an exact
#     resend of the last prompt is read again (the wrapper clears the engine's live context);
#   - with --token-budget: a request without max_tokens runs past 4096 tokens (about 8 minutes;
#     this is the measurement behind BACKEND_OWNS_TOKEN_BUDGET in request-validator).
# The lane is started by the first request and left running. Results: tmp/test-ds4-lane/.
#
#   bash tools/test-ds4-lane.sh [--token-budget] [<model-id>]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
require_cmd docker jq curl

TOKEN_BUDGET=0
MODEL=ernie-5.5-flash-ds4
for arg in "$@"; do
  case "$arg" in
    --token-budget) TOKEN_BUDGET=1 ;;
    -*) echo "usage: test-ds4-lane.sh [--token-budget] [<model-id>]" >&2; exit 2 ;;
    *) MODEL="$arg" ;;
  esac
done

CONTAINER="$(jq -r --arg m "$MODEL" '.[$m].container // empty' "$MODELS_FILE")"
[[ -n "$CONTAINER" ]] || { echo "Unknown model id: $MODEL" >&2; exit 2; }
[[ "$(jq -r --arg m "$MODEL" '.[$m].backend // "vllm"' "$MODELS_FILE")" == ds4 ]] ||
  { echo "$MODEL is not a ds4 lane" >&2; exit 2; }

GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:8009}"
API_KEY="${VLLM_API_KEY:-$DEFAULT_API_KEY}"
REQUEST_TIMEOUT_SECONDS="${REQUEST_TIMEOUT_SECONDS:-2700}"
OUT="$WORKSPACE_TMP_DIR/test-ds4-lane"
mkdir -p "$OUT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SUMMARY="$OUT/summary-$STAMP.txt"
CANARY="canary-$(date +%s)-d4z"
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
MARKER="$OUT/marker-$STAMP"
: > "$MARKER"

CHECKS=0
FAILURES=0
pass() { CHECKS=$((CHECKS + 1)); echo "OK: $1" | tee -a "$SUMMARY"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL: $1" | tee -a "$SUMMARY" >&2; }
expect() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

# post <path> <payload> <outfile> [extra curl args]: prints the HTTP status.
post() {
  local path="$1" payload="$2" outfile="$3"
  shift 3
  curl -sS -m "$REQUEST_TIMEOUT_SECONDS" -o "$outfile" -w '%{http_code}' \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' "$@" \
    "$GATEWAY_URL$path" --data "$payload" || true
}
# inside <method> <path> [payload] [key]: the status of a request made inside the container.
inside() {
  local method="$1" path="$2" payload="${3:-}" key="${4-$API_KEY}"
  docker exec "$CONTAINER" curl -s -o /dev/null -w '%{http_code}' -m 20 -X "$method" \
    ${key:+-H "Authorization: Bearer $key"} -H 'Content-Type: application/json' \
    ${payload:+--data "$payload"} "http://localhost:8000$path" || true
}
quick() { jq -nc --arg m "$MODEL" --arg c "$1" '{model: $m, reasoning_effort: "none", max_tokens: 16, messages: [{role: "user", content: $c}]}'; }

echo "ds4 lane regression for $MODEL ($CONTAINER), canary $CANARY" | tee -a "$SUMMARY"

# ---- wake the lane, then note what the container holds before the canary -------------------------
st="$(post /v1/chat/completions "$(quick "Reply with the single word: ready")" "$OUT/wake-$STAMP.json")"
[[ "$st" == 200 ]] || { fail "the lane does not answer: status $st, $(jq -c '.error' "$OUT/wake-$STAMP.json" 2>/dev/null | cut -c1-200)"; exit 1; }
DIFF_BEFORE="$(docker diff "$CONTAINER" 2>&1 | sort)"

# ---- requests that carry the canary -----------------------------------------------------------
body="$(jq -nc --arg m "$MODEL" --arg c "$CANARY" '{model: $m, reasoning_effort: "none", max_tokens: 64,
  messages: [{role: "user", content: ("Repeat this word exactly and say nothing else: " + $c)}]}')"
st="$(post /v1/chat/completions "$body" "$OUT/echo-$STAMP.json")"
if [[ "$st" == 200 ]] && jq -e --arg c "$CANARY" '.choices[0].message.content | contains($c)' "$OUT/echo-$STAMP.json" >/dev/null 2>&1; then
  pass "the lane answers and the canary is in its answer"
else
  fail "chat with the canary: status $st, $(jq -c '.error // .choices[0].message.content' "$OUT/echo-$STAMP.json" 2>/dev/null | cut -c1-160)"
fi

tool='{"type":"function","function":{"name":"record_word","description":"Record a word","parameters":{"type":"object","properties":{"word":{"type":"string"}},"required":["word"]}}}'
body="$(jq -nc --arg m "$MODEL" --arg c "$CANARY" --argjson t "$tool" '{model: $m, max_tokens: 1024, reasoning_effort: "low", tools: [$t], tool_choice: "required",
  messages: [{role: "user", content: ("Record the word " + $c + " with the tool.")}]}')"
st="$(post /v1/chat/completions "$body" "$OUT/tool-$STAMP.json")"
if [[ "$st" == 200 ]] && jq -e --arg c "$CANARY" '.choices[0].message.tool_calls[0].function.arguments | contains($c)' "$OUT/tool-$STAMP.json" >/dev/null 2>&1; then
  pass "the canary is in a tool call's arguments"
else
  fail "tool call with the canary: status $st"
fi

body="$(jq -nc --arg m "$MODEL" --arg c "$CANARY" '{model: $m, reasoning_effort: "none", max_tokens: 32, stream: true,
  stream_options: {include_usage: true}, messages: [{role: "user", content: ("Say hello. " + $c)}]}')"
st="$(post /v1/chat/completions "$body" "$OUT/stream-$STAMP.txt" -H 'Origin: vscode-webview://test-ds4-lane')"
if [[ "$st" == 200 ]] && grep -qF 'data: [DONE]' "$OUT/stream-$STAMP.txt" && grep -q '"usage":{"prompt_tokens"' "$OUT/stream-$STAMP.txt"; then
  pass "a streamed request with a browser Origin header is answered, with usage and [DONE]"
else
  fail "streamed request: status $st"
fi

# ---- nothing about them was kept --------------------------------------------------------------
for c in "$CONTAINER" vllm-request-validator vllm-waker vllm-gateway; do
  expect "no canary in the log of $c" "0" "$(docker logs --since "$SINCE" "$c" 2>&1 | grep -cF "$CANARY" || true)"
done
if [[ "$(docker diff "$CONTAINER" 2>&1 | sort)" == "$DIFF_BEFORE" ]]; then
  pass "the requests changed nothing in the container's filesystem (docker diff)"
else
  fail "docker diff changed during the requests: $(diff <(echo "$DIFF_BEFORE") <(docker diff "$CONTAINER" 2>&1 | sort) | head -5 | tr '\n' ' ')"
fi
expect "docker diff names no folder the lane's code uses" "0" "$(grep -cE ' /(opt|root|home)(/|$)' <<<"$DIFF_BEFORE" || true)"
files="$(docker exec "$CONTAINER" sh -c 'find /tmp /run/ds4 /dev/shm -type f 2>/dev/null | sort | tr "\n" " "')"
expect "the writable (RAM-backed) folders hold the engine's lock file only" "/run/ds4/ds4.lock " "$files"
expect "no canary in the RAM-backed files" "0" "$(docker exec "$CONTAINER" sh -c "grep -rlF '$CANARY' /tmp /run/ds4 /dev/shm 2>/dev/null | wc -l")"
expect "the image is not writable" "denied" "$(docker exec "$CONTAINER" sh -c 'touch /opt/ds4/x 2>/dev/null && echo written || echo denied')"
model_dir="$MODELS_DIR/$(docker inspect -f '{{json .Config.Cmd}}' "$CONTAINER" | jq -r '.[index("--model-path") + 1] | ltrimstr("/models/")' | cut -d/ -f1)"
expect "nothing under ./models changed" "" "$(find "$model_dir" -newer "$MARKER" 2>/dev/null | head -3)"
expect "the lane has no cache folder" "absent" "$([[ -e "$REPO_DIR/cache/$CONTAINER" ]] && echo present || echo absent)"

# ---- hardening and egress ---------------------------------------------------------------------
expect "container shape (read-only root, no capabilities, no-new-privileges, internal network, no published port)" \
  "true ALL no-new-privileges:true vllm_internal {}" \
  "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{join .HostConfig.CapDrop ","}} {{join .HostConfig.SecurityOpt ","}} {{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}} {{json .HostConfig.PortBindings}}' "$CONTAINER" | sed -E 's/[a-z0-9_-]*_?vllm_internal/vllm_internal/')"
network="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$CONTAINER")"
expect "its network has no route out" "true" "$(docker network inspect -f '{{.Internal}}' "$network")"
expect "a request to the internet from inside fails" "failed" \
  "$(docker exec "$CONTAINER" sh -c 'curl -s -m 8 -o /dev/null https://huggingface.co && echo reached || echo failed')"
expect "the writable mounts are RAM only" "0" "$(docker inspect -f '{{json .Mounts}}' "$CONTAINER" | jq '[.[] | select(.RW == true)] | length')"
expect "every process runs as uid 65532" "65532" \
  "$(docker exec "$CONTAINER" sh -c 'cat /proc/[0-9]*/status 2>/dev/null' | awk '/^Uid:/ {print $2}' | sort -u | paste -sd,)"
# Listening sockets from /proc/net/tcp: 0100007F is 127.0.0.1, 1F41 port 8001, 1F40 port 8000.
# 0B00007F is 127.0.0.11, Docker's embedded DNS resolver in the container's network namespace.
listen="$(docker exec "$CONTAINER" awk '$4 == "0A" && $2 !~ /^0B00007F:/ {print $2}' /proc/net/tcp /proc/net/tcp6 | sort | paste -sd' ')"
expect "the engine listens on loopback only, the wrapper on port 8000" "00000000:1F40 0100007F:1F41" "$listen"

# ---- routes and key ---------------------------------------------------------------------------
wrong=""
for route in "GET /" "GET /v1/models" "GET /v1/models/$MODEL" "GET /metrics" "GET /v1/stats" "POST /v1/completions" \
  "POST /v1/messages" "POST /v1/responses" "POST /tokenize" "POST /detokenize" "OPTIONS /v1/chat/completions"; do
  method="${route%% *}"
  path="${route#* }"
  status="$(inside "$method" "$path" "$([[ "$method" == POST ]] && echo "{\"model\":\"$MODEL\"}")")"
  [[ "$status" == 404 ]] || wrong+="$route -> $status; "
done
expect "the engine's other routes (models, metrics, stats, completions, messages, responses, tokenize) are 404 inside the container" "" "$wrong"
expect "GET /health answers inside the container" "200" "$(inside GET /health)"
expect "chat without the key is a 401 inside the container" "401" "$(inside POST /v1/chat/completions "$(quick hi)" "")"
part() { jq -nc --arg m "$MODEL" --argjson p "$1" '{model: $m, max_tokens: 8, reasoning_effort: "none", messages: [{role: "user", content: [
  {type: "text", text: "What is this?"}, $p]}]}'; }
image() { jq -nc --arg u "$1" '{type: "image_url", image_url: {url: $u}}'; }
CUT_PNG="data:image/png;base64,iVBORw0KGgo="
if [[ "$(jq -r --arg m "$MODEL" '.[$m].multimodal' "$MODELS_FILE")" != true ]]; then
  expect "an image part is a 400" "400" "$(post /v1/chat/completions "$(part "$(image "$CUT_PNG")")" "$OUT/image-$STAMP.json")"
else
  png="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFklEQVR42mO4q6QER0oud+GIYWhJAADK+0yBCJ3DIgAAAABJRU5ErkJggg=="
  expect "a PNG data URL is answered" "200" "$(post /v1/chat/completions "$(part "$(image "$png")")" "$OUT/image-$STAMP.json")"
  expect "a truncated PNG is a 400 before the engine" "400" "$(post /v1/chat/completions "$(part "$(image "$CUT_PNG")")" "$OUT/image-cut-$STAMP.json")"
  expect "an image by URL is a 400 (data URLs only)" "400" \
    "$(post /v1/chat/completions "$(part "$(image "https://example.com/a.png")")" "$OUT/image-url-$STAMP.json")"
  # A 16 kHz PCM16 WAV whose data chunk claims 1 GiB: the engine would allocate for it.
  lie="$(printf 'RIFF\x30\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x40\x00\x00\x00\x00' | base64 -w0)"
  expect "a WAV whose header claims more data than it holds is a 400" "400" "$(post /v1/chat/completions \
    "$(part "$(jq -nc --arg d "$lie" '{type: "input_audio", input_audio: {data: $d, format: "wav"}}')")" "$OUT/audio-lie-$STAMP.json")"
  expect "a video part is a 400" "400" "$(post /v1/chat/completions \
    "$(part '{"type":"video_url","video_url":{"url":"data:video/mp4;base64,AAAAGGZ0eXBtcDQy"}}')" "$OUT/video-$STAMP.json")"
fi

# ---- the contract the tools rely on -----------------------------------------------------------
context="$(docker inspect -f '{{json .Config.Cmd}}' "$CONTAINER" | jq -r '.[index("--context-length") + 1]')"
awk -v n="$((context + 10000))" 'BEGIN { printf "{\"model\":\"'"$MODEL"'\",\"max_tokens\":8,\"reasoning_effort\":\"none\",\"messages\":[{\"role\":\"user\",\"content\":\""; for (i = 0; i < n; i++) printf "word "; printf "\"}]}" }' \
  > "$OUT/overflow-body-$STAMP.json"
st="$(post /v1/chat/completions "@$OUT/overflow-body-$STAMP.json" "$OUT/overflow-$STAMP.json")"
if [[ "$st" == 400 ]] && jq -e '.error.message | test("maximum context")' "$OUT/overflow-$STAMP.json" >/dev/null 2>&1; then
  pass "a prompt beyond the context is a 400 with 'maximum context'"
else
  fail "oversized prompt: status $st, $(jq -c '.error' "$OUT/overflow-$STAMP.json" 2>/dev/null | cut -c1-200)"
fi
rm -f "$OUT/overflow-body-$STAMP.json"

# ---- an abandoned stream frees the lane; a second request waits ---------------------------------
long="$(jq -nc --arg m "$MODEL" '{model: $m, reasoning_effort: "none", max_tokens: 4000, stream: true,
  messages: [{role: "user", content: "Write a very long story."}]}')"
curl -sS -N -m 8 -o /dev/null -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  "$GATEWAY_URL/v1/chat/completions" --data "$long" 2>/dev/null || true
t0="$(date +%s)"
st="$(post /v1/chat/completions "$(quick "Reply with the single word: free")" "$OUT/after-abandon-$STAMP.json")"
waited=$(( $(date +%s) - t0 ))
if [[ "$st" == 200 && "$waited" -lt 30 ]]; then
  pass "a stream abandoned after 8 s frees the lane: the next request took ${waited} s"
else
  fail "after an abandoned stream: status $st after ${waited} s (4000 tokens at 17 tok/s would hold it about 4 minutes)"
fi
a_body="$(jq -nc --arg m "$MODEL" '{model: $m, reasoning_effort: "none", max_tokens: 300, messages: [{role: "user", content: "Write a story."}]}')"
post /v1/chat/completions "$a_body" "$OUT/queue-a-$STAMP.json" > "$OUT/queue-a-$STAMP.status" &
a_pid=$!
sleep 2
st_b="$(post /v1/chat/completions "$(quick "Reply with the single word: second")" "$OUT/queue-b-$STAMP.json")"
wait "$a_pid" || true
expect "a second request waits for the first and both are answered" "200 200" "$(cat "$OUT/queue-a-$STAMP.status") $st_b"

# ---- the engine keeps its last prompt; the wrapper clears it --------------------------------------
# Without the wrapper's clearing request an exact resend of the previous prompt is answered at
# once from the engine's live context (30k tokens: 0.2-0.9 s against 21-25 s): its timing would
# tell a client what the one before it sent.
awk 'BEGIN { srand(7); split("river stone lantern copper meadow signal harbor quiet orbit velvet canyon ember", w, " ");
  printf "{\"model\":\"'"$MODEL"'\",\"max_tokens\":4,\"reasoning_effort\":\"none\",\"messages\":[{\"role\":\"user\",\"content\":\"";
  for (i = 0; i < 8000; i++) printf "%s ", w[int(rand() * 12) + 1]; printf "Say OK.\"}]}" }' > "$OUT/repeat-body-$STAMP.json"
t0="$(date +%s%N)"; st1="$(post /v1/chat/completions "@$OUT/repeat-body-$STAMP.json" "$OUT/repeat-1-$STAMP.json")"
t1="$(date +%s%N)"; st2="$(post /v1/chat/completions "@$OUT/repeat-body-$STAMP.json" "$OUT/repeat-2-$STAMP.json")"
t2="$(date +%s%N)"
first_ms=$(( (t1 - t0) / 1000000 )); second_ms=$(( (t2 - t1) / 1000000 ))
if [[ "$st1 $st2" == "200 200" && "$second_ms" -gt $(( first_ms / 2 )) ]]; then
  pass "an exact resend is read again, not answered from the last prompt (${first_ms} ms, then ${second_ms} ms)"
else
  fail "exact resend: status $st1 $st2, ${first_ms} ms then ${second_ms} ms"
fi
rm -f "$OUT/repeat-body-$STAMP.json"

if [[ "$TOKEN_BUDGET" -eq 1 ]]; then
  # ERNIE writes 1 to 1500 in 3,500 tokens: 1 to 3000 take about 7,000.
  body="$(jq -nc --arg m "$MODEL" '{model: $m, reasoning_effort: "none",
    messages: [{role: "user", content: "Write the integers from 1 to 3000, one per line, with nothing else. Do not stop early and do not summarise."}]}')"
  st="$(post /v1/chat/completions "$body" "$OUT/token-budget-$STAMP.json")"
  tokens="$(jq -r '.usage.completion_tokens // 0' "$OUT/token-budget-$STAMP.json" 2>/dev/null || echo 0)"
  finish="$(jq -r '.choices[0].finish_reason // "?"' "$OUT/token-budget-$STAMP.json" 2>/dev/null || echo "?")"
  if [[ "$st" == 200 && "$tokens" -gt 4096 ]]; then
    pass "a request without max_tokens ran to $tokens tokens (finish=$finish): the engine owns the output budget"
  else
    fail "request without max_tokens: status $st, $tokens tokens, finish=$finish"
  fi
fi

rm -f "$MARKER" "$OUT/queue-a-$STAMP.status"
echo | tee -a "$SUMMARY"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "FAILED: $FAILURES of $CHECKS ds4 lane checks (summary: ${SUMMARY#"$REPO_DIR"/})" | tee -a "$SUMMARY" >&2
  exit 1
fi
echo "OK: $CHECKS ds4 lane checks passed (summary: ${SUMMARY#"$REPO_DIR"/})" | tee -a "$SUMMARY"
