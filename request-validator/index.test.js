// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.env.MODELS_CONFIG_PATH = path.resolve(__dirname, "../models.json");
process.env.VERBOSE = "0";

// A stand-in waker that records what the validator tells it.
const wakerCalls = [];
{
  const http = await import("node:http");
  const fakeWaker = http.createServer((req, res) => { wakerCalls.push(`${req.method} ${req.url}`); res.end("{}"); });
  await new Promise((resolve) => fakeWaker.listen(0, "127.0.0.1", resolve));
  fakeWaker.unref();
  process.env.WAKER_URL = `http://127.0.0.1:${fakeWaker.address().port}`;
}

const { processBody, proxyRequest, unsupportedSamplingParam, MODEL_CONFIG } = await import("./index.js");

// A lane shape the stack supports but no current model uses.
function syntheticLane(overrides) {
  return {
    modelId: "test-lane",
    host: "vllm-test-lane",
    port: 8000,
    maxModelLen: 262144,
    toolSupport: "full",
    validatorProfile: "default",
    thinkingDefault: "template",
    reasoningEffort: "passthrough",
    reasoningEffortDefault: null,
    backend: "vllm",
    lifecycle: "normal",
    multimodal: false,
    normalizeTextContent: false,
    speculativeDecoding: false,
    reasoningNeedsSpecialTokens: false,
    jsonSchemaInTemplate: false,
    ...overrides
  };
}

const thinkingOffLane = syntheticLane({ thinkingDefault: "off", reasoningEffort: "binary" });

const gemmaTargetConfig = MODEL_CONFIG["gemma4-26b-a4b"];

function runProcess(payload, targetConfig = thinkingOffLane) {
  return JSON.parse(processBody(JSON.stringify(payload), targetConfig, "/v1/chat/completions"));
}

test("a thinkingDefault off lane defaults to non-thinking mode", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "Reply with exactly READY" }],
    max_tokens: 64
  });

  assert.equal(result.thinking, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
  assert.equal(result.chat_template_kwargs.thinking, false);
  assert.equal(result.max_tokens, 64);
  // Not mirrored back: the client sent max_tokens, so that is what vLLM receives.
  assert.equal(result.max_completion_tokens, undefined);
  assert.deepEqual(result.messages, [{ role: "user", content: "Reply with exactly READY" }]);
});

test("tool calls are preserved under default non-thinking mode", () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get current weather for a location",
        parameters: {
          type: "object",
          properties: {
            city: { type: "string" }
          },
          required: ["city"]
        }
      }
    }
  ];

  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "Use the provided tool for Zurich." }],
    tools,
    tool_choice: "auto",
    max_tokens: 128
  });

  assert.equal(result.thinking, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
  assert.equal(result.tool_choice, "auto");
  assert.deepEqual(result.tools, tools);
});

test("binary lane: reasoning_effort none disables thinking", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "Reply with exactly NONE" }],
    reasoning_effort: "none",
    max_tokens: 64
  });

  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.thinking, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
  assert.equal(result.chat_template_kwargs.thinking, false);
});

test("binary lane: camelCase reasoningEffort high enables thinking", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "Think, then reply with exactly HIGH" }],
    reasoningEffort: "high",
    max_tokens: 256
  });

  assert.equal(result.reasoningEffort, undefined);
  assert.equal(result.thinking, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, true);
  assert.equal(result.chat_template_kwargs.thinking, true);
  assert.deepEqual(result.messages, [{ role: "user", content: "Think, then reply with exactly HIGH" }]);
});

test("binary lane: top-level thinking is normalized into chat_template_kwargs", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "Reply with exactly READY" }],
    thinking: false,
    max_tokens: 64
  });

  assert.equal(result.thinking, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
  assert.equal(result.chat_template_kwargs.thinking, false);
});

test("reasoning effort fields pass through on lanes without a mapping", () => {
  const result = runProcess(
    {
      model: "gpt-oss-20b",
      messages: [{ role: "user", content: "Reply with exactly OK" }],
      reasoning: { effort: "high" },
      max_tokens: 64
    },
    MODEL_CONFIG["gpt-oss-20b"]
  );

  assert.deepEqual(result.reasoning, { effort: "high" });
  assert.equal(result.thinking, undefined);
});

// The validator does not budget tokens; vLLM sizes the budget from the real prompt.
test("a huge explicit max_tokens is passed through for vLLM to arbitrate", () => {
  const content = "x".repeat(800000);
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content }],
    max_tokens: 999999
  });

  assert.equal(result.max_tokens, 999999);
});

test("a long CJK prompt is not given a gateway-computed budget", () => {
  // A chars/4 estimate undercounts CJK by ~3x and would inflate max_tokens into a 400.
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "这是一个用于测试上下文长度限制的中文段落。".repeat(4000) }]
  });

  assert.equal(result.max_tokens, undefined);
  assert.equal(result.max_completion_tokens, undefined);
});

