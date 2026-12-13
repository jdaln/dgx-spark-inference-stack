#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# Every pinned weight revision of the active lanes still exists on the Hugging Face Hub.
#
# A repository can be rewritten upstream (history squashed or force-pushed). The pin then names
# a revision the Hub no longer serves: a copy already in ./models keeps working, but a fresh
# install cannot download that lane. Targets come from compose and models.json as in
# download-weights.sh (served model, draft model, LoRA adapters). Only the Hub's API is asked;
# nothing is downloaded. HF_TOKEN, when set, reaches curl on stdin, for gated repositories.
#
#   bash tools/check-pins.sh     # OK, GONE, GATED or UNPINNED per repo@revision
#
# Exit: 0 all pinned revisions answer, 1 one is gone, 2 the Hub could not be asked.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

TMP_DIR="$(make_workspace_tmp_dir check-pins)"
trap 'rm -rf "$TMP_DIR"' EXIT
compose_cmd --profile models config --format json > "$TMP_DIR/compose.json"

# repo@revision -> the lanes that pin it.
declare -A lanes_of=()
for model in $(jq -r 'to_entries[] | select(.value.adapterOf | not) | .key' "$MODELS_FILE"); do
  service_json="$(resolve_service_json "$TMP_DIR/compose.json" "$model" 2>/dev/null)" || continue
  while IFS= read -r target; do
    [[ -n "$target" ]] || continue
    lanes_of["$target"]+="${lanes_of["$target"]:+, }$model"
  done < <(service_weight_targets "$service_json" 2>/dev/null || true)
done

# The HTTP status of the Hub's answer for one revision, 000 when none came. Connection errors
# and the Hub's transient answers (429, 5xx) are retried; a 404 is an answer.
hub_status() {
  local url="${HF_ENDPOINT:-https://huggingface.co}/api/models/$1/revision/$2" code=""
  local args=(-s -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 30 --retry 4 --retry-delay 3 --retry-all-errors)
  if [[ -n "${HF_TOKEN:-}" ]]; then
    code="$(printf 'header = "Authorization: Bearer %s"\n' "$HF_TOKEN" | curl "${args[@]}" -K - "$url")" || true
  else
    code="$(curl "${args[@]}" "$url")" || true
  fi
  echo "${code:-000}"
}

gone=0
unreachable=0
while IFS= read -r target; do
  repo="${target%@*}"
  revision="${target##*@}"
  if [[ -z "$revision" ]]; then
    echo "UNPINNED $repo (${lanes_of["$target"]})"
    continue
  fi
  code="$(hub_status "$repo" "$revision")"
  case "$code" in
    200) echo "OK $repo@${revision:0:12}" ;;
    404)
      echo "GONE $repo@$revision (${lanes_of["$target"]}): the Hub no longer has this revision or repository"
      gone=$((gone + 1)) ;;
    401|403) echo "GATED $repo@${revision:0:12}: set HF_TOKEN, with access to it, to check" ;;
    *)
      echo "UNREACHABLE $repo@${revision:0:12}: HTTP $code"
      unreachable=$((unreachable + 1)) ;;
  esac
done < <(printf '%s\n' "${!lanes_of[@]}" | LC_ALL=C sort)

echo
if (( gone > 0 )); then
  echo "FAILED: $gone pinned revision(s) gone from the Hub. Re-pin and re-validate those lanes."
  exit 1
fi
if (( unreachable > 0 )); then
  echo "FAILED: $unreachable revision(s) could not be checked (network)."
  exit 2
fi
echo "OK: ${#lanes_of[@]} weight targets checked; every pinned revision is on the Hub"
