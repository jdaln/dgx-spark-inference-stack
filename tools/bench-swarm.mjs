#!/usr/bin/env node
// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// Agent swarm benchmark through the gateway: --agents agents on each of --models, all at once
// (for two lanes that run together, such as a Qwen twin and an Inkling twin). Each agent works
// as a tool-calling agent does: it reads a long document one section per turn through a tool,
// streamed, until its context reaches --context-tokens, then answers a recall question about
// an early section through a second tool. Per lane: agents finished and correct, tool-call
// faults, turn latency, decode speed, the longest context reached. Over the run: the host's
// lowest available memory (from /proc/meminfo).
//
// Run it in a container with --network host (it starts nothing itself):
//   bench-swarm.mjs --models a,b [--agents 4] [--context-tokens 65536] [--section-tokens 8000]
// Each model may set its own role as ID:AGENTS:CONTEXT:SECTION:EFFORT (empty fields take the
// flags), e.g. 4 executors beside 2 reviewers that read big sections and think hard:
//   --models qwen-twin:4:65536:8000,inkling-twin:2:131072:32000:high
//     [--max-tokens 8192] [--time-limit-seconds 7200] [--seed N (default: new per run)] [--label NAME] [--out PATH]
//     [--url URL] [--api-key KEY] [--request-timeout-seconds N]
//   bench-swarm.mjs --self-test
// Report in tmp/bench-swarm/<label>-<time>.json. Exits 1 when an agent fails.
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorText, request } from "./lib/gateway-client.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(SCRIPT_DIR, "..");
const FILLER_PATH = join(REPO_DIR, "tools/testdata/bench/filler.txt");
// The filler is ~27000 tokens per copy (bench-lane's figure).
const FILLER_TOKENS = 27000;

const USAGE = `usage: bench-swarm.mjs --models ID[:AGENTS:CONTEXT:SECTION:EFFORT][,...] [--agents N] [--context-tokens N] [--section-tokens N]
  [--max-tokens N] [--time-limit-seconds N] [--seed N] [--label NAME] [--out PATH] [--url URL]
  [--api-key KEY] [--request-timeout-seconds N]
bench-swarm.mjs --self-test`;

function defaults() {
  return {
    models: [],
    agents: 4,
    contextTokens: 65536,
    sectionTokens: 8000,
    maxTokens: 8192,
    timeLimitMs: 7200 * 1000,
    // A new seed per run, so a run cannot reuse the prefix cache of the last; --seed repeats one.
    seed: Date.now() % 2147483647,
    label: null,
    out: null,
    url: process.env.GATEWAY_URL || "http://127.0.0.1:8009",
    apiKey: process.env.VLLM_API_KEY || "63TestTOKEN0REPLACEME",
    requestTimeoutMs: 3600 * 1000,
    selfTest: false,
  };
}

function parseArgs(argv) {
  const config = defaults();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "--models": config.models = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--agents": config.agents = Number(next()); break;
      case "--context-tokens": config.contextTokens = Number(next()); break;
      case "--section-tokens": config.sectionTokens = Number(next()); break;
      case "--max-tokens": config.maxTokens = Number(next()); break;
      case "--time-limit-seconds": config.timeLimitMs = Number(next()) * 1000; break;
      case "--seed": config.seed = Number(next()); break;
      case "--label": config.label = next(); break;
      case "--out": config.out = next(); break;
      case "--url": config.url = next(); break;
      case "--api-key": config.apiKey = next(); break;
      case "--request-timeout-seconds": config.requestTimeoutMs = Number(next()) * 1000; break;
      case "--self-test": config.selfTest = true; break;
      case "-h": case "--help": console.log(USAGE); process.exit(0); break;
      default: console.error(`unknown argument: ${arg}\n${USAGE}`); process.exit(2);
    }
  }
  if (!config.selfTest && config.models.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }
  return config;
}

// Deterministic per agent, so a rerun asks the same questions.
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper",
  "kelp", "lumen", "marble", "nickel", "onyx", "pewter", "quartz", "russet", "saffron", "tundra"];

export function checksumFor(rand) {
  return `${WORDS[Math.floor(rand() * WORDS.length)]}-${1000 + Math.floor(rand() * 9000)}`;
}

export const normalize = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "read_section",
      description: "Read one section of the document. Sections are numbered from 1.",
      parameters: { type: "object", properties: { section: { type: "integer", minimum: 1 } }, required: ["section"] },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_answer",
      description: "Submit the final answer to the question.",
      parameters: { type: "object", properties: { checksum: { type: "string" } }, required: ["checksum"] },
    },
  },
];