const llamaTargetConfig = syntheticLane({ validatorProfile: "llama-tools" });

test("gemma messages pass through unmodified (structure is owned by the chat template)", () => {
  const messages = [
    { role: "system", content: "You are terse." },
    { role: "system", content: "Answer in French." },
    { role: "user", content: [{ type: "text", text: "Describe this" }, { type: "image_url", image_url: { url: "data:x" } }] },
    { role: "assistant", content: "", tool_calls: [{ id: "a", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: "result-a" },
    { role: "tool", tool_call_id: "b", content: "result-b" },
    { role: "user", content: "and again" },
    { role: "user", content: "with a second user turn" }
  ];

  const result = runProcess(
    { model: "gemma4-26b-a4b", messages, max_tokens: 64 },
    gemmaTargetConfig
  );

  assert.deepEqual(result.messages, messages);
});

test("llama with tools gets a system instruction after existing system messages", () => {
  const result = runProcess(
    {
      model: "test-lane",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hi" }
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "list_files",
            description: "List files",
            parameters: {
              type: "object",
              properties: {
                paths: { type: "array", description: "Paths", items: { type: "string" } }
              }
            }
          }
        }
      ],
      max_tokens: 64
    },
    llamaTargetConfig
  );

  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[0].content, "You are helpful.");
  assert.equal(result.messages[1].role, "system");
  assert.match(result.messages[1].content, /raw JSON values/);
  assert.equal(result.messages[2].role, "user");
  const params = result.tools[0].function.parameters;
  assert.match(params.description, /raw JSON, NOT a string/);
  assert.match(params.properties.paths.description, /raw JSON, NOT a string/);
});

test("llama without tools passes messages through unmodified", () => {
  const messages = [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "hi" },
    { role: "user", content: "second consecutive user message" }
  ];

  const result = runProcess(
    { model: "test-lane", messages, max_tokens: 64 },
    llamaTargetConfig
  );

  assert.deepEqual(result.messages, messages);
});

const qwen38DFlash2TargetConfig = MODEL_CONFIG["qwen3.8-27b-nvfp4-dflash2"];

test("Qwen 3.8 maps reasoning_effort high onto the template's xhigh", () => {
  const result = runProcess(
    {
      model: "qwen3.8-27b-nvfp4-dflash2",
      messages: [{ role: "user", content: "Is 91 prime?" }],
      reasoning_effort: "high",
      max_tokens: 256
    },
    qwen38DFlash2TargetConfig
  );

  assert.equal(result.reasoning_effort, "xhigh");
  assert.equal(result.chat_template_kwargs?.enable_thinking, undefined);
});

test("Qwen 3.8 passes through the efforts its template already supports", () => {
  for (const effort of ["low", "medium", "xhigh"]) {
    const result = runProcess(
      {
        model: "qwen3.8-27b-nvfp4-dflash2",
        messages: [{ role: "user", content: "Is 91 prime?" }],
        reasoning_effort: effort,
        max_tokens: 256
      },
      qwen38DFlash2TargetConfig
    );

    assert.equal(result.reasoning_effort, effort);
  }
});

test("Qwen 3.8 reasoning_effort none turns thinking off instead of sending an unsupported level", () => {
  const result = runProcess(
    {
      model: "qwen3.8-27b-nvfp4-dflash2",
      messages: [{ role: "user", content: "Is 91 prime?" }],
      reasoning_effort: "none",
      max_tokens: 256
    },
    qwen38DFlash2TargetConfig
  );

  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
  assert.equal(result.chat_template_kwargs.thinking, false);
});

test("Qwen 3.8 keeps an explicit thinking flag over reasoning_effort", () => {
  const result = runProcess(
    {
      model: "qwen3.8-27b-nvfp4-dflash2",
      messages: [{ role: "user", content: "Is 91 prime?" }],
      reasoning_effort: "high",
      chat_template_kwargs: { enable_thinking: false },
      max_tokens: 256
    },
    qwen38DFlash2TargetConfig
  );

  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
});

test("Qwen 3.8 keeps thinking on by default at the lane default effort (medium), not the template xhigh", () => {
  const result = runProcess(
    {
      model: "qwen3.8-27b-nvfp4-dflash2",
      messages: [{ role: "user", content: "Is 91 prime?" }],
      max_tokens: 256
    },
    qwen38DFlash2TargetConfig
  );

  assert.equal(result.reasoning_effort, "medium");
  assert.equal(result.chat_template_kwargs?.enable_thinking, undefined);
});

// --- token fields: normalization only, never budgeting -------------------------------
//
// vLLM rejects prompt + max_tokens above max_model_len, but with no max_tokens it rejects
// only a prompt that overflows on its own. So an absent max_tokens stays absent.

test("an absent max_tokens stays absent", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "hello" }]
  });

  assert.equal(result.max_tokens, undefined);
  assert.equal(result.max_completion_tokens, undefined);
});

