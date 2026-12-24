#!/usr/bin/env node
// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// Coding-agent benchmark through the gateway. Each task is a change this repository once made:
// OpenCode gets the repository as it was before that commit and a written spec
// (bench-agent/tasks/<id>.md), and the tests the commit added, which it never sees, grade the result.
//
// The agent runs as an unprivileged user in a container on a network without a way out. A small
// forwarder is its only route, to the gateway. Grading runs in another container, without network.
//
//   bench-agent.mjs --model ID [--tasks a,b] [--repeats N] [--sessions N] [--limit-minutes N]
//     [--effort LEVEL] [--label NAME] [--out PATH] [--url URL] [--api-key KEY]
//   bench-agent.mjs --list
//   bench-agent.mjs --self-test [--tasks a,b]   # no model: every task fails before its change and
//                                               # passes after it; the sandbox works and is closed
// It needs Docker and the repository's full history. Each run's files (work tree, agent events,
// test output) and report.json are in tmp/bench-agent/<label>-<time>/. Exits 0 once every run was
// graded, whatever the score.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorText, request } from "./lib/gateway-client.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(SCRIPT_DIR, "..");
const HOME_DIR = join(SCRIPT_DIR, "bench-agent");
const TASKS = JSON.parse(readFileSync(join(HOME_DIR, "tasks.json"), "utf8"));
const IMAGE = "bench-agent-opencode";
const USER = `${process.getuid()}:${process.getgid()}`;
// Instructions meant for other agents, and a client config that points outside the sandbox.
const NOT_FOR_THE_AGENT = ["AGENTS.md", "CLAUDE.md", ".claude", "skills", "opencode.json"];

const SURROUNDINGS = `

---
The repository is in the current folder. Node 24 is installed, there is no network and no Docker. Run
the tests with \`node --test\` inside \`waker/\` or \`request-validator/\`. Make the change in the files
and check it; do not commit. Nobody can answer questions: decide yourself, then finish.
`;

const USAGE = `usage: bench-agent.mjs --model ID [--tasks a,b] [--repeats N] [--sessions N] [--limit-minutes N]
  [--effort LEVEL] [--label NAME] [--out PATH] [--url URL] [--api-key KEY]
bench-agent.mjs --list | --self-test [--tasks a,b]`;

function parseArgs(argv) {
  const config = {
    model: null, tasks: Object.keys(TASKS), repeats: 1, sessions: 4, limitMinutes: 25, effort: null, label: null, out: null,
    url: process.env.GATEWAY_URL || "http://127.0.0.1:8009",
    apiKey: process.env.VLLM_API_KEY || "63TestTOKEN0REPLACEME",
    requestTimeoutMs: 3000 * 1000, selfTest: false, list: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const next = () => argv[++i];
    switch (argv[i]) {
      case "--model": config.model = next(); break;
      case "--tasks": config.tasks = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--repeats": config.repeats = Number(next()); break;
      case "--sessions": config.sessions = Number(next()); break;
      case "--limit-minutes": config.limitMinutes = Number(next()); break;
      case "--effort": config.effort = next(); break;
      case "--label": config.label = next(); break;
      case "--out": config.out = next(); break;
      case "--url": config.url = next(); break;
      case "--api-key": config.apiKey = next(); break;
      case "--list": config.list = true; break;
      case "--self-test": config.selfTest = true; break;
      case "-h": case "--help": console.log(USAGE); process.exit(0); break;
      default: console.error(`unknown argument: ${argv[i]}\n${USAGE}`); process.exit(2);
    }
  }
  const unknown = config.tasks.filter((id) => !TASKS[id]);
  const count = (n) => Number.isInteger(n) && n > 0;
  if (unknown.length || !count(config.repeats) || !count(config.sessions) || !(config.limitMinutes > 0)
    || !(config.model || config.list || config.selfTest)) {
    console.error(unknown.length ? `unknown task: ${unknown.join(", ")}` : USAGE);
    process.exit(2);
  }
  return config;
}

// ---------------------------------------------------------------------------------------
// Docker

