# Configuration

Environment variables, the `models.json` inventory and per-model tuning.

## Environment variables

Set these in a `.env` file at the repo root, or in the shell before `docker compose up`.

| Variable | Default | Effect |
|---|---|---|
| `VLLM_API_KEY` | `63TestTOKEN0REPLACEME` | API key clients must send. Change it. |
| `VLLM_LOGGING` | `0` | `1` turns on the engine's normal log output. `0` logs warnings and tracebacks only. |
| `WAKER_VERBOSE` | `0` | `1` logs every request in the waker and the validator. |
| `DOCKER_LOG_DRIVER` | `none` | No container logs are kept. Set `local` (rotating) while testing; recreate the containers after to drop it. |
| `WAKER_STATS_FILE` | empty | Path in the waker, e.g. `/stats/gpu_memory_stats.csv`, to record GPU memory per lane run (with timestamps). Empty records nothing. |
| `CACHE_MAX_AGE_DAYS` | `14` | Age at which the waker clears a lane's compile and JIT caches, just before its next start. `0` never clears them. See [security.md](security.md#lane-caches). |
| `DOWNLOAD_MIN_FREE_GIB` | `70` | Host side, for `tools/download-weights.sh`: a download that would leave less free disk space is refused. `0` turns the check off. |
| `ADMIN_API_KEY` | empty | Key for the admin API, which stops lanes to free the GPU and holds them off for a while. Empty, or under 32 characters, leaves the API off: its routes answer 404. Not the clients' key. See [security.md](security.md#admin-api). |

Image overrides (`VLLM_TRACK_IMAGE_MXFP4`, `VLLM_TRACK_IMAGE_DFLASH2`, `VLLM_TRACK_IMAGE_B12X`,
`VLLM_TRACK_IMAGE_NEXT`, `VLLM_TRACK_IMAGE_MAYA`, `VLLM_TRACK_IMAGE_DS4`, `VLLM_TRACK_IMAGE_QWEN4`,
`VLLM_TRACK_IMAGE_MISTRAL5`, `VLLM_TRACK_IMAGE_GLIMMER`): [runtime-baseline.md](runtime-baseline.md).

## Waker

