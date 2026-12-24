# vllm-node-glimmer

vLLM's own build for Muse Glimmer 1.5 (`vllm/vllm-openai:muse-glimmer-15`), on one DGX Spark,
for the Muse Glimmer lanes. It carries the model's two changes to vLLM
([#75696](https://github.com/vllm-project/vllm/pull/75696) and
[#76086](https://github.com/vllm-project/vllm/pull/76086)), which are in no vLLM release yet.

## Build

From the repo root, on the Spark:

```bash
docker compose --profile models build vllm-muse-glimmer-1.5-30b 2>&1 | tee tmp/checks/build-glimmer.log
```

The base image is pinned by digest. It is arm64 and built for CUDA 13.0, which the DGX Spark's
R580 driver runs. The build clears the entrypoint and checks, with no network, that the vLLM
version is the one measured here and that it has the model, its DFlash-2 draft model and the
`muse_glimmer` parsers.

## Patch

`text_arguments.py`: vLLM's Glimmer tool parser decodes every argument as JSON, whatever the tool's
schema says, so a text argument such as `"546382"` or `"true"` reaches the client as a number or a
boolean. Its parent class follows the schema unless a flag says otherwise; the script flips that
flag, on an exact match, and checks text, number, boolean and list arguments in a fresh
interpreter. Either failing stops the build.

## Updating

Once a vLLM release (0.36 or later) lists Muse Glimmer 1.5, compare the lane on that release's
image with this one (`lane-tuning` skill), then pin the winner's digest here and in
`build-metadata.yaml`.