const SYSTEM = "You are a careful research agent. You work only through the tools. Read the document one " +
  "section at a time with read_section, in order, starting at section 1, until the tool says the document " +
  "has ended. Then answer the question it asks with submit_answer. Every section states its own checksum.";

// Joins streamed deltas into the turn's content and tool calls, as a client does.
export class TurnAssembler {
  constructor() {
    this.content = "";
    this.reasoning = "";
    this.calls = [];
    this.finish = null;
    this.usage = null;
  }

  add(event) {
    if (event.usage) this.usage = event.usage;
    const choice = event.choices?.[0];
    if (!choice) return 0;
    if (choice.finish_reason) this.finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    let produced = 0;
    if (delta.content) { this.content += delta.content; produced += delta.content.length; }
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (reasoning) { this.reasoning += reasoning; produced += reasoning.length; }
    for (const part of delta.tool_calls ?? []) {
      const index = part.index ?? this.calls.length;
      const call = (this.calls[index] ??= { id: "", name: "", arguments: "" });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name += part.function.name;
      if (part.function?.arguments) call.arguments += part.function.arguments;
      produced += 1;
    }
    return produced;
  }

  toolCalls() {
    return this.calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  }
}

// What a call asks for, or why it cannot be run.
export function parseCall(call) {
  const tool = TOOLS.find((t) => t.function.name === call.name);
  if (!tool) return { fault: "unknown_tool" };
  let args;
  try {
    args = JSON.parse(call.arguments || "{}");
  } catch {
    return { fault: "bad_json" };
  }
  if (args === null || typeof args !== "object") return { fault: "bad_args" };
  if (call.name === "read_section") {
    const n = Number(args.section);
    if (!Number.isInteger(n) || n < 1) return { fault: "bad_args" };
    return { name: call.name, section: n };
  }
  if (typeof args.checksum !== "string") return { fault: "bad_args" };
  return { name: call.name, checksum: args.checksum };
}

function sectionText(filler, n, checksum, chars) {
  const offset = ((n - 1) * 7919) % filler.length;
  let body = "";
  while (body.length < chars) body += filler.slice(offset) + filler;
  return `## Section ${n}\nChecksum of section ${n}: ${checksum}\n\n${body.slice(0, chars)}\n\n(End of section ${n}.)`;
}

const percentile = (values, p) => {
  const v = values.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
};
const round = (x, digits = 1) => (x === null || x === undefined ? null : Number(x.toFixed(digits)));