function run(command, args, { timeoutMs = 120000, input } = {}) {
  return new Promise((done) => {
    const child = execFile(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
      done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
  });
}
async function must(command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  return result.stdout.trim();
}

const LOCKED_DOWN = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512"];

// The gateway refuses a Host it does not know (gateway.conf): the route goes by a name it accepts.
const ROUTE_HOST = "host.docker.internal";

// The only way out of the sandbox network: bytes to and from the gateway (or the self-test's model).
const FORWARDER = `const net = require("node:net"), [host, port] = process.argv.slice(1);
net.createServer((client) => { const up = net.connect(Number(port), host);
  client.pipe(up).pipe(client); for (const s of [client, up]) s.on("error", () => { client.destroy(); up.destroy(); });
}).listen(8080);`;

async function openSandbox(id, target) {
  const network = `bench-agent-${id}`;
  const forwarder = `bench-agent-route-${id}`;
  await must("docker", ["network", "create", "--internal", network]);
  await must("docker", ["run", "-d", "--rm", "--name", forwarder, "--network", target.network, "--user", "65534:65534", "--read-only",
    ...LOCKED_DOWN, "--entrypoint", "node", IMAGE, "-e", FORWARDER, "--", target.host, String(target.port)]);
  await must("docker", ["network", "connect", "--alias", ROUTE_HOST, network, forwarder]);
  return { network, close: async () => {
    await run("docker", ["rm", "-f", forwarder]);
    await run("docker", ["network", "rm", network]);
  } };
}

async function gatewayTarget() {
  const networks = (await must("docker", ["inspect", "-f", "{{range $name, $_ := .NetworkSettings.Networks}}{{$name}}\n{{end}}", "vllm-gateway"])).split("\n");
  return { network: networks.find((name) => name.endsWith("vllm_internal")) ?? networks[0], host: "vllm-gateway", port: 8080 };
}

// ---------------------------------------------------------------------------------------
// Trees and grading

const git = (args) => execFileSync("git", args, { cwd: REPO_DIR, maxBuffer: 256 * 1024 * 1024 });

function checkHistory(ids) {
  for (const id of ids) {
    for (const commit of [TASKS[id].base, TASKS[id].solution]) {
      try {
        execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: REPO_DIR, stdio: "ignore" });
      } catch {
        console.error(`commit ${commit} (task ${id}) is not in this clone; fetch the full history: git fetch --unshallow`);
        process.exit(2);
      }
    }
  }
}

function unpack(commit, dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-x", "-C", dir], { input: git(["archive", commit]) });
}

function copyFrom(commit, file, dir) {
  const target = join(dir, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, git(["show", `${commit}:${file}`]));
}

// Runs test files from `commit` against a tree, in a container without network. The tree is copied
// first: neither the tests nor the agent's code can change it. A test that hangs, as one does on the
// tree before its change, keeps node alive: the run is cut after `seconds` and counts as failed.
async function runTests(tree, task, commit, files, { pattern, logPath, seconds = 60 } = {}) {
  const overlay = `${tree}.tests-${randomBytes(3).toString("hex")}`;
  for (const file of files) copyFrom(commit, `${task.package}/${file}`, overlay);
  const name = `bench-agent-grade-${randomBytes(4).toString("hex")}`;
  const script = `mkdir /tmp/w && cd /src && tar --exclude=./.git --exclude=./tmp -cf - . | tar -xf - -C /tmp/w && cp -r /tests/. /tmp/w/ && cd "/tmp/w/$1" && shift
exec timeout -k 2 ${seconds} node --test --test-reporter=tap --test-timeout=20000 "$@"`;
  const args = ["run", "--rm", "--init", "--name", name, "--network", "none", "--user", USER, "--memory", "2g", "--cpus", "2", ...LOCKED_DOWN,
    "--tmpfs", "/tmp:exec,mode=1777,size=1g", "-v", `${tree}:/src:ro`, "-v", `${overlay}:/tests:ro`, "--entrypoint", "sh", IMAGE,
    "-c", script, "sh", task.package, ...(pattern ? [`--test-name-pattern=${pattern}`] : []), ...files];
  const result = await run("docker", args, { timeoutMs: 240000 });
  await run("docker", ["rm", "-f", name]);
  rmSync(overlay, { recursive: true, force: true });
  if (logPath) writeFileSync(logPath, `${result.stdout}\n${result.stderr}`);
  const count = (word) => Number(new RegExp(`^# ${word} (\\d+)$`, "m").exec(result.stdout)?.[1] ?? NaN);
  return { pass: count("pass") || 0, fail: Number.isNaN(count("fail")) ? 1 : count("fail") + (count("cancelled") || 0) };
}

