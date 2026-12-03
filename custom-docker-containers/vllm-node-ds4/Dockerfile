# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# ds4-dfm-rs's server for one hardened lane on a DGX Spark (aarch64, GB10, sm_121).
# Build context: custom-docker-containers/. README.md has the command.
#
# Pinned inputs are fetched first: the source by commit, the crates by the checksums in its
# Cargo.lock. Every step that runs upstream code or builds from it has
# no network (RUN --network=none). The image is built only if the gates at the end pass.

ARG CUDA_DEVEL_IMAGE=nvidia/cuda:13.0.2-devel-ubuntu24.04@sha256:5dc1bca23d05bd37b011be68ec470c03b403a5da07ec3a86e41af9470e9d0cc6
ARG CUDA_RUNTIME_IMAGE=nvidia/cuda:13.0.2-runtime-ubuntu24.04@sha256:6a0e31b59e70890446f2c17356d6efc0d54260090a8c63d6ca7c2ad049db95d2
# The toolchain upstream's rust-toolchain.toml names, from the official image: no rustup download.
ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94
ARG RUST_TOOLCHAIN=1.100.0-aarch64-unknown-linux-gnu
ARG DS4_REPO=https://github.com/Baekpica/ds4-dfm-rs.git
ARG DS4_SHA=834ec7a8e723ef339f6c83be9e92c39066995963
# sha256 of the weights' release.json, which this commit compiles in: the engine serves that
# release of Baekpica/ERNIE-5.5-Flash-Preview-VQ-GGUF and no other.
ARG ERNIE_RELEASE_SHA256=fdd0677983509765036d4e585a72c6e638307b49f0c68271f2f1c9ab1b39a958
# nvcc takes several GB per job on the two large kernel files.
ARG BUILD_JOBS=4

FROM ${RUST_IMAGE} AS rust