async function runAgent(config, model, index, filler, charsPerToken, deadline) {
  const rand = prng(config.seed + index * 7919 + [...model].reduce((a, c) => a + c.charCodeAt(0), 0));
  const checksums = [];
  const checksum = (n) => (checksums[n] ??= checksumFor(rand));
  const sectionChars = Math.round(config.sectionTokens * charsPerToken);
  const messages = [{ role: "system", content: SYSTEM },
    { role: "user", content: "Read the whole document, then answer the question at its end." }];
  const agent = { model, agent: index, status: "running", turns: [], faults: {}, sectionsRead: 0,
    maxPromptTokens: 0, question: null, expected: null, answer: null };
  const fault = (kind) => { agent.faults[kind] = (agent.faults[kind] ?? 0) + 1; };
  let promptTokens = 0;
  let nudges = 0;
  let ended = false;
  const maxTurns = Math.ceil(config.contextTokens / config.sectionTokens) + 10;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (Date.now() > deadline) { agent.status = "time_limit"; return agent; }
    const assembler = new TurnAssembler();
    const t0 = performance.now();
    let first = null;
    let last = null;
    const res = await request(config, "/v1/chat/completions", {
      model, messages, tools: TOOLS, tool_choice: "auto", parallel_tool_calls: false,
      max_tokens: config.maxTokens, stream: true, stream_options: { include_usage: true },
      ...(config.effort ? { reasoning_effort: config.effort } : {}),
    }, {
      onEvent(event, now) {
        if (assembler.add(event) > 0) {
          first ??= now;
          last = now;
        }
      },
    });
    const usage = assembler.usage;
    const completion = usage?.completion_tokens ?? 0;
    const row = {
      turn, status: res.status, ttftMs: first === null ? null : round(first - t0, 0),
      totalMs: round(performance.now() - t0, 0), promptTokens: usage?.prompt_tokens ?? null,
      completionTokens: completion, finish: assembler.finish,
      decodeTps: completion > 1 && last > first ? round((completion - 1) / ((last - first) / 1000)) : null,
    };
    agent.turns.push(row);
    if (res.status !== 200) {
      row.error = String(errorText(res)).slice(0, 200);
      agent.status = "http_error";
      return agent;
    }
    promptTokens = usage?.prompt_tokens ?? promptTokens + Math.round(sectionChars / charsPerToken);
    agent.maxPromptTokens = Math.max(agent.maxPromptTokens, promptTokens);

    const calls = assembler.toolCalls();
    if (calls.length === 0) {
      fault(assembler.finish === "length" ? "length_no_tool_call" : "no_tool_call");
      if (++nudges > 2) { agent.status = "no_tool_call"; return agent; }
      messages.push({ role: "assistant", content: assembler.content || "" });
      messages.push({ role: "user", content: "Continue. Use read_section or submit_answer; do not reply in text." });
      continue;
    }
    nudges = 0;
    if (calls.length > 1) fault("parallel_calls");
    messages.push({ role: "assistant", content: assembler.content || "",
      tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) });
    for (const [i, call] of calls.entries()) {
      let reply;
      const parsed = i === 0 ? parseCall(call) : { fault: null };
      if (i > 0) {
        reply = "Ignored: call one tool per turn.";
      } else if (parsed.fault) {
        fault(parsed.fault);
        reply = `Error: ${parsed.fault}. Arguments must be JSON matching the tool's schema.`;
      } else if (parsed.name === "submit_answer") {
        if (!ended) {
          fault("early_answer");
          reply = "The document has not ended yet. Keep reading.";
        } else {
          agent.answer = parsed.checksum;
          agent.status = normalize(parsed.checksum) === normalize(agent.expected) ? "correct" : "wrong";
          agent.sectionsRead = checksums.filter(Boolean).length;
          return agent;
        }
      } else {
        const n = parsed.section;
        if (n !== agent.sectionsRead + 1 && !ended) fault("out_of_order");
        if (ended || promptTokens + config.sectionTokens + config.maxTokens > config.contextTokens) {
          ended = true;
          // An early section, so the answer needs the whole context. Asked once.
          if (agent.question === null) {
            const read = Math.max(1, agent.sectionsRead);
            agent.question = 1 + Math.floor(rand() * Math.max(1, Math.ceil(read / 2)));
            agent.expected = checksum(agent.question);
          }
          reply = `The document has ended. Question: what is the checksum of section ${agent.question}? ` +
            "Answer with submit_answer.";
        } else {
          reply = sectionText(filler, n, checksum(n), sectionChars);
          agent.sectionsRead = Math.max(agent.sectionsRead, n);
        }
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: reply });
    }
  }
  agent.status = "turn_limit";
  return agent;
}

function laneSummary(model, agents, wallMs) {
  const turns = agents.flatMap((a) => a.turns);
  const faults = {};
  for (const a of agents) for (const [k, v] of Object.entries(a.faults)) faults[k] = (faults[k] ?? 0) + v;
  const faultCount = Object.values(faults).reduce((x, y) => x + y, 0);
  const statuses = {};
  for (const a of agents) statuses[a.status] = (statuses[a.status] ?? 0) + 1;
  const completion = turns.reduce((x, t) => x + (t.completionTokens ?? 0), 0);
  return {
    model,
    agents: agents.length,
    correct: statuses.correct ?? 0,
    statuses,
    turns: turns.length,
    faults,
    faultRate: turns.length ? round(faultCount / turns.length, 3) : null,
    ttftP50Ms: percentile(turns.map((t) => t.ttftMs), 50),
    ttftP95Ms: percentile(turns.map((t) => t.ttftMs), 95),
    turnP50Ms: percentile(turns.map((t) => t.totalMs), 50),
    turnP95Ms: percentile(turns.map((t) => t.totalMs), 95),
    decodeTpsP50: percentile(turns.map((t) => t.decodeTps), 50),
    aggregateTps: wallMs > 0 ? round(completion / (wallMs / 1000)) : null,
    maxPromptTokens: Math.max(0, ...agents.map((a) => a.maxPromptTokens)),
  };
}

function memorySampler() {
  let minKiB = null;
  const read = () => {
    try {
      const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"));
      if (m) minKiB = minKiB === null ? Number(m[1]) : Math.min(minKiB, Number(m[1]));
    } catch {
      // not Linux
    }
  };
  read();
  const timer = setInterval(read, 2000);
  return { stop() { clearInterval(timer); read(); return minKiB === null ? null : round(minKiB / 1048576); } };
}