const hiddenTests = (tree, task, logPath, seconds) => runTests(tree, task, task.solution, task.tests, { pattern: task.pattern, logPath, seconds });
const existingTests = (tree, task, logPath) => runTests(tree, task, task.base, task.existing, { logPath });
const solvedBy = (task, result) => result.pass >= task.hidden && result.fail === 0;

// ---------------------------------------------------------------------------------------
// The agent

function agentConfig(model) {
  const roster = JSON.parse(readFileSync(join(REPO_DIR, "opencode.json"), "utf8"));
  const lane = JSON.parse(readFileSync(join(REPO_DIR, "models.json"), "utf8"))[model];
  const entry = roster.provider.dgx.models[model]
    ?? { name: model, reasoning: true, tool_call: true, limit: { context: lane?.maxModelLen ?? 131072, output: 32768 } };
  return {
    $schema: "https://opencode.ai/config.json",
    model: `dgx/${model}`, small_model: `dgx/${model}`, autoupdate: false, share: "disabled",
    enabled_providers: ["dgx"], ...(roster.compaction ? { compaction: roster.compaction } : {}),
    permission: { "*": "allow", webfetch: "deny", websearch: "deny", question: "deny" },
    provider: { dgx: { npm: "@ai-sdk/openai-compatible", name: "gateway",
      // The shipped timeouts: without them OpenCode hangs up after five silent minutes and asks again.
      options: { ...roster.provider.dgx.options, baseURL: `http://${ROUTE_HOST}:8080/v1`, apiKey: "{env:VLLM_API_KEY}" },
      models: { [model]: entry } } },
  };
}

// What OpenCode's event stream says about a run.
export function readEvents(text) {
  const seen = { steps: 0, toolCalls: 0, failedToolCalls: 0, outputTokens: 0, reasoningTokens: 0, largestPrompt: 0, errors: [] };
  for (const line of text.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const part = event.part ?? {};
    if (event.type === "step_finish") {
      seen.steps += 1;
      const tokens = part.tokens ?? {};
      seen.outputTokens += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
      seen.reasoningTokens += tokens.reasoning ?? 0;
      seen.largestPrompt = Math.max(seen.largestPrompt, (tokens.input ?? 0) + (tokens.cache?.read ?? 0));
    } else if (event.type === "tool_use") {
      seen.toolCalls += 1;
      if (part.state?.status === "error") seen.failedToolCalls += 1;
    } else if (event.type === "error") {
      seen.errors.push(String(event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? "error").slice(0, 300));
    }
  }
  return seen;
}

async function runAgent({ network, dir, work, prompt, configPath, model, effort, apiKey, limitMs }) {
  writeFileSync(join(dir, "prompt.md"), prompt);
  const name = `bench-agent-run-${randomBytes(4).toString("hex")}`;
  const script = `git init -q . && git add -A && git -c user.name=bench -c user.email=bench@localhost commit -qm start
exec opencode run --auto --pure --format json --title bench --model "$1" $2 "$(cat /bench/prompt.md)"`;
  const args = ["run", "--rm", "--init", "--name", name, "--network", network, "--user", USER, "--memory", "6g", "--cpus", "4", ...LOCKED_DOWN,
    "--tmpfs", "/tmp:exec,mode=1777,size=1g", "--tmpfs", "/home/agent:exec,mode=1777,size=1g",
    "-e", "HOME=/home/agent", "-e", "OPENCODE_CONFIG=/bench/opencode.json", "-e", "VLLM_API_KEY",
    "-e", "OPENCODE_DISABLE_AUTOUPDATE=1", "-e", "OPENCODE_DISABLE_MODELS_FETCH=1", "-e", "OPENCODE_DISABLE_LSP_DOWNLOAD=1",
    "-v", `${work}:/work`, "-v", `${join(dir, "prompt.md")}:/bench/prompt.md:ro`, "-v", `${configPath}:/bench/opencode.json:ro`,
    "-w", "/work", "--entrypoint", "sh", IMAGE, "-c", script, "sh", `dgx/${model}`, effort ? `--variant ${effort}` : ""];
  const events = openSync(join(dir, "events.jsonl"), "w");
  const errors = openSync(join(dir, "agent.err"), "w");
  const started = Date.now();
  let timedOut = false;
  const code = await new Promise((done) => {
    const child = spawn("docker", args, { stdio: ["ignore", events, errors], env: { ...process.env, VLLM_API_KEY: apiKey } });
    const timer = setTimeout(() => { timedOut = true; execFile("docker", ["kill", name], () => {}); }, limitMs);
    child.on("close", (exitCode) => { clearTimeout(timer); done(exitCode); });
  });
  closeSync(events);
  closeSync(errors);
  return { code, timedOut, seconds: Math.round((Date.now() - started) / 1000), ...readEvents(readFileSync(join(dir, "events.jsonl"), "utf8")) };
}