test("max_completion_tokens is normalized into max_tokens for vLLM", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "hello" }],
    max_completion_tokens: 256
  });

  assert.equal(result.max_tokens, 256);
});

test("an explicit max_tokens wins over max_completion_tokens", () => {
  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "hello" }],
    max_tokens: 128,
    max_completion_tokens: 256
  });

  assert.equal(result.max_tokens, 128);
});

test("tool schemas no longer shrink the client's budget", () => {
  const tools = Array.from({ length: 12 }, (_, i) => ({
    type: "function",
    function: {
      name: `tool_number_${i}`,
      description: "x".repeat(400),
      parameters: { type: "object", properties: { arg: { type: "string" } } }
    }
  }));

  const result = runProcess({
    model: "test-lane",
    messages: [{ role: "user", content: "hi" }],
    tools,
    max_tokens: 4096
  });

  assert.equal(result.max_tokens, 4096);
});

// --- backend declaration --------------------------------------------------------------
//
// Leaving max_tokens to the engine is safe only on engines that size it from the prompt,
// so each lane declares its backend.

const { normalizeModelsConfig } = await import("../shared/models-config.mjs");

function normalizeOne(overrides = {}) {
  return normalizeModelsConfig(
    { "probe-model": { container: "vllm-probe", maxModelLen: 32768, ...overrides } },
    "<test>"
  ).byModel["probe-model"];
}

test("backend defaults to vllm", () => {
  assert.equal(normalizeOne().backend, "vllm");
});

test("a known non-vLLM backend is accepted", () => {
  assert.equal(normalizeOne({ backend: "sglang" }).backend, "sglang");
  assert.equal(normalizeOne({ backend: "llamacpp" }).backend, "llamacpp");
  assert.equal(normalizeOne({ backend: "maya" }).backend, "maya");
  assert.equal(normalizeOne({ backend: "ds4" }).backend, "ds4");
});

test("an unknown backend is rejected rather than silently inheriting vLLM semantics", () => {
  assert.throws(
    () => normalizeOne({ backend: "tensorrt-llm" }),
    /invalid backend 'tensorrt-llm'/
  );
});

test("a container name must be a valid URL host", () => {
  assert.throws(() => normalizeOne({ container: "vllm-artemis-31b-v1.1" }), /not a valid URL host/);
  assert.equal(normalizeOne({ container: "vllm-apertus-v1.5-70b" }).upstream, "http://vllm-apertus-v1.5-70b:8000");
});

test("an auto-only lane keeps the client's tools and tool_choice", () => {
  assert.equal(normalizeOne({ toolSupport: "auto-only" }).toolSupport, "auto-only");
  const tools = [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }];
  for (const choice of [undefined, "auto", "required"]) {
    const result = runProcess(
      { model: "test-lane", messages: [{ role: "user", content: "Hi" }], tools, tool_choice: choice, max_tokens: 64 },
      syntheticLane({ toolSupport: "auto-only", thinkingDefault: "off", reasoningEffort: "binary" })
    );
    assert.deepEqual(result.tools, tools);
    assert.equal(result.tool_choice, choice);
  }
});

test("coRunShare is a share between 0 and 1, on normal lanes only", () => {
  assert.equal(normalizeOne().coRunShare, null);
  assert.equal(normalizeOne({ coRunShare: 0.3 }).coRunShare, 0.3);
  for (const bad of [0, 1, -0.1, "0.3", true]) {
    assert.throws(() => normalizeOne({ coRunShare: bad }), /invalid coRunShare/);
  }
  for (const lifecycle of ["exclusive", "utility"]) {
    assert.throws(() => normalizeOne({ coRunShare: 0.3, lifecycle }), /sets coRunShare but its lifecycle/);
  }
});

// --- A lane's own request time limit ------------------------------------------------------
//
// A lane that thinks long by default needs more than the usual 1200 s for a response that
// does not stream. The validator enforces each lane's limit; the gateway's sits above them.

test("requestTimeoutSeconds defaults to 1200 and takes 60 to 3600", () => {
  assert.equal(normalizeOne().requestTimeoutSeconds, 1200);
  assert.equal(normalizeOne({ requestTimeoutSeconds: 3600 }).requestTimeoutSeconds, 3600);
  for (const bad of [59, 3601, 1200.5, "1200"]) {
    assert.throws(() => normalizeOne({ requestTimeoutSeconds: bad }), /invalid requestTimeoutSeconds/);
  }
  assert.equal(MODEL_CONFIG["glm-5.3-flash-maya-s"].requestTimeoutSeconds, 3600);
  assert.equal(MODEL_CONFIG["qwen3.8-27b-nvfp4-dflash2"].requestTimeoutSeconds, 3600);
  assert.equal(MODEL_CONFIG["gpt-oss-20b"].requestTimeoutSeconds, 1200);
});

