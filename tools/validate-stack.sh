#!/usr/bin/env bash
# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

require_cmd docker jq node

TMP_DIR="$(make_workspace_tmp_dir validate-stack)"
trap 'rm -rf "$TMP_DIR"' EXIT

ACTIVE_JSON="$TMP_DIR/active.json"
EXPECTED_DFLASH2_IMAGE="${VLLM_TRACK_IMAGE_DFLASH2:-vllm-node-dflash2}"
EXPECTED_FLASHNEXT_IMAGE="${VLLM_TRACK_IMAGE_B12X:-vllm-node-b12x}"
EXPECTED_NEXT_IMAGE="${VLLM_TRACK_IMAGE_NEXT:-vllm-node-next}"

render_active_compose_json "$ACTIVE_JSON"
echo "OK: rendered active compose config with models profile"

"$SCRIPT_DIR/check-models.sh" "$MODELS_FILE" "$ROOT_COMPOSE_FILE"


FAILURES=0
CHECKS=0

pass() {
  CHECKS=$((CHECKS + 1))
  echo "OK: $1"
}

fail() {
  CHECKS=$((CHECKS + 1))
  FAILURES=$((FAILURES + 1))
  echo "FAIL: $1" >&2
}

assert_equals() {
  local actual="$1"
  local expected="$2"
  local label="$3"

  if [[ "$actual" == "$expected" ]]; then
    pass "$label"
  else
    fail "$label (expected '$expected', got '$actual')"
  fi
}

assert_repo_file() {
  local path="$1"
  local label="$2"

  if [[ -f "$REPO_DIR/$path" ]]; then
    pass "$label"
  else
    fail "$label (missing $path)"
  fi
}

assert_repo_file_contains() {
  local path="$1"
  local pattern="$2"
  local label="$3"

  if [[ -f "$REPO_DIR/$path" ]] && grep -qE "$pattern" "$REPO_DIR/$path"; then
    pass "$label"
  else
    fail "$label (no match for /$pattern/ in $path)"
  fi
}

assert_json_value() {
  local service_json="$1"
  local jq_filter="$2"
  local expected="$3"
  local label="$4"
  local actual

  actual="$(jq -r "$jq_filter" <<<"$service_json")"
  assert_equals "$actual" "$expected" "$label"
}

assert_command_has_flag() {
  local service_json="$1"
  local flag="$2"
  local label="$3"

  if jq -e --arg flag "$flag" '.command | index($flag) != null' <<<"$service_json" >/dev/null; then
    pass "$label"
  else
    fail "$label (missing flag '$flag')"
  fi
}

assert_command_lacks_flag() {
  local service_json="$1"
  local flag="$2"
  local label="$3"

  if jq -e --arg flag "$flag" '.command | index($flag) == null' <<<"$service_json" >/dev/null; then
    pass "$label"
  else
    fail "$label (unexpected flag '$flag')"
  fi
}

assert_flag_value() {
  local service_json="$1"
  local flag="$2"
  local expected="$3"
  local label="$4"
  local actual

  actual="$(command_flag_value "$service_json" "$flag")"
  assert_equals "$actual" "$expected" "$label"
}

assert_env_value() {
  local service_json="$1"
  local key="$2"
  local expected="$3"
  local label="$4"
  local actual

  actual="$(jq -r --arg key "$key" '.environment[$key] // ""' <<<"$service_json")"
  assert_equals "$actual" "$expected" "$label"
}

assert_volume_mount() {
  local service_json="$1"
  local source="$2"
  local target="$3"
  local label="$4"

  if jq -e --arg source "$source" --arg target "$target" '.volumes[]? | select(.source == $source and .target == $target)' <<<"$service_json" >/dev/null; then
    pass "$label"
  else
    fail "$label (missing '$source -> $target')"
  fi
}

