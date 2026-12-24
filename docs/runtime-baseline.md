# Runtime baseline

The nine runtime images and how to build them. A model starts only if its image exists
locally. `bash tools/download-weights.sh --list` shows which images are built.

| Image | Override | Models | Build |
|---|---|---|---|
| `vllm-node-mxfp4` | `VLLM_TRACK_IMAGE_MXFP4` | The three GPT-OSS models | One Dockerfile, about 20 minutes |
| `vllm-node-dflash2` | `VLLM_TRACK_IMAGE_DFLASH2` | `ornith-1.5-122b-nvfp4`, `huihui-qwen3.8-27b-abliterated` (the BF16 reference), `lfm2.5-1.2b` | Upstream helper, from its prebuilt vLLM wheel |
| `vllm-node-next` | `VLLM_TRACK_IMAGE_NEXT` | `qwen3.8-27b-nvfp4-dflash2` with its harness adapters and its twin, `huihui-qwen3.8-27b-abliterated-nvfp4` and its twin, the four Inkling 2 Mini models, `lfm3-1.7b`, `llm-jp-4.1-32b-a3b`, `apertus-v1.5-70b` | Upstream helper, compiles vLLM main with the Apertus patch |
| `vllm-node-b12x` | `VLLM_TRACK_IMAGE_B12X` | `qwen3.8-flash-next-nvfp4`, `gemma4-26b-a4b`, `gemma4-31b`, `artemis-31b`, `medgemma-2-26b-a4b` | Upstream helper, about 25 minutes with a cached FlashInfer wheel |
| `vllm-node-maya` | `VLLM_TRACK_IMAGE_MAYA` | `glm-5.3-flash-maya-s`, `glm-5.3-flash-maya-s-ablated` | One Dockerfile, about 15 minutes |
| `vllm-node-ds4` | `VLLM_TRACK_IMAGE_DS4` | `ernie-5.5-flash-ds4`, `mimo-v2.6-flash-ds4`, `mimo-v2.6-flash-uncensored-ds4` | One Dockerfile, about 15 minutes |
| `vllm-node-qwen4` | `VLLM_TRACK_IMAGE_QWEN4` | `qwen4-35b-a3b-nvfp4`, its uncensored counterpart and its twin | One Dockerfile on vLLM's day-0 Qwen4 image, a minute |
| `vllm-node-mistral5` | `VLLM_TRACK_IMAGE_MISTRAL5` | The Mistral 5 Nano models | One Dockerfile on the vLLM-Omni nightly image, about 10 minutes |
| `vllm-node-glimmer` | `VLLM_TRACK_IMAGE_GLIMMER` | The Muse Glimmer models | One Dockerfile on vLLM's own Glimmer image, a minute |

The upstream helper is [eugr/spark-vllm-docker](https://github.com/eugr/spark-vllm-docker),
pinned to a commit. The four vLLM builds need `docker login nvcr.io` first.

## `vllm-node-mxfp4`

From the repo root, after the tokenizer download in the [README](../README.md#2-download-the-gpt-oss-tokenizer-files):

```bash
docker build -t vllm-node-mxfp4 -f custom-docker-containers/vllm-node-mxfp4/Dockerfile .
```

## `vllm-node-dflash2`, `vllm-node-b12x` and `vllm-node-next`

Steps and pinned commits:

- [custom-docker-containers/vllm-node-dflash2/README.md](../custom-docker-containers/vllm-node-dflash2/README.md)
- [custom-docker-containers/vllm-node-b12x/README.md](../custom-docker-containers/vllm-node-b12x/README.md)
- [custom-docker-containers/vllm-node-next/README.md](../custom-docker-containers/vllm-node-next/README.md)

## `vllm-node-maya`

Not vLLM: [Project Maya](https://github.com/mw00/project-maya)'s engine and server, with the
dashboard, downloader, update check and MCP client removed. From the repo root:

```bash
docker compose --profile models build vllm-glm-5.3-flash-maya-s
```

Pins, build gates and the upgrade steps:
[custom-docker-containers/vllm-node-maya/README.md](../custom-docker-containers/vllm-node-maya/README.md).

## `vllm-node-ds4`

Not vLLM: [ds4-dfm-rs](https://github.com/Baekpica/ds4-dfm-rs)'s server, on loopback
behind the `ds4-lane` wrapper. From the repo root:

```bash
docker compose --profile models build vllm-ernie-5.5-flash-ds4
```

Pins, build gates and what the wrapper does:
[custom-docker-containers/vllm-node-ds4/README.md](../custom-docker-containers/vllm-node-ds4/README.md).

## `vllm-node-qwen4`

vLLM's day-0 Qwen4 image (`vllm/vllm-openai:qwen4`, vLLM PR 71659), pinned by digest, plus
one patch in two places applied at build time: the image processor uses the lane's tokenizer
instead of loading the checkpoint's Python one. The build applies it only on exact matches
and checks it works. From the repo root:

```bash
docker compose --profile models build vllm-qwen4-35b-a3b-nvfp4
```

Pins and the patch: [custom-docker-containers/vllm-node-qwen4/](../custom-docker-containers/vllm-node-qwen4/).

## `vllm-node-mistral5`

Mistral's vLLM fork for Mistral 5 Nano, at a pinned commit, with tonyd2wild's GB10 patches, on
the vLLM-Omni nightly image those patches were measured on (pinned by digest). The fork's
compiled kernels come from vLLM's nightly image of the commit its install names. Only the fork's
own extra packages come from PyPI, as hashed wheels. Patching, the install and the build gates
run without network. About 10 minutes once both base images are pulled. From the repo root:

```bash
docker compose --profile models build vllm-mistral-5-nano-95b-a7b
```

Pins, patches and gates: [custom-docker-containers/vllm-node-mistral5/](../custom-docker-containers/vllm-node-mistral5/).

## `vllm-node-glimmer`

vLLM's own image for Muse Glimmer 1.5 (`vllm/vllm-openai:muse-glimmer-15`: vLLM PRs 75696 and
76086, in no release yet), pinned by digest, plus one patch: text arguments of a tool call stay
text instead of turning into numbers or booleans. The build applies it only on an exact match and
checks it works. From the repo root:

```bash
docker compose --profile models build vllm-muse-glimmer-1.5-30b
```

Pins and the patch: [custom-docker-containers/vllm-node-glimmer/](../custom-docker-containers/vllm-node-glimmer/).

## Memory

GPU and system RAM are one pool. The utility helper fits next to one main model; two main
models do not. When a large model dies during load, check memory headroom before the
image. `tools/run-model.sh` applies the waker's rules: it stops other main models, and stops
the utility helper for an exclusive model.

The Maya lane has no memory share. It takes what is available at its start, less its
`--ram-headroom-gb`. The ds4 lanes have none either: their engine refuses to start short of
what it needs, and leaves `--mem-floor-gb` free.