// A stand-in for the validator in front of a model that goes silent.
async function throughProxy(target, upstreamHandler) {
  const http = await import("node:http");
  const upstream = http.createServer(upstreamHandler);
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const front = http.createServer((req, res) => {
    proxyRequest(req, res, "{}", { ...target, host: "127.0.0.1", port: upstream.address().port });
  });
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
  const started = Date.now();
  try {
    return await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: front.address().port, path: "/v1/chat/completions", method: "POST" }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text, ended: true, ms: Date.now() - started }));
        res.on("error", () => resolve({ status: res.statusCode, text, ended: false, ms: Date.now() - started }));
        res.on("aborted", () => resolve({ status: res.statusCode, text, ended: false, ms: Date.now() - started }));
      });
      req.on("error", (err) => resolve({ status: 0, text: String(err.message), ended: false, ms: Date.now() - started }));
      req.end();
    });
  } finally {
    front.closeAllConnections();
    upstream.closeAllConnections();
    front.close();
    upstream.close();
  }
}

test("a model silent past its lane's limit ends the request with the gateway's 504", async () => {
  // lifecycle utility: no idle-timer keep-alive to the waker in this test.
  const lane = syntheticLane({ lifecycle: "utility", requestTimeoutSeconds: 1 });
  const silent = await throughProxy(lane, () => {});   // accepts the request, never answers
  assert.equal(silent.status, 504);
  assert.deepEqual(JSON.parse(silent.text), {
    error: { message: "Upstream service timed out.", type: "api_error", param: null, code: "gateway_timeout" }
  });
  assert.ok(silent.ms >= 900 && silent.ms < 4000, `took ${silent.ms} ms`);

  // A stream that stalls is cut after the same gap; what it sent before stays sent.
  const stalled = await throughProxy(lane, (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
  });
  assert.equal(stalled.status, 200);
  assert.equal(stalled.ended, false);
  assert.match(stalled.text, /data: first/);

  // A lane with a longer limit is still waiting when a shorter one has given up.
  const patient = syntheticLane({ lifecycle: "utility", requestTimeoutSeconds: 3 });
  const answered = await throughProxy(patient, (req, res) => {
    setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); }, 1500);
  });
  assert.equal(answered.status, 200);
  assert.equal(answered.text, '{"ok":true}');
});

// --- Qwen3.8 graded reasoning effort, abliterated lane ------------------------------------
//
// Same template as the NVFP4 lane: "high" must be mapped or the template returns a 400.

const huihuiQwen38TargetConfig = MODEL_CONFIG["huihui-qwen3.8-27b-abliterated"];

test("abliterated Qwen3.8 maps reasoning_effort high to the template's xhigh", () => {
  const result = runProcess({
    model: "huihui-qwen3.8-27b-abliterated",
    messages: [{ role: "user", content: "Think, then reply." }],
    reasoning_effort: "high"
  }, huihuiQwen38TargetConfig);

  assert.equal(result.reasoning_effort, "xhigh");
});

test("abliterated Qwen3.8 passes through the levels the template accepts", () => {
  for (const [sent, expected] of [["medium", "medium"], ["low", "low"], ["xhigh", "xhigh"]]) {
    const result = runProcess({
      model: "huihui-qwen3.8-27b-abliterated",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: sent
    }, huihuiQwen38TargetConfig);
    assert.equal(result.reasoning_effort, expected, `reasoning_effort ${sent}`);
  }
});

test("abliterated Qwen3.8 turns reasoning_effort none into thinking off", () => {
  const result = runProcess({
    model: "huihui-qwen3.8-27b-abliterated",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "none"
  }, huihuiQwen38TargetConfig);

  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
});

test("speculative lanes reject min_p and logit_bias, which vLLM would silently ignore", () => {
  const speculative = MODEL_CONFIG["qwen3.8-27b-nvfp4-dflash2"];
  assert.equal(speculative.speculativeDecoding, true);
  const check = (payload, config = speculative) => unsupportedSamplingParam(JSON.stringify(payload), config);
  assert.equal(check({ model: "x", min_p: 0.05 }), "min_p");
  assert.equal(check({ model: "x", logit_bias: { 42: -100 } }), "logit_bias");
  assert.equal(check({ model: "x", min_p: 0, logit_bias: {} }), null);
  assert.equal(check({ model: "x", temperature: 0.7, top_p: 0.9, top_k: 20 }), null);
  assert.equal(check({ model: "x", min_p: 0.05 }, MODEL_CONFIG["gpt-oss-20b"]), null);
});

