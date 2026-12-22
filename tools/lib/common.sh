#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.

COMMON_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TOOLS_DIR="$(cd -- "$COMMON_DIR/.." && pwd)"
REPO_DIR="$(cd -- "$TOOLS_DIR/.." && pwd)"
MODELS_FILE="${MODELS_FILE:-$REPO_DIR/models.json}"
# Host side of the /models mount every lane uses.
MODELS_DIR="${MODELS_DIR:-$REPO_DIR/models}"
ROOT_COMPOSE_FILE="${ROOT_COMPOSE_FILE:-$REPO_DIR/docker-compose.yml}"
DEFAULT_API_KEY="${DEFAULT_API_KEY:-63TestTOKEN0REPLACEME}"
WORKSPACE_TMP_DIR="${WORKSPACE_TMP_DIR:-$REPO_DIR/tmp}"

ensure_workspace_tmp_dir() {
  mkdir -p "$WORKSPACE_TMP_DIR"
}

make_workspace_tmp_dir() {
  local prefix="${1:-workspace-tmp}"

  ensure_workspace_tmp_dir
  mktemp -d "$WORKSPACE_TMP_DIR/${prefix}.XXXXXX"
}

require_cmd() {
  local missing=0
  local cmd

  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Missing required command: $cmd" >&2
      missing=1
    fi
  done

  return "$missing"
}

compose_cmd() {
  if docker compose version >/dev/null 2>&1; then
    docker compose "$@"
    return
  fi

  if command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
    return
  fi

  echo "Missing Docker Compose: install the docker compose plugin or docker-compose." >&2
  return 1
}

render_active_compose_json() {
  local output_path="$1"

  compose_cmd --profile models -f "$ROOT_COMPOSE_FILE" config --format json > "$output_path"
}

