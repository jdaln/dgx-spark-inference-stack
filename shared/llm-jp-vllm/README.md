# llm-jp-vllm (vendored)

Reasoning and tool-call parsers for LLM-jp-4.x, whose chat template speaks a Harmony-style
format (analysis and final channels, `to=functions.<name>` tool calls) with its own
tokenizer, so vLLM's built-in gpt-oss parsers do not apply. The `llm-jp-4.1-32b-a3b` lane
mounts this folder read-only, puts it on `PYTHONPATH` and loads the parsers with
`--reasoning-parser-plugin llm_jp_vllm.llmjp4` and `--tool-parser-plugin llm_jp_vllm.llmjp4`.

- Upstream: https://github.com/llm-jp/llm-jp-vllm, tag `v0.1.1`, commit
  `1bf592e139408061fc6a92e74e353deb915929cb`. Apache-2.0, declared in `pyproject.toml`
  (upstream ships no LICENSE file).
- Copied verbatim (`llm_jp_vllm/`, `tests/`, `pyproject.toml`, upstream README as
  `UPSTREAM-README.md`), plus `local-delta.patch`: vLLM moved `make_tool_call_id` to
  `vllm.renderers.chat_utils.tool_call` (vllm-project/vllm#60522), after v0.1.1, and a test
  imports `DeltaMessage` from a path that is gone; both imports fall back to the old path.
- Reviewed 2026-11-28: pure parsing of token ids and text; no file, network, subprocess or
  dynamic-import calls.

To update: copy a newer tag over these files, re-apply or drop `local-delta.patch`, read the
diff, and run the tests in the lane's image:

```bash
docker run --rm -v "$PWD/shared/llm-jp-vllm":/src:ro -w /src \
  --entrypoint sh vllm-node-next -c 'pip install -q --target /tmp/pt pytest && \
  PYTHONPATH=/src:/tmp/pt python3 -m pytest -q -p no:cacheprovider tests'
```

Last run (2026-11-28, `vllm-node-next`, pytest installed in a throwaway container): 31 of 32
pass. `test_adjust_request_ignores_responses_api_requests` expects vLLM's `ResponsesRequest`
to default `skip_special_tokens` to `True`; current vLLM leaves it `None`. The parser leaves
Responses API requests alone either way, and the lane is reached through Chat Completions.
