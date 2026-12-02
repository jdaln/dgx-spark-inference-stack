# vllm-node-ds4

[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)'s server, unpatched and contained, for
`ernie-5.5-flash-ds4`. ERNIE-5.5-Flash-Preview (280B parameters, 14B active) does not fit in
this host's memory under vLLM; ds4-dfm-rs serves a 2.6-bit vector-quantized release of it
(`Baekpica/ERNIE-5.5-Flash-Preview-VQ-GGUF`, 107 GB).

Upstream is not trusted: a young project, one maintainer, mostly machine-written commits. Its
code never runs on the host, and the server has no network. Vetting notes (source read, crates
checked against RustSec, vendored code diffed against upstream) are in the bring-up record.

## Build

From the repo root, on the Spark (aarch64, about 15 minutes cold):

```bash
docker compose --profile models build vllm-ernie-5.5-flash-ds4 2>&1 | tee tmp/checks/build-ds4.log
```

The build context is `custom-docker-containers/`. Inputs are pinned in the `Dockerfile`: base
images by digest, the Rust toolchain from the digest-pinned official image, ds4-dfm-rs by
commit, and its crates by the checksums in its `Cargo.lock` (`cargo vendor --locked`, the only
step that reaches crates.io). Checks, compiling and the gates then run with
`RUN --network=none`.

| Gate | What it proves |
|---|---|
| Release hash | The pinned commit compiles in the hash of the weights release the lane serves. |
| No committed executable | Three x86-64 test fixtures are removed; any other ELF, Mach-O or PE file fails the build. |
| `Cargo.lock` unchanged | The compile used exactly the locked crates. |
| `ldd` | Every library the server needs is in the image, but the driver's `libcuda.so.1`. |
| `tests/test_ds4_lane.py` | The wrapper: engine flags and environment, request normalising, error mapping, auth, queue. |
| `tests/selftest.py` | The wrapper before a fake engine: only `/health` and chat answer, the key is required, streams are relayed as they come, a client that leaves stops the engine's work, one request at a time with a bound, nothing about a request is printed. |

Built: `ds4-server` only. Not in the image: the `ds4` CLI, bench and eval tools, the
deprecated C hosts (one has an update check), upstream's installer, downloader and Docker
files, and the wrapper's tests.

## The wrapper

`ds4_lane.py` (`ds4-lane`) is the only server the network reaches. It starts `ds4-server` on
`127.0.0.1:8001` and answers on port 8000:

- `GET /health`: 200 once the engine is ready and while it runs.
- `POST /v1/chat/completions`: bearer key required (`VLLM_API_KEY`).
- Every other route is a 404. The engine's own `/v1/completions`, `/v1/messages`,
  `/v1/responses`, `/v1/models`, `/metrics` and `/v1/stats` are not reachable. There is no
  `/tokenize`.

The engine has no authentication and reads about 950 `DS4_*` settings, some of which write
prompts to disk (`--trace`, `--kv-disk-dir`, token and logit traces). It is started with an
allowlisted environment (`PATH`, locale, the NVIDIA runtime's variables) and fixed flags:
`--max-seqs 1`, `--prefix-reuse off` (shared prefix reuse tells one client what another
sent), `-c` and `--mtp-mode` from the lane, and none of the trace, disk cache, CORS,
distributed or debug flags. Its lock file and `HOME` are in `/run/ds4`, RAM.

Per request the wrapper:

- refuses a body over 64 MiB and any image or audio part (the release is text only);
- names the lane's default effort (`--reasoning-effort high`, the model's own) when the request
  names none, and turns `chat_template_kwargs.enable_thinking` into the engine's
  `enable_thinking`: the engine ignores the template switch;
- sends a `required` or named `tool_choice` as `auto` while thinking is on, with only the named
  tool for a named choice. The engine starts such an answer with the tool-call marker, which
  with thinking on lands inside the reasoning: no tool call came back (8 of 8 tries), while
  `auto` called the tool every time (6 of 6). With thinking off the choice is kept;
- queues: the engine serves one request at a time, the others wait in order, and past
  `--max-queue` (16) a request is a 503 with `Retry-After`;
- relays a stream as it comes, and closes the engine's connection when the client leaves: the
  engine then stops decoding. A prompt still being read is read to the end first (up to about
  3.5 minutes at 240k tokens); the lane stays busy that long;
- turns the engine's "prompt exceeds context" (a 500, or a 200 with an error event when
  streaming) into a 400 that says "maximum context", which the clients recognise.

Nothing about a request is printed. The engine's output is kept in memory until it is ready,
to explain a failed start, then dropped; it prints no per-request line anyway.
`VLLM_LOGGING=1` passes it through.

## Memory

The engine sizes itself from `MemAvailable` and refuses to start short; it never spills. At
`-c 262144` without the drafter it takes about 101 GB: 93 GiB of weights copied to the GPU, 1.6
GiB of KV for the one sequence, 2 GiB of scratch, 4 GiB of floor (`--mem-floor-gb`). Measured
on the Spark with the utility lane stopped: 20 GiB free at ready, 16 GiB at least while a
240k-token prompt is read. The DSpark drafter (`--draft on`, 7 GB, about 15% faster decoding
per upstream) would leave about 3 GB: off.

No cgroup memory limit: the engine maps its weight files, and a limit would count them.
`oom_score_adj: 1000` makes the lane the kernel's first choice if the host runs out.

## Speed (measured, drafter off)

| | |
|---|---|
| Decode | 17.0 to 17.8 tok/s; 16.2 at 240k context |
| Prefill | 1,340 tok/s at 12k, 1,310 at 48k, 1,220 at 150k, 1,140 at 240k |
| Start | about 40 s with the weights in the page cache: every part's sha256 is checked first |

## Updating

The engine pins the weights release: a commit compiles in the sha256 of the `release.json` it
serves (`crates/ds4-core/src/ernie55_vq.rs`). Move `DS4_SHA`, `ERNIE_RELEASE_SHA256`, the
snapshot path in `compose/models-ernie.yml` and `build-metadata.yaml` together, and redo the
vetting for the new commit's diff. `tools/validate-stack.sh` checks that the files agree.
