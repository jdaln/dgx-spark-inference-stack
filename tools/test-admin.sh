#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# Live regression for the admin API (docs/security.md#admin-api), through the gateway:
#   - the key is required; only the three admin routes exist; no other method passes;
#   - a stop lets an open request finish, stops the lane and holds the model: a request to it
#     is a 503 model_held with Retry-After; a release lets it start again;
#   - a stop with a short drain cuts a request still open;
#   - the key reaches no log.
# It stops and restarts the lane (twice): run it when nobody uses that model. The waker must run
# with ADMIN_API_KEY set, and this shell must have the same key. Results: tmp/test-admin/.
#
#   ADMIN_API_KEY=... bash tools/test-admin.sh [<model-id>]   (default mimo-v2.6-flash-ds4)
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
require_cmd docker jq curl

MODEL="${1:-mimo-v2.6-flash-ds4}"
CONTAINER="$(jq -r --arg m "$MODEL" '.[$m].container // empty' "$MODELS_FILE")"
[[ -n "$CONTAINER" ]] || { echo "Unknown model id: $MODEL" >&2; exit 2; }
[[ "${#ADMIN_API_KEY}" -ge 32 ]] 2>/dev/null || { echo "Set ADMIN_API_KEY (32 characters or more), as the waker has it." >&2; exit 2; }

GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:8009}"
API_KEY="${VLLM_API_KEY:-$DEFAULT_API_KEY}"
OUT="$WORKSPACE_TMP_DIR/test-admin"
mkdir -p "$OUT"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SUMMARY="$OUT/summary-$STAMP.txt"
SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

CHECKS=0
FAILURES=0
pass() { CHECKS=$((CHECKS + 1)); echo "OK: $1" | tee -a "$SUMMARY"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL: $1" | tee -a "$SUMMARY" >&2; }
expect() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

# admin <method> <path> [body] [key]: prints the status; the body lands in $OUT/admin.json.
admin() {
  local method="$1" path="$2" body="${3:-}" key="${4-$ADMIN_API_KEY}"
  curl -sS -m 1300 -o "$OUT/admin.json" -w '%{http_code}' -X "$method" ${key:+-H "Authorization: Bearer $key"} \
    ${body:+-H 'Content-Type: application/json' --data "$body"} "$GATEWAY_URL$path" || true
}
chat() {  # chat <outfile> [max_tokens]: prints the status
  curl -sS -m 1300 -o "$1" -D "$1.headers" -w '%{http_code}' -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    "$GATEWAY_URL/v1/chat/completions" --data "$(jq -nc --arg m "$MODEL" --argjson n "${2:-8}" \
    '{model: $m, max_tokens: $n, reasoning_effort: "none", messages: [{role: "user", content: "Say hello."}]}')" || true
}
stream() {  # stream <outfile> <max_tokens>: in the background
  curl -sS -N -m 1300 -o "$1" -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' "$GATEWAY_URL/v1/chat/completions" \
    --data "$(jq -nc --arg m "$MODEL" --argjson n "$2" '{model: $m, max_tokens: $n, stream: true, reasoning_effort: "none",
      messages: [{role: "user", content: "Write a long story about a lighthouse keeper. Do not stop early."}]}')" 2>/dev/null &
}
running() { docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false; }

echo "admin API regression on $MODEL ($CONTAINER)" | tee -a "$SUMMARY"

# ---- the key and the routes -------------------------------------------------------------------
expect "status without the key is a 401" "401" "$(admin GET /admin/status "" "")"
expect "status with a wrong key is a 401" "401" "$(admin GET /admin/status "" "$(printf 'w%.0s' {1..40})")"
expect "status with the key is a 200" "200" "$(admin GET /admin/status)"
expect "a stop sent as text/plain is a 415" "415" \
  "$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ADMIN_API_KEY" -H 'Content-Type: text/plain' \
     --data '{"all":true}' "$GATEWAY_URL/admin/stop" || true)"
expect "another path under /admin is a 404" "404" "$(admin POST /admin/ensure '{"model":"x"}')"
expect "DELETE on an admin route is refused by the gateway" "403" "$(admin DELETE /admin/stop)"
expect "the waker's other routes stay out of reach" "404" \
  "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$GATEWAY_URL/inflight/$CONTAINER?delta=1" || true)"