async function runTask(config, sandbox, out, configPath, id, repeat) {
  const task = TASKS[id];
  const dir = join(out, `${id}-${repeat}`);
  const work = join(dir, "work");
  unpack(task.base, work);
  for (const name of NOT_FOR_THE_AGENT) rmSync(join(work, name), { recursive: true, force: true });
  const agent = await runAgent({ network: sandbox.network, dir, work, configPath, model: config.model, effort: config.effort,
    apiKey: config.apiKey, limitMs: config.limitMinutes * 60000, prompt: readFileSync(join(HOME_DIR, "tasks", `${id}.md`), "utf8") + SURROUNDINGS });
  const [hidden, existing] = await Promise.all([hiddenTests(work, task, join(dir, "hidden.tap")),
    task.existing.length ? existingTests(work, task, join(dir, "existing.tap")) : null]);
  const result = { task: id, repeat, solved: solvedBy(task, hidden), hiddenPassed: hidden.pass, hidden: task.hidden,
    existingBroken: existing ? existing.fail : null, ...agent };
  console.error(`${id} #${repeat}: ${result.solved ? "solved" : `not solved (${hidden.pass}/${task.hidden} hidden tests)`}, ${(agent.seconds / 60).toFixed(1)} min`
    + `${agent.timedOut ? " (time limit)" : ""}, ${agent.toolCalls} tool calls, ${agent.outputTokens} tokens out`
    + `${existing?.fail ? `, ${existing.fail} existing tests broken` : ""}${agent.errors.length ? `, error: ${agent.errors[0]}` : ""}`);
  return result;
}

// Runs jobs, at most `limit` at once, in order.
async function pool(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  }));
  return results;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export function summarize(results) {
  const byRepeat = {};
  for (const r of results) byRepeat[r.repeat] = (byRepeat[r.repeat] ?? 0) + (r.solved ? 1 : 0);
  const sum = (key) => results.reduce((total, r) => total + (r[key] ?? 0), 0);
  return {
    runs: results.length, solved: results.filter((r) => r.solved).length, solvedByRepeat: Object.values(byRepeat),
    medianMinutes: Number((median(results.map((r) => r.seconds)) / 60).toFixed(1)),
    slowestMinutes: Number((Math.max(...results.map((r) => r.seconds)) / 60).toFixed(1)),
    timeLimits: results.filter((r) => r.timedOut).length, existingTestsBroken: sum("existingBroken"),
    toolCalls: sum("toolCalls"), failedToolCalls: sum("failedToolCalls"), medianOutputTokens: median(results.map((r) => r.outputTokens)),
    notSolved: results.filter((r) => !r.solved).map((r) => `${r.task} #${r.repeat} (${r.hiddenPassed}/${r.hidden})`),
  };
}

const buildImage = () => must("docker", ["build", "-q", "-t", IMAGE, HOME_DIR], { timeoutMs: 900000 });