// --models entries: ID[:AGENTS[:CONTEXT[:SECTION[:EFFORT]]]], empty fields from the flags.
export function laneSpecs(config) {
  return config.models.map((entry) => {
    const [model, agents, context, section, effort] = entry.split(":");
    const num = (v, d) => (v ? Number(v) : d);
    return { model, agents: num(agents, config.agents), contextTokens: num(context, config.contextTokens),
      sectionTokens: num(section, config.sectionTokens), effort: effort || null };
  });
}

export async function runSwarm(config, filler) {
  const charsPerToken = filler.length / FILLER_TOKENS;
  const deadline = Date.now() + config.timeLimitMs;
  const memory = memorySampler();
  const t0 = performance.now();
  const lanes = await Promise.all(laneSpecs(config).map(async (spec) => {
    const laneConfig = { ...config, contextTokens: spec.contextTokens, sectionTokens: spec.sectionTokens, effort: spec.effort };
    const agents = await Promise.all(Array.from({ length: spec.agents },
      (_, i) => runAgent(laneConfig, spec.model, i, filler, charsPerToken, deadline)));
    return { model: spec.model, spec, agents, wallMs: performance.now() - t0 };
  }));
  const memoryFloorGiB = memory.stop();
  return {
    config: { ...config, apiKey: undefined },
    wallSeconds: round((performance.now() - t0) / 1000),
    memoryFloorGiB,
    lanes: lanes.map((l) => ({ spec: l.spec, summary: laneSummary(l.model, l.agents, l.wallMs), agents: l.agents })),
  };
}

function printSummary(report) {
  for (const { summary: s } of report.lanes) {
    const faults = Object.entries(s.faults).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
    console.log(`swarm ${s.model}: ${s.correct}/${s.agents} correct (${Object.entries(s.statuses).map(([k, v]) => `${k} ${v}`).join(", ")}), ` +
      `${s.turns} turns, faults ${faults} (${((s.faultRate ?? 0) * 100).toFixed(1)}%), ` +
      `ttft p50 ${s.ttftP50Ms} ms p95 ${s.ttftP95Ms} ms, turn p50 ${s.turnP50Ms} ms p95 ${s.turnP95Ms} ms, ` +
      `decode p50 ${s.decodeTpsP50} tok/s, aggregate ${s.aggregateTps} tok/s, context up to ${s.maxPromptTokens} tokens`);
  }
  console.log(`swarm wall ${report.wallSeconds} s, memory floor ${report.memoryFloorGiB ?? "?"} GiB`);
}

// --- Self-test: a fake gateway that plays a well-behaved agent, and one that misbehaves --------

