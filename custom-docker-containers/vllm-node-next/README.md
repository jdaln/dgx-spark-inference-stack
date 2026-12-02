# `vllm-node-next`

Image for the `inkling-2-mini*` lanes, `apertus-v1.5-70b` and `llm-jp-4.1-32b-a3b`. Inkling and Apertus need a newer vLLM
than the tuned `vllm-node-dflash2` and `vllm-node-b12x` images carry:

- Inkling 2 Mini (`inkling2_loop`) is in vLLM `main` from v0.35 on, which is not released yet.
- Apertus 1.5 (`apertus1p5`) is in the open upstream PR vllm-project/vllm#50496, vendored here
  as `apertus-1.5-pr50496.patch` (the PR at a fixed head commit, from its merge base).

The image is upstream vLLM `main` at a pinned commit plus that patch, built by the upstream
helper from a local checkout, so there is no Dockerfile here. FlashInfer comes from the
helper's prebuilt wheel, recorded by hash in `build-metadata.yaml`.

## Build

```bash
git clone https://github.com/eugr/spark-vllm-docker tmp/spark-vllm-docker-next 2>/dev/null || \
  git -C tmp/spark-vllm-docker-next fetch origin
git -C tmp/spark-vllm-docker-next checkout <upstream_commit from build-metadata.yaml>
bash custom-docker-containers/vllm-node-dflash2/fetch-tiktoken.sh tmp/spark-vllm-docker-next
git -C tmp/spark-vllm-docker-next apply "$PWD/custom-docker-containers/vllm-node-next/next-build.patch"

# A full (not partial) clone: the helper re-clones it.
git clone https://github.com/vllm-project/vllm tmp/vllm-next
git -C tmp/vllm-next checkout -B next-apertus <vllm_base_commit from build-metadata.yaml>
git -C tmp/vllm-next apply "$PWD/custom-docker-containers/vllm-node-next/apertus-1.5-pr50496.patch"
git -C tmp/vllm-next add -A
git -C tmp/vllm-next -c user.name=local -c user.email=local@localhost commit -m "Apertus 1.5"
git -C tmp/vllm-next apply "$PWD/custom-docker-containers/vllm-node-next/apertus-config-dict.patch"
git -C tmp/vllm-next add -A
git -C tmp/vllm-next -c user.name=local -c user.email=local@localhost commit -m "Apertus 1.5: dict sub-configs"

(cd tmp/spark-vllm-docker-next && bash build-and-copy.sh -t vllm-node-next \
  --vllm-source-dir "$PWD/../vllm-next" -j 8)
```

`-j 8` keeps the compile's memory well inside what the host has free; watch
`MemAvailable` while it runs, as other workloads share the pool.

Check that the build registers both architectures before downloading weights. This prints
`True True`:

```bash
docker run --rm --entrypoint python3 vllm-node-next -c \
  "from vllm.model_executor.models.registry import ModelRegistry as R; a = R.get_supported_archs(); \
   print('Inkling2LoopForConditionalGeneration' in a, 'Apertus1p5ForConditionalGeneration' in a)"
```

## Moving to a release

Once a vLLM release includes both models (Apertus 1.5 when #50496 merges), rebuild from
the release tag without the patch, then rerun the lanes' checks. The tuned Qwen and Gemma
lanes stay on their own images until a release is benchmarked against them with
`tools/run-variant.sh --image`.

## The build patch

`next-build.patch` makes two changes, as `vllm-node-b12x`'s patch does. It copies the tiktoken
encodings from `tiktoken_encodings/` (fetched and sha256-checked by `fetch-tiktoken.sh`) instead
of downloading them mid-build. And it drops the helper's Rust toolchain install: the
toolchain's download hosts are not reachable from this build network. vLLM then skips its
optional Rust frontend (`vllm-rs`), which no lane uses; on this commit it is the only Rust
part, and no Python code imports one.

## The Apertus config patch

`apertus-config-dict.patch` makes the PR's `_init_component_model` accept a sub-config that
arrives as a plain dict. The PR's model code reads `vision_tokenizer_config` and
`audio_tokenizer_config`, which transformers 5.24 does not map (it maps `vision_config` and
`audio_config`), so checkpoints made with the older keys, such as the onprem-ai requant, failed
with `'dict' object has no attribute 'to_dict'`. Drop it once the upstream PR settles the names.
