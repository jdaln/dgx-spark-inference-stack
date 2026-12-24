---
name: model-bring-up
description: Add, adapt, revive or validate a model lane in this stack, from compose fragment and models.json through weights, gateway checks, soak and benchmark. Use when a task adds a model, changes a lane's image or runtime shape, or asks whether a lane works.
---

# Model bring-up

A lane is done when the gateway path works on this host and the repo records what was
validated. [AGENTS.md](../../AGENTS.md) has the rules; this is the sequence. Every check
leaves a result file in `tmp/` (see [Results](#results)). Run `mkdir -p tmp/checks` once.

1. Copy the nearest lane in `compose/models-*.yml`. Inherit the fragment anchors: they carry
   the hardening `validate-stack` requires (no capabilities, `no-new-privileges`, internal
   network only, Hugging Face offline from `/models`). Pin `--revision`. Use
   `--distributed-executor-backend mp`; Ray cannot place workers without a default route.
   Copy the lane's cache mounts too, renamed for the new container: `../cache/<container>/`
   `vllm`, `triton`, `nv` and `tilelang`, plus `b12x` on the b12x image and `humming`
   (`/root/.humming`) for a lane on Humming kernels: compiled in the 1 GiB RAM home, they can fill
   it and fail the start with `No space left on device`. The mounts keep compile and autotune
   results across container recreates and hold no request data. `validate-stack`
   fails if a lane lacks the vLLM cache or can write outside `./cache/<container>/`.
   Lanes run as uid 65532 (the anchors); `download-weights.sh` (step 4) creates their cache
   folders for that uid. A new vLLM fragment's anchors need the RAM `HOME` and `~/.cache`,
   `HOME`, `TORCHINDUCTOR_CACHE_DIR` and `NUMBA_CACHE_DIR`: copy them from an existing one.
   Check the effective image, command, environment and mounts:

   ```bash
   bash tools/inspect-model.sh <model-id> 2>&1 | tee tmp/checks/<model-id>-inspect.log
   ```

2. Add the `models.json` entry: container, `maxModelLen`, lifecycle, `toolSupport`,
   `multimodal`, `reasoningEffort`, `speculativeDecoding` (true exactly when the command has
   `--speculative-config`), and `experimental: true`. A model that cannot stop thinking gets
   `thinkingDefault: "always"`; when its engine refuses effort words it does not know (Mistral
   5 answers `none` with a 400), give it a graded mode that maps every word onto its levels.
3. Offline checks: the `stack-checks` skill, offline part.
4. Weights. Lanes never download at runtime.

   ```bash
   bash tools/download-weights.sh --list                 # every lane: weights present, size, image built
   bash tools/download-weights.sh <model-id> --dry-run   # repo@revision, any draft model, GiB to fetch
   bash tools/download-weights.sh <model-id>
   ```

   A download that would leave less than `DOWNLOAD_MIN_FREE_GIB` (70) free is refused. Check
   the dry run's size: a repository can hold far more than the lane loads. Pickle and archive
   files are never fetched (a published edit file included: fetch it into `tmp/` to audit
   it). A checkpoint in Mistral's own format (`params.json`, `tekken.json`,
   `consolidated-*.safetensors`, no `config.json`) is complete with every shard its
   `consolidated.safetensors.index.json` names.

   Run it for a lane whose weights are already on disk too (a twin, a new shape): it creates
   the lane's `./cache/<lane>/` folders for uid 65532. Without them Docker creates the
   folders as root and the engine fails on `Permission denied`.

   Weights from anyone but the model's authors (requants, fine-tunes, abliterations): before
   downloading, the Hub file list holds no pickle or archive files and the Hub scan is clean;
   pin the revision. After downloading, check them offline against the official or base repo
   and read every file it reports as different:

   ```bash
   bash tools/check-weights.sh <model-id> --reference <org/official-repo>   # tmp/check-weights/<model-id>.txt
   ```

   Then compare behaviour with the official or parent lane in steps 7 and 10, including
   tool calls and instructions planted in tool output. Note the provenance in `models.json`.

5. After editing `models.json`, `request-validator/` or `waker/`, rebuild and reload before
   judging gateway behavior:

   ```bash
   bash tools/reload-control-plane.sh   # rebuilds the waker and validator images, then recreates them
   ```

6. Start the lane. A new or changed shape starts first under the memory guard: GPU and system
   RAM are one pool, and an unguarded start has taken the host down. The `.` filter keeps the
   committed command. `bash tools/validate-lane.sh <model-id>` runs steps 6 to 10 unattended,
   with time limits and a memory log; read its `summary.tsv` and logs as below.

   ```bash
   bash tools/run-variant.sh --mem-limit 100g <model-id> first-start '.' 2>&1 | tee tmp/checks/<model-id>-first-start.log
   bash tools/run-variant.sh --restore <model-id>
   bash tools/run-model.sh --timeout 7200 --no-build <model-id> 2>&1 | tee tmp/checks/<model-id>-start.log
   ```

   `--gpu-memory-utilization` is not a hard cap here: engine process memory, attention
   workspaces and warmup sit on top of it, and `--mem-limit` counts only CPU-side memory.
   Size the share by the lowest `MemAvailable` during the start and under the 8-way benchmark
   (step 10); each 0.01 of share is about 1.22 GiB. A non-exclusive lane runs next to the
   utility lane, about 10 GiB more, so measure with it running. Keep the floor near 10 GiB.
   The first start in a new container builds the caches and takes longer.

   Loading peaks above the parameters, by an amount set by the loader and the checkpoint's
   largest file: compare it with free memory before the first start. `fastsafetensors` copies
   each file whole into GPU memory before placing its tensors (twice the file). vLLM's default
   loader on GB10 holds every page it reads from a file until the file closes, unless the
   image carries the copy patch (`vllm-node-b12x` and `vllm-node-mistral5` do: see
   `vllm-node-b12x`'s README). InstantTensor and
   b12x read through bounded buffers, but not every model loads with them.

   `Operation not permitted` in the lane's logs means seccomp: see
   [docs/security.md](../../docs/security.md#seccomp).
7. Gateway capabilities, per the lane's `models.json` flags (chat, system turn, leaked
   `<pad>`, streaming, tokenize and detokenize, tool calls auto and required, a streamed tool
   call, image input, effort mapping, default thinking state):

   ```bash
   bash tools/test-lane.sh <model-id>
   ```

   If a check fails, compare the direct path inside the container:

   ```bash
   docker exec <container> curl -s localhost:8000/v1/chat/completions \
     -H "Authorization: Bearer ${VLLM_API_KEY:-63TestTOKEN0REPLACEME}" -H 'Content-Type: application/json' \
     -d '{"model": "<model-id>", "messages": [{"role": "user", "content": "Hello"}]}' \
     | tee tmp/checks/<model-id>-direct.json
   ```

8. Error envelope, then the shared matrix (needs the GPU free; roles can be pointed at other
   lanes with `DEFAULT_MODEL`, `CODER_MODEL`, `VL_MODEL`). For a speculative lane, set
   `SPEC_MODEL=<model-id>` so its `min_p` rejection is tested:

   ```bash
   SPEC_MODEL=<model-id> bash tools/smoke-errors.sh 2>&1 | tee tmp/checks/smoke-errors.log
   bash tools/smoke-gateway.sh 2>&1 | tee tmp/checks/smoke-gateway.log
   ```

9. Context soak at production shape (no client `max_tokens`), in a container:

   ```bash
   docker run --rm --network host -u "$(id -u):$(id -g)" -e VLLM_API_KEY \
     -v "$PWD":/workspace -w /workspace node:22-bookworm \
     node tools/soak-context.mjs --model <model-id> --target-prompt-tokens <n>
   ```

10. Speed, prefill, throughput and quality under 8 concurrent requests (on the host: it
    drives Docker): `node tools/bench-lane.mjs --model <model-id>`. Use the `lane-tuning`
    skill to compare shapes. Give quality cases as many tokens as the lane's clients get
    (`--quality-max-tokens <roster limit.output>`; `validate-lane.sh` does), so a truncation is
    one a real client would hit.

    A lane that runs beside another one (a `-twin`: `coRunShare` in `models.json`, equal to
    its `--gpu-memory-utilization`) passes steps 6 to 10 alone, then as a pair with each lane
    it may meet. Two engines each use about 11 GiB above their share, and the pair must fit
    the waker's `CO_RUN_BUDGET`:

    ```bash
    bash tools/test-corun.sh <model-a> <model-b>   # summary in tmp/test-corun/summary-<time>.txt
    ```

    Then the load the pair is for, with the memory floor watched: agents on both lanes at once.

    ```bash
    docker run --rm --network host -u "$(id -u):$(id -g)" -e VLLM_API_KEY -v "$PWD":/workspace \
      -w /workspace node:24-alpine node tools/bench-swarm.mjs --models <model-a>,<model-b> \
      --agents 4 --context-tokens 65536
    ```
11. A custom parser, template or wrapper gets its own live gateway regression under `tools/`,
    which also writes its result to `tmp/`.
12. Commit the production shape (access, request and stats logs off). Record limits, the
    required request shape and known failures in the lane's `models.json` notes, and speeds
    in `docs/models.md`. Notes hold the current shape only: replace superseded figures.

## A LoRA adapter on an existing lane

An adapter is a model id of its own, served by its base lane's engine (vLLM multi-LoRA); it
is not a lane. Example: the harness adapters on `qwen3.8-27b-nvfp4-dflash2`.

1. Vet it before downloading: safetensors only, a license, `adapter_config.json` naming the
   lane's exact base model, a rank and target modules the engine supports. Pin a revision.
2. On the base lane: `--enable-lora`, `--max-loras` at least the number of adapters,
   `--max-lora-rank`, and `--lora-modules NAME=/models/models--ORG--REPO/snapshots/REV`, with a
   `# renovate: datasource=git-refs ...` comment above each path. `download-weights.sh` and
   the waker treat those paths as the lane's weights.
3. `models.json`: a copy of the base entry with `adapterOf` (the base id) and `lora` (NAME),
   `experimental: true`. `validate-stack.sh` checks the copy, the served name and the slots.
4. A speculative lane must run an engine that drafts without the adapter: vLLM 0.26 fails at
   startup once LoRA is on, 0.34 works. Measure the bare model with LoRA on against off
   (`lane-tuning`): every user pays the difference.
5. `test-lane.sh` on the base and each adapter id, then the quality benchmark per id.
6. Client rosters and docs as for a lane (`docs/models.md#harness-adapters`).

## A lane on another engine

`glm-5.3-flash-maya-s` runs Project Maya, not vLLM (`backend: maya` in `models.json`). What
differs from the sequence above:

- Its entrypoint (`custom-docker-containers/vllm-node-maya/maya_lane.py`) takes the flags the
  tools parse: `--model-path`, `--served-model-name`, `--context-length`. Keep that for any
  new engine, and the tools need no change.
- Weights are a GGUF folder at a pinned revision. `download-weights.sh` fetches that folder
  and builds Maya's pack in the lane image, offline.
- Maya ignores cgroup limits and the vLLM share, so `--mem-limit` does not guard a first
  start. Cap the pool instead, with `'{"MAYA_GLM_POOL_GB":"24","MAYA_GLM_RAM_GB":"8"}'` as the
  variant's environment, and judge by `MemAvailable`. The committed bound is
  `--ram-headroom-gb`.
- Step 11's regression is `bash tools/test-maya-lane.sh`: no request text in any log or
  file, no write, no route out, Maya's extra routes gone, prompt speed.
- Read `memory at ready` in the lane's log before comparing two starts: see the
  `lane-tuning` skill.

`ernie-5.5-flash-ds4` runs ds4-dfm-rs behind a wrapper (`backend: ds4`), changed only where a
measurement forced it (MiMo's image size cap, a guarded one-line edit in the Dockerfile). The same
differences, and:

- Vet a new engine before building it: read the source in a clone under `tmp/`, check
  its lock file against RustSec, diff vendored code against upstream, and record what the
  container must neutralise. Then build with `RUN --network=none` past the pinned fetch.
- Probe the raw engine in a throwaway container (`--network none --read-only --cap-drop
  ALL`, a host `MemAvailable` watchdog) before writing the wrapper: memory at ready and under
  a long prompt, speed, error wording, thinking switches, queueing, cancel. The wrapper then
  fixes what the probe found (`custom-docker-containers/vllm-node-ds4/ds4_lane.py`).
- The engine maps its weights, so a cgroup limit would count them: `validate-lane.sh` starts a
  ds4 lane without `--mem-limit`; the engine itself refuses to start short of memory.
- Step 11's regression is `bash tools/test-ds4-lane.sh --token-budget <model-id>`.
- Send the raw engine the same long prompt twice: it answers an exact repeat from its live
  context whatever `--prefix-reuse` says. The wrapper's clearing prompt covers it;
  `test-ds4-lane.sh` checks that a resend is read again.
- Read the release's `generation_config.json`: the engine's default `max_tokens` is its
  `max_new_tokens` (MiMo: 2,048). The wrapper sends the context when a request names none.
- Plan memory with `ds4-server --check-config` before a first start, in the mode the lane will
  run: the default route prices a second full context for media; the wrapper runs the serial one.
- A multimodal release: read the engine's media decode path, then have the wrapper check every
  header against limits the engine does not enforce (`--media on`, `check_image`, `check_wav`).
  Time the largest image the engine accepts: MiMo's took 21 minutes at upstream's cap.
- Read what the model's template does with each effort level: MiMo's switches thinking on or
  off only, so every level but `none` thinks the same.
- Test tool calls with `tool_choice: "required"` and thinking on: an engine that forces the
  call marker at the start of the answer may put the call in the reasoning.

## Results

| Check | Result file |
|---|---|
| `test-lane.sh` | `tmp/test-lane/summary-<time>.txt`, bodies in `tmp/test-lane/<model-id>/` |
| `soak-context.mjs` | `tmp/soak/<model-id>-<tokens>-<time>.json` |
| `bench-lane.mjs` | `tmp/bench/<model-id>-<label>-<time>.json` |
| `bench-swarm.mjs` | `tmp/bench-swarm/<label or models>-<time>.json` |
| everything else | `tmp/checks/*.log`, through `tee` |

Report the files changed, the runtime shape, the checks that passed with their result files,
and what is unvalidated.