async function benchmark(config) {
  checkHistory(config.tasks);
  await buildImage();
  console.error(`waking ${config.model} ...`);
  // A first start after the caches were cleared can outlast the wait for its health (HEALTH_TIMEOUT_MS)
  // while the lane goes on loading: ask again.
  let wake;
  for (const deadline = Date.now() + 45 * 60000; ;) {
    wake = await request(config, "/v1/chat/completions", { model: config.model, messages: [{ role: "user", content: "Reply with ok." }], max_tokens: 2048 });
    if (wake.status === 200 || !(wake.status >= 502 && wake.status <= 504) || Date.now() > deadline) break;
    console.error(`not up yet: ${errorText(wake)}`);
    await new Promise((done) => setTimeout(done, 15000));
  }
  if (wake.status !== 200) {
    console.error(`${config.model} did not answer: ${errorText(wake)}`);
    process.exit(1);
  }
  const startedAt = new Date().toISOString();
  const out = resolve(config.out ?? join(REPO_DIR, "tmp", "bench-agent", `${config.label ?? config.model}-${startedAt.replace(/[-:]|\.\d+/g, "")}`));
  mkdirSync(out, { recursive: true });
  const configPath = join(out, "opencode.json");
  writeFileSync(configPath, JSON.stringify(agentConfig(config.model), null, 2));
  const sandbox = await openSandbox(randomBytes(4).toString("hex"), await gatewayTarget());
  let results;
  try {
    const jobs = [];
    for (let repeat = 1; repeat <= config.repeats; repeat += 1) {
      for (const id of config.tasks) jobs.push(() => runTask(config, sandbox, out, configPath, id, repeat));
    }
    results = await pool(jobs, config.sessions);
  } finally {
    await sandbox.close();
  }
  const summary = summarize(results);
  const { model, effort, sessions, limitMinutes, repeats } = config;
  writeFileSync(join(out, "report.json"), `${JSON.stringify({ model, effort, sessions, limitMinutes, repeats, startedAt, finishedAt: new Date().toISOString(), summary, results }, null, 2)}\n`);
  console.log(`${model}${effort ? ` at ${effort}` : ""}: solved ${summary.solved} of ${summary.runs} (by repeat: ${summary.solvedByRepeat.join(", ")}), median ${summary.medianMinutes} min, slowest ${summary.slowestMinutes}, `
    + `${summary.timeLimits} at the time limit, ${summary.failedToolCalls} of ${summary.toolCalls} tool calls failed, ${summary.existingTestsBroken} existing tests broken, median ${summary.medianOutputTokens} tokens out`);
  if (summary.notSolved.length) console.log(`not solved: ${summary.notSolved.join(", ")}`);
  console.log(`report: ${join(out, "report.json")}`);
}

// ---------------------------------------------------------------------------------------
// Self-test

// A model that asks for one shell command, then answers. It speaks just enough of the API.
const STAND_IN = `const http = require("node:http");
http.createServer((req, res) => { let raw = ""; req.on("data", (c) => { raw += c; }); req.on("end", () => {
  const body = JSON.parse(raw || "{}"); const answered = (body.messages ?? []).some((m) => m.role === "tool");
  const command = "echo made-by-the-agent > agent.txt; (wget -q -T 3 -O- http://1.1.1.1 || echo closed) > route.txt 2>&1; (wget -q -T 3 -O- http://example.com || echo closed) > name.txt 2>&1; ls /bench > bench.txt";
  const delta = answered ? { content: "Done." } : { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command, description: "check the sandbox" }) } }] };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (choice, extra) => res.write("data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: body.model, choices: choice ? [choice] : [], ...extra }) + "\\n\\n");
  send({ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }); send({ index: 0, delta: {}, finish_reason: answered ? "stop" : "tool_calls" });
  send(null, { usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }); res.end("data: [DONE]\\n\\n"); }); }).listen(8080);`;