test("graded lane default reasoning effort applies only when the caller states none", () => {
  const lane = MODEL_CONFIG["qwen3.8-27b-nvfp4-dflash2"];
  assert.equal(lane.reasoningEffortDefault, "medium");
  const run = (payload) => runProcess({ model: "qwen3.8-27b-nvfp4-dflash2", messages: [{ role: "user", content: "hi" }], ...payload }, lane);
  assert.equal(run({}).reasoning_effort, "medium");
  assert.equal(run({ reasoning_effort: "high" }).reasoning_effort, "xhigh");
  assert.equal(run({ reasoning_effort: "low" }).reasoning_effort, "low");
  const off = run({ reasoning_effort: "none" });
  assert.equal(off.reasoning_effort, undefined);
  assert.equal(off.chat_template_kwargs.enable_thinking, false);
  const explicit = run({ chat_template_kwargs: { enable_thinking: true } });
  assert.equal(explicit.reasoning_effort, undefined);
  assert.equal(explicit.chat_template_kwargs.enable_thinking, true);
  const noDefault = { ...lane, reasoningEffortDefault: undefined };
  assert.equal(runProcess({ model: "qwen3.8-27b-nvfp4-dflash2", messages: [{ role: "user", content: "hi" }] }, noDefault).reasoning_effort, undefined);
});

// GLM-5.3-Flash on Maya knows low, high and max. Maya's server turns "medium" into high and
// "xhigh" into max, so the graded table gives clients' low / medium / high the three levels.
test("the Maya GLM lanes get reasoning_effort as the client sent it", () => {
  for (const model of ["glm-5.3-flash-maya-s", "glm-5.3-flash-maya-s-ablated"]) {
    const lane = MODEL_CONFIG[model];
    assert.equal(lane.backend, "maya");
    // Maya reads the words itself: low, high and max are GLM's own levels, none is off. "high"
    // must not become a higher level on the way.
    assert.equal(lane.reasoningEffort, "passthrough");
    const run = (payload) => runProcess({ model, messages: [{ role: "user", content: "hi" }], ...payload }, lane);
    for (const sent of ["none", "low", "medium", "high", "xhigh", "max"]) {
      const out = run({ reasoning_effort: sent });
      assert.equal(out.reasoning_effort, sent, `reasoning_effort ${sent}`);
      assert.equal(out.chat_template_kwargs, undefined, `reasoning_effort ${sent} adds no template flag`);
    }
    // No effort stated: none is added, so the lane's own default applies (--reasoning-effort).
    assert.equal(run({}).reasoning_effort, undefined);
    // Maya's own per-request switch for the refusal direction passes untouched.
    assert.equal(run({ ablate: false }).ablate, false);
    // The lane has no speculative decoding, so the sampling parameters vLLM lanes reject pass.
    assert.equal(unsupportedSamplingParam(JSON.stringify({ model, min_p: 0.05 }), lane), null);
    assert.equal(lane.requestTimeoutSeconds, 3600);
  }
});