Set on the `waker` service in `docker-compose.yml`. Defaults are the values in effect with the shipped compose file.

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `18080` | HTTP port. |
| `MANAGE_PREFIX` | `vllm-` | Container name prefix the waker manages. |
| `IGNORE_NAMES` | `vllm-gateway,vllm-waker,vllm-request-validator` | Never managed. |
| `IDLE_STOP_SECONDS` | `1200` | Idle time before a model stops. `0` disables idle stop. |
| `NO_STOP_BEFORE_SECONDS` | `30` | Minimum uptime before a stop. |
| `HEALTH_TIMEOUT_MS` | `900000` | How long `/ensure/<model>` waits for health. Does not change the container's Docker healthcheck. |
| `DOCKER_STOP_TIMEOUT_SECONDS` | `5` | Grace period on stop. |
| `TICK_MS` | `1000` | State check interval. |
| `STOP_DEBOUNCE_MS` | `20000` | Minimum time between stop attempts on one container. |
| `BUSY_STATUS_CODE` | `429` | Status when the GPU is taken. |
| `CO_RUN_BUDGET` | `0.75` | Lanes with a `coRunShare` run together while their shares add up to at most this. Each engine uses about 11 GiB above its share: at 0.75, two twins under agent load left 10.1 GiB free (Qwen twin on vLLM 0.34, 2026-12-05). 0.80 lets the experimental Mistral 5 Nano twin run beside an Inkling twin (12.6 GiB free at the lowest under a swarm, 2026-12-22). Which twins fit together: [models.md](models.md#twins). |
| `ENSURE_ERROR_TTL_MS` | `30000` | How long `/check` reports a failed start before it retries. |
| `MAX_STARTUP_SECONDS` | `3600` | How long a never-healthy container may keep loading before it is idle-stopped. |
| `MODEL_HEALTH_URL_TEMPLATE` | `http://{name}:8000/health` | Health URL pattern. |
| `MODELS_DIR` | `/models` | Read-only mount of `./models`. A lane whose weights are missing gets `model_weights_missing` before anything starts. Without the mount the check is skipped. |
| `CACHE_DIR` | `/cache` | Mount of `./cache`, where `CACHE_MAX_AGE_DAYS` applies. Without the mount nothing is cleared. |
| `EXTERNAL_GPU_POLICY` | `observe` | ComfyUI and other external GPU workloads. See [comfyui-coexistence.md](comfyui-coexistence.md). |

## Request validator

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `18081` | HTTP port. |
| `WAKER_URL` | `http://waker:18080` | Waker base URL. |
| `MODELS_CONFIG_PATH` | `/config/models.json` | Inventory path inside the container. |
| `MAX_BODY_BYTES` | `67108864` | Body size cap, same as the gateway's `client_max_body_size`. |
| `VLLM_API_KEY` | from `.env` | Bearer key for every route except `/healthz`. Empty disables the check. |
| `TOUCH_INTERVAL_MS` | `60000` | How often a running response resets the idle timer. |
| `VERBOSE` | `0` | `1` logs every request. |

## models.json

One entry per model, keyed by the model id clients send. The waker and the validator read
it at startup. After editing it, reload them:

```bash
bash tools/reload-control-plane.sh

# If you moved the utility role to another lane, also stop the old one:
bash tools/reload-control-plane.sh --stop-stale-utility
```

| Field | Values | Default | Effect |
|---|---|---|---|
| `container` | name | required | Container that serves the model. Must match `container_name` in compose. |
| `port` | integer | `8000` | Port inside the container. |
| `maxModelLen` | integer | required | Served context, same as `--max-model-len`. |
| `lifecycle` | `normal`, `utility`, `exclusive` | `normal` | `utility` stays loaded next to a main model; one lane at most. `exclusive` stops the utility lane first. |
| `coRunShare` | number above 0, below 1 | none | `normal` lanes only. Equal to the lane's `--gpu-memory-utilization`. Lanes that carry one may run together while the shares fit `CO_RUN_BUDGET`; the utility lane is stopped first. Any other main lane still runs alone. |
| `adapterOf` | model id | none | Marks a LoRA adapter served by that model's lane. Set with `lora`; `container` must be the base's. The entry repeats the base's other fields, except `reasoningEffortDefault`. The container is started, held and stopped as the base; the admin API lists only the base. |
| `lora` | name | none | The adapter's name in the base lane's `--lora-modules NAME=path`. The validator sends requests for this id to the lane under that name. |
| `backend` | `vllm`, `sglang`, `llamacpp`, `maya`, `ds4` | `vllm` | Engine. The validator warns for engines whose default `max_tokens` it has not verified. |
| `toolSupport` | `full`, `auto-only`, `force-required`, `none` | `full` | `none` strips tool fields. `force-required` sets `tool_choice=required` when tools are sent. `auto-only` passes tools through but declares that the engine does not enforce `tool_choice=required`; `test-lane.sh` checks those lanes under `auto`. |
| `validatorProfile` | `default`, `small-no-tools`, `vl`, `coder-force-tools`, `llama-tools` | `default` | `small-no-tools` and `vl` strip tools. `coder-force-tools` forces `tool_choice=required`. `llama-tools` adds Llama tool-calling guidance. |
| `multimodal` | boolean | `false` | Accepts image input. |
| `normalizeTextContent` | boolean | `false` | Joins array text content into one string for templates that accept only strings. Ignored on multimodal lanes. |
| `thinkingDefault` | `template`, `off`, `always` | `template` | `off` turns thinking off unless the client sets it. `always` marks a model that always thinks (Inkling 2 Mini, Mistral 5 Nano, Muse Glimmer 1.5): requests pass as with `template`, and `test-lane.sh` expects thinking on, `reasoning_effort: "none"` included. |
| `reasoningEffort` | `passthrough`, `binary`, `graded`, `graded-qwen4`, `graded-mistral5`, `graded-glimmer` | `passthrough` | `binary` maps `reasoning_effort` onto `enable_thinking`. `graded` maps it onto the Qwen3.8 levels `xhigh`, `medium`, `low`; `graded-qwen4` onto Qwen4's `xhigh`, `high`, `low` and thinking off (see [Qwen4 models](models.md#qwen4-models)). `graded-mistral5` onto Mistral 5's `max`, `high`, `low`, with `none` and `off` at `low` and `chat_template_kwargs` dropped (see [Mistral 5 Nano lanes](models.md#mistral-5-nano-lanes)). `graded-glimmer` onto Muse Glimmer 1.5's `xhigh`, `high`, `medium`, `low`, with `none` and `off` at `low` (see [Muse Glimmer 1.5 lanes](models.md#muse-glimmer-15-lanes)). `passthrough` sends it as the client wrote it. |
| `reasoningEffortDefault` | `none`, `low`, `medium`, `high`, `xhigh` | none | Graded lanes only. Effort used when the client sends no effort and no thinking flag. An adapter entry may set its own: one trained at an effort defaults to it. |
| `reasoningNeedsSpecialTokens` | boolean | `false` | Keeps special tokens in non-streaming responses with thinking on, so the reasoning parser can find the thinking channel. Gemma 4 needs it. |
| `jsonSchemaInTemplate` | boolean | `false` | The chat template writes a requested JSON schema into the prompt: the validator passes `response_format` of type `json_schema` on to it. For a model whose engine neither does so nor enforces the schema (Muse Glimmer 1.5). |
| `speculativeDecoding` | boolean | `false` | Set when the command has `--speculative-config`. The validator then rejects `min_p` and `logit_bias`, which the engine ignores. |
| `requestTimeoutSeconds` | 60 to 3600 | `1200` | How long the model may send nothing before the request ends with a 504 `gateway_timeout`: the whole wait for a response that does not stream, a gap inside one that does. The validator enforces it. |
| `experimental` | boolean | `false` | Not yet validated through the gateway and soaked. |
| `sourceRecipe` | string | none | Upstream recipe the lane follows. |
| `notes` | string | none | Measured limits and required request shape. |

`tools/check-models.sh` checks `models.json` against the compose fragments.

## Per-model tuning

GPU memory share, batch sizes, sequence limits and parser flags live in each model's
service under `compose/`. Main lanes take 0.50 to 0.80 of memory, the utility lane 0.06.
A non-exclusive main lane must leave room for the utility lane. The Maya lane has no share:
it leaves `--ram-headroom-gb` free (18, `GLM53_FLASH_MAYA_S_RAM_HEADROOM_GB`). Neither have
the ERNIE and MiMo lanes: their engine leaves `--mem-floor-gb` free (4) and takes the rest it
needs. `MIMO26_FLASH_DS4_MAX_MODEL_LEN` sets the MiMo lanes' context (262144); 1M would leave
about 3 GiB.

## Networks

- `default`: gateway traffic. The gateway publishes `127.0.0.1:8009` only.
- `vllm_internal`: internal, no egress. Waker, validator and model containers. Model
  containers join only this network.
