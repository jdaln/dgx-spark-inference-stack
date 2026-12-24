---
name: lane-tuning
description: Make a model lane faster or better (serve flags, speculative decoding, engine image, memory, reasoning-effort defaults) with A/B benchmarks, and decide whether a change is safe to adopt. Use when asked to tune or speed up a lane or to compare runtime shapes.
---

# Lane tuning

Adopt a change only if it wins on every suite, quality under concurrent load included.
Benchmark with the GPU otherwise idle: stop other main lanes first.

1. Baseline the committed shape:

   ```bash
   node tools/bench-lane.mjs --model <model-id> --label base
   ```

   Suites: `speed` (single stream), `prefill` (1k/32k/128k), `throughput` (1/2/4/8 streams),
   `quality` (121 graded cases at 8 concurrent requests: math, instructions, tools with
   injection probes, sandboxed code, long context, images). Reports land in `tmp/bench/`.
   `--quick` gives a first look.
2. Start a variant, bench it, restore:

   ```bash
   bash tools/run-variant.sh <model-id> <variant> 'setf("--max-num-seqs"; "16") | delb("--enforce-eager")' ['{"ENV_VAR":"1"}']
   node tools/bench-lane.mjs --model <model-id> --label <variant>
   bash tools/run-variant.sh --restore <model-id>
   ```

   `--image <image>` (before the model id) swaps the engine image. Until restored, the waker
   starts the variant whenever the lane is requested.

   GPU and system RAM are one pool here; a runaway start once took the whole host down. The
   script refuses to start next to another main lane and kills the variant when available
   memory drops under `VARIANT_MIN_FREE_GIB` (10). For an untried engine or kernel path, also
   pass `--mem-limit 100g` and start with a lower `--gpu-memory-utilization`. Neither is a
   hard cap: `--mem-limit` counts only CPU-side memory, and the engine grows past its share.
   Judge memory by the lowest `MemAvailable` during the start and the benchmark, with the
   utility lane running for a non-exclusive lane; each 0.01 of share is about 1.22 GiB.
3. Read results with care:
   - At temperature 1.0 a single speed run swings by about 30%. Use `--speed-repeats 3`, and
     `--sampling greedy` as a control.
   - On speculative lanes compare acceptance and preemptions in the report. A depth that
     helps one stream can hurt eight; scale it with load (`num_speculative_tokens_per_batch_size`).
   - Quality: compare pass counts per category. Truncations and gateway timeouts under load
     are failures, and long default reasoning is a common cause. To compare models or quants
     that think long, give both the same higher cap (`--quality-max-tokens 32768`, request
     timeout raised to match) and run each twice: one case moves between runs.
   - Prefill batch limit (`--max-num-batched-tokens`): a smaller limit frees activation
     memory for KV cache (Inkling: 4096 instead of 16384 gave 2.5x the cache); compare the
     `prefill` suite for its cost. When a soak fails near the full window, rerun the failing
     prompt at the old limit before blaming the change: the Inkling failures (thinking through
     the whole remaining budget) came at 4096 and 16384 alike, a model limit.
   - Maya lanes: check the start before trusting a run.
     `docker logs <container> 2>&1 | grep "maya-lane:"` must show `memory at ready` with 3.5 GB
     or more free, and no line about cache the lane cannot drop. A start short of free memory
     reads long prompts about six times slower; one that shrank its pool writes slower.
     Neither compares with a clean start. Maya ignores `--mem-limit` and the vLLM share: its
     bound is `--ram-headroom-gb`.
   - Startup changes (load format, caches): time a cold start. Evict the lane's weights from
     the page cache (`dd if=<file> iflag=nocache count=0` on each file under its
     `models/models--*/blobs/`), recreate the container, and read the time from its start to
     `Application startup complete` in its log. A loader must not change outputs. On a lane
     that is deterministic at temperature 0 (the Qwen3.8 27B lanes), compare greedy
     completions of fixed prompts before and after, on the same persisted autotune cache: a
     cold FlashInfer autotune can pick other kernels and change greedy text. The Gemma lanes
     are not deterministic; compare their quality benchmark instead.
   - LoRA adapters: compare the bare model with and without `--enable-lora` on the same
     image, and the old image without LoRA, so the engine change and the LoRA cost read
     apart. Bench each adapter id for quality. On the Qwen3.8 27B lane: one stream -2% for
     LoRA, -4% for vLLM 0.34 against 0.26; prefill and 8 streams gained.
   - Quantizing at load (`vllm-node-mistral5`'s `VLLM_ML5_*` switches): a lossy speedup, so
     run quality twice for it and for the checkpoint's own precision, and adopt it only if it
     scores no lower. Mistral 5 Nano's INT4 trunk doubled one-stream speed at 241 against 240
     of 242. Its window does not change speed or quality, so an A/B can run at a smaller window
     and share than the committed one, with more memory to spare.
   - Soaks near the window: a request that thinks until the window is full ends with finish
     `length` and no answer. That is a model limit, not a memory one: read the report's
     finish reasons and the lowest `MemAvailable` before blaming a share.
   - A batch of variants: check each `run-variant.sh` exit status and skip the variant's runs
     when its start fails, or they measure the shape still running. Speeds drift down over
     hours of continuous load: compare runs made side by side, and repeat the first variant's
     greedy speed at the end to measure the drift.
   - Coding agents: `node tools/bench-agent.mjs --model <model-id> --repeats 2` lets OpenCode make
     eight changes this repository once made; the tests of the real changes grade them. To compare
     models:
     - run them back to back, with nothing else on the GPU;
     - use the same kind of effort (`--effort`): one lane may default to `medium`, another to
       `xhigh`;
     - set `--limit-minutes` so that few runs reach it: a run cut there measures speed, not
       ability;
     - drop every run in which the lane restarted or a memory guard stopped it;
     - look for answers the client gave up on and asked for again: in `events.jsonl`, a step whose
       tokens per second are far below the lane's speed. OpenCode does so after five silent
       minutes unless `headerTimeout` and `chunkTimeout` say otherwise (`opencode.json` sets
       both).

     A difference of one or two tasks is noise. The first comparison (2026-12-24) broke most of
     these rules, so its scores are not quoted anywhere.
4. Adopt: edit the compose fragment, then rerun the checks from the `model-bring-up` skill,
   steps 3 and 7 to 9: offline checks, `test-lane.sh`, `smoke-errors.sh` with
   `SPEC_MODEL=<model-id>` if the speculative config changed, and the context soak in a
   container. Put the new speeds in `docs/models.md`. Update the lane's `models.json` notes
   only when a limit, required request shape or known failure changed.

Every run leaves a file: bench reports in `tmp/bench/`, soak reports in `tmp/soak/`, test-lane
summaries in `tmp/test-lane/`. Save other output with `2>&1 | tee tmp/checks/<name>.log`.