// ERNIE on ds4 reads the effort words itself; ds4-lane adds the lane's default (high) when a
// request names none and maps the template's enable_thinking onto the engine's switch.
test("the ERNIE ds4 lane gets reasoning_effort as the client sent it", () => {
  const model = "ernie-5.5-flash-ds4";
  const lane = MODEL_CONFIG[model];
  assert.equal(lane.backend, "ds4");
  assert.equal(lane.reasoningEffort, "passthrough");
  assert.equal(lane.multimodal, false);
  const run = (payload) => runProcess({ model, messages: [{ role: "user", content: "hi" }], ...payload }, lane);
  for (const sent of ["none", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(run({ reasoning_effort: sent }).reasoning_effort, sent, `reasoning_effort ${sent}`);
  }
  assert.equal(run({}).reasoning_effort, undefined);
  assert.deepEqual(run({ chat_template_kwargs: { enable_thinking: false } }).chat_template_kwargs, { enable_thinking: false });
  assert.equal(lane.requestTimeoutSeconds, 3600);
});

test("Gemma lanes map reasoning_effort onto the template's thinking switch", () => {
  for (const model of ["gemma4-26b-a4b", "gemma4-31b"]) {
    const lane = MODEL_CONFIG[model];
    assert.equal(lane.reasoningEffort, "binary");
    const run = (payload) => runProcess({ model, messages: [{ role: "user", content: "hi" }], ...payload }, lane);
    assert.equal(run({ reasoning_effort: "high" }).chat_template_kwargs.enable_thinking, true);
    assert.equal(run({ reasoning_effort: "low" }).chat_template_kwargs.enable_thinking, true);
    assert.equal(run({ reasoning_effort: "none" }).chat_template_kwargs.enable_thinking, false);
    assert.equal(lane.thinkingDefault, "off");
    // No effort stated: thinking off, sent explicitly.
    assert.equal(run({}).chat_template_kwargs.enable_thinking, false);
    assert.equal(run({}).reasoning_effort, undefined);
    // Thinking on, non-streaming: special tokens are kept. Other cases are left alone.
    assert.equal(run({ reasoning_effort: "high" }).skip_special_tokens, false);
    assert.equal(run({ chat_template_kwargs: { enable_thinking: true } }).skip_special_tokens, false);
    assert.equal(run({ reasoning_effort: "high", stream: true }).skip_special_tokens, undefined);
    assert.equal(run({ reasoning_effort: "none" }).skip_special_tokens, undefined);
    assert.equal(run({}).skip_special_tokens, undefined);
    assert.equal(run({ reasoning_effort: "high", skip_special_tokens: true }).skip_special_tokens, true);
    // The native switch still works and wins over reasoning_effort.
    for (const flag of [true, false]) {
      assert.equal(run({ chat_template_kwargs: { enable_thinking: flag } }).chat_template_kwargs.enable_thinking, flag);
      assert.equal(run({ chat_template_kwargs: { enable_thinking: flag }, reasoning_effort: flag ? "none" : "high" }).chat_template_kwargs.enable_thinking, flag);
    }
  }
});

test("a proxied request is reported open to the waker, then closed, in that order", async () => {
  wakerCalls.length = 0;
  const lane = syntheticLane({ lifecycle: "utility" });
  const quick = await throughProxy(lane, (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  assert.equal(quick.status, 200);
  // The tests before share the host; a report of theirs may land first. This one's are the last two.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(wakerCalls.filter((c) => c.includes("/inflight/")).slice(-2),
    ["POST /inflight/127.0.0.1?delta=1", "POST /inflight/127.0.0.1?delta=-1"]);
});

// --- Qwen4's effort levels ---------------------------------------------------------------
//
// Its chat template takes xhigh, high, low and off and raises on any other effort.

const qwen4Lane = syntheticLane({ reasoningEffort: "graded-qwen4" });
const qwen4 = (extra) => runProcess({ model: "test-lane", messages: [{ role: "user", content: "Is 91 prime?" }], ...extra }, qwen4Lane);

test("graded-qwen4 maps the common efforts onto Qwen4's levels", () => {
  for (const [sent, got] of [["minimal", "low"], ["low", "low"], ["medium", "high"], ["high", "high"],
    ["auto", "high"], ["xhigh", "xhigh"], ["max", "xhigh"], ["HIGH", "high"]]) {
    const result = qwen4({ reasoning_effort: sent });
    assert.equal(result.reasoning_effort, got, sent);
    assert.equal(result.chat_template_kwargs?.enable_thinking, undefined, sent);
  }
});

test("graded-qwen4 turns thinking off for none and off, without an effort the template refuses", () => {
  for (const sent of ["none", "off"]) {
    const result = qwen4({ reasoning_effort: sent });
    assert.equal(result.reasoning_effort, undefined, sent);
    assert.equal(result.chat_template_kwargs.enable_thinking, false, sent);
  }
});

test("graded-qwen4 leaves a request without an effort to the model's own default", () => {
  const result = qwen4({});
  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs, undefined);
});

test("graded-qwen4 keeps an explicit thinking flag over reasoning_effort", () => {
  const result = qwen4({ reasoning_effort: "xhigh", chat_template_kwargs: { enable_thinking: false } });
  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs.enable_thinking, false);
});

test("graded-qwen4 is a valid mode and may carry a lane default", () => {
  assert.equal(normalizeOne({ reasoningEffort: "graded-qwen4" }).reasoningEffort, "graded-qwen4");
  assert.equal(normalizeOne({ reasoningEffort: "graded-qwen4", reasoningEffortDefault: "high" }).reasoningEffortDefault, "high");
  assert.equal(normalizeOne({ reasoningEffort: "graded-qwen4", reasoningEffortDefault: "xhigh" }).reasoningEffortDefault, "xhigh");
  assert.throws(() => normalizeOne({ reasoningEffort: "graded-qwen4", reasoningEffortDefault: "max" }), /reasoningEffortDefault/);
  assert.throws(() => normalizeOne({ reasoningEffort: "passthrough", reasoningEffortDefault: "high" }), /not graded/);
});

// --- Mistral 5's effort levels -----------------------------------------------------------
//
// It takes low, high and max, always thinks (none is a 400), and its tokenizer reads no chat
// template (chat_template_kwargs is a 400).

const mistral5Lane = syntheticLane({ reasoningEffort: "graded-mistral5", thinkingDefault: "always" });
const mistral5 = (extra) => runProcess({ model: "test-lane", messages: [{ role: "user", content: "Is 91 prime?" }], ...extra }, mistral5Lane);

