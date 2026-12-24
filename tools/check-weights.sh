#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
# Offline checks on a lane's downloaded weights, for checkpoints from third parties. It loads
# nothing: it reads file names, JSON, safetensors and GGUF headers.
#
#   - no pickle or archive files; script files are listed (they run only with remote code)
#   - config.json and tokenizer_config.json name no remote code (auto_map, custom classes)
#   - the lane's command does not pass --trust-remote-code
#   - every safetensors header parses, and each file is exactly header plus tensor data
#   - every GGUF header parses
#   - with --reference <org/name>, config, tokenizer and template files (params.json and
#     tekken.json in Mistral's format) are compared with the reference repository's (the
#     official or base checkpoint) by git blob or LFS hash, through the Hub API; a differing
#     file is printed for reading, not failed
#
# Results in tmp/check-weights/<model-id>.txt.
#
#   bash tools/check-weights.sh <model-id> [--reference <org/name>]
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() { echo "usage: check-weights.sh <model-id> [--reference <org/name>]" >&2; exit 2; }
MODEL=""
REFERENCE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --reference) REFERENCE="${2:-}"; [[ -n "$REFERENCE" ]] || usage; shift 2 ;;
    -*) usage ;;
    *) [[ -z "$MODEL" ]] || usage; MODEL="$1"; shift ;;
  esac
done
[[ -n "$MODEL" ]] || usage
require_cmd docker jq node git od

TMP_DIR="$(make_workspace_tmp_dir check-weights)"
trap 'rm -rf "$TMP_DIR"' EXIT
render_active_compose_json "$TMP_DIR/compose.json"
SERVICE_JSON="$(resolve_service_json "$TMP_DIR/compose.json" "$MODEL")"

target="$(service_weight_targets "$SERVICE_JSON" | head -n 1)" || true
[[ -n "$target" ]] || { echo "$MODEL does not serve a Hugging Face snapshot." >&2; exit 2; }
repo="${target%@*}"
rev="${target##*@}"
SNAP=""
for dir in "$MODELS_DIR/models--${repo//\//--}/snapshots/"${rev:-*}; do
  if [[ -d "$dir" ]]; then SNAP="$dir"; fi
done
[[ -n "$SNAP" ]] || { echo "No snapshot of $repo${rev:+@$rev} in ./models. Run: bash tools/download-weights.sh $MODEL" >&2; exit 1; }

OUT_DIR="$WORKSPACE_TMP_DIR/check-weights"
mkdir -p "$OUT_DIR"
REPORT="$OUT_DIR/$MODEL.txt"
: > "$REPORT"
CHECKS=0
FAILURES=0
pass() { CHECKS=$((CHECKS + 1)); echo "OK: $1" | tee -a "$REPORT"; }
fail() { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); echo "FAIL: $1" | tee -a "$REPORT" >&2; }
note() { echo "NOTE: $1" | tee -a "$REPORT"; }

echo "$MODEL: $repo@${SNAP##*/}" | tee -a "$REPORT"
mapfile -t FILES < <(cd "$SNAP" && find -L . -type f | sed 's|^\./||' | LC_ALL=C sort)

risky="$(printf '%s\n' "${FILES[@]}" | grep -iE '\.(bin|pt|pth|pkl|pickle|ckpt|joblib|npy|npz|zip|tar|tgz|gz|7z|h5|msgpack)$' || true)"
if [[ -z "$risky" ]]; then
  pass "no pickle or archive files"
else
  fail "pickle or archive files present: $(paste -sd ' ' <<<"$risky")"
fi
scripts="$(printf '%s\n' "${FILES[@]}" | grep -E '\.(py|sh|js|ipynb)$' || true)"
if [[ -n "$scripts" ]]; then
  note "script files, inert without remote code: $(paste -sd ' ' <<<"$scripts")"
fi

auto_maps=0
for json in config.json tokenizer_config.json processor_config.json preprocessor_config.json; do
  [[ -f "$SNAP/$json" ]] || continue
  if ! jq -e . "$SNAP/$json" >/dev/null 2>&1; then
    fail "$json does not parse"
    continue
  fi
  remote="$(jq -r '[.. | objects | .auto_map? // empty] | length' "$SNAP/$json")"
  if [[ "$remote" -eq 0 ]]; then pass "$json names no remote code (auto_map)"; else note "$json has an auto_map: its code runs only with --trust-remote-code"; fi
  auto_maps=$((auto_maps + remote))
done
if [[ -f "$SNAP/tokenizer_config.json" ]]; then
  cls="$(jq -r '.tokenizer_class // ""' "$SNAP/tokenizer_config.json")"
  if [[ -n "$cls" ]]; then note "tokenizer_class $cls: must be a Transformers class; a custom one loads only with remote code"; fi
fi
# --trust-remote-code runs the repository's code only when there is code to run.
if ! jq -e '.command | index("--trust-remote-code")' <<<"$SERVICE_JSON" >/dev/null; then
  pass "the lane does not pass --trust-remote-code"