assert_shared_health_url_resolution() {
  local label="$1"

  if REPO_DIR="$REPO_DIR" node --input-type=module <<'NODE'
import { pathToFileURL } from "node:url";

const repoDir = process.env.REPO_DIR;
const { normalizeModelsConfig, resolveHealthUrl } = await import(pathToFileURL(`${repoDir}/shared/models-config.mjs`).href);

const config = normalizeModelsConfig(
  {
    "alt-port-model": {
      container: "vllm-alt-port",
      port: 8123,
      maxModelLen: 4096,
      toolSupport: "full",
      validatorProfile: "default",
      lifecycle: "normal"
    }
  },
  "<inline-health-url-test>"
);

const cases = [
  ["model id lookup", resolveHealthUrl(config, "alt-port-model", "vllm-alt-port"), "http://vllm-alt-port:8123/health"],
  ["container lookup", resolveHealthUrl(config, "vllm-alt-port", "vllm-alt-port"), "http://vllm-alt-port:8123/health"],
  ["fallback template", resolveHealthUrl(config, "missing-model", "vllm-missing", "http://{name}:8000/health"), "http://vllm-missing:8000/health"]
];

let failed = false;
for (const [name, actual, expected] of cases) {
  if (actual !== expected) {
    console.error(`FAIL ${name}: expected ${expected}, got ${actual}`);
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}
NODE
  then
    pass "$label"
  else
    fail "$label"
  fi
}

GPT_20B_JSON="$(resolve_service_json "$ACTIVE_JSON" "gpt-oss-20b")"
GPT_120B_JSON="$(resolve_service_json "$ACTIVE_JSON" "gpt-oss-120b")"
UTILITY_JSON="$(resolve_service_json "$ACTIVE_JSON" "lfm2.5-1.2b")"
QWEN38_27B_NVFP4_DFLASH2_JSON="$(resolve_service_json "$ACTIVE_JSON" "qwen3.8-27b-nvfp4-dflash2")"
HUIHUI_QWEN38_27B_JSON="$(resolve_service_json "$ACTIVE_JSON" "huihui-qwen3.8-27b-abliterated")"
HUIHUI_QWEN38_27B_NVFP4_JSON="$(resolve_service_json "$ACTIVE_JSON" "huihui-qwen3.8-27b-abliterated-nvfp4")"
QWEN38_FLASH_NEXT_JSON="$(resolve_service_json "$ACTIVE_JSON" "qwen3.8-flash-next-nvfp4")"
ORNITH_15_122B_JSON="$(resolve_service_json "$ACTIVE_JSON" "ornith-1.5-122b-nvfp4")"
GEMMA4_26B_JSON="$(resolve_service_json "$ACTIVE_JSON" "gemma4-26b-a4b")"
GEMMA4_31B_JSON="$(resolve_service_json "$ACTIVE_JSON" "gemma4-31b")"

assert_equals "$(jq -r '.image // ""' <<<"$GPT_20B_JSON")" "vllm-node-mxfp4" "gpt-oss-20b uses MXFP4 track image"
assert_json_value "$GPT_20B_JSON" '.build.dockerfile // ""' "./custom-docker-containers/vllm-node-mxfp4/Dockerfile" "gpt-oss-20b maps to the repo MXFP4 Dockerfile"
assert_flag_value "$GPT_20B_JSON" "--quantization" "mxfp4" "gpt-oss-20b keeps mxfp4 quantization"
assert_flag_value "$GPT_20B_JSON" "--mxfp4-backend" "CUTLASS" "gpt-oss-20b keeps CUTLASS backend"
assert_flag_value "$GPT_20B_JSON" "--attention-backend" "FLASHINFER" "gpt-oss-20b keeps FlashInfer attention"
assert_flag_value "$GPT_20B_JSON" "--tool-call-parser" "openai" "gpt-oss-20b keeps OpenAI tool parser"
assert_env_value "$GPT_20B_JSON" "TIKTOKEN_ENCODINGS_BASE" "/workspace/vllm/tiktoken_encodings" "gpt-oss-20b uses baked-in tokenizer files"

assert_equals "$(jq -r '.image // ""' <<<"$GPT_120B_JSON")" "vllm-node-mxfp4" "gpt-oss-120b uses MXFP4 track image"
assert_json_value "$GPT_120B_JSON" '.build.dockerfile // ""' "./custom-docker-containers/vllm-node-mxfp4/Dockerfile" "gpt-oss-120b maps to the repo MXFP4 Dockerfile"
assert_flag_value "$GPT_120B_JSON" "--reasoning-parser" "openai_gptoss" "gpt-oss-120b keeps reasoning parser"
assert_flag_value "$GPT_120B_JSON" "--gpu-memory-utilization" "0.80" "gpt-oss-120b keeps validated memory envelope"
assert_env_value "$GPT_120B_JSON" "TIKTOKEN_ENCODINGS_BASE" "/workspace/vllm/tiktoken_encodings" "gpt-oss-120b uses baked-in tokenizer files"

assert_shared_health_url_resolution "shared health-url resolution handles model ids, container names, and fallback templates"

assert_equals "$(jq -r '.image // ""' <<<"$UTILITY_JSON")" "$EXPECTED_DFLASH2_IMAGE" "lfm2.5-1.2b runs on the current upstream vLLM build"
assert_json_value "$UTILITY_JSON" '.command[3] // ""' "LiquidAI/LFM2.5-1.2B-Instruct" "lfm2.5-1.2b points at the official Liquid AI instruct checkpoint"
assert_flag_value "$UTILITY_JSON" "--served-model-name" "lfm2.5-1.2b" "lfm2.5-1.2b keeps the local served model id"
assert_flag_value "$UTILITY_JSON" "--gpu-memory-utilization" "0.06" "lfm2.5-1.2b keeps the low-footprint utility memory fraction"
assert_flag_value "$UTILITY_JSON" "--max-model-len" "32768" "lfm2.5-1.2b keeps the conservative utility context limit"
assert_flag_value "$UTILITY_JSON" "--tensor-parallel-size" "1" "lfm2.5-1.2b keeps single-GPU tensor parallelism"
assert_command_has_flag "$UTILITY_JSON" "--enforce-eager" "lfm2.5-1.2b stays eager so the utility footprint stays small"
assert_env_value "$UTILITY_JSON" "HF_HUB_CACHE" "/models" "lfm2.5-1.2b reuses the shared Hugging Face cache"

assert_equals "$(jq -r '.image // ""' <<<"$QWEN38_27B_NVFP4_DFLASH2_JSON")" "$EXPECTED_NEXT_IMAGE" "qwen3.8-27b-nvfp4-dflash2 runs vllm-node-next, which serves its harness adapters beside DFlash2"
assert_json_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" '.command[3] // ""' "RadixArk/Qwen3.8-27B-NVFP4" "qwen3.8-27b-nvfp4-dflash2 points at the upstream NVFP4 checkpoint"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--served-model-name" "qwen3.8-27b-nvfp4-dflash2" "qwen3.8-27b-nvfp4-dflash2 keeps the local served model id"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--max-model-len" "262144" "qwen3.8-27b-nvfp4-dflash2 keeps the upstream max model length"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--gpu-memory-utilization" "0.70" "qwen3.8-27b-nvfp4-dflash2 keeps the 0.70 share: at 0.80 next to the utility lane the host fell to ~2 GiB available, at 0.72 to ~7 GiB (KV still holds 4.5 full windows)"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--mm-processor-cache-gb" "1" "qwen3.8-27b-nvfp4-dflash2 caps the image-processor cache, which otherwise grows to 4 GiB in each of two processes"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--tensor-parallel-size" "1" "qwen3.8-27b-nvfp4-dflash2 runs single-GPU on this solo host"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--kv-cache-dtype" "fp8" "qwen3.8-27b-nvfp4-dflash2 keeps the upstream fp8 KV cache"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--tool-call-parser" "qwen3_xml" "qwen3.8-27b-nvfp4-dflash2 keeps the upstream XML tool parser"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--reasoning-parser" "qwen3" "qwen3.8-27b-nvfp4-dflash2 keeps the Qwen reasoning parser"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--load-format" "instanttensor" "qwen3.8-27b-nvfp4-dflash2 keeps the upstream InstantTensor loader"
assert_flag_value "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--speculative-config" '{"method":"dflash","model":"z-lab/Qwen3.8-27B-DFlash2","revision":"50307d4c4cde6860d4eee73e2547cd786fe8e8a4","num_speculative_tokens":8,"draft_tensor_parallel_size":1,"num_speculative_tokens_per_batch_size":[[1,2,8],[3,4,6],[5,8,4]]}' "qwen3.8-27b-nvfp4-dflash2 runs the pinned DFlash2 draft with depth falling by batch size (8/6/4)"
assert_command_has_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--enable-auto-tool-choice" "qwen3.8-27b-nvfp4-dflash2 enables auto tool choice"
assert_command_has_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--enable-prefix-caching" "qwen3.8-27b-nvfp4-dflash2 keeps prefix caching"
assert_command_has_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--async-scheduling" "qwen3.8-27b-nvfp4-dflash2 keeps async scheduling"
assert_command_has_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--disable-uvicorn-access-log" "qwen3.8-27b-nvfp4-dflash2 suppresses uvicorn access logs"
assert_command_has_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--disable-log-stats" "qwen3.8-27b-nvfp4-dflash2 suppresses periodic stats logs"
assert_command_lacks_flag "$QWEN38_27B_NVFP4_DFLASH2_JSON" "--disable-log-requests" "qwen3.8-27b-nvfp4-dflash2 avoids the stale request log flag"

assert_equals "$(jq -r '.image // ""' <<<"$ORNITH_15_122B_JSON")" "$EXPECTED_DFLASH2_IMAGE" "ornith-1.5-122b-nvfp4 uses the DFlash2 track image, which loads the modelopt mixed FP8/NVFP4 layout"
assert_flag_value "$ORNITH_15_122B_JSON" "--model" "ornith-ai/Ornith-1.5-122B-NVFP4" "ornith-1.5-122b-nvfp4 serves the upstream NVFP4 checkpoint"
assert_flag_value "$ORNITH_15_122B_JSON" "--revision" "f049036f794622db10bb69855bf9819207334626" "ornith-1.5-122b-nvfp4 pins the validated snapshot"
assert_flag_value "$ORNITH_15_122B_JSON" "--tokenizer-revision" "f049036f794622db10bb69855bf9819207334626" "ornith-1.5-122b-nvfp4 pins the tokenizer to the same snapshot"
assert_flag_value "$ORNITH_15_122B_JSON" "--served-model-name" "ornith-1.5-122b-nvfp4" "ornith-1.5-122b-nvfp4 keeps the local served model id"
assert_flag_value "$ORNITH_15_122B_JSON" "--max-model-len" "262144" "ornith-1.5-122b-nvfp4 serves the native context"
assert_flag_value "$ORNITH_15_122B_JSON" "--gpu-memory-utilization" "0.75" "ornith-1.5-122b-nvfp4 keeps the 0.75 share (~10 GiB host memory available under load; below ~0.71 a 262K window does not fit)"
assert_equals "$(jq -r '."ornith-1.5-122b-nvfp4".lifecycle' "$MODELS_FILE")" "exclusive" "ornith-1.5-122b-nvfp4 is exclusive: the utility helper does not fit next to it"
assert_flag_value "$ORNITH_15_122B_JSON" "--kv-cache-dtype" "fp8" "ornith-1.5-122b-nvfp4 runs fp8 KV"
assert_flag_value "$ORNITH_15_122B_JSON" "--mm-processor-cache-gb" "1" "ornith-1.5-122b-nvfp4 caps the image-processor cache, which otherwise grows to 4 GiB in each of two processes"
assert_flag_value "$ORNITH_15_122B_JSON" "--speculative-config" '{"method":"mtp","num_speculative_tokens":2}' "ornith-1.5-122b-nvfp4 drafts with the checkpoint's own MTP layer at depth 2 (41.1 vs 36.8 tok/s at depth 3)"
assert_flag_value "$ORNITH_15_122B_JSON" "--tool-call-parser" "qwen3_xml" "ornith-1.5-122b-nvfp4 keeps the Qwen XML tool parser its template emits"
assert_flag_value "$ORNITH_15_122B_JSON" "--reasoning-parser" "qwen3" "ornith-1.5-122b-nvfp4 keeps the Qwen reasoning parser"
assert_flag_value "$ORNITH_15_122B_JSON" "--distributed-executor-backend" "mp" "ornith-1.5-122b-nvfp4 uses the mp executor"
for _flag in --enable-auto-tool-choice --enable-prefix-caching --disable-uvicorn-access-log --disable-log-stats; do
    assert_command_has_flag "$ORNITH_15_122B_JSON" "$_flag" "ornith-1.5-122b-nvfp4 keeps $_flag"
done
assert_command_lacks_flag "$ORNITH_15_122B_JSON" "--trust-remote-code" "ornith-1.5-122b-nvfp4 runs vLLM's own qwen3_5_moe code, not checkpoint code"

assert_equals "$(jq -r '.image // ""' <<<"$QWEN38_FLASH_NEXT_JSON")" "$EXPECTED_FLASHNEXT_IMAGE" "qwen3.8-flash-next-nvfp4 runs the B12X image built by the vendored helper delta"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.build // "none" | tostring' "none" "qwen3.8-flash-next-nvfp4 has no compose build; the image comes from custom-docker-containers/vllm-node-b12x"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.command[2] // ""' "/models/models--local-inference-lab--Qwen3.8-Flash-Next-NVFP4/snapshots/6c01ac378d22f6652c9f392c87700496eca8e5dc" "qwen3.8-flash-next-nvfp4 serves the pinned B12X snapshot by path"
assert_env_value "$QWEN38_FLASH_NEXT_JSON" "HF_HUB_OFFLINE" "1" "qwen3.8-flash-next-nvfp4 never resolves against the hub"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--served-model-name" "qwen3.8-flash-next-nvfp4" "qwen3.8-flash-next-nvfp4 keeps the local served model id"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--max-model-len" "262144" "qwen3.8-flash-next-nvfp4 serves the native context"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--max-num-seqs" "8" "qwen3.8-flash-next-nvfp4 runs up to 8 sequences so a third request does not queue"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--gpu-memory-utilization" "0.80" "qwen3.8-flash-next-nvfp4 keeps the 0.80 memory envelope"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--kv-cache-dtype" "fp8" "qwen3.8-flash-next-nvfp4 runs the recipe's fp8 KV (121/121 bench quality under load)"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--quantization" "modelopt_mixed" "qwen3.8-flash-next-nvfp4 loads the mixed NVFP4/MXFP8 layout"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--load-format" "b12x" "qwen3.8-flash-next-nvfp4 uses the b12x loader"
for _flag in --gdn-decode-kernel --linear-backend --moe-backend; do
    assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "$_flag" "b12x" "qwen3.8-flash-next-nvfp4 uses the b12x kernels for $_flag"
done
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--speculative-config" '{"method":"mtp","num_speculative_tokens":4}' "qwen3.8-flash-next-nvfp4 runs the recipe's MTP depth 4"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--tool-call-parser" "qwen3_xml" "qwen3.8-flash-next-nvfp4 keeps the Qwen XML tool parser"
assert_flag_value "$QWEN38_FLASH_NEXT_JSON" "--reasoning-parser" "qwen3" "qwen3.8-flash-next-nvfp4 keeps the Qwen reasoning parser"
assert_command_has_flag "$QWEN38_FLASH_NEXT_JSON" "--enable-chunked-prefill" "qwen3.8-flash-next-nvfp4 keeps chunked prefill"
assert_command_has_flag "$QWEN38_FLASH_NEXT_JSON" "--disable-log-stats" "qwen3.8-flash-next-nvfp4 suppresses per-interval stats logging"
assert_env_value "$QWEN38_FLASH_NEXT_JSON" "VLLM_PLE_TABLE_MEMORY" "disk" "qwen3.8-flash-next-nvfp4 serves the PLE table from disk so the checkpoint fits"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.security_opt | join(",")' "no-new-privileges:true,seccomp=./custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json" "qwen3.8-flash-next-nvfp4 blocks privilege gain and adds only io_uring to the default seccomp profile"
assert_equals "$(jq -r '.defaultAction + " " + ([.syscalls[] | select(.action == "SCMP_ACT_ALLOW") | select(.names | any(startswith("io_uring"))) | (.names | join("+")) + (if .args then ":" + (.args | map(.value | tostring) | join(",")) else "" end)] | sort | join(" "))' "$REPO_DIR/custom-docker-containers/vllm-node-b12x/seccomp-io-uring.json")" "SCMP_ACT_ERRNO io_uring_register:0 io_uring_register:1 io_uring_register:2 io_uring_register:3 io_uring_setup+io_uring_enter" "the B12X seccomp profile denies by default and allows io_uring_register only for buffers and files"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.cap_drop | join(",")' "ALL" "qwen3.8-flash-next-nvfp4 drops every Linux capability"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.cap_add | length | tostring' "0" "qwen3.8-flash-next-nvfp4 adds no capability back"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.networks | join(",")' "vllm_internal" "qwen3.8-flash-next-nvfp4 has no egress (internal network only)"
# Upstream's launcher passes --privileged and --ipc=host. No lane in this repo does that.
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.privileged // false | tostring' "false" "qwen3.8-flash-next-nvfp4 is not privileged"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.ipc // ""' "" "qwen3.8-flash-next-nvfp4 keeps its own IPC namespace rather than sharing the host's"
assert_json_value "$QWEN38_FLASH_NEXT_JSON" '.shm_size // ""' "17179869184" "qwen3.8-flash-next-nvfp4 inherits the standard 16g shared-memory size"

# Tracks built by upstream helpers keep their patches and pinned commits in the repo.
for _f in README.md build-metadata.yaml b12x-build.patch seccomp-io-uring.json Dockerfile safetensors_private_copy.py; do
    assert_repo_file "custom-docker-containers/vllm-node-b12x/$_f" "B12X build input $_f is vendored"
done
assert_repo_file_contains "custom-docker-containers/vllm-node-b12x/Dockerfile" "RUN --network=none python3 -I /opt/vllm-node-b12x/safetensors_private_copy.py" "vllm-node-b12x applies and checks its loader patch at build time, offline"
EXPECTED_DFLASH2_IMAGE_HUIHUI="${VLLM_TRACK_IMAGE_DFLASH2:-vllm-node-dflash2}"
assert_equals "$(jq -r '.image // ""' <<<"$HUIHUI_QWEN38_27B_JSON")" "$EXPECTED_DFLASH2_IMAGE_HUIHUI" "huihui-qwen3.8-27b-abliterated rides the DFlash2 track, which registers its qwen3_5 architecture"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--model" "huihui-ai/Huihui-Qwen3.8-27B-abliterated" "huihui-qwen3.8-27b-abliterated serves the upstream abliterated checkpoint"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--served-model-name" "huihui-qwen3.8-27b-abliterated" "huihui-qwen3.8-27b-abliterated keeps the local served model id"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--max-model-len" "262144" "huihui-qwen3.8-27b-abliterated serves the native context"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--kv-cache-dtype" "fp8" "huihui-qwen3.8-27b-abliterated uses fp8 KV, which is what makes a 51 GiB BF16 checkpoint fit at full context"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--gpu-memory-utilization" "0.70" "huihui-qwen3.8-27b-abliterated keeps the 27B lanes' 0.70 share"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--tool-call-parser" "qwen3_xml" "huihui-qwen3.8-27b-abliterated keeps the Qwen XML tool parser used by the Qwen3.8 family"
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--reasoning-parser" "qwen3" "huihui-qwen3.8-27b-abliterated keeps the Qwen reasoning parser"
# The stock DFlash2 draft keeps its acceptance on the abliterated weights.
assert_flag_value "$HUIHUI_QWEN38_27B_JSON" "--speculative-config" '{"method":"dflash","model":"z-lab/Qwen3.8-27B-DFlash2","revision":"50307d4c4cde6860d4eee73e2547cd786fe8e8a4","num_speculative_tokens":8,"draft_tensor_parallel_size":1,"num_speculative_tokens_per_batch_size":[[1,2,8],[3,4,6],[5,8,4]]}' "huihui-qwen3.8-27b-abliterated runs the stock DFlash2 draft (measured: acceptance held on the abliterated weights)"

# The NVFP4 and BF16 lanes differ only in the checkpoint, so they stay comparable.
assert_equals "$(jq -r '.image // ""' <<<"$HUIHUI_QWEN38_27B_NVFP4_JSON")" "$EXPECTED_NEXT_IMAGE" "huihui-qwen3.8-27b-abliterated-nvfp4 runs vllm-node-next, as the default Qwen3.8 lane"
assert_flag_value "$HUIHUI_QWEN38_27B_NVFP4_JSON" "--model" "sakamakismile/Huihui-Qwen3.8-27B-abliterated-NVFP4" "huihui-qwen3.8-27b-abliterated-nvfp4 serves the third-party NVFP4 requant under test"
assert_flag_value "$HUIHUI_QWEN38_27B_NVFP4_JSON" "--served-model-name" "huihui-qwen3.8-27b-abliterated-nvfp4" "huihui-qwen3.8-27b-abliterated-nvfp4 uses a distinct served-model-name"
for _flag in --max-model-len --kv-cache-dtype --gpu-memory-utilization --max-num-seqs --tool-call-parser --reasoning-parser --speculative-config; do
    _bf16="$(command_flag_value "$HUIHUI_QWEN38_27B_JSON" "$_flag")"
    _nvfp4="$(command_flag_value "$HUIHUI_QWEN38_27B_NVFP4_JSON" "$_flag")"
    assert_equals "$_nvfp4" "$_bf16" "huihui-qwen3.8-27b-abliterated-nvfp4 matches the BF16 lane on $_flag, so the A/B isolates quantization"
done

# A twin is its parent at a share small enough to run beside another twin. Same image,
# weights, draft and parsers, so what the twin answers is what the parent would.
for _twin in $(jq -r 'keys[] | select(endswith("-twin"))' "$MODELS_FILE"); do
    _parent="${_twin%-twin}"
    _twin_json="$(resolve_service_json "$ACTIVE_JSON" "$_twin")"
    _parent_json="$(resolve_service_json "$ACTIVE_JSON" "$_parent")"
    assert_equals "$(jq -r '.image // ""' <<<"$_twin_json")" "$(jq -r '.image // ""' <<<"$_parent_json")" "$_twin runs the image of $_parent"
    for _flag in --model --revision --tokenizer-revision --kv-cache-dtype --tool-call-parser --reasoning-parser --speculative-config; do
        assert_equals "$(command_flag_value "$_twin_json" "$_flag")" "$(command_flag_value "$_parent_json" "$_flag")" "$_twin matches $_parent on $_flag"
    done
    assert_equals "$(jq -r --arg m "$_twin" '.[$m] | "\(.coRunShare != null) \(.lifecycle)"' "$MODELS_FILE")" "true normal" "$_twin declares the share it books, so the waker can run it beside another twin"
done

assert_repo_file "custom-docker-containers/vllm-node-dflash2/vendor-tiktoken.patch" "DFlash2 local delta is vendored rather than living only in a tmp/ clone"
assert_repo_file "custom-docker-containers/vllm-node-dflash2/fetch-tiktoken.sh" "DFlash2 tiktoken fetch helper is vendored"
assert_repo_file "custom-docker-containers/vllm-node-dflash2/build-metadata.yaml" "DFlash2 records the upstream commit its patch applies to"

# vllm-node-next: vLLM main plus the Apertus 1.5 PR, for Inkling 2 and Apertus 1.5.
NEXT_RECIPE="custom-docker-containers/vllm-node-next"
for _f in README.md build-metadata.yaml apertus-1.5-pr50496.patch apertus-config-dict.patch next-build.patch; do
    assert_repo_file "$NEXT_RECIPE/$_f" "vllm-node-next build input $_f is vendored"
done
assert_equals "$(sha256sum < "$REPO_DIR/$NEXT_RECIPE/apertus-1.5-pr50496.patch" | cut -c1-64)" "$(sed -n 's/^apertus_patch_sha256: *\([0-9a-f]*\).*/\1/p' "$REPO_DIR/$NEXT_RECIPE/build-metadata.yaml")" "the vendored Apertus patch is the one build-metadata.yaml records"
for _key in upstream_commit vllm_base_commit apertus_pr_head apertus_pr_merge_base; do
    assert_equals "$(sed -n "s/^$_key: *\([0-9a-f]*\).*/\1/p" "$REPO_DIR/$NEXT_RECIPE/build-metadata.yaml" | grep -cE '^[0-9a-f]{40}$')" "1" "vllm-node-next pins $_key to a full commit"
done

for _id in inkling-2-mini inkling-2-mini-abliterated; do
    _json="$(resolve_service_json "$ACTIVE_JSON" "$_id")"
    assert_equals "$(jq -r '.image // ""' <<<"$_json")" "$EXPECTED_NEXT_IMAGE" "$_id runs vllm-node-next, the only image with Inkling 2"
    assert_flag_value "$_json" "--load-format" "instanttensor" "$_id loads with InstantTensor (cold start 59 s instead of 157 s)"
    assert_flag_value "$_json" "--reasoning-parser" "inkling" "$_id uses the Inkling reasoning parser"
    assert_flag_value "$_json" "--tool-call-parser" "inkling" "$_id uses the Inkling tool parser"
    assert_command_lacks_flag "$_json" "--trust-remote-code" "$_id runs no code from the model repository"
    assert_command_lacks_flag "$_json" "--quantization" "$_id takes its NVFP4 layout from the checkpoint"
    assert_flag_value "$_json" "--distributed-executor-backend" "mp" "$_id runs the multiprocess executor (no Ray on the internal network)"
done
INKLING_JSON="$(resolve_service_json "$ACTIVE_JSON" "inkling-2-mini")"
INKLING_ABL_JSON="$(resolve_service_json "$ACTIVE_JSON" "inkling-2-mini-abliterated")"
assert_flag_value "$INKLING_JSON" "--model" "thinkingmachines/Inkling-2-Mini" "inkling-2-mini serves the official checkpoint"
assert_flag_value "$INKLING_ABL_JSON" "--model" "heswithme/Inkling-2-Mini-Orca-Abliterated-NVFP4" "inkling-2-mini-abliterated serves the reviewed third-party abliteration"
assert_flag_value "$INKLING_ABL_JSON" "--revision" "47d07289c9902f99f28e97321437afa7612a85e6" "inkling-2-mini-abliterated pins the reviewed snapshot"
for _flag in --max-model-len --gpu-memory-utilization --max-num-seqs --max-num-batched-tokens --reasoning-parser --tool-call-parser; do
    assert_equals "$(command_flag_value "$INKLING_ABL_JSON" "$_flag")" "$(command_flag_value "$INKLING_JSON" "$_flag")" "inkling-2-mini-abliterated matches inkling-2-mini on $_flag, so the pair compares the abliteration alone"
done

APERTUS_JSON="$(resolve_service_json "$ACTIVE_JSON" "apertus-v1.5-70b")"
assert_equals "$(jq -r '.image // ""' <<<"$APERTUS_JSON")" "$EXPECTED_NEXT_IMAGE" "apertus-v1.5-70b runs vllm-node-next, which carries the Apertus 1.5 patch"
assert_flag_value "$APERTUS_JSON" "--model" "onprem-ai/Apertus-v1.5-70B-NVFP4" "apertus-v1.5-70b serves the NVFP4 requant under test"
assert_flag_value "$APERTUS_JSON" "--revision" "0c20716d42b432ee098d64023c92bd308c8a019e" "apertus-v1.5-70b pins the reviewed snapshot"
assert_flag_value "$APERTUS_JSON" "--reasoning-parser" "apertus" "apertus-v1.5-70b uses the Apertus reasoning parser from the patch"
assert_flag_value "$APERTUS_JSON" "--tool-call-parser" "apertus" "apertus-v1.5-70b uses the Apertus tool parser"
assert_flag_value "$APERTUS_JSON" "--chat-template-content-format" "string" "apertus-v1.5-70b sends message content as strings, as its template expects"
assert_command_lacks_flag "$APERTUS_JSON" "--trust-remote-code" "apertus-v1.5-70b runs no code from the model repository"
assert_command_has_flag "$APERTUS_JSON" "--language-model-only" "apertus-v1.5-70b loads the language model only: the requant's encoder weights predate the official renames"
assert_equals "$(jq -r '.["apertus-v1.5-70b"] | "\(.lifecycle) \(.thinkingDefault)"' "$MODELS_FILE")" "exclusive off" "apertus-v1.5-70b runs alone and thinks only when asked: tools do not work in thinking mode"

# Qwen4: vLLM's day-0 image with the processor-tokenizer patch; no checkpoint code; the Spark
# shape from tonyd2wild's study (one MTP draft, FP8 KV, n-gram table read from disk).
EXPECTED_QWEN4_IMAGE="${VLLM_TRACK_IMAGE_QWEN4:-vllm-node-qwen4}"
QWEN4_RECIPE="custom-docker-containers/vllm-node-qwen4"
assert_repo_file "$QWEN4_RECIPE/processor_tokenizer.py" "vllm-node-qwen4 vendors its processor-tokenizer patch"
assert_repo_file_contains "$QWEN4_RECIPE/Dockerfile" "RUN --network=none python3 -I /opt/vllm-node-qwen4/processor_tokenizer.py" "vllm-node-qwen4 applies and checks the patch at build time, offline"
for _id in qwen4-35b-a3b-nvfp4 qwen4-35b-a3b-nvfp4-twin qwen4-35b-a3b-uncensored-nvfp4; do
    _json="$(resolve_service_json "$ACTIVE_JSON" "$_id")"
    _model="$(jq -r '.command[2] // ""' <<<"$_json")"
    assert_equals "$(jq -r '.image // ""' <<<"$_json")" "$EXPECTED_QWEN4_IMAGE" "$_id runs vllm-node-qwen4"
    assert_equals "$(grep -cE '^/models/models--[^/]+/snapshots/[0-9a-f]{40}$' <<<"$_model")" "1" "$_id serves a pinned snapshot"
    assert_flag_value "$_json" "--tokenizer" "$_model/tokenizer-compat" "$_id reads the Jinja tokenizer its snapshot ships"
    assert_flag_value "$_json" "--tokenizer-mode" "hf" "$_id renders with that template, not the reference encoder"
    assert_command_lacks_flag "$_json" "--trust-remote-code" "$_id runs none of the Python files in its model repository"
    assert_flag_value "$_json" "--kv-cache-dtype" "fp8" "$_id keeps FP8 KV (NVFP4 KV lacks sm_121 kernels in the image)"
    assert_equals "$(command_flag_value "$_json" "--engram-config" | jq -r '.disk_offload')" "true" "$_id reads the n-gram table from disk"
    assert_equals "$(command_flag_value "$_json" "--speculative-config" | jq -r '"\(.method) \(.num_speculative_tokens)"')" "mtp 1" "$_id drafts one MTP token"
    assert_flag_value "$_json" "--max-num-batched-tokens" "8192" "$_id prefills in chunks of 8192 (MTP would cap the scheduler at 2048)"
    assert_flag_value "$_json" "--load-format" "instanttensor" "$_id loads with InstantTensor"
    assert_equals "$(jq -r --arg id "$_id" '.[$id].reasoningEffort' "$MODELS_FILE")" "graded-qwen4" "$_id maps efforts onto Qwen4's levels"
done

# Mistral 5 Nano: Mistral's vLLM fork at a pinned commit with tonyd2wild's GB10 patches, on
# pinned images; Mistral's own checkpoint format, no checkpoint code; the R580 kernel switches.
EXPECTED_MISTRAL5_IMAGE="${VLLM_TRACK_IMAGE_MISTRAL5:-vllm-node-mistral5}"
MISTRAL5_RECIPE="custom-docker-containers/vllm-node-mistral5"
for _file in Dockerfile requirements.lock gates.py build-metadata.yaml README.md patches/all_patches.diff; do
    assert_repo_file "$MISTRAL5_RECIPE/$_file" "the Mistral 5 recipe keeps $_file in the repo"
done
assert_equals "$(sed -n 's/^ARG FORK_SHA=//p' "$REPO_DIR/$MISTRAL5_RECIPE/Dockerfile")" "$(sed -n 's/^upstream_commit: //p' "$REPO_DIR/$MISTRAL5_RECIPE/build-metadata.yaml")" "the Mistral 5 Dockerfile and its metadata name the same fork commit"
assert_equals "$(grep -cE '^ARG FORK_SHA=[0-9a-f]{40}$' "$REPO_DIR/$MISTRAL5_RECIPE/Dockerfile")" "1" "the Mistral 5 Dockerfile pins the fork by full commit"
assert_equals "$(sha256sum "$REPO_DIR/$MISTRAL5_RECIPE/patches/all_patches.diff" | cut -c1-64)" "$(sed -n 's/^ *patch_sha256: //p' "$REPO_DIR/$MISTRAL5_RECIPE/build-metadata.yaml")" "the vendored GB10 patch is the one its metadata names"
assert_equals "$(grep -c -- '^RUN --network=none' "$REPO_DIR/$MISTRAL5_RECIPE/Dockerfile")" "4" "the Mistral 5 Dockerfile zips the kernels, patches and installs, fixes the loader and runs its gates with no network"
assert_repo_file_contains "$MISTRAL5_RECIPE/Dockerfile" 'require-hashes --only-binary :all: --no-deps' "the Mistral 5 image installs Python packages from hashed wheels only"
assert_repo_file_contains "$MISTRAL5_RECIPE/Dockerfile" "RUN --network=none python3 -P -s /opt/vllm-node-mistral5/safetensors_private_copy.py" "vllm-node-mistral5 carries the GB10 loader fix"
assert_equals "$(grep -E '^[A-Za-z0-9_.-]+==' "$REPO_DIR/$MISTRAL5_RECIPE/requirements.lock" | grep -vc '\\$')" "0" "every package in the Mistral 5 lock carries hashes"
MISTRAL5_BASE_JSON="$(resolve_service_json "$ACTIVE_JSON" "mistral-5-nano-95b-a7b")"
for _id in mistral-5-nano-95b-a7b mistral-5-nano-95b-a7b-abliterated; do
    _json="$(resolve_service_json "$ACTIVE_JSON" "$_id")"
    _model="$(jq -r '.command[2] // ""' <<<"$_json")"
    assert_equals "$(jq -r '.image // ""' <<<"$_json")" "$EXPECTED_MISTRAL5_IMAGE" "$_id runs vllm-node-mistral5"
    assert_equals "$(grep -cE '^/models/models--[^/]+/snapshots/[0-9a-f]{40}$' <<<"$_model")" "1" "$_id serves a pinned snapshot"
    for _flag in --tokenizer-mode --config-format --load-format --tool-call-parser --reasoning-parser; do
        assert_flag_value "$_json" "$_flag" "mistral" "$_id reads Mistral's own format ($_flag mistral)"
    done
    assert_command_lacks_flag "$_json" "--trust-remote-code" "$_id runs no code from its model repository"
    assert_flag_value "$_json" "--mm-encoder-attn-backend" "TORCH_SDPA" "$_id runs the vision encoder on SDPA (the R580 driver cannot JIT its FlashAttention)"
    assert_equals "$(command_flag_value "$_json" "--speculative-config" | jq -r '.method')" "mtp" "$_id drafts with the checkpoint's MTP head"
    assert_json_value "$_json" '.environment.VLLM_PLUGINS // "unset"' "" "$_id loads none of the image's plugins"
    assert_equals "$(jq -r '.environment.VLLM_DISABLED_KERNELS // ""' <<<"$_json" | tr ',' '\n' | grep -cE '^Marlin(Linear|Mxfp8Linear|NvFp4Linear)Kernel$')" "3" "$_id keeps off the Marlin kernels the R580 driver cannot JIT"
    assert_equals "$(jq -r --arg id "$_id" '.[$id] | "\(.reasoningEffort) \(.thinkingDefault) \(.lifecycle)"' "$MODELS_FILE")" "graded-mistral5 always exclusive" "$_id maps efforts onto Mistral 5's levels, always thinks and runs alone"
    # The abliterated lane differs from the base in its weights and its name only.
    assert_equals "$(jq -c --arg m "$_model" --arg id "$_id" '[.command[] | if . == $m then "MODEL" elif . == $id then "ID" else . end], .environment' <<<"$_json")" \
        "$(jq -c --arg m "$(jq -r '.command[2]' <<<"$MISTRAL5_BASE_JSON")" '[.command[] | if . == $m then "MODEL" elif . == "mistral-5-nano-95b-a7b" then "ID" else . end], .environment' <<<"$MISTRAL5_BASE_JSON")" \
        "$_id runs the base lane's shape"
done
# The twin: the base lane's shape at its own share and window, with images off.
MISTRAL5_TWIN_JSON="$(resolve_service_json "$ACTIVE_JSON" "mistral-5-nano-95b-a7b-twin")"
mistral5_shape() {
    jq -c --arg id "$2" '.command as $c | [range(0; $c | length) as $i
        | if $i > 0 and ($c[$i - 1] == "--max-model-len" or $c[$i - 1] == "--gpu-memory-utilization") then "VALUE"
          elif $c[$i] == $id then "ID"
          elif $c[$i] == "--limit-mm-per-prompt" or ($i > 0 and $c[$i - 1] == "--limit-mm-per-prompt") then empty
          else $c[$i] end], .environment' <<<"$1"
}
assert_equals "$(mistral5_shape "$MISTRAL5_TWIN_JSON" mistral-5-nano-95b-a7b-twin)" "$(mistral5_shape "$MISTRAL5_BASE_JSON" mistral-5-nano-95b-a7b)" "mistral-5-nano-95b-a7b-twin runs the base lane's shape at its own share and window"
assert_flag_value "$MISTRAL5_TWIN_JSON" "--limit-mm-per-prompt" '{"image":0}' "mistral-5-nano-95b-a7b-twin loads no vision encoder"
assert_equals "$(jq -r '.["mistral-5-nano-95b-a7b-twin"] | "\(.reasoningEffort) \(.thinkingDefault) \(.lifecycle) \(.multimodal)"' "$MODELS_FILE")" "graded-mistral5 always normal false" "mistral-5-nano-95b-a7b-twin maps efforts like the base, runs as a twin, takes no images"

