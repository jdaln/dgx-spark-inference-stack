# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Build-time patch for vllm-node-qwen4: a processor uses the tokenizer it is given.

vLLM builds a lane's image processor from the checkpoint folder and passes the lane's own
tokenizer (--tokenizer) along. Qwen4's folder names a tokenizer that is Python code from the
checkpoint (auto_map), so loading it needs --trust-remote-code, which the lanes never pass. Two
places load it anyway:
- Transformers 5.24 loads the folder's tokenizer first and swaps the passed one in afterwards;
  patched, it uses a tokenizer passed in as is.
- vLLM first builds a throwaway processor without arguments, to read which options it takes;
  patched, that build gets the tokenizer too.

The image build runs this once: it patches, then checks the behaviour; either failing stops the
build, so a Transformers change cannot drop the patch silently.
"""

import importlib.util
import json
import pathlib
import py_compile
import tempfile

ANCHOR = '''            if (
                "tokenizer" in sub_processor_type
            ):'''
PATCH = '''            # vllm-node-qwen4: a tokenizer passed in is used as is; the folder's is not loaded.
            if kwargs.get(sub_processor_type) is not None:
                args.append(kwargs[sub_processor_type])
                continue
'''


VLLM_ANCHOR = '''    # Step 1: use default kwargs to get a temporary processor instance
    processor = cached_get_processor(
        processor_name,
        revision=revision,
        trust_remote_code=trust_remote_code,
        processor_cls=processor_cls,  # type: ignore[arg-type]
    )'''
VLLM_PATCH = '''    # Step 1: use default kwargs to get a temporary processor instance
    # vllm-node-qwen4: with the lane's tokenizer, so the folder's is not loaded.
    processor = cached_get_processor(
        processor_name,
        revision=revision,
        trust_remote_code=trust_remote_code,
        processor_cls=processor_cls,  # type: ignore[arg-type]
        **{k: kwargs[k] for k in ("tokenizer",) if k in kwargs},
    )'''


def patch_file(package: str, relative: str, old: str, new: str) -> pathlib.Path:
    # find_spec locates the package without importing it, so check() imports the patched files.
    path = pathlib.Path(importlib.util.find_spec(package).origin).parent / relative
    text = path.read_text()
    if text.count(old) != 1:
        raise SystemExit(f"{path}: the patched code changed; review this patch")
    path.write_text(text.replace(old, new, 1))
    py_compile.compile(str(path), doraise=True)
    return path


def apply() -> list[pathlib.Path]:
    return [
        patch_file("transformers", "processing_utils.py", ANCHOR, PATCH + ANCHOR),
        patch_file("vllm", "transformers_utils/processor.py", VLLM_ANCHOR, VLLM_PATCH),
    ]


def check() -> None:
    from tokenizers import Tokenizer, models
    from transformers import PreTrainedTokenizerFast, Qwen3VLProcessor

    with tempfile.TemporaryDirectory() as folder:
        root = pathlib.Path(folder)
        # A folder like Qwen4's: its tokenizer is checkpoint code, loadable only with remote code.
        (root / "tokenizer_config.json").write_text(json.dumps({
            "tokenizer_class": "Qwen4Tokenizer",
            "auto_map": {"AutoTokenizer": ["tokenization_qwen4.Qwen4Tokenizer", None]},
        }))
        (root / "preprocessor_config.json").write_text(json.dumps({"image_processor_type": "Qwen2VLImageProcessorFast"}))
        (root / "video_preprocessor_config.json").write_text(json.dumps({"video_processor_type": "Qwen3VLVideoProcessor"}))
        vocab = {"<unk>": 0, "<|image_pad|>": 1, "<|video_pad|>": 2, "<|vision_start|>": 3, "<|vision_end|>": 4}
        tokenizer = PreTrainedTokenizerFast(tokenizer_object=Tokenizer(models.WordLevel(vocab, unk_token="<unk>")))
        processor = Qwen3VLProcessor.from_pretrained(folder, tokenizer=tokenizer, trust_remote_code=False)
        if processor.tokenizer is not tokenizer:
            raise SystemExit("the processor did not keep the tokenizer it was given")
        # The path vLLM takes, its throwaway first build included.
        from vllm.transformers_utils.processor import cached_get_processor_without_dynamic_kwargs

        processor = cached_get_processor_without_dynamic_kwargs(
            folder, trust_remote_code=False, processor_cls=Qwen3VLProcessor, tokenizer=tokenizer
        )
        if processor.tokenizer is not tokenizer:
            raise SystemExit("vLLM's processor did not keep the tokenizer it was given")


if __name__ == "__main__":
    for path in apply():
        print(f"patched {path}")
    check()
    print("ok: a processor keeps the tokenizer it is given and loads no checkpoint code")
