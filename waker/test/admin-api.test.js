// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// The admin API end to end: a waker process against a fake Docker API.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

const wakerRoot = process.cwd();
const tmpRoot = path.join(path.resolve(wakerRoot, ".."), "tmp");
const KEY = "admin-test-key-".padEnd(40, "z");
const models = {
  big: { container: "vllm-big", port: 8000, maxModelLen: 1, lifecycle: "exclusive" },
  "big-pi": { container: "vllm-big", port: 8000, maxModelLen: 1, lifecycle: "exclusive", adapterOf: "big", lora: "pi" },
  other: { container: "vllm-other", port: 8000, maxModelLen: 1 },
  util: { container: "vllm-util", port: 8000, maxModelLen: 1, lifecycle: "utility" }
};

function fakeDocker(running) {
  const stops = [];
  const send = (res, status, body) => {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
    res.end(s);
  };
  const server = http.createServer((req, res) => {
    const name = /^\/containers\/([^/]+)\//.exec(req.url)?.[1];
    if (req.method === "GET" && req.url.startsWith("/containers/json")) {
      return send(res, 200, [...running].map((n) => ({ Names: [`/${n}`], State: "running", Labels: {} })));
    }
    if (req.method === "GET" && name && req.url.endsWith("/json")) {
      const up = running.has(name);
      return send(res, 200, { State: { Status: up ? "running" : "exited", Running: up, StartedAt: up ? new Date().toISOString() : "" },
        Config: { Labels: {}, Cmd: [] } });
    }
    if (req.method === "POST" && name && req.url.includes("/stop")) {
      stops.push(name);
      running.delete(name);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "POST" && name && req.url.endsWith("/start")) return send(res, 500, { message: "no start in this test" });
    send(res, 404, { message: "not found" });
  });
  return { server, stops };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function startWaker(env) {
  await fs.mkdir(tmpRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmpRoot, "waker-admin-test-"));
  const modelsPath = path.join(dir, "models.json");
  await fs.writeFile(modelsPath, JSON.stringify(models));
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const logs = [];
  const child = spawn(process.execPath, ["index.js"], {
    cwd: wakerRoot,
    env: { ...process.env, PORT: String(port), MODELS_CONFIG_PATH: modelsPath, MODELS_DIR: path.join(dir, "none"),
      TICK_MS: "60000", MONITOR_INTERVAL_MS: "60000", VERBOSE: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (c) => logs.push(String(c)));
  child.stderr.on("data", (c) => logs.push(String(c)));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/healthz`)).status === 200) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  const stop = async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await fs.rm(dir, { recursive: true, force: true });
  };
  return { base, stop, logs };
}

async function call(base, method, pathname, { key = KEY, body, type = "application/json" } = {}) {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (body !== undefined) headers["content-type"] = type;
  const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, json };
}

test("without ADMIN_API_KEY the admin routes do not exist", async () => {
  const docker = fakeDocker(new Set());
  const dockerPort = await listen(docker.server);
  const waker = await startWaker({ DOCKER_HOST: `http://127.0.0.1:${dockerPort}`, ADMIN_API_KEY: "short" });
  try {
    for (const [method, p] of [["GET", "/admin/status"], ["POST", "/admin/stop"], ["POST", "/admin/release"]]) {
      assert.equal((await call(waker.base, method, p, { body: method === "POST" ? { all: true } : undefined })).status, 404, p);
    }
  } finally {
    await waker.stop();
    docker.server.close();
  }
});

test("stop drains open requests, stops the lane and holds the model; release ends the hold", async () => {
  const running = new Set(["vllm-big", "vllm-util"]);
  const docker = fakeDocker(running);
  const dockerPort = await listen(docker.server);
  const waker = await startWaker({ DOCKER_HOST: `http://127.0.0.1:${dockerPort}`, ADMIN_API_KEY: KEY });
  const { base } = waker;
  try {
    assert.equal((await call(base, "GET", "/admin/status", { key: null })).status, 401);
    assert.equal((await call(base, "GET", "/admin/status", { key: "x".repeat(40) })).status, 401);
    const status = await call(base, "GET", "/admin/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.json.held, []);

    assert.equal((await call(base, "POST", "/admin/stop", { body: { model: "util" } })).status, 404);
    assert.equal((await call(base, "POST", "/admin/stop", { body: { model: "big", drain_seconds: -1 } })).status, 400);
    assert.equal((await call(base, "POST", "/admin/stop", { body: { model: "big" }, type: "text/plain" })).status, 415);
    assert.equal((await call(base, "DELETE", "/admin/stop")).status, 404);

    // One request stays open: the stop waits for the drain, then cuts it.
    assert.equal((await fetch(`${base}/inflight/vllm-big?delta=1`, { method: "POST" })).status, 200);
    const t0 = Date.now();
    const stop = await call(base, "POST", "/admin/stop", { body: { model: "big", drain_seconds: 1, hold_seconds: 60 } });
    assert.equal(stop.status, 200, JSON.stringify(stop.json));
    assert.ok(Date.now() - t0 >= 900, "the stop waited for the drain");
    assert.deepEqual(stop.json.stopped, ["big"]);
    assert.equal(stop.json.requestsCut, 1);
    assert.deepEqual(docker.stops, ["vllm-big"]);
    assert.ok(running.has("vllm-util"), "the utility lane keeps running");

    assert.equal((await call(base, "POST", "/admin/stop", { body: { model: "big-pi" } })).status, 404, "an adapter id is not a lane");
    for (const p of ["/ensure/big", "/check/big", "/ensure/big-pi", "/check/big-pi"]) {
      const held = await call(base, "POST", p, { key: null });
      assert.equal(held.status, 503, p);
      assert.equal(held.json.error.code, "model_held");
      const retry = Number(held.headers.get("retry-after"));
      assert.ok(retry > 0 && retry <= 60, `Retry-After ${retry}`);
    }
    const other = await call(base, "POST", "/ensure/other", { key: null });
    assert.notEqual(other.json?.error?.code, "model_held", "the hold covers the stopped model only");

    const held = (await call(base, "GET", "/admin/status")).json;
    assert.equal(held.held.length, 1);
    assert.equal(held.held[0].phase, "held");
    assert.equal(held.lastAction.action, "stop");

    const release = await call(base, "POST", "/admin/release", { body: { model: "big" } });
    assert.deepEqual(release.json.released, ["big"]);
    assert.deepEqual((await call(base, "GET", "/admin/status")).json.held, []);
    // (An ensure of big here would stop the utility lane: big is exclusive.)

    // A request that ends drains at once.
    await fetch(`${base}/inflight/vllm-other?delta=1`, { method: "POST" });
    await fetch(`${base}/inflight/vllm-other?delta=-1`, { method: "POST" });
    running.add("vllm-other");
    const t1 = Date.now();
    const all = await call(base, "POST", "/admin/stop", { body: { all: true, drain_seconds: 30 } });
    assert.ok(Date.now() - t1 < 5000, "nothing open: no drain wait");
    assert.deepEqual(all.json.stopped, ["other"]);
    assert.deepEqual(all.json.held.map((h) => h.model).sort(), ["big", "other"]);
    assert.ok(running.has("vllm-util"), "stop all keeps the utility lane, and does not hold it");
  } finally {
    await waker.stop();
    docker.server.close();
  }
});

test("wrong keys lock the admin API, the right key included", async () => {
  const docker = fakeDocker(new Set());
  const dockerPort = await listen(docker.server);
  const waker = await startWaker({ DOCKER_HOST: `http://127.0.0.1:${dockerPort}`, ADMIN_API_KEY: KEY });
  try {
    for (let i = 0; i < 10; i++) await call(waker.base, "GET", "/admin/status", { key: "y".repeat(40) });
    const locked = await call(waker.base, "GET", "/admin/status");
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error.code, "admin_locked");
    assert.ok(Number(locked.headers.get("retry-after")) > 0);
  } finally {
    await waker.stop();
    docker.server.close();
  }
});