# Muse Glimmer 1.5: vLLM's own Glimmer build, pinned by digest; Meta's NVFP4 checkpoint and its
# DFlash-2 draft model, both at pinned revisions; no checkpoint code.
EXPECTED_GLIMMER_IMAGE="${VLLM_TRACK_IMAGE_GLIMMER:-vllm-node-glimmer}"
GLIMMER_RECIPE="custom-docker-containers/vllm-node-glimmer"
for _file in Dockerfile build-metadata.yaml README.md text_arguments.py; do
    assert_repo_file "$GLIMMER_RECIPE/$_file" "the Glimmer recipe keeps $_file in the repo"
done
assert_equals "$(sed -n 's/^FROM vllm\/vllm-openai@//p' "$REPO_DIR/$GLIMMER_RECIPE/Dockerfile")" "$(sed -n 's/^base_image: .*@//p' "$REPO_DIR/$GLIMMER_RECIPE/build-metadata.yaml")" "the Glimmer Dockerfile and its metadata name the same base image digest"
assert_repo_file_contains "$GLIMMER_RECIPE/Dockerfile" "RUN --network=none python3 -I /opt/vllm-node-glimmer/text_arguments.py" "vllm-node-glimmer keeps text tool arguments as text, applied and checked at build time, offline"
GLIMMER_BASE_JSON="$(resolve_service_json "$ACTIVE_JSON" "muse-glimmer-1.5-30b")"
assert_equals "$(jq -r '.image // ""' <<<"$GLIMMER_BASE_JSON")" "$EXPECTED_GLIMMER_IMAGE" "muse-glimmer-1.5-30b runs vllm-node-glimmer"
assert_flag_value "$GLIMMER_BASE_JSON" "--model" "meta-models/Muse-Glimmer-1.5-30B-NVFP4" "muse-glimmer-1.5-30b serves Meta's own NVFP4 checkpoint"
assert_equals "$(command_flag_value "$GLIMMER_BASE_JSON" "--revision" | grep -cE '^[0-9a-f]{40}$')" "1" "muse-glimmer-1.5-30b pins its checkpoint"
assert_equals "$(command_flag_value "$GLIMMER_BASE_JSON" "--speculative-config" | jq -r '"\(.method) \(.model) \(.revision | test("^[0-9a-f]{40}$"))"')" "dflash meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant true" "muse-glimmer-1.5-30b drafts with Meta's model for this checkpoint, pinned"
assert_command_lacks_flag "$GLIMMER_BASE_JSON" "--trust-remote-code" "muse-glimmer-1.5-30b runs no code from its model repository"
assert_command_has_flag "$GLIMMER_BASE_JSON" "--exclude-tools-when-tool-choice-none" "muse-glimmer-1.5-30b leaves the tools out when tool_choice is none (its template would list them and it would call them)"
for _flag in --tool-call-parser --reasoning-parser; do
    assert_flag_value "$GLIMMER_BASE_JSON" "$_flag" "muse_glimmer" "muse-glimmer-1.5-30b parses its channel messages ($_flag)"