# ---- a stop lets an open request finish, then holds -------------------------------------------
expect "the lane answers" "200" "$(chat "$OUT/wake-$STAMP.json")"
stream "$OUT/stream-a-$STAMP.txt" 400
spid=$!
sleep 4
admin GET /admin/status > /dev/null
expect "status counts the open request" "1" "$(jq -r --arg m "$MODEL" '.running[] | select(.model == $m) | .openRequests' "$OUT/admin.json")"
t0="$(date +%s)"
st="$(admin POST /admin/stop "$(jq -nc --arg m "$MODEL" '{model: $m, drain_seconds: 180, hold_seconds: 60}')")"
took=$(( $(date +%s) - t0 ))
wait "$spid" || true
cp "$OUT/admin.json" "$OUT/stop-a-$STAMP.json"
expect "the stop is answered" "200" "$st"
expect "the open request finished before the lane stopped" "0 [DONE]" \
  "$(jq -r '.requestsCut' "$OUT/stop-a-$STAMP.json") $(grep -o '\[DONE\]' "$OUT/stream-a-$STAMP.txt" | tail -1)"
expect "the lane is stopped" "false" "$(running)"
echo "  stop took ${took} s" | tee -a "$SUMMARY"
st="$(chat "$OUT/held-$STAMP.json")"
retry="$(awk 'tolower($1) == "retry-after:" {print $2}' "$OUT/held-$STAMP.json.headers" | tr -d '\r')"
expect "a request to the held model is a 503 model_held" "503 model_held" "$st $(jq -r '.error.code' "$OUT/held-$STAMP.json")"
if [[ "${retry:-0}" -ge 1 && "${retry:-0}" -le 60 ]]; then pass "it says when to retry (Retry-After ${retry})"; else fail "Retry-After '${retry}'"; fi
expect "the model stays stopped while held" "false" "$(running)"
expect "status lists the hold" "$MODEL held" "$(admin GET /admin/status >/dev/null; jq -r '.held[0] | "\(.model) \(.phase)"' "$OUT/admin.json")"

# ---- release; a short drain cuts an open request ----------------------------------------------
expect "release ends the hold" "$MODEL" "$(admin POST /admin/release "$(jq -nc --arg m "$MODEL" '{model: $m}')" >/dev/null; jq -r '.released[0]' "$OUT/admin.json")"
expect "the model starts again" "200" "$(chat "$OUT/after-release-$STAMP.json")"
stream "$OUT/stream-b-$STAMP.txt" 4000
spid=$!
sleep 4
t0="$(date +%s)"
admin POST /admin/stop "$(jq -nc --arg m "$MODEL" '{model: $m, drain_seconds: 5, hold_seconds: 60}')" > /dev/null
took=$(( $(date +%s) - t0 ))
wait "$spid" || true
expect "a stop with a 5 s drain cuts the open request" "1" "$(jq -r '.requestsCut' "$OUT/admin.json")"
if [[ "$took" -lt 30 ]]; then pass "and returns within 30 s (${took} s)"; else fail "the short-drain stop took ${took} s"; fi
# A ds4 engine ends a stream it was stopped in with finish_reason "error", then [DONE].
expect "the cut stream did not finish (no stop or length)" "0" \
  "$(grep -cE '"finish_reason":"(stop|length)"' "$OUT/stream-b-$STAMP.txt" || true)"
admin POST /admin/release '{"all":true}' > /dev/null
expect "release all leaves no hold" "0" "$(admin GET /admin/status >/dev/null; jq '.held | length' "$OUT/admin.json")"

# ---- nothing kept -----------------------------------------------------------------------------
for c in vllm-gateway vllm-waker vllm-request-validator; do
  expect "the admin key is in no log of $c" "0" "$(docker logs --since "$SINCE" "$c" 2>&1 | grep -cF "$ADMIN_API_KEY" || true)"
done

rm -f "$OUT/admin.json" "$OUT"/*.headers
echo | tee -a "$SUMMARY"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "FAILED: $FAILURES of $CHECKS admin API checks (summary: ${SUMMARY#"$REPO_DIR"/})" | tee -a "$SUMMARY" >&2
  exit 1
fi
echo "OK: $CHECKS admin API checks passed (summary: ${SUMMARY#"$REPO_DIR"/})" | tee -a "$SUMMARY"