elif [[ "$auto_maps" -gt 0 || -n "$scripts" ]]; then
  fail "the lane passes --trust-remote-code and the repository holds code"
else
  note "the lane passes --trust-remote-code; the repository holds no code for it to run"
fi

# A safetensors file: 8-byte little-endian header length, a JSON header, then the tensor data
# that the header's data_offsets cover end to end.
st_total=0
for f in "${FILES[@]}"; do
  [[ "$f" == *.safetensors ]] || continue
  path="$SNAP/$f"
  size="$(stat -L -c %s "$path")"
  hlen="$(od -An -t u8 -N 8 --endian=little "$path" | tr -d ' ')"
  if [[ ! "$hlen" =~ ^[0-9]+$ ]] || (( hlen <= 0 || hlen > 100000000 || hlen + 8 > size )); then
    fail "$f: header length ${hlen:-?} does not fit the file"
    continue
  fi
  if ! header="$(dd if="$path" iflag=skip_bytes,count_bytes skip=8 count="$hlen" bs=1M status=none | jq -c '.' 2>/dev/null)"; then
    fail "$f: header is not JSON"
    continue
  fi
  read -r tensors data_end dtypes < <(jq -r '[to_entries[] | select(.key != "__metadata__") | .value] as $t
    | "\($t | length) \([$t[].data_offsets[1]] | max // 0) \([$t[].dtype] | unique | join(","))"' <<<"$header")
  if (( 8 + hlen + data_end == size )); then
    pass "$f: $tensors tensors ($dtypes), header plus data is the whole file"
  else
    fail "$f: $((size - 8 - hlen - data_end)) bytes outside the tensors"
  fi
  st_total=$((st_total + tensors))
done

# A GGUF file: the magic "GGUF", a format version, then tensor and metadata counts.
gguf_total=0
gguf_bad=0
gguf_tensors=0
for f in "${FILES[@]}"; do
  [[ "$f" == *.gguf ]] || continue
  path="$SNAP/$f"
  gguf_total=$((gguf_total + 1))
  magic="$(head -c 4 "$path" | tr -d '\0')"
  version="$(od -An -t u4 -j 4 -N 4 --endian=little "$path" | tr -d ' ')"
  read -r tensors kvs < <(od -An -t u8 -j 8 -N 16 --endian=little "$path") || true
  if [[ "$magic" == GGUF && "$version" =~ ^[23]$ && "${tensors:-0}" =~ ^[0-9]+$ && "${kvs:-x}" =~ ^[0-9]+$ ]] \
      && (( tensors > 0 && tensors < 10000000 && kvs < 1000000 )); then
    gguf_tensors=$((gguf_tensors + tensors))
  else
    gguf_bad=$((gguf_bad + 1))
    fail "$f: not a GGUF header (magic '${magic:-}', version ${version:-?}, ${tensors:-?} tensors, ${kvs:-?} metadata keys)"
  fi
done
if (( gguf_total > 0 && gguf_bad == 0 )); then
  pass "$gguf_total GGUF files: every header parses ($gguf_tensors tensors)"
fi
if (( st_total == 0 && gguf_total == 0 )); then fail "no safetensors or GGUF weights"; fi

if [[ -n "$REFERENCE" ]]; then
  # The host may not reach the Hub while containers do: fall back to the lane image's curl.
  tree_url="${HF_ENDPOINT:-https://huggingface.co}/api/models/$REFERENCE/tree/main"
  if tree="$(curl -fsS --max-time 60 "$tree_url" 2>/dev/null ||
      docker run --rm --entrypoint curl "$(jq -r .image <<<"$SERVICE_JSON")" -fsS --max-time 60 "$tree_url")"; then
    # params.json and tekken.json are the config and tokenizer of Mistral's own format.
    for f in config.json generation_config.json tokenizer.json tokenizer_config.json special_tokens_map.json chat_template.jinja chat_template.json params.json tekken.json; do
      [[ -f "$SNAP/$f" ]] || continue
      ref_oid="$(jq -r --arg f "$f" '.[] | select(.path == $f) | (.lfs.oid // .oid)' <<<"$tree")"
      if [[ -z "$ref_oid" ]]; then
        note "$f: $REFERENCE has no such file"
        continue
      fi
      if [[ "${#ref_oid}" -eq 64 ]]; then
        ours="$(sha256sum < "$SNAP/$f" | cut -c1-64)"
      else
        ours="$(git hash-object --stdin < "$SNAP/$f")"
      fi
      if [[ "$ours" == "$ref_oid" ]]; then
        pass "$f is identical to $REFERENCE's"
      else
        note "$f differs from $REFERENCE's: read it ($SNAP/$f)"
      fi
    done
  else
    fail "could not read the file list of $REFERENCE"
  fi
fi

echo | tee -a "$REPORT"
echo "Report: $REPORT"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "FAILED: $FAILURES of $CHECKS weight checks" | tee -a "$REPORT" >&2
  exit 1
fi
echo "OK: $CHECKS weight checks passed" | tee -a "$REPORT"
