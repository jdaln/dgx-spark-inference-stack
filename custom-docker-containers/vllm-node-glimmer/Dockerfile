# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# vLLM's own build for Muse Glimmer 1.5 (tag muse-glimmer-15: vllm-project/vllm#75696 and #76086,
# in no release yet), arm64, on CUDA 13.0, which the DGX Spark's R580 driver runs. Pinned by
# digest. The entrypoint is cleared because the lanes' commands start with `vllm serve`
# themselves.
FROM vllm/vllm-openai@sha256:7c2f42c2f79cecbca77046bd57f0c61c43295b1d7d48cf63148d7b190f49940f
# The parts the lanes name: the model, its DFlash-2 draft model and the parsers.
RUN --network=none python3 -I - <<'PY'
from importlib.metadata import version
from vllm.model_executor.models.registry import ModelRegistry
from vllm.reasoning import ReasoningParserManager
from vllm.tool_parsers import ToolParserManager
assert version("vllm").startswith("0.36.0rc1.dev494+g3f8ad8ccd"), version("vllm")
known = ModelRegistry.get_supported_archs()
for arch in ("MuseGlimmerForConditionalGeneration", "DFlashMuseGlimmerAssistantModel"):
    assert arch in known, arch
assert ReasoningParserManager.get_reasoning_parser("muse_glimmer")
assert ToolParserManager.get_tool_parser("muse_glimmer")
print("vllm-node-glimmer: model, draft model and parsers present")
PY
# Text arguments of tool calls stay text ("546382", "true"): the parser follows the tool's schema.
COPY vllm-node-glimmer/text_arguments.py /opt/vllm-node-glimmer/text_arguments.py
RUN --network=none python3 -I /opt/vllm-node-glimmer/text_arguments.py
ENTRYPOINT []