done
assert_equals "$(jq -r '.["muse-glimmer-1.5-30b"] | "\(.reasoningEffort) \(.thinkingDefault) \(.lifecycle) \(.multimodal)"' "$MODELS_FILE")" "graded-glimmer always normal true" "muse-glimmer-1.5-30b maps efforts onto Glimmer's levels, always thinks, runs beside the helper"

# The twin: the base lane's shape at its own share and window.
GLIMMER_TWIN_JSON="$(resolve_service_json "$ACTIVE_JSON" "muse-glimmer-1.5-30b-twin")"
glimmer_shape() {
    jq -c --arg id "$2" '.command as $c | [range(0; $c | length) as $i
        | if $i > 0 and ($c[$i - 1] == "--max-model-len" or $c[$i - 1] == "--gpu-memory-utilization" or $c[$i - 1] == "--limit-mm-per-prompt") then "VALUE"
          elif $c[$i] == "--skip-mm-profiling" or $c[$i] == "--media-io-kwargs" or ($i > 0 and $c[$i - 1] == "--media-io-kwargs") then empty
          elif $c[$i] == $id then "ID" else $c[$i] end], .environment, .image' <<<"$1"
}
assert_equals "$(glimmer_shape "$GLIMMER_TWIN_JSON" muse-glimmer-1.5-30b-twin)" "$(glimmer_shape "$GLIMMER_BASE_JSON" muse-glimmer-1.5-30b)" "muse-glimmer-1.5-30b-twin runs the base lane's shape at its own share, window and media limits"
assert_flag_value "$GLIMMER_BASE_JSON" "--limit-mm-per-prompt" '{"video":1}' "muse-glimmer-1.5-30b takes images and video"
assert_flag_value "$GLIMMER_BASE_JSON" "--media-io-kwargs" '{"video":{"num_frames":112}}' "muse-glimmer-1.5-30b reads at most 112 frames of a video"
assert_flag_value "$GLIMMER_TWIN_JSON" "--limit-mm-per-prompt" '{"video":0}' "muse-glimmer-1.5-30b-twin takes images, no video"
assert_equals "$(jq '.command | index("--skip-mm-profiling") != null' <<<"$GLIMMER_BASE_JSON")" "true" "muse-glimmer-1.5-30b starts without a run of the largest video"
assert_flag_value "$GLIMMER_TWIN_JSON" "--max-model-len" "262144" "muse-glimmer-1.5-30b-twin serves a 262144 window"
assert_equals "$(jq -r '.["muse-glimmer-1.5-30b-twin"] | "\(.reasoningEffort) \(.thinkingDefault) \(.lifecycle) \(.multimodal)"' "$MODELS_FILE")" "graded-glimmer always normal true" "muse-glimmer-1.5-30b-twin behaves as the base lane"

# LLM-jp parses its Harmony-style output with LLM-jp's own vLLM plugin, vendored and mounted.
LLMJP_JSON="$(resolve_service_json "$ACTIVE_JSON" "llm-jp-4.1-32b-a3b")"
assert_equals "$(jq -r '.image // ""' <<<"$LLMJP_JSON")" "$EXPECTED_NEXT_IMAGE" "llm-jp-4.1-32b-a3b runs vllm-node-next: its parser plugin needs vLLM 0.30 or later"
assert_flag_value "$LLMJP_JSON" "--model" "InfiniCloud/llm-jp-4.1-32b-a3b-thinking-NVFP4" "llm-jp-4.1-32b-a3b serves the reviewed NVFP4 requant"
assert_flag_value "$LLMJP_JSON" "--revision" "01b9c523629c7f44d75270c581e6b52c92cee9a8" "llm-jp-4.1-32b-a3b pins the reviewed snapshot"
assert_command_lacks_flag "$LLMJP_JSON" "--trust-remote-code" "llm-jp-4.1-32b-a3b runs none of the Python files in its model repository"
for _flag in --reasoning-parser --tool-call-parser; do
    assert_flag_value "$LLMJP_JSON" "$_flag" "llmjp4" "llm-jp-4.1-32b-a3b uses the llmjp4 parser for $_flag"
