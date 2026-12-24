# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# The upstream helper's B12X build, tagged vllm-node-b12x-base (README), plus a local patch.
FROM vllm-node-b12x-base
# vLLM's default safetensors loader yields copies, not views of the checkpoint's file mapping:
# on GB10 a GPU copy from the mapping holds every page read until the file closes. Only lanes on
# the default loader use this path. The script patches on an exact match and checks the
# behaviour; either failing stops the build.
COPY vllm-node-b12x/safetensors_private_copy.py /opt/vllm-node-b12x/safetensors_private_copy.py
RUN --network=none python3 -I /opt/vllm-node-b12x/safetensors_private_copy.py
