# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# Mistral 5 Nano (NemoChonk) on one DGX Spark (aarch64, GB10, sm_121): Mistral's vLLM fork with
# tonyd2wild's GB10 patches, on the vLLM-Omni nightly image those patches were measured on, with
# the compiled kernels of the vLLM commit the fork's install names. Build context:
# custom-docker-containers/. README.md has the command.
#
# Pinned inputs are fetched first; every step that runs the fork's code has no network
# (RUN --network=none). The image is built only if the gates at the end pass.

# torch 2.14.0+cu132, FlashInfer 0.7.6.post1 with its sm121a JIT cache, Humming kernels.
ARG BASE_IMAGE=vllm/vllm-omni:nightly-f6e0087788a977e906200deb77e2605f5a9ca5d1@sha256:83ed4af2c538c67cb594874f64ab6eec0dcdde577f084cc99193a55d3d2c8c71
# vLLM main at the commit whose precompiled kernels the fork's install takes
# (VLLM_PRECOMPILED_WHEEL_COMMIT on the model card). Its nightly image holds that wheel,
# installed; wheels.vllm.ai is not reachable from this build.
ARG KERNELS_IMAGE=vllm/vllm-openai:nightly-5443de9e975463966b139b7d0432f074b3f0cfc2@sha256:dcf6956985060928409ca5a818d8de1a0e40a3c907231ed7ebab1806f15e31e2
ARG FORK_REPO=https://github.com/mistral/Mistral5-NemoChonk-Preview.git
ARG FORK_SHA=16916ca8d880553d3fa46e40715654c1b6d2f2c3

# ---- kernels: the installed vLLM package at the wheel commit, zipped as the wheel the fork's
# setup.py extracts its compiled files from (no network) ----------------------------------------
FROM ${KERNELS_IMAGE} AS kernels
RUN --network=none python3 -I -c 'import importlib.util, os, zipfile; \
root = os.path.dirname(list(importlib.util.find_spec("vllm").submodule_search_locations)[0]); \
z = zipfile.ZipFile("/vllm-kernels.whl", "w", zipfile.ZIP_STORED); \
[z.write(os.path.join(d, f), os.path.relpath(os.path.join(d, f), root)) for d, _, fs in os.walk(os.path.join(root, "vllm")) for f in fs]; \
z.close()'

# ---- source: the fork at its pinned commit (network) ------------------------------------------
FROM ${BASE_IMAGE} AS source
ARG FORK_REPO
ARG FORK_SHA
COPY --chmod=0755 vllm-node-mxfp4/fetch-pinned.sh /usr/local/bin/fetch-pinned
RUN --mount=type=cache,id=pinned-mistral5,target=/cache/pinned/mistral5 \
    fetch-pinned "$FORK_REPO" "$FORK_SHA" /opt/vllm-mistral5 /cache/pinned/mistral5

# ---- python: the build tools and the packages the fork needs beyond the base image, from
# hashed wheels only (network) ------------------------------------------------------------------
FROM source AS python
COPY vllm-node-mistral5/requirements.lock /opt/vllm-node-mistral5/requirements.lock
RUN python3 -m venv --system-site-packages /opt/venv && \
    /opt/venv/bin/pip install --no-cache-dir --require-hashes --only-binary :all: --no-deps \
        -r /opt/vllm-node-mistral5/requirements.lock

# ---- build: patch the fork and install it on the precompiled kernels (no network) -------------
FROM python AS build
COPY vllm-node-mistral5/patches/ /opt/vllm-node-mistral5/patches/
RUN --network=none --mount=type=bind,from=kernels,source=/vllm-kernels.whl,target=/tmp/vllm-kernels.whl \
    cd /opt/vllm-mistral5 && \
    git apply --verbose /opt/vllm-node-mistral5/patches/all_patches.diff && \
    VLLM_USE_PRECOMPILED=1 VLLM_PRECOMPILED_WHEEL_LOCATION=/tmp/vllm-kernels.whl \
        /opt/venv/bin/pip install --no-cache-dir --no-index --no-deps --no-build-isolation -e .
# The editable install's finder loses to the base image's own vLLM: the fork goes first on the
# path. The base image's vLLM-Omni and LMCache plugins stay unloaded.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/opt/vllm-mistral5 \
    VLLM_PLUGINS= \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True
# GB10 loader fix shared with vllm-node-b12x (its README, "Loader patch"): the default loader,
# which --load-format mistral uses, hands out copies, not views of the file mapping.
COPY vllm-node-b12x/safetensors_private_copy.py /opt/vllm-node-mistral5/safetensors_private_copy.py
RUN --network=none python3 -P -s /opt/vllm-node-mistral5/safetensors_private_copy.py

# ---- gates (no network) -----------------------------------------------------------------------
COPY vllm-node-mistral5/gates.py /opt/vllm-node-mistral5/gates.py
RUN --network=none python3 -P -s /opt/vllm-node-mistral5/gates.py
ENTRYPOINT []