done
for _flag in --reasoning-parser-plugin --tool-parser-plugin; do
    assert_flag_value "$LLMJP_JSON" "$_flag" "llm_jp_vllm.llmjp4" "llm-jp-4.1-32b-a3b loads $_flag from the vendored package by module name"
done
assert_volume_mount "$LLMJP_JSON" "$REPO_DIR/shared/llm-jp-vllm" "/opt/llm-jp-vllm" "llm-jp-4.1-32b-a3b mounts the vendored parser package"
assert_json_value "$LLMJP_JSON" '[.volumes[] | select(.target == "/opt/llm-jp-vllm") | .read_only] | first | tostring' "true" "the parser package is mounted read-only"
assert_env_value "$LLMJP_JSON" "PYTHONPATH" "/opt/llm-jp-vllm" "llm-jp-4.1-32b-a3b imports the parser package from its mount"
for _f in README.md local-delta.patch pyproject.toml llm_jp_vllm/llmjp4/reasoning_parser.py llm_jp_vllm/llmjp4/tool_parser.py llm_jp_vllm/llmjp4/harmony.py tests/test_tool_parser.py; do
    assert_repo_file "shared/llm-jp-vllm/$_f" "vendored llm-jp-vllm keeps $_f"
done
assert_repo_file_contains "shared/llm-jp-vllm/README.md" "1bf592e139408061fc6a92e74e353deb915929cb" "vendored llm-jp-vllm records the upstream commit it was copied from"

# Token budgeting is left to the engine: the gateway exposes the tokenizer endpoints and
# each lane declares its backend.
assert_repo_file_contains "gateway.conf" '^\s*location ~ \^/\(tokenize\|detokenize\)\$' "gateway routes /tokenize and /detokenize to the validator"
assert_repo_file_contains "shared/models-config.mjs" 'ALLOWED_BACKENDS' "models.json declares a serving backend per model rather than assuming vLLM"

# Soaks ask models about this bundle; a stale one makes correct answers look wrong.
if bash "$SCRIPT_DIR/build-soak-bundle.sh" --check >/dev/null 2>&1; then
    pass "soak context bundle is current with its sources"
else
    fail "soak context bundle is stale (run: bash tools/build-soak-bundle.sh)"
fi

# The validator's max_tokens handling depends on the engine, so the declared backend must
# match what the container runs.
backend_mismatches=0
for model_id in $(jq -r 'keys[]' "$MODELS_FILE"); do
    service_json="$(resolve_service_json "$ACTIVE_JSON" "$model_id" 2>/dev/null)" || continue
    command_line="$(jq -r '.commandLine // ""' <<<"$service_json")"
    declared="$(jq -r --arg m "$model_id" '.[$m].backend // "vllm"' "$MODELS_FILE")"

    actual="vllm"
    case "$command_line" in
        *maya-lane*) actual="maya" ;;
        *ds4-lane*) actual="ds4" ;;
        *sglang*) actual="sglang" ;;
        *llama-server*|*llama_cpp*) actual="llamacpp" ;;
    esac

    if [[ "$declared" != "$actual" ]]; then
        fail "$model_id launches '$actual' but models.json declares backend '$declared'"
        backend_mismatches=$((backend_mismatches + 1))
    fi
done
if [[ "$backend_mismatches" == "0" ]]; then
    pass "every model's declared backend matches the process its container launches"
fi

# Comments may mention a chars/4 estimate; code may not.
if awk '!/^[[:space:]]*\/\// && /chars?\/4|length \/ 4|estimateInputTokens|getTokenSafetyBuffer/ { found = 1 } END { exit !found }' \
   "$REPO_DIR/request-validator/index.js"; then
    fail "request-validator does not reintroduce gateway-side token estimation"
else
    pass "request-validator does not reintroduce gateway-side token estimation"
fi

assert_equals "$(jq -r '.image // ""' <<<"$GEMMA4_26B_JSON")" "$EXPECTED_FLASHNEXT_IMAGE" "gemma4-26b-a4b runs the B12X image (native FP4 MoE, DFlash)"
assert_json_value "$GEMMA4_26B_JSON" '.build // "none" | tostring' "none" "gemma4-26b-a4b has no compose build; the image comes from custom-docker-containers/vllm-node-b12x"
assert_json_value "$GEMMA4_26B_JSON" '.command[2] // ""' "nvidia/Gemma-4-26B-A4B-NVFP4" "gemma4-26b-a4b serves the NVIDIA ModelOpt NVFP4 checkpoint"
assert_flag_value "$GEMMA4_26B_JSON" "--tool-call-parser" "gemma4" "gemma4-26b-a4b keeps the upstream tool parser"
assert_flag_value "$GEMMA4_26B_JSON" "--reasoning-parser" "gemma4" "gemma4-26b-a4b keeps the upstream reasoning parser"
assert_flag_value "$GEMMA4_26B_JSON" "--max-model-len" "262144" "gemma4-26b-a4b keeps the upstream max model length"
assert_flag_value "$GEMMA4_26B_JSON" "--max-num-batched-tokens" "8192" "gemma4-26b-a4b keeps the upstream batched token limit"
assert_flag_value "$GEMMA4_26B_JSON" "--gpu-memory-utilization" "0.50" "gemma4-26b-a4b takes 50% of memory, which still holds 2.19 full windows of KV"
assert_flag_value "$GEMMA4_26B_JSON" "--tensor-parallel-size" "1" "gemma4-26b-a4b uses the host-safe tensor parallel default"
assert_flag_value "$GEMMA4_26B_JSON" "--distributed-executor-backend" "mp" "gemma4-26b-a4b runs the multiprocess executor (no Ray on the internal network)"
assert_command_lacks_flag "$GEMMA4_26B_JSON" "--quantization" "gemma4-26b-a4b takes its quantization from the checkpoint (online fp8 padded tool prompts)"
assert_command_lacks_flag "$GEMMA4_26B_JSON" "--moe-backend" "gemma4-26b-a4b lets vLLM pick FlashInfer's FP4 MoE (b12x MoE has no GELU-tanh)"
assert_flag_value "$GEMMA4_26B_JSON" "--kv-cache-dtype" "auto" "gemma4-26b-a4b keeps a BF16 KV cache (fp8 KV padded system turns)"
assert_flag_value "$GEMMA4_26B_JSON" "--hf-config-path" "/workspace/gemma4-26b-nvfp4-config" "gemma4-26b-a4b reads the config copy without the uncalibrated fp8 KV scheme"
assert_volume_mount "$GEMMA4_26B_JSON" "$REPO_DIR/shared/gemma4-26b-nvfp4-config" "/workspace/gemma4-26b-nvfp4-config" "gemma4-26b-a4b mounts its config copy"
assert_equals "$(jq -r '.quantization_config | (.quant_algo + "/" + ((.kv_cache_scheme // "none") | tostring))' "$REPO_DIR/shared/gemma4-26b-nvfp4-config/config.json")" "NVFP4/none" "gemma4-26b-a4b config copy keeps NVFP4 and drops the KV scheme"
assert_repo_file "shared/gemma4-26b-nvfp4-config/generation_config.json" "gemma4-26b-a4b config copy keeps the checkpoint's sampling defaults"
assert_equals "$(jq -r '(.command | index("--speculative-config")) as $i | .command[$i + 1] | fromjson | "\(.method) \(.model)@\(.revision) \(.num_speculative_tokens)"' <<<"$GEMMA4_26B_JSON")" "dflash z-lab/gemma-4-26B-A4B-it-DFlash@77d4202772dfe50b2396ec7bac9cfffc7b9e7057 8" "gemma4-26b-a4b drafts with the pinned z-lab DFlash model at depth 8"
assert_env_value "$GEMMA4_26B_JSON" "VLLM_USE_V2_MODEL_RUNNER" "1" "gemma4-26b-a4b runs the V2 model runner (the draft mixes sliding and full attention)"
assert_command_has_flag "$GEMMA4_26B_JSON" "--no-scheduler-reserve-full-isl" "gemma4-26b-a4b turns off the full-prompt admission gate that stalls long prompts"

assert_equals "$(jq -r '.image // ""' <<<"$GEMMA4_31B_JSON")" "$EXPECTED_FLASHNEXT_IMAGE" "gemma4-31b runs the B12X image (DFlash draft)"
assert_json_value "$GEMMA4_31B_JSON" '.build // "none" | tostring' "none" "gemma4-31b has no compose build; the image comes from custom-docker-containers/vllm-node-b12x"
assert_json_value "$GEMMA4_31B_JSON" '.command[2] // ""' "nvidia/Gemma-4-31B-IT-NVFP4" "gemma4-31b serves the NVIDIA ModelOpt NVFP4 checkpoint"
assert_flag_value "$GEMMA4_31B_JSON" "--tool-call-parser" "gemma4" "gemma4-31b keeps the upstream tool parser"
assert_flag_value "$GEMMA4_31B_JSON" "--reasoning-parser" "gemma4" "gemma4-31b keeps the upstream reasoning parser"
assert_flag_value "$GEMMA4_31B_JSON" "--max-model-len" "180224" "gemma4-31b serves 180224 tokens: a full window with the draft needs ~85% of memory"
assert_flag_value "$GEMMA4_31B_JSON" "--gpu-memory-utilization" "0.75" "gemma4-31b takes 75% of memory, leaving the host ~20 GiB"
assert_flag_value "$GEMMA4_31B_JSON" "--max-num-batched-tokens" "8192" "gemma4-31b starts with the mirrored batched token limit"
assert_flag_value "$GEMMA4_31B_JSON" "--tensor-parallel-size" "1" "gemma4-31b uses the host-safe tensor parallel default"
assert_flag_value "$GEMMA4_31B_JSON" "--distributed-executor-backend" "mp" "gemma4-31b runs the multiprocess executor (no Ray on the internal network)"
assert_equals "$(jq -r '(.command | index("--speculative-config")) as $i | .command[$i + 1] | fromjson | "\(.method) \(.model)@\(.revision) \(.num_speculative_tokens)"' <<<"$GEMMA4_31B_JSON")" "dflash z-lab/gemma-4-31B-it-DFlash@eabd648301ce28583cc14757912e5e0f84e152e1 8" "gemma4-31b drafts with the pinned z-lab DFlash model at depth 8"
assert_env_value "$GEMMA4_31B_JSON" "VLLM_USE_V2_MODEL_RUNNER" "1" "gemma4-31b runs the V2 model runner (the draft mixes sliding and full attention)"
assert_command_lacks_flag "$GEMMA4_31B_JSON" "--quantization" "gemma4-31b takes its quantization from the checkpoint (online fp8 broke the dense lane)"
assert_flag_value "$GEMMA4_31B_JSON" "--kv-cache-dtype" "auto" "gemma4-31b leaves the KV dtype to its config copy (BF16)"
assert_flag_value "$GEMMA4_31B_JSON" "--hf-config-path" "/workspace/gemma4-31b-nvfp4-config" "gemma4-31b reads the config copy without the uncalibrated fp8 KV scheme"
assert_volume_mount "$GEMMA4_31B_JSON" "$REPO_DIR/shared/gemma4-31b-nvfp4-config" "/workspace/gemma4-31b-nvfp4-config" "gemma4-31b mounts its config copy"
assert_equals "$(jq -r '.quantization_config | (.quant_algo + "/" + ((.kv_cache_scheme // "none") | tostring))' "$REPO_DIR/shared/gemma4-31b-nvfp4-config/config.json")" "NVFP4/none" "gemma4-31b config copy keeps NVFP4 and drops the KV scheme"
assert_repo_file "shared/gemma4-31b-nvfp4-config/generation_config.json" "gemma4-31b config copy keeps the checkpoint's sampling defaults"
assert_command_has_flag "$GEMMA4_31B_JSON" "--no-scheduler-reserve-full-isl" "gemma4-31b turns off the full-prompt admission gate that stalls long prompts"

