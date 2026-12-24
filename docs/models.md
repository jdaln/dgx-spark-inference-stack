# Models

The models the stack serves and the limits that matter in use. The inventory is
[models.json](../models.json); if this page and `models.json` disagree, `models.json` is right.

Model containers run offline. Download a model's weights before its first request:
`bash tools/download-weights.sh <model-id>`.

| Model | Image | Context | Images | Lifecycle | Notes |
|---|---|---:|---|---|---|
| `muse-glimmer-1.5-30b` | Glimmer | 524288 | yes | | Default. Meta's Muse Glimmer 1.5, dense 30B. Thinking always on. ~47 tok/s, 203 tok/s at 8 streams. |
| `qwen3.8-27b-nvfp4-dflash2` | Next | 262144 | yes | | Thinking on. ~39 tok/s. Serves the harness adapters below. |
| `qwen3.8-27b-nvfp4-dflash2-pi` | Next | 262144 | yes | adapter | Qwen3.8 27B with the pi harness adapter. |
| `qwen3.8-27b-nvfp4-dflash2-opencode` | Next | 262144 | yes | adapter | Qwen3.8 27B with the OpenCode harness adapter. |
| `qwen3.8-27b-nvfp4-dflash2-hermes` | Next | 262144 | yes | adapter | Qwen3.8 27B with the Hermes Agent harness adapter. |
| `qwen3.8-27b-nvfp4-dflash2-super` | Next | 262144 | yes | adapter | Qwen3.8 27B with the harness super-adapter (pi, OpenCode and Hermes in one). Experimental. |
| `qwen3.8-27b-nvfp4-dflash2-think-pi` | Next | 262144 | yes | adapter | Qwen3.8 27B with the pi adapter trained with thinking on. Experimental. |
| `qwen3.8-flash-next-nvfp4` | B12X | 262144 | yes | exclusive | Hardest questions. ~49 tok/s. |
| `qwen4-35b-a3b-nvfp4` | Qwen4 | 262144 | yes |  | Qwen4 35B-A3B. Fastest under load: ~50 tok/s, 210 tok/s at 8 streams. Serves the six harness adapters below. |
| `qwen4-35b-a3b-nvfp4-pi` | Qwen4 | 262144 | yes | adapter | Qwen4 with the pi harness adapter. Experimental. |
| `qwen4-35b-a3b-nvfp4-opencode` | Qwen4 | 262144 | yes | adapter | Qwen4 with the OpenCode adapter, an xhigh preview. Experimental. |
| `qwen4-35b-a3b-nvfp4-hermes` | Qwen4 | 262144 | yes | adapter | Qwen4 with the Hermes Agent adapter, an xhigh preview. Experimental. |
| `qwen4-35b-a3b-nvfp4-codex` | Qwen4 | 262144 | yes | adapter | Qwen4 with the Codex CLI adapter, an xhigh preview. Experimental. |
| `qwen4-35b-a3b-nvfp4-dsh` | Qwen4 | 262144 | yes | adapter | Qwen4 with the DeepSeek Harness adapter, an xhigh preview. Experimental. |
| `qwen4-35b-a3b-nvfp4-omp` | Qwen4 | 262144 | yes | adapter | Qwen4 with the Oh My Pi adapter, an xhigh preview. Experimental. |
| `qwen4-35b-a3b-uncensored-nvfp4` | Qwen4 | 262144 | yes |  | The lane above on dealignai's uncensored edit. Internal use only (license). |
| `mistral-5-nano-95b-a7b` | Mistral5 | 1048576 | yes | exclusive | Mistral 5 Nano, 95B with 6.7B active. Thinking always on. ~62 tok/s, 168 tok/s at 8 streams. |
| `mistral-5-nano-95b-a7b-abliterated` | Mistral5 | 1048576 | yes | exclusive | The lane above on mrfakename's abliteration. Experimental. |
| `ornith-1.5-122b-nvfp4` | DFlash2 | 262144 | yes | exclusive | Qwen3.5 MoE fine-tune. Thinking on. ~41 tok/s. |
| `glm-5.3-flash-maya-s` | Maya | 131072 | | exclusive | GLM-5.3-Flash, 320B, in 2-bit weights. Not vLLM. ~16 tok/s. |
| `glm-5.3-flash-maya-s-ablated` | Maya | 131072 | | exclusive | The lane above with the model's refusal direction removed. |
| `ernie-5.5-flash-ds4` | ds4 | 262144 | | exclusive | ERNIE-5.5-Flash-Preview, 280B, in 2.6-bit weights. Not vLLM. One request at a time. ~17 tok/s. |
| `mimo-v2.6-flash-ds4` | ds4 | 262144 | yes, audio | exclusive | MiMo-V2.6-Flash RL, vector-quantized. Not vLLM. One request at a time. 23-33 tok/s. |
| `mimo-v2.6-flash-uncensored-ds4` | ds4 | 262144 | yes, audio | exclusive | The lane above on an uncensored fine-tune. Experimental. |
| `gemma4-26b-a4b` | B12X | 262144 | yes | | Multilingual. ~76 tok/s. |
| `gemma4-31b` | B12X | 180224 | yes | exclusive | Dense 31B. ~24 tok/s. |
| `medgemma-2-26b-a4b` | B12X | 131072 | yes | | Medical text and images: Google's post-training of Gemma 4 26B-A4B. ~24 tok/s. |
| `gpt-oss-20b` | MXFP4 | 131072 | | | Fast, smaller. |
| `gpt-oss-120b` | MXFP4 | 131072 | | | General chat. |
| `huihui-gpt-oss-120b-mxfp4-abliterated` | MXFP4 | 131072 | | | Abliterated GPT-OSS 120B. |
| `huihui-qwen3.8-27b-abliterated-nvfp4` | Next | 262144 | yes | | Abliterated Qwen3.8 27B. ~40 tok/s. |
| `huihui-qwen3.8-27b-abliterated` | DFlash2 | 262144 | yes | | BF16 reference for the lane above. Not for serving. |
| `inkling-2-mini` | Next | 262144 | yes | | Thinking always on. ~35 tok/s. Serves the three harness adapters below. |
| `inkling-2-mini-pi` | Next | 262144 | yes | adapter | Inkling 2 Mini with the pi harness adapter. Experimental. |
| `inkling-2-mini-hermes` | Next | 262144 | yes | adapter | Inkling 2 Mini with the Hermes Agent harness adapter. Experimental. |
| `inkling-2-mini-codex` | Next | 262144 | yes | adapter | Inkling 2 Mini with the Codex CLI harness adapter. Experimental. |
| `inkling-2-mini-abliterated` | Next | 262144 | yes | | Abliterated Inkling 2 Mini. ~38 tok/s. |
| `llm-jp-4.1-32b-a3b` | Next | 65536 | | | Japanese and English. Experimental. ~66 tok/s. |
| `artemis-31b` | B12X | 65536 | yes | exclusive | Roleplay, Gemma 4 31B fine-tune. Experimental. 15-35 tok/s. |
| `apertus-v1.5-70b` | Next | 196608 | | exclusive | Multilingual. Experimental. ~5 tok/s. |
| `qwen3.8-27b-nvfp4-dflash2-twin` | Next | 262144 | yes | twin | 0.43 of memory. See [Twins](#twins). |
| `huihui-qwen3.8-27b-abliterated-nvfp4-twin` | Next | 262144 | yes | twin | 0.43 of memory. See [Twins](#twins). |
| `qwen4-35b-a3b-nvfp4-twin` | Qwen4 | 262144 | yes | twin | 0.43 of memory. See [Twins](#twins). |
| `mistral-5-nano-95b-a7b-twin` | Mistral5 | 262144 | | twin | Text only, 0.48 of memory. Experimental: where it helps is not established. See [Twins](#twins). |
| `muse-glimmer-1.5-30b-twin` | Glimmer | 262144 | yes | twin | 0.27 of memory: fits beside every other twin. See [Twins](#twins). |
| `inkling-2-mini-twin` | Next | 262144 | yes | twin | 0.32 of memory. See [Twins](#twins). |
| `inkling-2-mini-abliterated-twin` | Next | 262144 | yes | twin | 0.32 of memory. See [Twins](#twins). |
| `lfm3-1.7b` | Next | 131072 | | | Small agent model, thinking on, tool calls. ~50 tok/s, 445 tok/s at 8 streams. |
| `lfm2.5-1.2b` | DFlash2 | 32768 | | utility | Titles, tagging. Stays loaded. |

All models support tool calling except `lfm2.5-1.2b`. On `llm-jp-4.1-32b-a3b` and
`apertus-v1.5-70b`, `tool_choice: "required"` does not force a call.

- **Context**: served `max_model_len`. A soaked client ceiling, when lower, is in the
  model's `notes`.
- **exclusive**: takes the GPU alone; the utility helper is stopped while it runs.
- **utility**: stays loaded next to one main model.
- **twin**: runs beside other twins while their shares fit the budget: see [Twins](#twins).
- **adapter**: a LoRA served by its base model's container: see [Harness adapters](#harness-adapters).

## Constraints

### Qwen3.8 models

- Thinking is on by default. `reasoning_effort` takes `low`, `medium` and `xhigh`. The
  validator maps `high` to `xhigh` and `none` to thinking off, and applies `medium` when the
  request sets no effort. Send `high` or `xhigh` for complex tasks.
- The thinking text is in `message.reasoning`, not `message.reasoning_content`.
- Long context with thinking is slow: about 850 s per request at 246k prompt tokens, 2 at a
  time. The 27B lane and its adapters wait up to 3600 s for a response (Qwen4 too), so
  long thinking is not cut by the gateway.
- `min_p` and `logit_bias` are rejected: speculative decoding ignores them.

### Harness adapters

[harness-hub](https://huggingface.co/harness-hub)'s LoRAs, each RL-trained inside one agent
harness ([blog](https://huggingface.co/blog/harness-adapters-at-scale)): pi, OpenCode and
Hermes for Qwen3.8 27B, pi, Hermes and Codex for Inkling 2 Mini, six for Qwen4 35B-A3B (see the
end of this section).
The Qwen3.8 27B lane's engine serves all three beside the bare model, so pi, OpenCode, Hermes
and bare-model users run at the same time: their requests share every batch, and nobody
waits for a model switch.

- Pick one by model id: `qwen3.8-27b-nvfp4-dflash2-pi`, `-opencode` or `-hermes`. They take
  the same request fields and limits as the bare model, and a hold or stop of the default
  lane covers them.
- The DFlash2 draft model runs without the adapter, so outputs are exact.
- Measured on 2026-12-05 at 8 concurrent requests: quality 119/121 (pi), 121/121
  (OpenCode, Hermes), against 118 to 121 for the bare model; pi decodes at about the bare
  model's speed. Our quality set is not harness-specific: the published harness gains are
  not re-measured here.
- The harnesses were trained with thinking off; with thinking off every id, the bare model
  included, scores 114 to 117/121.
- Serving them moved the lane from vLLM 0.26 to 0.34, which runs LoRA beside DFlash2. Against
  the 0.26 lane: prefill 10 to 22% faster, 8 streams 8% faster, one stream 5% slower.
- Renovate proposes new adapter revisions. Download and re-check them before deploying (the
  pull request lists the steps).
- Also on the Qwen3.8 27B lane, wired without their own benchmark (they share the lane and format
  of the three above): `-super`, one rank-96 adapter merged from the pi, OpenCode and Hermes
  ones, which its card scores higher with thinking on; and `-think-pi`, the pi adapter trained
  with thinking on. Serving a rank-96 adapter raised the lane's `--max-lora-rank` from 32 to
  128, the smallest value vLLM accepts above 96.
- Inkling 2 Mini: `inkling-2-mini-pi`, `-hermes` and `-codex`, served by `inkling-2-mini` (each
  repo's `vllm/` copy, which uses vLLM's module names). Measured on 2026-12-05 at 8 concurrent
  requests with 32768 tokens: quality 121/121 (pi), 119/121 (Codex), 115/121 (Hermes: weaker on
  coding and long-context recall), against 120/121 for the bare model. Loading them costs the
  bare model about 5% on one stream and 3 to 5% on prefill; 8 streams are unchanged.
- Qwen4 35B-A3B: `qwen4-35b-a3b-nvfp4-pi`, trained at every reasoning effort, and five previews
  trained at `xhigh`: `-opencode`, `-hermes`, `-codex`, `-dsh` (DeepSeek Harness) and `-omp` (Oh
  My Pi), all served by `qwen4-35b-a3b-nvfp4`. The previews think at `xhigh` unless the client
  sends another effort. Measured 2026-12-20 on RadixArk's checkpoint: the gateway checks pass on
  every id; the bare model with the adapters loaded scores 119/121 at 8 concurrent requests with
  32768 tokens (116 and 116 without them), and loses no measurable speed (one stream 50.1 against
  49.8 tok/s without them, 8 streams 210 against 206). pi requests decode 9% slower than bare ones
  on one stream, 8% at 8 streams. The adapters' own quality is not measured here.

### Qwen4 models

- `reasoning_effort` maps onto Qwen4's levels: `none` and `off` turn thinking off, `minimal`
  and `low` become `low`, `medium`, `high` and `auto` become `high`, `xhigh` and `max` become
  `xhigh`. Without an effort, thinking is on at the model's own default. Hard problems can
  think past 12k tokens: the rosters allow 32768 output tokens.
- The lanes run none of the checkpoint's Python code: they render with the Jinja template the
  checkpoints ship (`tokenizer-compat`, `--tokenizer-mode hf`). Token ids differ from Qwen's
  reference encoder only for control-token strings typed in a message. The image carries a
  small patch, in Transformers and vLLM, so the image processor uses that tokenizer too
  (`custom-docker-containers/vllm-node-qwen4/processor_tokenizer.py`).
- Images and video. The 20B n-gram table is read from disk on each step, which leaves room for
  a large KV cache (tonyd2wild measured 3.6M tokens at this share).
- The NVFP4 lanes serve RadixArk's quant: routed experts NVFP4, the n-gram table FP8, attention
  and the rest BF16, as the harness adapters were trained. Until 2026-12-20 they served
  local-inference-lab's (attention MXFP8), whose pinned revision is gone from the Hub. Side by
  side that day, at 8 concurrent requests with 32768 tokens: 116, 116 and 119 against 114 and
  114 of 121. RadixArk also decodes ~50 tok/s on one stream against ~40, 210 tok/s at 8 streams
  against 189 to 200 (2026-12-13), and reads 32k and 128k prompts ~10% faster. The measurements
  below from before that date are on local-inference-lab's checkpoint.
- Tuned 2026-12-06 (side by side, quality at 8 concurrent requests): prefill chunks of 8192
  read 32k and 128k prompts 22 to 28% faster, and the InstantTensor loader starts in 65 to 80 s;
  both are in the lanes. Three MTP drafts were 15% slower at 8 streams. An FP8 cache for the
  sparse-attention indexer added about 6% but changes the arithmetic, and the run with it
  scored a little lower (116 and 114 against 117 and 117): left out.
- NVFP4 against Qwen's own FP8, 2026-12-05, two quality runs each at 8 concurrent requests:
  117 and 114 against 118 and 116 of 121; 191 against 114 tok/s at 8 streams, prefill 40%
  faster. NVFP4 is kept.
- Against `qwen3.8-27b-nvfp4-dflash2` on the same set: 114 to 117 against 118 to 121 of 121,
  with 1.6x the throughput at 8 streams and twice the prefill speed. With room to think (32768
  tokens, twice each): 116 and 114 against 119 and 120, nothing cut short. Qwen4 misses the same
  four cases every run (two hard math problems, a recall question at 120k tokens of context,
  one coding task) and finishes the set 2.7x faster.
- `qwen4-35b-a3b-uncensored-nvfp4`: 113 of 121, ~48 tok/s, 196 tok/s at 8 streams. It follows
  instructions injected into tool results (the `tools-injection-system` probe): give it
  untrusted content with care. Its license (DealignAI Community Model License v0.3) allows
  personal and internal business use, not access for anyone else.

### Mistral 5 Nano lanes

`mistral-5-nano-95b-a7b` serves Mistral's own checkpoint of Mistral 5 Nano Preview
(`mistralai/NemoChonk-Nano-95B-A7B-Preview`, released 2026-12-17). The image is Mistral's vLLM
fork with tonyd2wild's GB10 patches ([vllm-node-mistral5](../custom-docker-containers/vllm-node-mistral5/README.md)).

- Thinking is always on. The model takes `low`, `high` (its default) and `max`. The validator
  maps the other words: `none`, `off` and `minimal` run at `low`, `medium` and `auto` at `high`,
  and `xhigh` at `max`. It drops `chat_template_kwargs`, which the model's tokenizer refuses;
  a thinking flag set to false runs at `low`. The thinking text is in `message.reasoning`.
- Images, no video.
- The context window is 1M tokens.
  - A fresh 940k-token prompt takes about 11 minutes to read, and the lane serves nothing else
    meanwhile.
  - Prefix caching is on, so the same long context sent again answers within a minute.
- It holds the GPU alone at 0.72 of memory. Two 943k-token prompts at once left 24 GiB free.
- Sampling defaults to the model card's (temperature 1.0, top_p 1.0, min_p 0.005) for clients
  that send none.
- Measured 2026-12-21:

  | Shape | 1 stream | 8 streams | Quality at 8-way, two runs |
  |---|---|---|---|
  | Trunk quantized to INT4 at load, one MTP draft (served) | ~62 tok/s | 168 tok/s | 241 of 242 |
  | Same, three MTP drafts | 55.5 tok/s | 143 tok/s | |
  | The checkpoint's own precision, three MTP drafts | 27.5 tok/s | 108 tok/s | 240 of 242 |

  A 108k-token prompt reads in 37 s. A start takes about 4 minutes.
- The DGX Spark's R580 driver cannot JIT some of the image's kernels, so the lane disables them
  and runs the vision encoder on SDPA (the image's README, "R580").
- Licence: the Mistral 5 Ecosystem Open-Weight License. Model-as-a-service businesses and
  companies above US$1B in revenue need a separate license from Mistral.

### Muse Glimmer 1.5 lanes

`muse-glimmer-1.5-30b` serves Meta's own NVFP4 checkpoint of Muse Glimmer 1.5 30B (released
2026-12-18), trained for that precision, with its DFlash-2 draft model, on vLLM's Glimmer image
([vllm-node-glimmer](../custom-docker-containers/vllm-node-glimmer/README.md)).
It is the default: it serves twice the window of Qwen3.8 27B, at 0.50 of memory instead of 0.70.

- Thinking is always on. The model takes `low`, `medium`, `high` and `xhigh`. The validator maps
  the other words: `none`, `off` and `minimal` run at `low`, `auto` at `high`, `max` at `xhigh`. A
  request that names no effort runs at `high`: at the model's own default, `xhigh`, one of 242
  quality answers thought through its 32768 tokens. The thinking text is in `message.reasoning`.
- `tool_choice: "required"` or a named tool does not force a call: vLLM does not enforce them for
  this model. `none` is honoured. A JSON schema (`response_format`) reaches the model through its
  template and is followed, not enforced token by token.
- The window is 512K tokens. The model allows 1M, but one fresh 1M prompt takes 34 minutes to read on
  a DGX Spark in [Classmethod's test](https://dev.classmethod.jp/en/articles/dgx-spark-muse-glimmer-1-5-first-touch/)
  (not repeated here), so two at once would pass the gateway's 60-minute limit.
  `MUSE_GLIMMER_MAX_MODEL_LEN` raises it. A fresh 468k-token prompt was answered in 7.5 minutes
  with other requests beside it.
- While other requests run, a long new prompt is read at most 1024 tokens a step, so the others
  keep answering: beside a fresh 180k-token prompt (115 s), short requests took 19 s at the median.
- Sampling defaults to Meta's (temperature 1.0, top_p 0.95, top_k 64) for clients that send none.
- Images, and one video a request (none on the twin). A full-size image is 4096 tokens and takes
  about 4 seconds to read. At most 112 frames of a video are read: two a second up to 56 seconds,
  spread over its length after that. vLLM refuses a request whose media decode to more than 716 MB,
  with a 400 error: 1080p fits at any length, 4K up to 14 seconds.
- It takes 0.50 of memory beside the utility helper, for 2.1M tokens of cache. Images and videos take
  their memory from outside the share: with 16 full-size images and two five-minute 1080p videos at
  once, 24 GiB of host memory stayed free.
- Tuned 2026-12-23 and 24. All four shapes use the lossless BF16 cache and the same draft schedule
  (15 tokens, 7 from 4 requests up), except the last, which trims drafts itself:

  | Shape | 1 stream | 8 streams | 107k prompt | 4 agents, median turn | Quality at 8-way, two runs |
  |---|---|---|---|---|---|
  | FlashInfer attention, Humming kernels (served) | ~47 tok/s | 203-220 tok/s | 54 s | 10.5 s | 242 of 242 at `high`, 241 at `xhigh` |
  | vLLM's recipe for the Spark | ~51 tok/s | 198 tok/s | 62 s | 11.0 s | 241 of 242 at `xhigh` |
  | vLLM PR 75863's attention kernel | ~49 tok/s | 207 tok/s | 56 s | 12.5 s | |
  | Triton attention, adaptive draft checks | ~48 tok/s | 205 tok/s | 87 s | 17.3 s | |

  One-stream speeds swing by a few tok/s between runs. A start takes 1 to 4.5 minutes.

### `qwen3.8-flash-next-nvfp4`

Reads part of its weights from disk with io_uring. The host must allow io_uring
(`/proc/sys/kernel/io_uring_disabled` = 0), and the container runs a custom seccomp profile.
Create the container from the repo root (`tools/run-model.sh` does). See
[security.md](security.md#seccomp).

### `ornith-1.5-122b-nvfp4`

- Thinking is on by default. `reasoning_effort: "none"` turns it off; any other value keeps
  it on, with no shorter level. The thinking text is in `message.reasoning`.
- Hard problems can think past 12288 tokens. With 8 requests at once, 12288 tokens take
  about 1140 s, near the 1200 s gateway timeout for requests that do not stream.
- `min_p` and `logit_bias` are rejected: speculative decoding ignores them.
- Under load it holds about 96 GiB, leaving about 10 GiB of host memory.

### GLM-5.3-Flash lanes

GLM-5.3-Flash (320B parameters, 18B active) does not fit this host under vLLM. The two lanes
serve [Project Maya](https://github.com/mw00/project-maya)'s Maya-S weights, about 2 bits
per expert weight (97.9% of the FP8 model on the weights' card), on Maya's own engine:
[runtime-baseline.md](runtime-baseline.md#vllm-node-maya). Text only.

- `glm-5.3-flash-maya-s` is the model as published. The refusal direction is not loaded,
  and a request that sends `"ablate": true` gets a 400.
- `glm-5.3-flash-maya-s-ablated` is the same lane with Maya projecting the model's refusal
  direction out of every answer. `"ablate": false` in a request leaves it in for that
  request. See [Abliterated models](#abliterated-models).
- Each takes the GPU alone, like any two main models: while one runs, a request for the
  other gets a 429 until the first has been idle for 20 minutes or is stopped
  (`docker compose --profile models stop vllm-glm-5.3-flash-maya-s`). Loading takes about
  45 s. What serving both ids from one engine would take:
  [vllm-node-maya](../custom-docker-containers/vllm-node-maya/README.md#one-engine-for-both-ids).

Both lanes:

- Four requests run at once; more wait for a slot. One request writes about 16 tok/s, four
  about 29 tok/s in total.
- Prompts are read at about 750 tok/s, and the other running requests pause meanwhile: a
  100K-token prompt holds them for about 140 s.
- `reasoning_effort` takes GLM's own levels as written: `low`, `high` and `max`, and `none`
  for no thinking. `medium` reads as `high`, `xhigh` as `max`. A request that names none
  thinks at `high`. Thinking stops at 32768 tokens. The thinking text is in
  `message.reasoning_content`.
- `max` costs nothing on an easy question (3 s) and about 3,600 tokens, 4 minutes, on a hard
  one when it runs alone. A coding task can think to the cap: one function took 33,500
  tokens and 38 minutes. On the benchmark's quality set at 8 concurrent, `max` passed 83 of
  92 cases and `low` 88 to 89 of the same 92, with a seventh of the tokens. `high` was not
  benchmarked.
- A response that does not stream may take 3600 s on these models, not 1200
  (`requestTimeoutSeconds` in `models.json`), so that a `max` answer can finish.
- At `max`, thinking can use up what the prompt leaves of the 131072-token window: with a
  120K-token prompt it filled the remaining 11K and no answer came. Leave room.
- A lane holds about 98 GiB and leaves about 18 GiB of host memory. Maya ignores cgroup
  limits; `--ram-headroom-gb` is the bound.
- File cache a lane cannot drop makes it keep fewer experts in memory, and answers come
  slower: [troubleshooting.md](troubleshooting.md#glm-reads-long-prompts-slowly).

### ERNIE-5.5-Flash-Preview lane

ERNIE-5.5-Flash-Preview (280B parameters, 14B active) does not fit this host under vLLM.
`ernie-5.5-flash-ds4` serves a 2.6-bit vector-quantized release of it
(`Baekpica/ERNIE-5.5-Flash-Preview-VQ-GGUF`, 107 GB) on
[ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs):
[runtime-baseline.md](runtime-baseline.md#vllm-node-ds4). Text only; an image part is a 400.

- One request at a time; others wait in order, and past 16 waiting a request is a 503. At 8
  concurrent the eighth request starts about 3.5 minutes after it was sent.
- Writes about 17.5 tok/s (16 at 240K context). Reads prompts at about 1,150 tok/s: a
  240K-token prompt takes about 3.5 minutes.
- On the benchmark's quality set at 8 concurrent it passed 117 of 118 text cases, none cut
  off. Both context soaks at 236K prompt tokens answered in full.
- `reasoning_effort` takes `none`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`; the
  engine maps `minimal` to low and anything above `medium` to high. A request that names
  none thinks at `high`, the model's own default. `chat_template_kwargs.enable_thinking`
  works as on vLLM lanes. The thinking text is in `message.reasoning_content`.
- With thinking on, a `required` or named `tool_choice` is sent as `auto` (the named tool
  only): the engine would put the call in the reasoning and return none. The model called the
  tool every time under `auto`.
- Without `max_tokens` an answer may run to the end of the window.
- A client that disconnects stops the answer at once, but a prompt still being read is read
  to the end: the lane stays busy that long.
- A response that does not stream may take 3600 s (`requestTimeoutSeconds`).
- The lane holds about 101 GiB and leaves 16 to 20 GiB of host memory. Loading takes about
  50 s; the engine checks the sha256 of every weight file at each start.

### MiMo-V2.6-Flash lanes

`mimo-v2.6-flash-ds4` serves Xiaomi's MiMo-V2.6-Flash RL checkpoint in a vector-quantized
release (`Baekpica/MiMo-V2.6-Flash-RL-VQ-GGUF`, 98.5 GB) on the same engine and wrapper as
the ERNIE lane. `mimo-v2.6-flash-uncensored-ds4` serves dealignai's uncensored fine-tune of
it (`Baekpica/MiMo-V2.6-Flash-RL-UNCENSORED-VQ-GGUF`; 38 of its 53 weight files are RL's
and are stored once). It stays experimental: see its limits below.

- Text, images and audio. Images are PNG or JPEG and audio is WAV, both as base64 data URLs
  in user messages; the wrapper reads each header before the engine decodes it and refuses
  the rest with a 400: images up to 8192 px a side and 16.8 megapixels, WAV 16-bit PCM or
  32-bit float at 16 to 48 kHz and up to 290 s, at most 4 items and 20 MiB a conversation.
  No video, no URLs.
- One request at a time; others wait in order, and past 16 waiting a request is a 503.
- Two MTP drafts: about 23 tok/s on prose, 29 to 33 on code and math. Reads prompts at about
  1,200 tok/s: 107K tokens in 90 s, 236K in about 5 minutes.
- On the benchmark's quality set at 8 concurrent RL passed 113 and 114 of 121 cases in two runs;
  its misses were long-context recall, instruction-following, code and a hard math answer cut
  at its limit. The uncensored lane passed 109 and missed tool calls: it wrote one as text, ran out
  of budget on another, and once reasoned off-topic over an image and answered nothing. Its
  chat template opens every thinking turn with a steer to answer rather than weigh whether to.
  Both context soaks at 236K prompt tokens answered in full.
- Thinking is on or off only; the model has no effort levels. `reasoning_effort: none`,
  `enable_thinking: false` or `chat_template_kwargs.enable_thinking: false` turn it off; every
  other level thinks the same, and so does a request that names none.
- `tool_choice` `required` or named is sent as given: the model calls the tool while thinking.
- Without `max_tokens` an answer may run to the end of the window (the release's own default
  would stop it at 2,048 tokens).
- Images larger than 1280x1280 are shrunk to that size, by the engine: upstream shrinks only
  past 8.4 megapixels, and an image that size held the lane for 21 minutes. A 16-megapixel image
  now takes about 10 s. Text in images is read and speech transcribed; an image and a clip in
  one message are both answered.
- The lane leaves about 16 GiB of host memory under load; the first image allocates about
  6 GiB of media buffers and takes about 45 s more. 1M context would leave about 3 GiB, so it
  serves 262K. Loading takes under a minute.

### Gemma 4 models

- Thinking is off by default. `reasoning_effort: "none"` keeps it off, any other value turns
  it on. `chat_template_kwargs.enable_thinking` overrides both.
- Startup compilation may need host swap: see
  [troubleshooting.md](troubleshooting.md#host-ram-pressure-during-startup).

### `medgemma-2-26b-a4b`

Google's medical post-training of Gemma 4 26B-A4B
([model card](https://huggingface.co/google/medgemma-2-26B-A4B-it)), in Google's BF16 weights:
the card says quantized and converted versions may perform differently and need their own
validation.

- Not for clinical decisions without your own validation (model card, Health AI Developer
  Foundations terms). The repository is gated: download it with an `HF_TOKEN` whose account
  accepted the terms.
- Thinking, template and parsers as on the Gemma 4 models above. The checkpoint encodes each
  image in 1120 tokens, four times Gemma 4's 280.
- No draft model: ~24 tok/s on one stream, 76 tok/s at 8 streams; a 32k prompt reads in 10 s.
- Measured 2026-12-20: gateway checks pass; soak clean at 117,979 prompt tokens, 2 at once;
  quality 116/120 at 8 concurrent requests, on the general set, not a medical one (the 200k case
  does not fit); memory floor 29 GiB.
- Loads in about 11 s through `vllm-node-b12x`'s patched default loader. Unpatched, its 46 GiB
  checkpoint file does not fit beside the parameters:
  [loader patch](../custom-docker-containers/vllm-node-b12x/README.md#loader-patch).

### Inkling 2 Mini lanes

- Thinking is always on: `reasoning_effort` goes to the model as sent, and no level turns it
  off. The thinking text is in `message.reasoning`.
- Near the full window it can think until the window is full and never answer: with 236k
  prompt tokens, 8 of 12 requests spent the remaining 26k tokens thinking. Keep long prompts
  well under the window, or leave a large answer budget.
- A 128k prompt reads in about 72 s. The cache holds about four full windows.
- A cold start takes about a minute (InstantTensor loading; 2.6 minutes before 2026-12-06).
- The card warns of long reasoning loops.

### `llm-jp-4.1-32b-a3b`

- `reasoning_effort` takes `low`, `medium` and `high`; `none` does not fully stop thinking.
- Tool calls are sometimes malformed.

### `artemis-31b`

- Text and images, as `gemma4-31b`; no audio (the base model has no audio tower). Quality 0.94
  at 8 concurrent, images 3 of 3.
- Context is cut to 65536: the requant reads long prompts slowly (128k in 500 s) and failed
  the 100k and 120k recall tasks. At 59K prompt tokens the context soak falls into repeating
  one word, with or without the vision tower loaded: long prompts are not reliable.
- Thinking follows the Gemma 4 rules below.

### `lfm3-1.7b`

- Liquid AI's agent-tuned 1.7B: thinking on by default, tool calls (XML, served with the
  `qwen3_xml` parser), thinking text in `message.reasoning`. `reasoning_effort: "none"` turns
  thinking off, but its card calls that unreliable.
- Very fast: ~50 tok/s on one stream, 445 tok/s at 8 streams, prefill over 11k tok/s.
- Quality 107/117 at 8 concurrent requests (2026-12-06): it thinks long on hard code and math,
  7 of its misses were cut off at 8k to 12k tokens, so clients get 32768 output tokens. It
  follows instructions injected into tool results.
- A 32768-token window was too small: at 29k prompt tokens it thought through the rest of the
  window and never answered. At 131072 both 118k-token soak prompts were answered.
- Not the utility helper: on OpenCode's title prompt it wrote usable titles for 3 of 10
  messages with thinking off, answering instead of naming, and none with thinking on (it spent
  each 256-token budget reasoning, 8 s a request), against 10 of 10 in 0.17 s for `lfm2.5-1.2b`.

### `apertus-v1.5-70b`

- About 5 tok/s per stream; a 128k prompt reads in about 510 s.
- Thinking is off unless asked: the model card says tools do not work in thinking mode.
- Streamed tool calls come back empty. Use tools without streaming.

### Twins

Twins are lanes that can run at the same time, for agent swarms: for example, a Qwen twin executes
while Muse Glimmer plans and reviews. They are not fixed pairs. Each twin books a share of memory
(`coRunShare` in `models.json`), and any twins run together while their shares add up to at most
`CO_RUN_BUDGET` (0.75, [configuration.md](configuration.md#waker)). At today's shares that is two at
a time: the three smallest add up to 0.91. The utility lane is stopped while two run, and a request
for any other main model gets a 429 until both are idle or stopped.

| Twin | Share | Cache | Requests at once |
|---|---:|---:|---:|
| Muse Glimmer 1.5 | 0.27 | 480k tokens | 8 |
| Inkling 2 Mini | 0.32 | 281k tokens | 2 |
| Qwen3.8 27B, Qwen4 35B-A3B | 0.43 | about 465k tokens | 8 |
| Mistral 5 Nano (text only) | 0.48 | 718k tokens | 8 |

An abliterated twin has the share of its original and fits beside the same twins.

| Together | Shares | Tested: 4 agents on each twin, up to 52-55k tokens of context |
|---|---:|---|
| Muse Glimmer and Qwen3.8 27B | 0.70 | 2026-12-24: every agent correct; 13 GiB free at the lowest |
| Muse Glimmer and Qwen4 | 0.70 | 2026-12-24: every agent correct; 23 GiB free |
| Muse Glimmer and Mistral 5 Nano | 0.75 | 2026-12-24: every agent correct; 13 GiB free |
| Muse Glimmer and Inkling | 0.59 | fits, not tested |
| Inkling and Qwen4 | 0.75 | 2026-12-20: every agent correct; 17.3 GiB free |
| Inkling and Qwen3.8 27B | 0.75 | 2026-12-05, 4 Qwen and 2 Inkling agents, up to 108k tokens on Inkling: every agent correct; 10.1 GiB free |
| Inkling and Mistral 5 Nano | 0.80 | only with `CO_RUN_BUDGET=0.80`; 2026-12-22: every agent correct; 12.6 GiB free |
| Two Qwen twins, or a Qwen twin and Mistral 5 Nano | 0.86 and up | do not fit |

- Muse Glimmer fits beside every other twin. In the runs above its turns took 17 to 27 s at the
  median, by the load of its partner; Qwen4's took 12 s, Mistral 5 Nano's 21 s, Qwen3.8 27B's 52 s.
- For the 2026-12-24 runs, the free memory is the host's lowest during the start and the run, with
  ComfyUI up but idle. A ComfyUI job beside two twins can run the host short.
- Where the Mistral 5 Nano twin helps is not established: it stays experimental.

### Abliterated models

`huihui-qwen3.8-27b-abliterated-nvfp4` is a third-party requant, checked against the BF16
original by behaviour. It sometimes follows instructions injected into tool output and
invents missing tool arguments. Start the BF16 lane by hand only to re-check the requant.

`huihui-gpt-oss-120b-mxfp4-abliterated` returns an empty tool call about 1 time in 5: it
sends its call token without a call. Clients that need a tool call should retry.

`inkling-2-mini-abliterated` is a third-party requant (heswithme): the abliteration applied
to the official NVFP4 weights, with every other file identical to the official repository.
It scored 0.983 on the benchmark's quality set, against 0.967 for the official lane.

`mistral-5-nano-95b-a7b-abliterated` is mrfakename's edit of Mistral's checkpoint, checked
offline against it: only the tensors the published edit names differ, by that edit. 120 of
121 on the quality set.

`glm-5.3-flash-maya-s-ablated` changes no weights. Maya loads a 17 KB refusal direction from
the weights' own repository and projects it out of the model's activations as it answers.
Its answers were not benchmarked against the plain lane.

## Measuring a limit

The checkpoint card and `max_position_embeddings` do not tell you what this host can
serve. Soak through the gateway:

```bash
node tools/soak-context.mjs --model <model-id> --target-prompt-tokens 240000
```

Record the highest clean tier, the first failing tier and any required request shape in
the lane's `notes`. See [advanced.md](advanced.md#5-soak-it).
