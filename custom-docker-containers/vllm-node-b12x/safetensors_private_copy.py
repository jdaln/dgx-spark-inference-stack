# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Build-time patch for vllm-node-b12x: the default loader hands out copies, not file views.

vLLM's default safetensors loader memory-maps each checkpoint file and yields tensors that are
views of the mapping; the model then copies each into its GPU parameter. On GB10 that copy reads
the mapped pages in place, which gives the process a private copy of every page it reads, held
until the file closes (measured 2026-12-20: 1.66 GiB read, 1.7 GiB held until the close; reading
alone holds nothing). Loading then peaks at the parameters plus the largest checkpoint file:
google/medgemma-2-26B-A4B-it's first file is 46 GiB, on top of 48 GiB of parameters.

Patched, the iterator yields a copy of each tensor in ordinary memory, freed once the model has
taken it: the peak is the parameters plus the largest tensor. Lanes on the fastsafetensors,
instanttensor or b12x loaders do not use this path.

The image build runs this once: it patches, then checks the behaviour; either failing stops the
build, so a vLLM change cannot drop the patch silently.
"""

import importlib.util
import os
import pathlib
import py_compile
import tempfile

ANCHOR = '''                    param = f.get_tensor(name)
                    yield name, param
'''
PATCH = '''                    # vllm-node-b12x: a copy, so the GPU copy does not read the file mapping,
                    # which on GB10 holds every page read until the file closes.
                    param = f.get_tensor(name).clone()
                    yield name, param
'''


def apply() -> pathlib.Path:
    # find_spec locates the package without importing it, so check() imports the patched file.
    path = pathlib.Path(importlib.util.find_spec("vllm").origin).parent / "model_executor/model_loader/weight_utils.py"
    text = path.read_text()
    if text.count(ANCHOR) != 1:
        raise SystemExit(f"{path}: the patched code changed; review this patch")
    path.write_text(text.replace(ANCHOR, PATCH, 1))
    py_compile.compile(str(path), doraise=True)
    return path


def mapped_ranges(path: str) -> list[tuple[int, int]]:
    ranges = []
    with open("/proc/self/maps") as maps:
        for line in maps:
            fields = line.split(maxsplit=5)
            if len(fields) == 6 and fields[5].strip() == path:
                low, high = (int(x, 16) for x in fields[0].split("-"))
                ranges.append((low, high))
    return ranges


def check() -> None:
    import torch
    from safetensors.torch import save_file

    from vllm.model_executor.model_loader.weight_utils import safetensors_weights_iterator

    with tempfile.TemporaryDirectory() as folder:
        path = os.path.realpath(os.path.join(folder, "model.safetensors"))
        # A packed 3D expert tensor, as Gemma 4's checkpoints ship, and a plain one.
        tensors = {
            "experts.gate_up_proj": torch.arange(4 * 6 * 8, dtype=torch.float32).reshape(4, 6, 8).to(torch.bfloat16),
            "norm.weight": torch.full((1 << 20,), 0.5, dtype=torch.bfloat16),
        }
        save_file(tensors, path)
        seen = set()
        for name, tensor in safetensors_weights_iterator([path], False):
            mapping = mapped_ranges(path)
            # The file is still open here: no mapping means the loader reads differently now.
            if not mapping:
                raise SystemExit("the loader no longer maps the checkpoint file; review this patch")
            if any(low <= tensor.data_ptr() < high for low, high in mapping):
                raise SystemExit(f"{name}: the loader still yields a view of the file mapping")
            if not torch.equal(tensor, tensors[name]):
                raise SystemExit(f"{name}: the values changed on the way")
            seen.add(name)
        if seen != set(tensors):
            raise SystemExit(f"the loader yielded {sorted(seen)}, not {sorted(tensors)}")


if __name__ == "__main__":
    print(f"patched {apply()}")
    check()
    print("ok: the default loader yields copies, not views of the checkpoint's file mapping")
