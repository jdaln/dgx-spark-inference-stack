| `test-admin.sh` | Checks the admin API through the gateway (needs `ADMIN_API_KEY` as the waker has it): key required, only its routes, a stop that lets an open request finish, the 503 `model_held` while held, release, a short drain that cuts a request, no key in any log. Stops and restarts one lane. Results in `tmp/test-admin/`. |
# Tools

Validation, smoke, soak and benchmark scripts. They need bash, jq, Node and Docker on the
host. Python runs only in containers.

## Bring-up or regression check

```bash
bash tools/validate-stack.sh                 # structural checks
bash tools/download-weights.sh <model>       # fetch the pinned weights
bash tools/run-model.sh --no-build <model>   # start one model under the scheduler rules
bash tools/test-lane.sh <model>              # the model's capabilities through the gateway
bash tools/smoke-gateway.sh                  # shared gateway matrix
node tools/soak-context.mjs --model <model> --target-prompt-tokens <n>
node tools/bench-lane.mjs --model <model>    # speed, prefill, throughput, quality under load
node tools/bench-swarm.mjs --models <a>,<b>  # tool-calling agents on lanes that run together
node tools/bench-agent.mjs --model <model>   # OpenCode on changes this repository once made
```

A model with a custom parser, chat template or wrapper also needs its own live regression,
run after `test-lane.sh`.

## Scripts

| Script | Does |
|---|---|
| `validate-stack.sh` | Renders the compose config and checks its structure, lane hardening and weight references. |
| `check-models.sh` | Checks the compose fragments against `models.json`. |
| `check-supply-chain-pinning.sh` | Checks that external images are pinned by digest and GitHub Actions by commit. |
| `inspect-model.sh` | Prints a model's image, command, environment, mounts and healthcheck without starting it. |
| `download-weights.sh` | Downloads models' pinned weights, and their draft models, into `./models` from a temporary container with network access. Creates each lane's cache folders in `./cache/` for uid 65532, which lanes run as, and leaves every weight file readable to it. `--list` shows every model with its weights, their size and image status. Refuses a download that would leave less than `DOWNLOAD_MIN_FREE_GIB` (70; 0 turns it off) free on the disk. The only download path: model containers run offline. |
| `check-weights.sh` | Offline checks on a lane's downloaded weights, for third-party checkpoints: no pickle or archive files, no remote code, every safetensors and GGUF header sound; with `--reference <repo>`, config, tokenizer and template files compared with the official repo. Report in `tmp/check-weights/`. |
| `run-model.sh` | Starts one model under the scheduler rules and waits for Docker health. |
| `reload-control-plane.sh` | Recreates the waker and the validator after `models.json` changes. |
| `test-lane.sh` | Checks models through the gateway per their `models.json` flags: cold start, chat with a system turn, leaked `<pad>` tokens, streaming, tokenize and detokenize, tool calls with `tool_choice` auto and required, a streamed tool call, a JSON schema and number-like text arguments on lanes with `jsonSchemaInTemplate`, image input, reasoning-effort mapping, default thinking state. Stops each model afterwards unless `--keep`. Results go to `tmp/test-lane/`. |
| `test-corun.sh` | Checks two lanes that carry a `coRunShare`: the second starts beside the first, each reviews the other's answer through the gateway, a lane without a share gets `model_busy`, and available memory stays above `COR_MIN_FREE_GIB` (10). Results in `tmp/test-corun/`. |
| `validate-lane.sh` | The live part of a lane's bring-up, unattended: guarded first start, `test-lane.sh`, `smoke-errors.sh`, a context soak near the window and `bench-lane.mjs`, each with a time limit, plus a memory log. Results in `tmp/validate-lane/<model>/<time>/summary.tsv`. |
| `smoke-gateway.sh` | Runs the shared gateway matrix. Needs the GPU free. |
| `smoke-errors.sh` | Checks the error envelope: auth, bad JSON, missing and unknown model, unsupported sampling parameter. Starts no model. |
| `soak-context.mjs` | Runs long-context soaks through the gateway, calibrated to a target prompt size. Reports go to `tmp/soak/`. |
| `build-soak-bundle.sh` | Regenerates the soak filler from the control-plane source. `--check` fails if it is stale. |
| `run-variant.sh` | Starts a model with an edited copy of its command, as a compose override in `tmp/variants/`, for A/B tests with `bench-lane.mjs`. `--restore <model>` returns to the committed shape. Refuses to run next to another main model and stops the variant when free memory drops under `VARIANT_MIN_FREE_GIB` (10). |
| `bench-lane.mjs` | Benchmarks a model through the gateway: single-stream decode, prefill, throughput at several concurrency levels, and a graded quality battery under load. `--self-test` checks the graders offline. Reports go to `tmp/bench/`. |
| `bench-swarm.mjs` | Agent swarm load through the gateway: `--agents` tool-calling agents on each of `--models` at once (e.g. two twins). Each streams turns, reads a document one section per tool call up to `--context-tokens`, then answers a recall question. Reports agents correct, tool-call faults, turn latency, decode speed and the host's memory floor. Runs in a container with `--network host`; `--self-test` runs the agent loop against a fake gateway. Reports go to `tmp/bench-swarm/`. |
| `bench-agent.mjs` | Coding agents through the gateway: OpenCode makes eight changes this repository once made, each in a sandbox whose only way out is the gateway, and the tests of the real change, which it never sees, grade it. Records tasks solved, time, tool calls and tokens. `--self-test` proves the tasks and the sandbox without a model. Tasks and image are in `bench-agent/`; reports go to `tmp/bench-agent/`. How to compare models fairly: the `lane-tuning` skill. |

## Manual probes

`test-model.py` sends one request to `/v1/chat/completions`. Run it in a container:

```bash
docker run --rm --network host -e VLLM_API_KEY -v "$PWD:/workspace:ro" -w /workspace \
	python:3.12-slim sh -c "pip install -q requests && python tools/test-model.py --model gpt-oss-20b --tool-call"
```

`streaming-proxy/` turns a non-streaming tool-call response into SSE, for clients that
cannot handle the streamed shape:

```bash
docker build -t vllm-streaming-proxy -f tools/streaming-proxy/Dockerfile tools/streaming-proxy
docker run --rm -p 127.0.0.1:9000:9000 \
	--add-host host.docker.internal:host-gateway \
	-e UPSTREAM_BASE=http://host.docker.internal:8009/v1 \
	vllm-streaming-proxy
```

Then point the client at `http://localhost:9000/v1`.

## Internals

- `lib/common.sh`: shared helpers for compose rendering, health waits and weight checks.
- `lib/resolve-compose-service.mjs`: maps a model id, service or container name to its
  rendered service.
- `lib/bench-quality.mjs`: the graded quality battery.
- `testdata/`: filler text for soaks and benchmarks.
