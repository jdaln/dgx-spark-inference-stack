# vllm-node-mistral5

Mistral's vLLM fork for Mistral 5 Nano (`mistralai/NemoChonk-Nano-95B-A7B-Preview`), on one
DGX Spark, for the Mistral 5 Nano lanes. The fork
([mistral/Mistral5-NemoChonk-Preview](https://github.com/mistral/Mistral5-NemoChonk-Preview),
linked from the model card) targets Hopper and datacenter Blackwell; tonyd2wild's patches
([Mistral5-NemoChonk-Nano-DGX-Spark](https://github.com/tonyd2wild/Mistral5-NemoChonk-Nano-DGX-Spark))
route GB10 (sm_121) to kernels it has. The image is that study's setup, pinned and built offline.

## Build

From the repo root, on the Spark:

```bash
docker compose --profile models build vllm-mistral-5-nano-95b-a7b 2>&1 | tee tmp/checks/build-mistral5.log
```

The build context is `custom-docker-containers/`. Inputs are pinned in the `Dockerfile`:

- the runtime base, the vLLM-Omni nightly image the patches were measured on (torch 2.14.0+cu132,
  FlashInfer 0.7.6.post1 with its sm121a JIT cache, Humming kernels), by digest;
- the fork, by commit (`fetch-pinned`);
- the fork's compiled files. Its install takes them from the precompiled wheel of vLLM main at
  `5443de9e`, which wheels.vllm.ai serves and this build cannot reach. vLLM's nightly image of
  that commit holds the same wheel, installed: the build zips that package (digest-pinned) into
  the wheel layout the fork's `setup.py` extracts its compiled files from
  (`VLLM_PRECOMPILED_WHEEL_LOCATION`);
- the packages the fork needs beyond the base image: hashed wheels from `requirements.lock`.

Patching, the install and the gates run with `RUN --network=none`.

| Gate | What it proves |
|---|---|
| `git apply` | The patch applies to the pinned fork exactly, no fuzz. |
| `safetensors_private_copy.py` | The GB10 loader fix (vllm-node-b12x, "Loader patch") is in, and loads copies. |
| `gates.py` | `import vllm` loads the fork with the wheel commit's compiled files; the GB10 routes are in the source; the registry knows Mistral 5 (text, vision, MTP); the OpenAI server imports offline. |

The base image's own vLLM stays installed: the fork goes first on `PYTHONPATH`, and
`VLLM_PLUGINS` is empty so its vLLM-Omni and LMCache plugins do not load.

## The patches

`patches/all_patches.diff` is tonyd2wild's combined patch at commit `340d87d6`
(Apache-2.0; `patches/NOTICE` is theirs), unchanged:

| File | Change |
|---|---|
| `nvidia/moe.py`, `nvidia/mxfp4_routed_experts.py` | SM12x takes the Humming MoE backend and the Hopper route for the MXFP4 experts (the fork's Blackwell path needs tcgen05, which GB10 lacks). |
| `nvidia/sparse_mqa.py` | The sparse-MQA backend accepts compute capability 12 (Triton kernels); the MTP draft steps run in one CUDA graph. |
| `kernels/linear/__init__.py` | A kernel named in `VLLM_DISABLED_KERNELS` cannot be forced (Marlin on R580). |
| `nvidia/fp8_scales.py`, `nvidia/model.py`, `online/int4.py`, `logits_processor.py` | Opt-in online re-quantization of the trunk at load (`VLLM_ML5_*`): the variants below. Off by default. |
| `nvidia/mlp.py`, `fused_humming_moe.py` | The experts' clamped ReLU² in one Triton kernel, bit-exact. |
| `prompt_logprob.py` | A smaller chunk for prompt logprobs: about 2 GiB less at warmup. |

## R580

The Spark's DGX OS driver, R580, runs CUDA 13.0 code. The image's CUDA 13.2 builds ship some
kernels as PTX only, which that driver cannot JIT (`cudaErrorUnsupportedPtxVersion`): Marlin,
and the vision encoder's FlashAttention. The lanes set `VLLM_DISABLED_KERNELS` (Marlin, and
kernels that are slower on GB10) and `--mm-encoder-attn-backend TORCH_SDPA`.

## Updating

Upstream vLLM merged Mistral 5 after v0.35 (vllm-project/vllm#75326, and #75682 for DGX Spark,
tested on a driver newer than R580). Once a release carries it, try that release's image: no
fork, no patches, measured against this one with `tools/bench-lane.mjs`.