test("graded-mistral5 maps every effort word onto low, high or max, none and off included", () => {
  for (const [sent, got] of [["none", "low"], ["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "high"],
    ["high", "high"], ["auto", "high"], ["xhigh", "max"], ["max", "max"], ["MAX", "max"]]) {
    const result = mistral5({ reasoning_effort: sent });
    assert.equal(result.reasoning_effort, got, sent);
    assert.equal(result.chat_template_kwargs, undefined, sent);
  }
});

test("graded-mistral5 reads the camelCase and nested effort forms and sends one field", () => {
  const camel = mistral5({ reasoningEffort: "xhigh" });
  assert.equal(camel.reasoning_effort, "max");
  assert.equal(camel.reasoningEffort, undefined);
  const nested = mistral5({ reasoning: { effort: "none" } });
  assert.equal(nested.reasoning_effort, "low");
  assert.equal(nested.reasoning, undefined);
});

test("graded-mistral5 leaves a request without an effort to the model's own default", () => {
  const result = mistral5({});
  assert.equal(result.reasoning_effort, undefined);
  assert.equal(result.chat_template_kwargs, undefined);
});

test("graded-mistral5 drops chat_template_kwargs; a thinking flag set to false asks for low", () => {
  const off = mistral5({ reasoning_effort: "max", chat_template_kwargs: { enable_thinking: false } });
  assert.equal(off.reasoning_effort, "low");
  assert.equal(off.chat_template_kwargs, undefined);
  assert.equal(mistral5({ chat_template_kwargs: { thinking: false } }).reasoning_effort, "low");
  const on = mistral5({ reasoning_effort: "xhigh", chat_template_kwargs: { enable_thinking: true, other: 1 } });
  assert.equal(on.reasoning_effort, "max");
  assert.equal(on.chat_template_kwargs, undefined);
  const flagOnly = mistral5({ chat_template_kwargs: { enable_thinking: true } });
  assert.equal(flagOnly.reasoning_effort, undefined);
  assert.equal(flagOnly.chat_template_kwargs, undefined);
});

test("the Mistral 5 Nano lanes always think, on graded-mistral5, holding the GPU alone", () => {
  for (const model of ["mistral-5-nano-95b-a7b", "mistral-5-nano-95b-a7b-abliterated"]) {
    const lane = MODEL_CONFIG[model];
    assert.equal(lane.reasoningEffort, "graded-mistral5", model);
    assert.equal(lane.thinkingDefault, "always", model);
    assert.equal(lane.lifecycle, "exclusive", model);
  }
});

// Glimmer 1.5's template takes low, medium, high and xhigh and raises on any other word; it has no
// off switch, and it reads chat_template_kwargs (current_date, the effort).
const glimmerLane = syntheticLane({ reasoningEffort: "graded-glimmer", thinkingDefault: "always" });
const glimmer = (extra) => runProcess({ model: "test-lane", messages: [{ role: "user", content: "Is 91 prime?" }], ...extra }, glimmerLane);

test("graded-glimmer maps every effort word onto the four its template takes", () => {
  for (const [sent, got] of [["none", "low"], ["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "medium"],
    ["high", "high"], ["auto", "high"], ["xhigh", "xhigh"], ["max", "xhigh"], ["LOW", "low"]]) {
    assert.equal(glimmer({ reasoning_effort: sent }).reasoning_effort, got, sent);
    assert.equal(glimmer({ chat_template_kwargs: { reasoning_effort: sent } }).reasoning_effort, got, `${sent} in chat_template_kwargs`);
  }
  assert.equal(glimmer({}).reasoning_effort, undefined, "no effort: the model's own default");
});

test("graded-glimmer keeps the template arguments that are not about thinking", () => {
  const kept = glimmer({ reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true, reasoning_effort: "none", current_date: "2026-12-23" } });
  assert.equal(kept.reasoning_effort, "high", "the request's own effort wins over the template argument");
  assert.deepEqual(kept.chat_template_kwargs, { current_date: "2026-12-23" });
  const off = glimmer({ reasoning_effort: "max", chat_template_kwargs: { enable_thinking: false } });
  assert.equal(off.reasoning_effort, "low");
  assert.equal(off.chat_template_kwargs, undefined);
});

test("a JSON schema goes on to a template that writes it into the prompt", () => {
  const lane = syntheticLane({ reasoningEffort: "graded-glimmer", thinkingDefault: "always", jsonSchemaInTemplate: true });
  const run = (extra, target = lane) => runProcess({ model: "test-lane", messages: [{ role: "user", content: "Invent a person." }], ...extra }, target);
  const response_format = { type: "json_schema", json_schema: { name: "person", schema: { type: "object", properties: { age: { type: "integer" } } } } };
  const sent = run({ response_format, chat_template_kwargs: { enable_thinking: true, current_date: "2026-12-24" } });
  assert.deepEqual(sent.chat_template_kwargs, { current_date: "2026-12-24", response_format });
  assert.deepEqual(sent.response_format, response_format, "the engine still gets it");
  assert.equal(run({ response_format: { type: "json_object" } }).chat_template_kwargs, undefined);
  assert.equal(run({ response_format }, glimmerLane).chat_template_kwargs, undefined, "only on lanes that set the flag");
  assert.throws(() => normalizeOne({ jsonSchemaInTemplate: "yes" }), /invalid jsonSchemaInTemplate/);
});

test("the Muse Glimmer lanes always think, on graded-glimmer", () => {
  for (const model of Object.keys(MODEL_CONFIG).filter((id) => id.startsWith("muse-glimmer-1.5-30b"))) {
    assert.equal(MODEL_CONFIG[model].reasoningEffort, "graded-glimmer", model);
    assert.equal(MODEL_CONFIG[model].thinkingDefault, "always", model);
    assert.equal(MODEL_CONFIG[model].reasoningEffortDefault, "high", model);
    assert.equal(MODEL_CONFIG[model].jsonSchemaInTemplate, true, model);
  }
  assert.ok(MODEL_CONFIG["muse-glimmer-1.5-30b"]);
});

// The previews were trained at xhigh: they think at it unless the caller states an effort. The
// final pi adapter, trained at every effort, and the bare model keep the model's own default.
test("the Qwen4 xhigh-preview adapters default to xhigh, the caller's effort still wins", () => {
  for (const model of ["opencode", "hermes", "codex", "dsh", "omp"].map((a) => `qwen4-35b-a3b-nvfp4-${a}`)) {
    const lane = MODEL_CONFIG[model];
    assert.equal(lane.reasoningEffortDefault, "xhigh", model);
    const run = (payload) => runProcess({ model, messages: [{ role: "user", content: "Is 91 prime?" }], ...payload }, lane);
    assert.equal(run({}).reasoning_effort, "xhigh", model);
    assert.equal(run({ reasoning_effort: "low" }).reasoning_effort, "low", model);
    assert.equal(run({ reasoning_effort: "medium" }).reasoning_effort, "high", model);
    assert.equal(run({ reasoning_effort: "none" }).chat_template_kwargs.enable_thinking, false, model);
    assert.equal(run({ chat_template_kwargs: { enable_thinking: false } }).reasoning_effort, undefined, model);
  }
  for (const model of ["qwen4-35b-a3b-nvfp4", "qwen4-35b-a3b-nvfp4-pi"]) {
    assert.equal(MODEL_CONFIG[model].reasoningEffortDefault ?? null, null, model);
    assert.equal(runProcess({ model, messages: [{ role: "user", content: "Is 91 prime?" }] }, MODEL_CONFIG[model]).reasoning_effort, undefined, model);
  }
});

// --- LoRA adapters on a base lane ------------------------------------------------------------

const lane = (extra = {}) => ({ container: "vllm-base", maxModelLen: 32768, ...extra });
const adapters = (raw) => normalizeModelsConfig(raw, "<test>");

test("an adapter id runs on its base lane under its LoRA name", () => {
  const config = adapters({ base: lane(), "base-pi": lane({ adapterOf: "base", lora: "pi" }) });
  assert.equal(config.byModel["base-pi"].container, "vllm-base");
  assert.equal(config.byModel["base-pi"].lora, "pi");
  assert.equal(config.byContainer["vllm-base"], "base", "the container still names its base");
  assert.equal(config.byModel.base.lora, null);
});

test("adapter entries are checked against their base", () => {
  assert.throws(() => adapters({ "base-pi": lane({ adapterOf: "base", lora: "pi" }) }), /not in the file/);
  assert.throws(() => adapters({ base: lane(), x: lane({ adapterOf: "base" }) }), /both adapterOf and lora/);
  assert.throws(() => adapters({ base: lane(), x: lane({ container: "vllm-other", adapterOf: "base", lora: "pi" }) }), /base's container/);
  assert.throws(() => adapters({ base: lane(), a: lane({ adapterOf: "base", lora: "pi" }), b: lane({ adapterOf: "a", lora: "q" }) }), /adapter itself/);
  assert.throws(() => adapters({ base: lane(), a: lane({ adapterOf: "base", lora: "pi" }), b: lane({ adapterOf: "base", lora: "pi" }) }), /named by two/);
  assert.throws(() => adapters({ base: lane(), a: lane({ adapterOf: "base", lora: "p i" }) }), /invalid lora/);
  assert.throws(() => adapters({ base: lane(), other: lane() }), /assigned to both/, "two lanes still cannot share a container");
});

test("a request for an adapter id goes to the lane as the adapter's name", () => {
  const out = runProcess({ model: "test-lane-pi", messages: [{ role: "user", content: "hi" }] }, syntheticLane({ lora: "pi" }));
  assert.equal(out.model, "pi");
  const bare = runProcess({ model: "test-lane", messages: [{ role: "user", content: "hi" }] }, syntheticLane({ lora: null }));
  assert.equal(bare.model, "test-lane");
});

// --- Models that always think ---------------------------------------------------------------

test("thinkingDefault always is accepted and passes requests as template does", () => {
  assert.equal(normalizeOne({ thinkingDefault: "always" }).thinkingDefault, "always");
  assert.throws(() => normalizeOne({ thinkingDefault: "sometimes" }), /thinkingDefault/);
  const request = { model: "test-lane", messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" };
  assert.deepEqual(
    runProcess(structuredClone(request), syntheticLane({ thinkingDefault: "always" })),
    runProcess(structuredClone(request), syntheticLane({ thinkingDefault: "template" }))
  );
  assert.equal(MODEL_CONFIG["inkling-2-mini"].thinkingDefault, "always");
});