# Artemis is a third-party requant of a Gemma 4 31B fine-tune, served like gemma4-31b, images included.
ARTEMIS_31B_JSON="$(resolve_service_json "$ACTIVE_JSON" "artemis-31b")"
assert_equals "$(jq -r '.image // ""' <<<"$ARTEMIS_31B_JSON")" "$EXPECTED_FLASHNEXT_IMAGE" "artemis-31b runs the B12X image, as gemma4-31b"
assert_json_value "$ARTEMIS_31B_JSON" '.command[2] // ""' "Dirys/Artemis-31B-v1.1-NVFP4A16" "artemis-31b serves the weight-only NVFP4 requant"
assert_flag_value "$ARTEMIS_31B_JSON" "--revision" "f121254a13b8acdd5233b0a0ee2db60b0f538780" "artemis-31b pins the reviewed snapshot"
assert_command_lacks_flag "$ARTEMIS_31B_JSON" "--language-model-only" "artemis-31b loads its vision tower, as gemma4-31b"
assert_command_lacks_flag "$ARTEMIS_31B_JSON" "--trust-remote-code" "artemis-31b runs no code from the third-party repository"
assert_command_lacks_flag "$ARTEMIS_31B_JSON" "--quantization" "artemis-31b takes its quantization from the checkpoint"
assert_flag_value "$ARTEMIS_31B_JSON" "--kv-cache-dtype" "auto" "artemis-31b keeps BF16 KV: fp8 KV breaks Gemma system turns, and the checkpoint declares none"
assert_command_lacks_flag "$ARTEMIS_31B_JSON" "--hf-config-path" "artemis-31b reads the checkpoint's own config, which has no KV scheme to remove"
for _flag in --chat-template --tool-call-parser --reasoning-parser --speculative-config --distributed-executor-backend; do
    assert_equals "$(command_flag_value "$ARTEMIS_31B_JSON" "$_flag")" "$(command_flag_value "$GEMMA4_31B_JSON" "$_flag")" "artemis-31b matches gemma4-31b on $_flag"
done
assert_env_value "$ARTEMIS_31B_JSON" "VLLM_USE_V2_MODEL_RUNNER" "1" "artemis-31b runs the V2 model runner the Gemma DFlash draft needs"

# MedGemma 2 is Google's medical post-training of Gemma 4 26B-A4B, served like gemma4-26b-a4b.
MEDGEMMA2_26B_JSON="$(resolve_service_json "$ACTIVE_JSON" "medgemma-2-26b-a4b")"
assert_equals "$(jq -r '.image // ""' <<<"$MEDGEMMA2_26B_JSON")" "$EXPECTED_FLASHNEXT_IMAGE" "medgemma-2-26b-a4b runs the B12X image, as gemma4-26b-a4b"
assert_json_value "$MEDGEMMA2_26B_JSON" '.command[2] // ""' "google/medgemma-2-26B-A4B-it" "medgemma-2-26b-a4b serves Google's checkpoint"
assert_flag_value "$MEDGEMMA2_26B_JSON" "--revision" "7b3cfd24a9016d61812993108993b225c840f38e" "medgemma-2-26b-a4b pins the reviewed snapshot"
assert_command_lacks_flag "$MEDGEMMA2_26B_JSON" "--quantization" "medgemma-2-26b-a4b serves the BF16 weights: its card warns that quantized versions behave differently"
assert_command_lacks_flag "$MEDGEMMA2_26B_JSON" "--hf-config-path" "medgemma-2-26b-a4b reads the checkpoint's own config, which has no KV scheme to remove"
assert_command_lacks_flag "$MEDGEMMA2_26B_JSON" "--trust-remote-code" "medgemma-2-26b-a4b runs no code from the repository"
assert_command_lacks_flag "$MEDGEMMA2_26B_JSON" "--language-model-only" "medgemma-2-26b-a4b loads its vision tower (medical images)"
assert_flag_value "$MEDGEMMA2_26B_JSON" "--max-model-len" "131072" "medgemma-2-26b-a4b serves the 128k window Google validated"
assert_volume_mount "$MEDGEMMA2_26B_JSON" "$REPO_DIR/shared/tool_chat_template_gemma4.jinja" "/workspace/tool_chat_template_gemma4.jinja" "medgemma-2-26b-a4b mounts the Gemma 4 tool template"
assert_command_lacks_flag "$MEDGEMMA2_26B_JSON" "--load-format" "medgemma-2-26b-a4b uses vLLM's default loader, patched in vllm-node-b12x: fastsafetensors needs its 46 GiB file twice in memory"
for _flag in --chat-template --tool-call-parser --reasoning-parser --kv-cache-dtype --max-num-batched-tokens --distributed-executor-backend; do
    assert_equals "$(command_flag_value "$MEDGEMMA2_26B_JSON" "$_flag")" "$(command_flag_value "$GEMMA4_26B_JSON" "$_flag")" "medgemma-2-26b-a4b matches gemma4-26b-a4b on $_flag"
done
assert_command_has_flag "$MEDGEMMA2_26B_JSON" "--no-scheduler-reserve-full-isl" "medgemma-2-26b-a4b turns off the full-prompt admission gate that stalls long prompts"