# ---- source: the pinned commit and the locked crates (network) --------------------------------
FROM ${CUDA_DEVEL_IMAGE} AS source
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates cmake file git make \
    && rm -rf /var/lib/apt/lists/*
ARG RUST_TOOLCHAIN
# The toolchain's own binaries, not rustup's proxies: nothing can ask for another toolchain.
COPY --from=rust /usr/local/rustup/toolchains/${RUST_TOOLCHAIN} /opt/rust
ENV PATH=/opt/rust/bin:$PATH CARGO_HOME=/opt/cargo-home
ARG DS4_REPO
ARG DS4_SHA
COPY --chmod=0755 vllm-node-mxfp4/fetch-pinned.sh /usr/local/bin/fetch-pinned
RUN --mount=type=cache,id=pinned-ds4,target=/cache/pinned/ds4 \
    fetch-pinned "$DS4_REPO" "$DS4_SHA" /src /cache/pinned/ds4
# The only crates.io step. --locked: exactly the versions in Cargo.lock; cargo refuses a crate
# whose checksum differs from the lock's, here and again when it compiles. Not into vendor/,
# which holds upstream's own vendored code.
RUN cd /src && cargo vendor --locked --versioned-dirs /opt/crates > /dev/null \
    && test "$(find /opt/crates -mindepth 1 -maxdepth 1 -type d | wc -l)" = \
            "$(grep -c '^checksum = ' Cargo.lock)"

# ---- build: compile (no network) --------------------------------------------------------------
FROM source AS build
ARG ERNIE_RELEASE_SHA256
ARG BUILD_JOBS
# libcuda.so is the driver's library: the toolkit ships a stub to link against.
ENV CUDA_HOME=/usr/local/cuda LIBRARY_PATH=/usr/local/cuda/lib64/stubs CARGO_NET_OFFLINE=true
# The weights release this commit pins must be ours. Three x86-64 test executables are
# committed beside their C source; nothing runs them, and they do not go into the build.
# The one change to upstream: MiMo shrinks images over 1280x1280 to it, not over 8.4 megapixels.
# Reading an image costs about the square of its size, so one at upstream's cap held the
# one-request lane for 21 minutes; at 1280x1280 it takes under a minute.
RUN --network=none set -eu; cd /src; \
    grep -q "const RELEASE: &str = \"$ERNIE_RELEASE_SHA256\"" crates/ds4-core/src/ernie55_vq.rs; \
    grep -qx 'pub const IMAGE_MAX_PIXELS: u32 = 8_388_608;' crates/ds4-core/src/mimo2.rs; \
    sed -i 's/^pub const IMAGE_MAX_PIXELS: u32 = 8_388_608;$/pub const IMAGE_MAX_PIXELS: u32 = 1_638_400;/' crates/ds4-core/src/mimo2.rs; \
    test "$(git diff --stat | tail -1 | tr -s ' ')" = " 1 file changed, 1 insertion(+), 1 deletion(-)"; \
    grep -qx 'pub const IMAGE_MAX_PIXELS: u32 = 1_638_400;' crates/ds4-core/src/mimo2.rs; \
    for f in crates/ds4-core/tests/fixtures/engram/gen_engram_ref \
             crates/ds4-core/tests/fixtures/sidecar/gen_fp4_ref \
             crates/ds4-core/tests/fixtures/vq/gen_v2_ref; do test -f "$f"; rm "$f"; done; \
    if find . -path ./.git -prune -o -type f -size +1k -print0 | xargs -0 file | grep -E "ELF|Mach-O|PE32"; then \
        echo "an executable is committed in the source tree"; exit 1; fi; \
    mkdir -p .cargo; \
    printf '[source.crates-io]\nreplace-with = "vendored"\n\n[source.vendored]\ndirectory = "/opt/crates"\n\n[net]\noffline = true\n' > .cargo/config.toml
# Upstream's own target for this GPU. Its Makefile runs cc, nvcc and cargo, nothing else. The
# lock file must come out unchanged: the rule does not pass --locked itself.
RUN --network=none set -eu; cd /src; \
    make CUDA_ARCH=sm_121 -j "$BUILD_JOBS" ds4-server; \
    git diff --exit-code -- Cargo.lock; \
    mkdir -p /out/ds4/licenses; \
    cp ds4-server /out/ds4/ds4-server; \
    cp LICENSE VERSION /out/ds4/; \
    cp cuda/mmq/VENDOR.md /out/ds4/licenses/llama.cpp-mmq-VENDOR.md; \
    cp vendor/hf-chat-template/LICENSE-MIT vendor/hf-chat-template/LICENSE-APACHE /out/ds4/licenses/; \
    for d in /opt/crates/*/; do \
        for l in "$d"LICENSE* "$d"COPYING* "$d"libjpeg-turbo/LICENSE.md; do \
            if [ -f "$l" ]; then mkdir -p "/out/ds4/licenses/$(basename "$d")"; cp "$l" "/out/ds4/licenses/$(basename "$d")/"; fi; \
        done; \
    done

# ---- runtime: what ships ----------------------------------------------------------------------
FROM ${CUDA_RUNTIME_IMAGE} AS runtime
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends curl libatomic1 python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ds4 /opt/ds4
COPY vllm-node-ds4/build-metadata.yaml /opt/lane/
# The only server the network reaches; it runs the engine on loopback (README.md).
COPY --chmod=0755 vllm-node-ds4/ds4_lane.py /opt/lane/ds4_lane.py
RUN ln -s /opt/ds4/ds4-server /usr/local/bin/ds4-server \
    && ln -s /opt/lane/ds4_lane.py /usr/local/bin/ds4-lane

# ---- gates: the image exists only if these pass (no network) ----------------------------------
FROM runtime AS gates
# libcuda.so.1 is the driver's library, mounted by the NVIDIA runtime when the container starts.
# The wrapper's tests run against a fake engine; they are not shipped.
COPY --chmod=0755 vllm-node-ds4/tests /opt/lane/tests
RUN --network=none set -eu; \
    if ldd /opt/ds4/ds4-server | grep "not found" | grep -v "libcuda.so.1"; then exit 1; fi; \
    python3 -I -m unittest discover -s /opt/lane/tests; \
    python3 -I /opt/lane/tests/selftest.py /usr/local/bin/ds4-lane /opt/lane/tests/fake_ds4.py; \
    mkdir -p /out && date -u +%Y-%m-%dT%H:%M:%SZ > /out/gates-passed

FROM runtime
COPY --from=gates /out/gates-passed /opt/lane/gates-passed
# Not root: the server needs no privilege, and the compose service drops every capability.
USER 65532:65532
WORKDIR /opt/ds4
ENTRYPOINT []
CMD ["ds4-lane", "--help"]
