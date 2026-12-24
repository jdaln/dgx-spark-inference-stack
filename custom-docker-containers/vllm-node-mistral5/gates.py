# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Build-time gates for vllm-node-mistral5. Any failure stops the build.

- the fork, not the base image's vLLM, is what `import vllm` loads, with the kernels of the
  wheel commit beside it; pip finds no broken requirement but the base image's own;
- the GB10 patch is in the source: SM12x takes the Humming MoE and Hopper expert routes, the
  sparse MQA backend accepts compute capability 12, a disabled kernel cannot be forced;
- the model registry knows Mistral 5 (text, vision and MTP);
- the OpenAI server imports with the image's packages, offline.
"""

import importlib.metadata
import importlib.util
import pathlib
import shutil
import subprocess
import sys

FORK = pathlib.Path("/opt/vllm-mistral5")

spec = importlib.util.find_spec("vllm")
pkg = pathlib.Path(spec.origin).parent
assert pkg == FORK / "vllm", f"import vllm loads {pkg}, not the fork"

for name in ("_C_stable_libtorch.abi3.so", "_moe_C_stable_libtorch.abi3.so", "cumem_allocator.abi3.so", "vllm-rs"):
    path = pkg / name
    assert path.is_file(), f"missing compiled file {path}"

# The base image ships LMCache with two pins it does not meet; the lanes never load it.
KNOWN = ("lmcache ",)
check = subprocess.run([sys.executable, "-m", "pip", "check"], capture_output=True, text=True, timeout=300)
broken = [line for line in check.stdout.splitlines()
          if line.strip() and not line.startswith(KNOWN) and line != "No broken requirements found."]
assert not broken, "pip check: " + "; ".join(broken)

PATCHED = {
    "models/mistral/mistral_large5/nvidia/moe.py": "current_platform.is_device_capability_family(120)",
    "models/mistral/mistral_large5/nvidia/mxfp4_routed_experts.py": "SM12x (GB10): no tcgen05",
    "models/mistral/mistral_large5/nvidia/sparse_mqa.py": "return capability.major in (9, 10, 12)",
    "model_executor/kernels/linear/__init__.py": "envs.VLLM_DISABLED_KERNELS or []",
}
for rel, needle in PATCHED.items():
    text = (pkg / rel).read_text()
    assert needle in text, f"{rel}: the GB10 patch is missing ({needle!r})"

from vllm.model_executor.models.registry import ModelRegistry  # noqa: E402

archs = set(ModelRegistry.get_supported_archs())
for arch in ("MistralLarge5ForCausalLM", "MistralLarge5ForConditionalGeneration", "MistralLarge5MTP"):
    assert arch in archs, f"the registry lacks {arch}"

import vllm.entrypoints.openai.api_server  # noqa: E402,F401

# The CLI itself needs a GPU to build its arguments: check its install, not a run.
version = importlib.metadata.version("vllm")
assert "g16916ca8" in version, f"installed vLLM is {version}, not the fork's commit"
assert shutil.which("vllm") == "/opt/venv/bin/vllm", f"vllm on PATH is {shutil.which('vllm')}"
print(f"gates passed: vLLM {version} from {pkg}", file=sys.stderr)