async function selfTest(config) {
  const failures = [];
  const expect = (what, ok) => { if (!ok) failures.push(what); };
  checkHistory(config.tasks);
  await buildImage();
  const id = randomBytes(4).toString("hex");
  const out = join(REPO_DIR, "tmp", "bench-agent", `self-test-${id}`);

  const totals = summarize([{ task: "a", repeat: 1, solved: true, seconds: 60, outputTokens: 10, existingBroken: 0 },
    { task: "a", repeat: 2, solved: false, seconds: 180, outputTokens: 30, existingBroken: 2, hiddenPassed: 1, hidden: 3, timedOut: true }]);
  expect("summary", totals.solved === 1 && totals.medianMinutes === 2 && totals.timeLimits === 1 && totals.existingTestsBroken === 2 && totals.notSolved[0] === "a #2 (1/3)");

  const checks = config.tasks.map((task) => async () => {
    const t = TASKS[task];
    const before = join(out, `${task}-before`);
    const after = join(out, `${task}-after`);
    unpack(t.base, before);
    unpack(t.base, after);
    for (const file of t.reference) copyFrom(t.solution, file, after);
    const [failing, passing, kept, start] = await Promise.all([hiddenTests(before, t, undefined, 25), hiddenTests(after, t, join(out, `${task}.tap`)),
      t.existing.length ? existingTests(after, t) : { fail: 0 }, t.existing.length ? existingTests(before, t) : { fail: 0 }]);
    expect(`${task}: the hidden tests pass before the change`, !solvedBy(t, failing));
    expect(`${task}: the reference change does not pass (${passing.pass} of ${t.hidden}, ${passing.fail} failed)`, solvedBy(t, passing));
    expect(`${task}: the existing tests fail before the change (${start.fail})`, start.fail === 0);
    expect(`${task}: the reference change breaks existing tests (${kept.fail})`, kept.fail === 0);
    expect(`${task}: no spec`, existsSync(join(HOME_DIR, "tasks", `${task}.md`)));
  });

  const sandboxCheck = async () => {
    const outside = `bench-agent-outside-${id}`;
    const standIn = `bench-agent-model-${id}`;
    let sandbox;
    try {
      await must("docker", ["network", "create", "--internal", outside]);
      await must("docker", ["run", "-d", "--rm", "--name", standIn, "--network", outside, "--user", "65534:65534", "--read-only", ...LOCKED_DOWN,
        "--entrypoint", "node", IMAGE, "-e", STAND_IN]);
      sandbox = await openSandbox(id, { network: outside, host: standIn, port: 8080 });
      const dir = join(out, "sandbox");
      const work = join(dir, "work");
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, "README.md"), "self-test\n");
      const configPath = join(dir, "opencode.json");
      writeFileSync(configPath, JSON.stringify(agentConfig("self-test-model")));
      const agent = await runAgent({ network: sandbox.network, dir, work, configPath, model: "self-test-model", apiKey: "none", limitMs: 90000, prompt: "Check the sandbox." });
      const read = (file) => { try { return readFileSync(join(work, file), "utf8").trim(); } catch { return "(missing)"; } };
      expect(`the agent ran no command (exit ${agent.code}, ${agent.errors[0] ?? readFileSync(join(dir, "agent.err"), "utf8").trim().slice(0, 300)})`, read("agent.txt") === "made-by-the-agent");
      expect(`the sandbox reaches an address outside: ${read("route.txt").slice(0, 80)}`, /closed$/.test(read("route.txt")));
      expect(`the sandbox resolves outside names: ${read("name.txt").slice(0, 80)}`, /closed$/.test(read("name.txt")));
      expect(`events: ${JSON.stringify(agent)}`, agent.steps === 2 && agent.toolCalls === 1 && agent.failedToolCalls === 0 && agent.outputTokens === 14);
    } finally {
      if (sandbox) await sandbox.close();
      await run("docker", ["rm", "-f", standIn]);
      await run("docker", ["network", "rm", outside]);
    }
  };

  await pool([sandboxCheck, ...checks], 4);
  if (failures.length) {
    console.error(`self-test FAILED (files in ${out}):\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  rmSync(out, { recursive: true, force: true });
  console.log(`self-test OK: ${config.tasks.length} tasks fail before their change and pass after it; the sandbox runs OpenCode and has no way out`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = parseArgs(process.argv.slice(2));
  const main = config.list
    ? async () => { for (const [id, t] of Object.entries(TASKS)) console.log(`${id}\t${t.hidden} hidden tests\t${readFileSync(join(HOME_DIR, "tasks", `${id}.md`), "utf8").split("\n")[0].replace(/^# /, "")}`); }
    : config.selfTest ? selfTest : benchmark;
  main(config).catch((error) => {
    console.error(String(error?.stack ?? error));
    process.exit(1);
  });
}
