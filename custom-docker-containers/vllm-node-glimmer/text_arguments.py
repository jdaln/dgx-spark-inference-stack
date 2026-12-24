# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
"""Keep a tool call's text arguments as text (vllm-node-glimmer).

vLLM's Glimmer tool parser decodes every argument as JSON, whatever the tool's schema says, so a
text argument such as "546382" or "true" reaches the client as a number or a boolean. Its parent
class, the parser for Meta's other Muse models, follows the schema unless a flag says otherwise:
this flips the flag for Glimmer. It edits on an exact match, then checks the behaviour in a fresh
interpreter; either failing stops the build.
"""
import importlib.util
import subprocess
import sys

OLD = "    _preserve_string_parameters = False\n"
NEW = "    _preserve_string_parameters = True\n"

CHECK = """
import json
from vllm.entrypoints.openai.chat_completion.protocol import ChatCompletionRequest
from vllm.tool_parsers.muse_glimmer_tool_parser import MuseGlimmerToolParser

class Tokenizer:
    def get_vocab(self):
        return {}

fields = {"order_id": {"type": "string"}, "gift": {"type": "string"}, "count": {"type": "integer"},
          "rush": {"type": "boolean"}, "tags": {"type": "array", "items": {"type": "string"}}}
request = ChatCompletionRequest(model="m", messages=[{"role": "user", "content": "x"}], tools=[
    {"type": "function", "function": {"name": "order", "parameters": {"type": "object", "properties": fields}}}])
sent = {"order_id": "546382", "gift": "true", "count": "3", "rush": "true", "tags": '["7"]'}
text = ('<|start|>assistant to=order<|message|><atem:function_calls>\\n<atem:invoke name="order">\\n'
        + "".join(f'<atem:parameter name="{k}">{v}</atem:parameter>\\n' for k, v in sent.items())
        + "</atem:invoke>\\n</atem:function_calls><|eot|>")
result = MuseGlimmerToolParser(Tokenizer(), request.tools).extract_tool_calls(text, request)
got = json.loads(result.tool_calls[0].function.arguments)
want = {"order_id": "546382", "gift": "true", "count": 3, "rush": True, "tags": ["7"]}
assert got == want, got
"""

path = importlib.util.find_spec("vllm.tool_parsers.muse_glimmer_tool_parser").origin
with open(path, encoding="utf-8") as f:
    source = f.read()
if source.count(OLD) != 1:
    sys.exit(f"{path}: expected the flag once, found {source.count(OLD)}: vLLM has changed, check this patch")
with open(path, "w", encoding="utf-8") as f:
    f.write(source.replace(OLD, NEW))
subprocess.run([sys.executable, "-I", "-c", CHECK], check=True)
print("vllm-node-glimmer: text arguments stay text, other types follow the schema")