function fakeGateway(behaviour) {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      server.efforts.add(`${body.model}=${body.reasoning_effort ?? ""}`);
      const last = body.messages.at(-1);
      const all = body.messages.map((m) => m.content ?? "").join("\n");
      let call;
      if (behaviour === "text") {
        call = null;
      } else if (last.role === "tool" && /Question: what is the checksum of section (\d+)/.test(last.content)) {
        const q = /Question: what is the checksum of section (\d+)/.exec(last.content)[1];
        const found = new RegExp(`Checksum of section ${q}: (\\S+)`).exec(all)[1];
        call = { name: "submit_answer", arguments: JSON.stringify({ checksum: behaviour === "wrong" ? "nope-0000" : found }) };
      } else {
        const read = (all.match(/^## Section \d+$/gm) ?? []).length;
        call = { name: "read_section", arguments: JSON.stringify({ section: read + 1 }) };
      }
      const prompt = Math.round(all.length / 3.4);
      const events = [];
      if (call) {
        const half = Math.floor(call.arguments.length / 2);
        events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: call.name, arguments: call.arguments.slice(0, half) } }] } }] });
        events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: call.arguments.slice(half) } }] }, finish_reason: "tool_calls" }] });
      } else {
        events.push({ choices: [{ index: 0, delta: { content: "I would read it." }, finish_reason: "stop" }] });
      }
      events.push({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: 12 } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  server.efforts = new Set();
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

async function selfTest() {
  const failures = [];
  const check = (ok, label) => { if (!ok) failures.push(label); };

  const a = new TurnAssembler();
  a.add({ choices: [{ delta: { tool_calls: [{ index: 0, id: "x", function: { name: "read_", arguments: "{\"sec" } }] } }] });
  a.add({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "section", arguments: "tion\": 3}" } }] }, finish_reason: "tool_calls" }] });
  a.add({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  const calls = a.toolCalls();
  check(calls.length === 1 && calls[0].name === "read_section" && parseCall(calls[0]).section === 3, "assembler joins a call split across chunks");
  check(a.usage?.prompt_tokens === 10 && a.finish === "tool_calls", "assembler keeps usage and finish reason");
  check(parseCall({ name: "read_section", arguments: "{bad" }).fault === "bad_json", "bad JSON is a fault");
  check(parseCall({ name: "delete_all", arguments: "{}" }).fault === "unknown_tool", "an unknown tool is a fault");
  check(parseCall({ name: "read_section", arguments: "{\"section\": 0}" }).fault === "bad_args", "section 0 is a fault");
  check(normalize(" Amber-4821. ") === "amber-4821", "answers are normalized");
  const r1 = prng(1);
  const r2 = prng(1);
  check(checksumFor(r1) === checksumFor(r2), "checksums are deterministic per seed");

  const filler = existsSync(FILLER_PATH) ? readFileSync(FILLER_PATH, "utf8") : "filler text. ".repeat(4000);
  for (const [behaviour, expect] of [["good", "correct"], ["wrong", "wrong"], ["text", "no_tool_call"]]) {
    const server = await fakeGateway(behaviour);
    const config = { ...defaults(), selfTest: true, models: ["fake-a", "fake-b:1:20000:4000:high"], agents: 2, contextTokens: 30000,
      sectionTokens: 4000, maxTokens: 1000, url: `http://127.0.0.1:${server.address().port}` };
    const report = await runSwarm(config, filler);
    server.close();
    const statuses = report.lanes.flatMap((l) => l.agents.map((x) => x.status));
    check(statuses.length === 3 && statuses.every((s) => s === expect), `fake gateway '${behaviour}' gives ${expect} (got ${statuses.join(",")})`);
    if (behaviour === "good") {
      const s = report.lanes[0].summary;
      check(s.turns > 4 && s.faultRate === 0 && s.maxPromptTokens > 0, "a good run reads several sections without faults");
      check(report.lanes[0].agents.length === 2 && report.lanes[1].agents.length === 1, "each model runs its own number of agents");
      const efforts = [...server.efforts].sort().join(" ");
      check(efforts === "fake-a= fake-b=high", `a role's effort reaches its requests (got ${efforts})`);
      check(report.lanes[1].summary.maxPromptTokens <= 20000, "a role's context limit holds");
    }
    if (behaviour === "text") check((report.lanes[0].summary.faults.no_tool_call ?? 0) === 6, "text replies are counted and nudged twice per agent");
  }
  return failures;
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  if (config.selfTest) {
    const failures = await selfTest();
    if (failures.length) {
      console.error(`self-test FAILED:\n  ${failures.join("\n  ")}`);
      process.exit(1);
    }
    console.log("self-test OK");
    return;
  }
  const lanes = JSON.parse(readFileSync(join(REPO_DIR, "models.json"), "utf8"));
  for (const { model, contextTokens } of laneSpecs(config)) {
    const lane = lanes[model];
    if (!lane) { console.error(`unknown model: ${model}`); process.exit(2); }
    if ((lane.toolSupport ?? "full") === "none") { console.error(`${model} has no tool support`); process.exit(2); }
    if (lane.maxModelLen && contextTokens > lane.maxModelLen) {
      console.error(`context ${contextTokens} is over ${model}'s maxModelLen ${lane.maxModelLen}`);
      process.exit(2);
    }
  }
  // Wake the lanes one at a time: lanes that run together start in turn, and a request that
  // arrives while the other is still loading gets model_busy.
  for (const { model } of laneSpecs(config)) {
    let awake = false;
    for (let attempt = 1; attempt <= 10 && !awake; attempt += 1) {
      const res = await request(config, "/v1/chat/completions",
        { model, messages: [{ role: "user", content: "ok" }], max_tokens: 1 });
      awake = res.status === 200;
      if (!awake) {
        console.error(`wake ${model}, attempt ${attempt}: ${res.status} ${String(errorText(res)).slice(0, 160)}`);
        await new Promise((r) => setTimeout(r, 30000));
      }
    }
    if (!awake) { console.error(`${model} did not wake`); process.exit(1); }
  }
  const filler = readFileSync(FILLER_PATH, "utf8");
  const report = await runSwarm(config, filler);
  printSummary(report);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const out = config.out ?? join(REPO_DIR, "tmp/bench-swarm", `${config.label ?? laneSpecs(config).map((s) => s.model).join("+")}-${stamp}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`report: ${out}`);
  const failed = report.lanes.some((l) => l.agents.some((x) => x.status !== "correct"));
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