# The two GLM lanes run Project Maya, the one engine here that is not vLLM. Upstream is not
# trusted, so the lanes' shape and the build recipe are pinned. Both serve the same weights and
# differ in one flag: with --ablate on, Maya projects the refusal direction out of the answers.
EXPECTED_MAYA_IMAGE="${VLLM_TRACK_IMAGE_MAYA:-vllm-node-maya}"
GLM53_MAYA_DIR="/models/models--peasantsmith--GLM-5.3-Flash-Maya-GGUF/snapshots/5ca1df1d2436bd1ab270b169c5ea6c47aad23641/Maya-S-v2-IQ2_XXS"
MAYA_RECIPE="custom-docker-containers/vllm-node-maya"
for _lane in "glm-5.3-flash-maya-s off" "glm-5.3-flash-maya-s-ablated on"; do
    _id="${_lane% *}"
    _ablate="${_lane#* }"
    GLM53_MAYA_JSON="$(resolve_service_json "$ACTIVE_JSON" "$_id")"
    GLM53_MAYA_RAW="$(jq --arg s "vllm-$_id" '.services[$s]' "$ACTIVE_JSON")"
    assert_equals "$(jq -r '.image // ""' <<<"$GLM53_MAYA_JSON")" "$EXPECTED_MAYA_IMAGE" "$_id uses the Maya image"
    assert_json_value "$GLM53_MAYA_JSON" '.build.dockerfile // ""' "vllm-node-maya/Dockerfile" "$_id builds from the repo's Maya Dockerfile"
    assert_json_value "$GLM53_MAYA_JSON" '.build.context // ""' "$REPO_DIR/custom-docker-containers" "the Maya build of $_id sees only custom-docker-containers/"
    assert_json_value "$GLM53_MAYA_JSON" '.command[0]' "maya-lane" "$_id starts through the hardened entrypoint, not Maya's own launcher"
    assert_flag_value "$GLM53_MAYA_JSON" "--model-path" "$GLM53_MAYA_DIR" "$_id serves the pinned Maya-S snapshot by path"
    assert_flag_value "$GLM53_MAYA_JSON" "--glm-pack" "$GLM53_MAYA_DIR/pack" "$_id names the pack beside its GGUF files, so the weight checks require it"
    assert_flag_value "$GLM53_MAYA_JSON" "--served-model-name" "$_id" "$_id keeps the local served model id"
    assert_flag_value "$GLM53_MAYA_JSON" "--port" "8000" "$_id listens where the healthcheck and the tools look"
    assert_flag_value "$GLM53_MAYA_JSON" "--context-length" "131072" "$_id serves the context upstream measured on a Spark"
    assert_flag_value "$GLM53_MAYA_JSON" "--parallel" "4" "$_id answers 4 requests at once"
    assert_flag_value "$GLM53_MAYA_JSON" "--thinking-budget" "32768" "$_id keeps Maya's own cap on thinking"
    assert_flag_value "$GLM53_MAYA_JSON" "--reasoning-effort" "high" "$_id thinks at GLM's high unless a request names another level"
    assert_equals "$(jq -r --arg m "$_id" '.[$m] | "\(.reasoningEffort) \(.reasoningEffortDefault // "unset")"' "$MODELS_FILE")" "passthrough unset" "$_id gets reasoning_effort as the client sent it: Maya reads low, high and max as GLM's own levels"
    assert_equals "$(jq -r --arg m "$_id" '.[$m].requestTimeoutSeconds' "$MODELS_FILE")" "3600" "$_id may take an hour for a response that does not stream: at max it thinks for tens of minutes"
    assert_flag_value "$GLM53_MAYA_JSON" "--ram-headroom-gb" "18" "$_id leaves 18 GB when Maya sizes its pool (Maya ignores cgroup limits; every expert then fits)"
    assert_flag_value "$GLM53_MAYA_JSON" "--ablate" "$_ablate" "$_id has refusal ablation $_ablate: the model id says which, no setting switches it"
    assert_flag_value "$GLM53_MAYA_JSON" "--ablate-direction" "${GLM53_MAYA_DIR%/*}/refusal-directions/GLM-5.3-Flash-refusal-direction.gguf" "$_id names the pinned refusal direction file, so the weight checks require it"
    assert_json_value "$GLM53_MAYA_RAW" '.read_only' "true" "$_id has a read-only root filesystem"
    assert_json_value "$GLM53_MAYA_RAW" '.tmpfs | sort | join(" ")' "/run/maya:noexec,nosuid,size=64m,uid=65532,gid=65532 /tmp:noexec,nosuid,size=64m,uid=65532,gid=65532" "$_id writes to two small RAM-backed folders only, its uid's"
    assert_json_value "$GLM53_MAYA_RAW" '[.volumes[] | select((.read_only // false) != true)] | length' "0" "$_id has no writable mount: no request data can reach the disk"
    assert_json_value "$GLM53_MAYA_RAW" '.oom_score_adj' "1000" "$_id is the first the kernel takes when memory runs out"
    assert_json_value "$GLM53_MAYA_JSON" '.security_opt | join(",")' "no-new-privileges:true" "$_id runs under Docker's default seccomp profile"
    assert_json_value "$GLM53_MAYA_JSON" '[.environment | keys[] | select(test("^(MAYA|STRATA)_.*(DEBUG|TRACE|DUMP)"))] | length' "0" "$_id sets no Maya debug or trace variable"
    assert_equals "$(jq -r --arg m "$_id" '.[$m] | "\(.backend) \(.lifecycle) \(.multimodal) \(.speculativeDecoding)"' "$MODELS_FILE")" "maya exclusive false false" "$_id is declared as an exclusive, text-only Maya lane without speculative decoding"
done
# The validator enforces each lane's own limit; the gateway's read timeout is the backstop.
GATEWAY_READ_TIMEOUT="$(sed -n 's/^ *proxy_read_timeout \([0-9][0-9]*\)s;.*/\1/p' "$REPO_DIR/gateway.conf" | head -n 1)"
LONGEST_LANE_TIMEOUT="$(jq '[.[] | .requestTimeoutSeconds // 1200] | max' "$MODELS_FILE")"
assert_equals "$([[ "${GATEWAY_READ_TIMEOUT:-0}" -gt "$LONGEST_LANE_TIMEOUT" ]] && echo above || echo "not above")" "above" "the gateway's read timeout (${GATEWAY_READ_TIMEOUT:-unset} s) is above the longest lane limit ($LONGEST_LANE_TIMEOUT s)"
for _file in Dockerfile maya_lane.py test_maya_lane.py selftest.py audit.py audit-allow.txt requirements.lock build-metadata.yaml README.md \
    patches/0001-serve-only-the-lane-routes.patch patches/0002-leave-origin-policy-to-the-gateway.patch \
    patches/0003-ignore-the-web-app-request-fields.patch patches/0004-load-images-from-data-urls-only.patch \
    stubs/update.py stubs/model_pull.py stubs/mcp.py; do
    assert_repo_file "$MAYA_RECIPE/$_file" "the Maya recipe keeps $_file in the repo"
done
assert_equals "$(sed -n 's/^ARG MAYA_SHA=//p' "$REPO_DIR/$MAYA_RECIPE/Dockerfile")" "$(sed -n 's/^upstream_commit: //p' "$REPO_DIR/$MAYA_RECIPE/build-metadata.yaml")" "the Maya Dockerfile and its metadata name the same upstream commit"
assert_equals "$(grep -cE '^ARG (MAYA|LLAMA_CPP)_SHA=[0-9a-f]{40}$' "$REPO_DIR/$MAYA_RECIPE/Dockerfile")" "2" "the Maya Dockerfile pins Maya and llama.cpp by full commit"
assert_equals "$(grep -c -- '^RUN --network=none' "$REPO_DIR/$MAYA_RECIPE/Dockerfile")" "4" "the Maya Dockerfile patches, compiles, assembles and tests with no network"
assert_repo_file_contains "$MAYA_RECIPE/Dockerfile" 'require-hashes --only-binary :all: --no-deps' "the Maya image installs Python packages from hashed wheels only"
assert_equals "$(grep -E '^[A-Za-z0-9_.-]+==' "$REPO_DIR/$MAYA_RECIPE/requirements.lock" | grep -vc '\\$')" "0" "every package in the Maya lock carries hashes"

# ERNIE runs on ds4-dfm-rs behind ds4-lane. The engine compiles in the hash of the
# weights release it serves, so engine commit and snapshot are pinned together.
DS4_RECIPE="custom-docker-containers/vllm-node-ds4"
ERNIE_DS4_DIR="/models/models--Baekpica--ERNIE-5.5-Flash-Preview-VQ-GGUF/snapshots/ea01bb256530b6f78395cbc9cf825d1a1b5a18ac"
ERNIE_DS4_JSON="$(resolve_service_json "$ACTIVE_JSON" "ernie-5.5-flash-ds4")"
ERNIE_DS4_RAW="$(jq '.services["vllm-ernie-5.5-flash-ds4"]' "$ACTIVE_JSON")"
assert_equals "$(jq -r '.image // ""' <<<"$ERNIE_DS4_JSON")" "${VLLM_TRACK_IMAGE_DS4:-vllm-node-ds4}" "ernie-5.5-flash-ds4 uses the ds4 image"
assert_json_value "$ERNIE_DS4_JSON" '.build.dockerfile // ""' "vllm-node-ds4/Dockerfile" "ernie-5.5-flash-ds4 builds from the repo's ds4 Dockerfile"
assert_json_value "$ERNIE_DS4_JSON" '.build.context // ""' "$REPO_DIR/custom-docker-containers" "the ds4 build sees only custom-docker-containers/"
assert_json_value "$ERNIE_DS4_JSON" '.command[0]' "ds4-lane" "ernie-5.5-flash-ds4 starts through the wrapper; the engine is never reachable"
assert_flag_value "$ERNIE_DS4_JSON" "--model-path" "$ERNIE_DS4_DIR" "ernie-5.5-flash-ds4 serves the pinned snapshot by path"
assert_flag_value "$ERNIE_DS4_JSON" "--served-model-name" "ernie-5.5-flash-ds4" "ernie-5.5-flash-ds4 keeps the local served model id"
assert_flag_value "$ERNIE_DS4_JSON" "--port" "8000" "ernie-5.5-flash-ds4 listens where the healthcheck and the tools look"
assert_flag_value "$ERNIE_DS4_JSON" "--context-length" "262144" "ernie-5.5-flash-ds4 serves a 262,144-token context"
assert_flag_value "$ERNIE_DS4_JSON" "--reasoning-effort" "high" "ernie-5.5-flash-ds4 thinks at the model's own default unless a request names a level"
assert_flag_value "$ERNIE_DS4_JSON" "--draft" "off" "ernie-5.5-flash-ds4 runs without the drafter, which would leave about 3 GB free"
assert_flag_value "$ERNIE_DS4_JSON" "--mem-floor-gb" "4" "ernie-5.5-flash-ds4 asks the engine to leave 4 GB free"
assert_json_value "$ERNIE_DS4_RAW" '.read_only' "true" "ernie-5.5-flash-ds4 has a read-only root filesystem"
assert_json_value "$ERNIE_DS4_RAW" '.tmpfs | sort | join(" ")' "/run/ds4:noexec,nosuid,size=16m,uid=65532,gid=65532,mode=0700 /tmp:noexec,nosuid,size=64m" "ernie-5.5-flash-ds4 writes to two small RAM-backed folders only"
assert_json_value "$ERNIE_DS4_RAW" '[.volumes[] | select((.read_only // false) != true)] | length' "0" "ernie-5.5-flash-ds4 has no writable mount: no request data can reach the disk"
assert_json_value "$ERNIE_DS4_RAW" '.oom_score_adj' "1000" "ernie-5.5-flash-ds4 is the first the kernel takes when memory runs out"
assert_json_value "$ERNIE_DS4_JSON" '.security_opt | join(",")' "no-new-privileges:true" "ernie-5.5-flash-ds4 runs under Docker's default seccomp profile"
assert_json_value "$ERNIE_DS4_JSON" '[.environment | keys[] | select(startswith("DS4_") and . != "DS4_LANE_LOGGING")] | length' "0" "ernie-5.5-flash-ds4 sets no engine variable (the wrapper passes none on)"
assert_equals "$(jq -r '.["ernie-5.5-flash-ds4"] | "\(.backend) \(.lifecycle) \(.multimodal) \(.speculativeDecoding) \(.reasoningEffort) \(.requestTimeoutSeconds)"' "$MODELS_FILE")" "ds4 exclusive false false passthrough 3600" "ernie-5.5-flash-ds4 is declared as an exclusive, text-only ds4 lane with a one-hour limit"
for _file in Dockerfile ds4_lane.py tests/test_ds4_lane.py tests/selftest.py tests/fake_ds4.py build-metadata.yaml README.md; do
    assert_repo_file "$DS4_RECIPE/$_file" "the ds4 recipe keeps $_file in the repo"
done
assert_equals "$(sed -n 's/^ARG DS4_SHA=//p' "$REPO_DIR/$DS4_RECIPE/Dockerfile")" "$(sed -n 's/^upstream_commit: //p' "$REPO_DIR/$DS4_RECIPE/build-metadata.yaml")" "the ds4 Dockerfile and its metadata name the same upstream commit"
assert_equals "$(grep -cE '^ARG DS4_SHA=[0-9a-f]{40}$' "$REPO_DIR/$DS4_RECIPE/Dockerfile")" "1" "the ds4 Dockerfile pins the engine by full commit"
assert_equals "$(sed -n 's/^ARG ERNIE_RELEASE_SHA256=//p' "$REPO_DIR/$DS4_RECIPE/Dockerfile")" "$(sed -n 's/^  release_manifest_sha256: //p' "$REPO_DIR/$DS4_RECIPE/build-metadata.yaml")" "the ds4 Dockerfile and its metadata name the same weights release"
assert_equals "$(grep -c -- '^RUN --network=none' "$REPO_DIR/$DS4_RECIPE/Dockerfile")" "3" "the ds4 Dockerfile checks, compiles and tests with no network"
assert_repo_file_contains "$DS4_RECIPE/Dockerfile" 'cargo vendor --locked' "the ds4 image takes crates exactly as Cargo.lock pins them"
assert_repo_file_contains "$DS4_RECIPE/Dockerfile" "IMAGE_MAX_PIXELS: u32 = 1_638_400;" "the ds4 image shrinks MiMo images to 1280x1280 (21 minutes at upstream's 8.4 Mpx)"
assert_equals "$(grep -c '^  - ' <(sed -n '/^local_delta:/,/^[a-z_]*:$/p' "$REPO_DIR/$DS4_RECIPE/build-metadata.yaml"))" "2" "the ds4 metadata lists the two local changes, the image cap among them"

# MiMo-V2.6-Flash runs on the same image. The engine admits a release by the source checkpoint it
# was converted from and checks every part against the release's hashes; the snapshot is pinned here.
for _mimo in "mimo-v2.6-flash-ds4 Baekpica--MiMo-V2.6-Flash-RL-VQ-GGUF/snapshots/6bc285f47088db59af9ed028402ac7d20bc4e1b6" \
             "mimo-v2.6-flash-uncensored-ds4 Baekpica--MiMo-V2.6-Flash-RL-UNCENSORED-VQ-GGUF/snapshots/2b65148d9a95a7768ef2e553823c39149ee18c6b"; do
    _id="${_mimo%% *}"
    _json="$(resolve_service_json "$ACTIVE_JSON" "$_id")"
    _raw="$(jq --arg c "vllm-$_id" '.services[$c]' "$ACTIVE_JSON")"
    assert_equals "$(jq -r '.image // ""' <<<"$_json")" "${VLLM_TRACK_IMAGE_DS4:-vllm-node-ds4}" "$_id uses the ds4 image"
    assert_json_value "$_json" '.build.dockerfile // ""' "vllm-node-ds4/Dockerfile" "$_id builds from the repo's ds4 Dockerfile"
    assert_json_value "$_json" '.command[0]' "ds4-lane" "$_id starts through the wrapper; the engine is never reachable"
    assert_flag_value "$_json" "--model-path" "/models/models--${_mimo#* }" "$_id serves the pinned snapshot by path"
    assert_flag_value "$_json" "--served-model-name" "$_id" "$_id keeps the local served model id"
    assert_flag_value "$_json" "--port" "8000" "$_id listens where the healthcheck and the tools look"
    assert_flag_value "$_json" "--context-length" "262144" "$_id serves a 262,144-token context (1M would leave about 3 GB free)"
    assert_flag_value "$_json" "--reasoning-effort" "high" "$_id thinks unless a request turns thinking off"
    assert_flag_value "$_json" "--draft" "on" "$_id drafts with the release's MTP blocks"
    assert_flag_value "$_json" "--media" "on" "$_id takes images and audio, checked by the wrapper first"
    assert_equals "$(jq -r '.command | index("--keep-tool-choice") != null' <<<"$_json")" "true" "$_id sends a forced tool_choice as given (MiMo calls the tool while thinking)"
    assert_flag_value "$_json" "--mem-floor-gb" "4" "$_id asks the engine to leave 4 GB free"
    assert_json_value "$_raw" '.read_only' "true" "$_id has a read-only root filesystem"
    assert_json_value "$_raw" '.tmpfs | sort | join(" ")' "/run/ds4:noexec,nosuid,size=16m,uid=65532,gid=65532,mode=0700 /tmp:noexec,nosuid,size=64m" "$_id writes to two small RAM-backed folders only"
    assert_json_value "$_raw" '[.volumes[] | select((.read_only // false) != true)] | length' "0" "$_id has no writable mount: no request data can reach the disk"
    assert_json_value "$_raw" '.oom_score_adj' "1000" "$_id is the first the kernel takes when memory runs out"
    assert_json_value "$_json" '.security_opt | join(",")' "no-new-privileges:true" "$_id runs under Docker's default seccomp profile"
    assert_json_value "$_json" '[.environment | keys[] | select(startswith("DS4_") and . != "DS4_LANE_LOGGING")] | length' "0" "$_id sets no engine variable (the wrapper passes none on)"
    assert_equals "$(jq -r --arg m "$_id" '.[$m] | "\(.backend) \(.lifecycle) \(.multimodal) \(.speculativeDecoding) \(.reasoningEffort) \(.requestTimeoutSeconds)"' "$MODELS_FILE")" "ds4 exclusive true false passthrough 3600" "$_id is declared as an exclusive, multimodal ds4 lane with a one-hour limit"
done

# Every model lane: no egress, no capabilities, no setuid gain, Hugging Face offline from a
# read-only ./models.
UNHARDENED_LANES="$(jq -r '.services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select(.key | test("^(waker|request-validator|api-gateway)$") | not)
  | select(((.value.cap_drop // []) | join(",")) != "ALL"
      or ((.value.security_opt // []) | index("no-new-privileges:true")) == null
      or ((.value.networks // {}) | keys | join(",")) != "vllm_internal"
      or (.value.environment.HF_HUB_OFFLINE // "") != "1"
      or (.value.environment.HF_HUB_CACHE // "") != "/models"
      or ([.value.volumes[]? | select(.target == "/models") | .read_only] | first) != true)
  | .value.container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${UNHARDENED_LANES% }" "" "every model lane drops capabilities, sets no-new-privileges, has no egress and runs Hugging Face offline from a read-only ./models"
LANES_AS_ROOT="$(jq -r '.services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select(.key | test("^(waker|request-validator|api-gateway)$") | not)
  | select((.value.user // "") != "65532:65532")
  | .value.container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${LANES_AS_ROOT% }" "" "every model lane runs as uid 65532, not root"
LANES_WITHOUT_HOME="$(jq -r '.services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select([.value.volumes[]? | select(.target == "/root/.cache/vllm")] | length > 0)
  | select(([.value.tmpfs[]? | select(startswith("/root:") and contains("uid=65532"))] | length) != 1
      or ([.value.tmpfs[]? | select(startswith("/root/.cache:") and contains("uid=65532"))] | length) != 1
      or .value.environment.HOME != "/root")
  | .value.container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${LANES_WITHOUT_HOME% }" "" "every vLLM lane has its HOME (/root) and ~/.cache in RAM owned by its uid, the cache mounts inside"
# Caches hold code a lane runs; a shared writable mount would let one lane plant code in another.
SHARED_WRITABLE_MOUNTS="$(jq -r '[.services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select(.key | test("^(waker|request-validator|api-gateway)$") | not)
  | .value.container_name as $c
  | (.value.volumes // [])[] | select(.type == "bind" and (.read_only // false) != true)
  | {s: .source, c: $c}]
  | group_by(.s) | map(select(length > 1) | "\(.[0].s) (\(map(.c) | join(",")))") | .[]' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${SHARED_WRITABLE_MOUNTS% }" "" "no two lanes share a writable mount"
# LoRA adapters (models.json adapterOf/lora): a model id served by its base lane's engine. Its
# entry repeats the base's settings, which tools read as they are, except the default effort: an
# adapter trained at one effort may default to it. Its LoRA name must be one the base lane
# serves, from a pinned snapshot, within the lane's adapter slots.
ADAPTER_FIELD_DRIFT="$(jq -r 'to_entries as $all | ($all | map({(.key): .value}) | add) as $m
  | $all[] | select(.value.adapterOf) | .key as $id | .value as $a | $m[$a.adapterOf] as $b
  | ($a | del(.adapterOf, .lora, .notes, .sourceRecipe, .experimental, .reasoningEffortDefault)) as $x
  | ($b | del(.notes, .sourceRecipe, .experimental, .reasoningEffortDefault)) as $y
  | select($x != $y) | $id' "$MODELS_FILE" | tr '\n' ' ')"
assert_equals "${ADAPTER_FIELD_DRIFT% }" "" "every adapter entry repeats its base lane's settings"
ADAPTER_NOT_SERVED=""
for _adapter in $(jq -r 'to_entries[] | select(.value.adapterOf) | .key' "$MODELS_FILE"); do
    _base="$(jq -r --arg a "$_adapter" '.[$a].adapterOf' "$MODELS_FILE")"
    _lora="$(jq -r --arg a "$_adapter" '.[$a].lora' "$MODELS_FILE")"
    _base_json="$(resolve_service_json "$ACTIVE_JSON" "$_base")"
    jq -e --arg l "$_lora" '(.command | index("--enable-lora")) != null
      and ([.command[] | select(test("^" + $l + "=/models/models--[^/]+/snapshots/[0-9a-f]{40}(/[A-Za-z0-9_.-]+)*$"))] | length) == 1' \
      <<<"$_base_json" >/dev/null || ADAPTER_NOT_SERVED+="$_adapter "
done
assert_equals "${ADAPTER_NOT_SERVED% }" "" "every adapter's LoRA name is served by its base lane from a pinned snapshot"
ADAPTER_SLOTS_SHORT="$(jq -r --slurpfile models "$MODELS_FILE" '.services[] | select(.command | index("--enable-lora"))
  | .command as $c | ($c | index("--max-loras")) as $i
  | ([$c[] | select(test("^[A-Za-z0-9_.-]+=/models/"))] | length) as $n
  | select($i == null or ($c[$i + 1] | tonumber) < $n) | .container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${ADAPTER_SLOTS_SHORT% }" "" "every lane that serves adapters has a slot for each (--max-loras)"
# vLLM accepts only these --max-lora-rank values; another one (96) fails the start.
ADAPTER_BAD_RANK="$(jq -r '.services[] | select(.command | index("--enable-lora"))
  | .command as $c | ($c | index("--max-lora-rank")) as $i
  | select($i == null or ([$c[$i + 1]] | inside(["1","8","16","32","64","128","256","320","512"]) | not)) | .container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${ADAPTER_BAD_RANK% }" "" "every lane that serves adapters sets a --max-lora-rank vLLM accepts"
# Compile and autotune results outlive a container recreate, so a recreated lane starts as
# fast as a restarted one. They hold kernels and tuning tables, never request data. Lanes on
# another engine are pinned by their own block above.
LANES_WITHOUT_COMPILE_CACHE="$(jq -r --slurpfile models "$MODELS_FILE" '
  ($models[0] | [.[] | select((.backend // "vllm") != "vllm") | .container]) as $other_engines
  | .services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select(.key | test("^(waker|request-validator|api-gateway)$") | not)
  | select(.value.container_name as $c | $other_engines | index($c) | not)
  | select([.value.volumes[]? | select(.target == "/root/.cache/vllm")] | length == 0)
  | .value.container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${LANES_WITHOUT_COMPILE_CACHE% }" "" "every vLLM lane keeps its compile and autotune cache on a per-lane volume"
# The waker's cache expiry and tools/clean-caches.sh clear ./cache/<container>/ only, so a lane
# writes nowhere else.
STRAY_WRITABLE_MOUNTS="$(jq -r --arg cache "$REPO_DIR/cache/" '[.services | to_entries[]
  | select((.value.container_name // "") | startswith("vllm-"))
  | select(.key | test("^(waker|request-validator|api-gateway)$") | not)
  | .value.container_name as $c
  | (.value.volumes // [])[] | select(.type == "bind" and (.read_only // false) != true)
  | select(.source | startswith($cache + $c + "/") | not)
  | "\($c):\(.source)"] | .[]' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${STRAY_WRITABLE_MOUNTS% }" "" "every lane's writable mounts live under ./cache/<container>/, which cache expiry clears"
assert_json_value "$(jq '.services.waker' "$ACTIVE_JSON")" '[.volumes[] | select(.target == "/cache")] | length' "1" "the waker mounts ./cache to expire lane caches"
# Every lane resolves to Hugging Face snapshots that tools/download-weights.sh can fetch.
UNRESOLVED_LANES=""
for model_id in $(jq -r 'keys[]' "$MODELS_FILE"); do
  if ! service_json="$(resolve_service_json "$ACTIVE_JSON" "$model_id" 2>/dev/null)" ||
    ! service_weight_targets "$service_json" >/dev/null; then
    UNRESOLVED_LANES+="$model_id "
  fi
done
assert_equals "${UNRESOLVED_LANES% }" "" "every lane's weights resolve to Hugging Face snapshots for tools/download-weights.sh"
# vLLM writes a lock file into --download-dir, and lanes cannot write to ./models.
LANES_WITH_DOWNLOAD_DIR="$(jq -r '.services[]
  | select((.command // []) | index("--download-dir") != null)
  | .container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${LANES_WITH_DOWNLOAD_DIR% }" "" "no lane passes --download-dir, so vLLM never writes into ./models"
# With no default route vLLM detects its IP as 0.0.0.0 and Ray never places the worker.
RAY_LANES_WITHOUT_HOST_IP="$(jq -r '.services | to_entries[]
  | select((.value.command // []) | index(["ray"]) != null)
  | select((.value.environment.VLLM_HOST_IP // "") == "")
  | .value.container_name' "$ACTIVE_JSON" | tr '\n' ' ')"
assert_equals "${RAY_LANES_WITHOUT_HOST_IP% }" "" "every Ray-executor lane pins VLLM_HOST_IP for the internal network"

# Production keeps no logs: rendered without the testing variables, nothing logs requests.
PROD_JSON="$TMP_DIR/prod.json"
(unset DOCKER_LOG_DRIVER VLLM_LOGGING WAKER_VERBOSE WAKER_STATS_FILE; render_active_compose_json "$PROD_JSON")
LOGGED_SERVICES="$(jq -r '.services | to_entries[] | select((.value.logging.driver // "") != "none") | .key' "$PROD_JSON" | tr '\n' ' ')"
assert_equals "${LOGGED_SERVICES% }" "" "every service runs with the none log driver by default"
VLLM_LANES_LOGGING="$(jq -r '.services | to_entries[]
  | select((.value.command // []) | type == "array" and index(["serve"]) != null)
  | select(((.value.command | index("--disable-uvicorn-access-log")) == null) or ((.value.command | index("--disable-log-stats")) == null)
      or ((.value.command | index("--enable-log-requests")) != null) or ((.value.environment.VLLM_CONFIGURE_LOGGING // "") != "0"))
  | .key' "$PROD_JSON" | tr '\n' ' ')"
assert_equals "${VLLM_LANES_LOGGING% }" "" "every vLLM lane turns off access, stats and request logs and the engine log config"
assert_json_value "$(jq -c '.services.waker' "$PROD_JSON")" '.environment.STATS_FILE // ""' "" "the waker records no GPU stats file by default"
assert_json_value "$(jq -c '.services.waker' "$PROD_JSON")" '.environment.VERBOSE' "0" "the waker logs no requests by default"
assert_json_value "$(jq -c '.services.waker' "$PROD_JSON")" '.environment.ADMIN_API_KEY // ""' "${ADMIN_API_KEY:-}" "the admin API is off unless ADMIN_API_KEY is set"
assert_repo_file_contains "gateway.conf" '^\s*location ~ \^/admin/\(status\|stop\|release\)\$ \{' "the gateway forwards three admin routes and no other waker route"
assert_json_value "$(jq -c '.services["api-gateway"]' "$PROD_JSON")" '.user // ""' "65533:65533" "the gateway runs as a uid with no host account, not root"
assert_json_value "$(jq -c '.services["request-validator"]' "$PROD_JSON")" '.user // ""' "65531:65531" "the validator runs as a uid with no host account (the image's node is uid 1000)"
assert_json_value "$(jq -c '.services["api-gateway"]' "$PROD_JSON")" '(.cap_add // []) | length' "0" "the gateway adds no capability back"
assert_json_value "$(jq -c '.services.waker' "$PROD_JSON")" '(.cap_add // []) | join(",")' "DAC_OVERRIDE" "the waker adds back only what clearing the lanes' cache files needs"
assert_repo_file_contains "gateway.conf" '^limit_req_zone \$binary_remote_addr zone=admin:' "the gateway rate-limits the admin API"
assert_equals "$(awk '/location ~ \^\/admin\//,/^  }/' "$REPO_DIR/gateway.conf" | grep -c 'Access-Control')" "0" "the admin routes send no CORS headers"
assert_repo_file_contains "waker/Dockerfile" 'waker/admin\.js' "the waker image carries admin.js"
assert_json_value "$(jq -c '.services["request-validator"]' "$PROD_JSON")" '.environment.VERBOSE' "0" "the validator logs no requests by default"
assert_repo_file_contains "gateway.conf" '^access_log off;' "nginx keeps no access log"
LANES_DISK_TMP="$(jq -r '.services | to_entries[] | select(.key | startswith("vllm-"))
  | select([(.value.tmpfs // [])[] | select(test("^/tmp(:|$)"))] | length == 0) | .key' "$PROD_JSON" | tr '\n' ' ')"
assert_equals "${LANES_DISK_TMP% }" "" "every lane keeps /tmp in RAM"

if [[ "$FAILURES" -ne 0 ]]; then
  echo
  echo "Validation failed: $FAILURES of $CHECKS checks failed" >&2
  exit 1
fi

echo
echo "OK: $CHECKS curated compose assertions passed"