render_fragment_compose_json() {
  local output_path="$1"
  local fragment_path="$2"
  local fragment_dir
  local stub_path

  if [[ "$fragment_path" != /* ]]; then
    fragment_path="$REPO_DIR/$fragment_path"
  fi

  if [[ ! -f "$fragment_path" ]]; then
    echo "Missing compose fragment: $fragment_path" >&2
    return 1
  fi

  fragment_dir="$(cd -- "$(dirname -- "$fragment_path")" && pwd)"
  stub_path="$fragment_dir/.compose-validation-base.$$.$RANDOM.yml"

  cat > "$stub_path" <<'EOF'
networks:
  default: {}
  vllm_internal:
    internal: true
EOF

  compose_cmd --profile models -f "$stub_path" -f "$fragment_path" config --format json > "$output_path"
  rm -f "$stub_path"
}

resolve_service_json() {
  local compose_json_path="$1"
  local target="$2"

  node "$TOOLS_DIR/lib/resolve-compose-service.mjs" "$compose_json_path" "$MODELS_FILE" "$target"
}

redact_secret() {
  local key="$1"
  local value="$2"
  local upper_key="${key^^}"

  case "$upper_key" in
    *TOKEN*|*KEY*|*SECRET*|*PASSWORD*)
      if [[ -n "$value" ]]; then
        printf '<redacted:%s chars>' "${#value}"
      else
        printf '<redacted>'
      fi
      ;;
    *)
      printf '%s' "$value"
      ;;
  esac
}

wait_for_container_health() {
  local container_name="$1"
  local timeout_seconds="${2:-900}"
  local deadline
  local start_epoch
  local started_epoch
  local status
  local last_status=""
  local last_log_entry=""
  local last_progress_epoch
  local last_report_epoch=0
  local current_epoch
  local running_for
  local idle_for
  local report_interval_seconds="${RUN_MODEL_WAIT_REPORT_INTERVAL_SECONDS:-30}"
  local unhealthy_grace_seconds="${RUN_MODEL_UNHEALTHY_GRACE_SECONDS:-900}"
  local stall_seconds="${RUN_MODEL_STALL_SECONDS:-600}"

  start_epoch="$(date +%s)"
  deadline=$(( start_epoch + timeout_seconds ))
  started_epoch="$(container_started_epoch "$container_name")"
  last_progress_epoch="$start_epoch"

  while (( $(date +%s) < deadline )); do
    current_epoch="$(date +%s)"
    status="$(container_health_status "$container_name")"

    update_container_progress_marker "$container_name" last_log_entry last_progress_epoch "$current_epoch"

    if [[ "$status" != "$last_status" ]]; then
      echo "Waiting for $container_name: status=${status:-unknown}"
      last_status="$status"
      last_report_epoch=0
    fi

    case "$status" in
      healthy|running)
        return 0
        ;;
      exited|dead)
        echo "Container $container_name is $status" >&2
        print_recent_container_logs "$container_name" >&2
        return 1
        ;;
      unhealthy)
        running_for=$(( current_epoch - started_epoch ))
        idle_for=$(( current_epoch - last_progress_epoch ))

        if container_is_running "$container_name" \
          && (( running_for <= unhealthy_grace_seconds || idle_for <= stall_seconds )); then
          if (( current_epoch - last_report_epoch >= report_interval_seconds )); then
            print_container_wait_summary "$container_name" "$running_for" "$idle_for" "$last_log_entry"
            last_report_epoch="$current_epoch"
          fi
          sleep 2
          continue
        fi

        echo "Container $container_name stayed unhealthy without fresh container logs for ${idle_for}s" >&2
        print_recent_container_logs "$container_name" >&2
        return 1
        ;;
    esac

    sleep 2
  done

  echo "Timed out waiting for $container_name to become healthy" >&2
  print_recent_container_logs "$container_name" >&2
  return 1
}

container_health_status() {
  local container_name="$1"

  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_name" 2>/dev/null || true
}

container_started_epoch() {
  local container_name="$1"
  local started_at

  started_at="$(docker inspect --format '{{.State.StartedAt}}' "$container_name" 2>/dev/null || true)"
  if [[ -z "$started_at" || "$started_at" == "0001-01-01T00:00:00Z" ]]; then
    date +%s
    return 0
  fi

  date --date="$started_at" +%s 2>/dev/null || date +%s
}

container_last_log_entry() {
  local container_name="$1"

  docker logs --timestamps --tail 1 "$container_name" 2>&1 | tail -n 1 || true
}

truncate_text() {
  local text="$1"
  local max_length="${2:-180}"

  if (( ${#text} <= max_length )); then
    printf '%s' "$text"
    return 0
  fi

  printf '%s...' "${text:0:max_length-3}"
}

update_container_progress_marker() {
  local container_name="$1"
  local log_entry_var_name="$2"
  local progress_epoch_var_name="$3"
  local current_epoch="$4"
  local current_log_entry
  local previous_log_entry

  current_log_entry="$(container_last_log_entry "$container_name")"
  previous_log_entry="${!log_entry_var_name}"

  if [[ -n "$current_log_entry" && "$current_log_entry" != "$previous_log_entry" ]]; then
    printf -v "$log_entry_var_name" '%s' "$current_log_entry"
    printf -v "$progress_epoch_var_name" '%s' "$current_epoch"
  fi
}

print_container_wait_summary() {
  local container_name="$1"
  local running_for="$2"
  local idle_for="$3"
  local log_entry="$4"
  local log_text=""

  if [[ -n "$log_entry" ]]; then
    log_text="${log_entry#* }"
    log_text="$(truncate_text "$log_text")"
    echo "Waiting for $container_name: still starting after ${running_for}s, last log ${idle_for}s ago: $log_text"
    return 0
  fi

  echo "Waiting for $container_name: still starting after ${running_for}s, no container logs yet"
}

print_recent_container_logs() {
  local container_name="$1"

  echo "Recent container logs for $container_name:" >&2
  docker logs --tail 20 "$container_name" 2>&1 || true
}

container_is_running() {
  local container_name="$1"
  local running

  running="$(docker inspect --format '{{.State.Running}}' "$container_name" 2>/dev/null || true)"
  [[ "$running" == "true" ]]
}

infer_api_key_from_compose_json() {
  local compose_json_path="$1"

  jq -r '
    [.services[]?.environment?.VLLM_API_KEY // empty]
    | map(select(length > 0))
    | unique
    | if length == 0 then "" elif length == 1 then .[0] else "__MULTIPLE__" end
  ' "$compose_json_path"
}

command_flag_value() {
  local service_json="$1"
  local flag="$2"

  jq -r --arg flag "$flag" '
    (.command | index($flag)) as $index
    | if $index == null or ($index + 1) >= (.command | length)
      then ""
      else .command[$index + 1]
      end
  ' <<<"$service_json"
}

# The model reference a service actually serves: the positional argument after `serve`, or
# the value of --model / --model-path (SGLang). Returns "" when none is present.
service_model_ref() {
  local service_json="$1"

  jq -r '
    (.command | index("serve")) as $s
    | ((.command | index("--model")) // (.command | index("--model-path"))) as $m
    | if $s != null and ($s + 1) < (.command | length) and (.command[$s + 1] | startswith("-") | not)
      then .command[$s + 1]
      elif $m != null and ($m + 1) < (.command | length)
      then .command[$m + 1]
      else ""
      end
  ' <<<"$service_json"
}

# The pinned --revision of a service's model, or "" when it follows the default branch.
service_model_revision() {
  jq -r '(.command | index("--revision")) as $r | if $r != null then .command[$r + 1] else "" end' <<<"$1"
}

# The Hugging Face repo@revision pairs a lane needs in ./models: the served model, then any
# draft model named in --speculative-config. The revision is empty when the lane follows the
# default branch. Fails for a local path that is not a Hugging Face snapshot.
service_weight_targets() {
  local service_json="$1" ref rev rest draft

  ref="$(service_model_ref "$service_json")"
  rev="$(service_model_revision "$service_json")"
  [[ -n "$ref" && "$ref" != "null" ]] || return 1
  if [[ "$ref" == /models/models--*/snapshots/* ]]; then
    # A pinned snapshot served by path: models--ORG--NAME/snapshots/REV.
    rest="${ref#/models/models--}"
    rev="${rest#*/snapshots/}"
    rev="${rev%%/*}"
    ref="${rest%%/snapshots/*}"
    ref="${ref/--//}"
  elif [[ "$ref" == /* ]]; then
    return 1
  fi
  echo "$ref@$rev"
  draft="$(service_draft_target "$service_json")"
  if [[ -n "$draft" ]]; then echo "$draft"; fi
  local lora
  while IFS= read -r lora; do
    [[ -n "$lora" ]] || continue
    rest="${lora#/models/models--}"
    rev="${rest#*/snapshots/}"
    ref="${rest%%/snapshots/*}"
    echo "${ref/--//}@${rev%%/*}"
  done < <(service_lora_paths "$service_json")
}

# The draft model named in --speculative-config, as repo@revision, or "".
service_draft_target() {
  jq -r '(.command | index("--speculative-config")) as $i | if $i == null then "" else (.command[$i + 1] | fromjson | if .model then "\(.model)@\(.revision // "")" else "" end) end' <<<"$1"
}

# The LoRA adapters a lane serves (--lora-modules name=/models/models--ORG--NAME/snapshots/REV):
# their snapshot paths, one per line.
service_lora_paths() {
  jq -r '.command[] | tostring | select(test("^[A-Za-z0-9_.-]+=/models/models--[^/]+/snapshots/")) | sub("^[^=]+="; "")' <<<"$1"
}

# The folder a path-served lane serves below its snapshot root, or "" at the root. A GGUF
# repository holds one folder per variant, and such a lane downloads only its own.
service_weight_subdir() {
  local ref sub
  ref="$(service_model_ref "$1")"
  [[ "$ref" == /models/models--*/snapshots/*/* ]] || return 0
  sub="${ref#/models/models--*/snapshots/}"
  sub="${sub#*/}"
  echo "${sub%/}"
}

# Every other path under /models that the command names, such as a pack built beside the
# weights.
service_extra_model_paths() {
  jq -r --arg ref "$(service_model_ref "$1")" \
    '.command[] | tostring | select(startswith("/models/") and . != $ref)' <<<"$1"
}

# What a lane that serves one folder of a snapshot downloads, as hf include patterns: that
# folder, and every other path its command names in the same snapshot. Nothing for a lane that
# serves a whole repository.
service_weight_includes() {
  local ref sub root extra
  sub="$(service_weight_subdir "$1")"
  [[ -n "$sub" ]] || return 0
  ref="$(service_model_ref "$1")"
  root="${ref%/}"
  root="${root%"/$sub"}"
  echo "$sub/*"
  while IFS= read -r extra; do
    # A path inside the served folder is covered, or is built there (a pack) and not downloaded.
    if [[ "$extra" == "$root"/* && "$extra" != "${ref%/}"/* ]]; then echo "${extra#"$root"/}"; fi
  done < <(service_extra_model_paths "$1")
}

# A service can serve only when ./models holds the weight files of its snapshot (the pinned
# revision, or the served path) and of any draft model, plus every other /models path its
# command names.
model_weights_present() {
  local service_json="$1"
  local ref rev dir extra

  ref="$(service_model_ref "$service_json")"
  [[ -z "$ref" || "$ref" == "null" ]] && return 1

  if [[ "$ref" == /models/* ]]; then
    dir="$MODELS_DIR/${ref#/models/}"
    [[ -d "$dir" ]] && snapshot_complete "$dir" || return 1
  else
    rev="$(service_model_revision "$service_json")"
    repo_snapshot_present "$ref" "$rev" || return 1
  fi
  draft_weights_present "$service_json" || return 1
  while IFS= read -r extra; do
    [[ -z "$extra" || -e "$MODELS_DIR/${extra#/models/}" ]] || return 1
  done < <(service_extra_model_paths "$service_json")
  while IFS= read -r extra; do
    [[ -z "$extra" ]] || snapshot_complete "$MODELS_DIR/${extra#/models/}" || return 1
  done < <(service_lora_paths "$service_json")
}

repo_snapshot_present() {
  local ref="$1" rev="$2" dir
  for dir in "$MODELS_DIR/models--${ref//\//--}/snapshots/"${rev:-*}; do
    [[ -d "$dir" ]] && snapshot_complete "$dir" && return 0
  done
  return 1
}

# A draft model named in --speculative-config must be on disk too.
draft_weights_present() {
  local draft
  draft="$(service_draft_target "$1")"
  [[ -z "$draft" ]] && return 0
  repo_snapshot_present "${draft%@*}" "${draft##*@}"
}

# A folder of GGUF files: every file must resolve, and a split set
# (<name>-0000N-of-0000M.gguf) needs all M parts.
gguf_folder_complete() {
  local dir="$1" f base i total seen=0
  for f in "$dir"/*.gguf; do
    # False for an unmatched glob (no GGUF file) and for a dangling link.
    [[ -e "$f" ]] || return 1
    seen=1
    base="${f##*/}"
    if [[ "$base" =~ ^(.+)-([0-9]{5})-of-([0-9]{5})\.gguf$ ]]; then
      total=$((10#${BASH_REMATCH[3]}))
      for ((i = 1; i <= total; i++)); do
        [[ -e "$dir/$(printf '%s-%05d-of-%s.gguf' "${BASH_REMATCH[1]}" "$i" "${BASH_REMATCH[3]}")" ]] || return 1
      done
    fi
  done
  [[ "$seen" -eq 1 ]]
}

# repo@revision: true when that pinned snapshot is complete in ./models. An unpinned target
# (repo@) is never taken as complete: which snapshot it means is the Hub's answer.
pinned_snapshot_complete() {
  local repo="${1%@*}" revision="${1##*@}"
  [[ -n "$revision" && "$revision" != "$1" ]] || return 1
  local dir="$MODELS_DIR/models--${repo//\//--}/snapshots/$revision"
  [[ -d "$dir" ]] && snapshot_complete "$dir"
}

snapshot_complete() {
  local dir="$1" hit shards shard
  # A LoRA adapter (PEFT): its config and its weights.
  if [[ ! -e "$dir/config.json" && -e "$dir/adapter_config.json" ]]; then
    [[ -e "$dir/adapter_model.safetensors" ]]
    return
  fi
  # Mistral's own format, with no config.json: params.json, the tekken tokenizer and every
  # consolidated shard the index names.
  if [[ ! -e "$dir/config.json" && -e "$dir/consolidated.safetensors.index.json" ]]; then
    [[ -e "$dir/params.json" && -e "$dir/tekken.json" ]] || return 1
    shards="$(jq -r '.weight_map // {} | [.[]] | unique[]' "$dir/consolidated.safetensors.index.json" 2>/dev/null)" || return 1
    [[ -n "$shards" ]] || return 1
    while IFS= read -r shard; do
      [[ -e "$dir/$shard" ]] || return 1
    done <<<"$shards"
    return 0
  fi
  # GGUF repositories ship no config.json: one folder of GGUF files per variant.
  if [[ ! -e "$dir/config.json" ]]; then
    gguf_folder_complete "$dir"
    return
  fi
  # A sharded checkpoint needs every shard its index names: an interrupted download leaves some.
  if [[ -e "$dir/model.safetensors.index.json" ]]; then
    shards="$(jq -r '.weight_map // {} | [.[]] | unique[]' "$dir/model.safetensors.index.json" 2>/dev/null)" || return 1
    [[ -n "$shards" ]] || return 1
    while IFS= read -r shard; do
      [[ -e "$dir/$shard" ]] || return 1
    done <<<"$shards"
    return 0
  fi
  # A release with a SHA256SUMS file needs every weight file it lists (ds4 releases: GGUF parts
  # that are not numbered splits).
  if [[ -e "$dir/SHA256SUMS" ]]; then
    shards="$(awk '$2 ~ /\.(gguf|safetensors)$/ { sub(/^\*/, "", $2); print $2 }' "$dir/SHA256SUMS")"
    [[ -n "$shards" ]] || return 1
    while IFS= read -r shard; do
      [[ -e "$dir/$shard" ]] || return 1
    done <<<"$shards"
    return 0
  fi
  # `-print -quit`, not `| head -1`: under pipefail, find's SIGPIPE would read as "no weights".
  hit="$(find -L "$dir" -maxdepth 1 \( -name '*.safetensors' -o -name '*.gguf' -o -name '*.bin' \) -print -quit 2>/dev/null || true)"
  [[ -n "$hit" ]]
}

# Bytes a download of <repo> would still fetch. Reads the Hub's model info on stdin
# (GET /api/models/<repo>/revision/<rev>?blobs=true) and sums every listed file, or those
# matching an hf include pattern, that the snapshot in ./models does not hold. A dangling link
# counts as missing.
hub_bytes_to_fetch() {
  local repo="$1" listing sha snap size file pattern wanted total=0
  shift

  listing="$(jq -r 'if (.sha | type) == "string" and (.siblings | type) == "array"
    then .sha, (.siblings[] | "\(.size // 0)\t\(.rfilename)") else error("no file listing") end' 2>/dev/null)" || return 1
  sha="${listing%%$'\n'*}"
  [[ -n "$sha" ]] || return 1
  snap="$MODELS_DIR/models--${repo//\//--}/snapshots/$sha"
  while IFS=$'\t' read -r size file; do
    if [[ -z "$file" ]]; then continue; fi
    if [[ "$#" -gt 0 ]]; then
      wanted=0
      for pattern in "$@"; do
        # Unquoted on purpose: an fnmatch pattern, as hf reads --include.
        if [[ "$file" == $pattern ]]; then wanted=1; break; fi
      done
      if [[ "$wanted" -eq 0 ]]; then continue; fi
    fi
    if [[ ! -e "$snap/$file" ]]; then total=$((total + size)); fi
  done < <(tail -n +2 <<<"$listing")
  echo "$total"
}

# Bytes of a lane's weights in ./models: its snapshot, or the folder it serves, plus the draft
# model's. Links are followed, since snapshots link into blobs.
service_weights_disk_bytes() {
  local service_json="$1" sub target repo rev dir size total=0 first=1

  sub="$(service_weight_subdir "$service_json")"
  while IFS= read -r target; do
    if [[ -z "$target" ]]; then continue; fi
    repo="${target%@*}"
    rev="${target##*@}"
    dir="$MODELS_DIR/models--${repo//\//--}/snapshots${rev:+/$rev}"
    if [[ "$first" -eq 1 && -n "$sub" ]]; then dir="$dir/$sub"; fi
    first=0
    if [[ ! -d "$dir" ]]; then continue; fi
    size="$(find -L "$dir" -type f -printf '%s\n' 2>/dev/null | awk '{ s += $1 } END { printf "%.0f\n", s }' || true)"
    if [[ "$size" =~ ^[0-9]+$ ]]; then total=$((total + size)); fi
  done < <(service_weight_targets "$service_json" 2>/dev/null || true)
  echo "$total"
}

# True when fetching <need> bytes leaves at least <floor> GiB of <avail> bytes free. A floor
# of 0 turns the check off.
free_space_ok() {
  local need="$1" avail="$2" floor_gib="$3"
  if [[ "$floor_gib" -eq 0 ]]; then return 0; fi
  (( avail - need >= floor_gib * 1073741824 ))
}

# Bytes as GiB with one decimal.
format_gib() {
  printf '%d.%d\n' $(( $1 / 1073741824 )) $(( ($1 % 1073741824) * 10 / 1073741824 ))
}
