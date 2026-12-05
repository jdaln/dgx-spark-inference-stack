# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# vLLM's day-0 build for Qwen4 (vllm-project/vllm#71659, not merged at the Qwen4 release), arm64,
# pinned by digest: the build tonyd2wild measured on a DGX Spark. The entrypoint is cleared
# because the lanes' commands start with `vllm serve` themselves.
FROM vllm/vllm-openai@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286
# One fix in two places (Transformers, vLLM): the image processor uses the lane's tokenizer
# instead of loading the checkpoint's, which is Python code from the checkpoint. The script
# patches on exact matches and checks the behaviour; either failing stops the build.
COPY vllm-node-qwen4/processor_tokenizer.py /opt/vllm-node-qwen4/processor_tokenizer.py
RUN --network=none python3 -I /opt/vllm-node-qwen4/processor_tokenizer.py
ENTRYPOINT []
