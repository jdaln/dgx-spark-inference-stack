// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// Lanes with a coRunShare run together while their shares fit CO_RUN_BUDGET. Every other
// pair of main lanes stays one at a time. The waker runs against a fake Docker API.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

const wakerRoot = process.cwd();
const tmpRoot = path.join(wakerRoot, "..", "tmp");

const lane = (name, coRunShare) => ({
  container: `vllm-${name}`,
  maxModelLen: 1,
  ...(coRunShare ? { coRunShare } : {})
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

// `running` maps a running container to the seconds since it started, `health` a container to
// its Docker health status (none when absent). Every other container
// exists and is stopped. Returns the waker's URL and the containers it asked Docker to start.
async function startWaker(t, { models, running = {}, health = {}, env = {} }) {
  await fs.mkdir(tmpRoot, { recursive: true });
  const tempDir = await fs.mkdtemp(path.join(tmpRoot, "waker-co-run-test-"));
  const modelsPath = path.join(tempDir, "models.json");
  await fs.writeFile(modelsPath, JSON.stringify(models), "utf8");

  const starts = [];
  const stops = [];
  const dockerApi = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === "GET" && req.url.startsWith("/containers/json")) {
      return send(200, Object.keys(running).map((name) => ({ Names: [`/${name}`], State: "running", Labels: {} })));
    }
    const inspect = req.method === "GET" && req.url.match(/^\/containers\/([^/]+)\/json/);
    if (inspect) {
      const age = running[inspect[1]];
      const state = age === undefined
        ? { Status: "exited", Running: false, StartedAt: "" }
        : { Status: "running", Running: true, StartedAt: new Date(Date.now() - age * 1000).toISOString(),
            ...(health[inspect[1]] ? { Health: { Status: health[inspect[1]] } } : {}) };
      return send(200, { State: state, Config: { Labels: {} } });
    }
    const stop = req.method === "POST" && req.url.match(/^\/containers\/([^/]+)\/stop/);
    if (stop) {
      stops.push(stop[1]);
      return send(204, {});
    }
    const start = req.method === "POST" && req.url.match(/^\/containers\/([^/]+)\/start/);
    if (start) {
      starts.push(start[1]);
      return send(204, {});
    }
    return send(404, { message: "not found" });
  });
  const dockerPort = await listen(dockerApi);

  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  const logs = [];
  const child = spawn(process.execPath, ["index.js"], {
    cwd: wakerRoot,
    env: {
      ...process.env,
      PORT: String(port),
      MODELS_CONFIG_PATH: modelsPath,
      MODELS_DIR: path.join(tempDir, "no-models-mount"),
      DOCKER_HOST: `http://127.0.0.1:${dockerPort}`,
      HEALTH_TIMEOUT_MS: "1000",
      TICK_MS: "60000",
      MONITOR_INTERVAL_MS: "60000",
      VERBOSE: "0",
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    await new Promise((resolve) => dockerApi.close(resolve));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`waker exited with code ${child.exitCode}\n${logs.join("")}`);
    try {
      if ((await fetch(new URL("/healthz", baseUrl))).status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`waker did not come up\n${logs.join("")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const post = async (pathname) => {
    const response = await fetch(new URL(pathname, baseUrl), { method: "POST" });
    return { response, body: await response.json() };
  };
  return { post, starts, stops, logs };
}

test("a co-run lane starts beside a running co-run lane when their shares fit the budget", async (t) => {
  const { post, starts, logs } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3) },
    running: { "vllm-a": 5 }
  });

  const check = await post("/check/b");
  assert.equal(check.response.status, 202, logs.join(""));
  const deadline = Date.now() + 5000;
  while (starts.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(starts, ["vllm-b"]);
});

test("a co-run lane that would exceed the budget is busy, on ensure and on check", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3), c: lane("c", 0.3) },
    running: { "vllm-a": 5, "vllm-b": 5 },
    env: { CO_RUN_BUDGET: "0.6" }
  });

  const ensure = await post("/ensure/c");
  assert.equal(ensure.response.status, 429);
  assert.equal(ensure.body.error.code, "model_busy");
  const check = await post("/check/c");
  assert.equal(check.response.status, 429);
  assert.equal(check.body.error.code, "model_busy");
  assert.deepEqual(starts, []);
});

test("a larger CO_RUN_BUDGET admits the third lane", async (t) => {
  const { post } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3), c: lane("c", 0.3) },
    running: { "vllm-a": 5, "vllm-b": 5 },
    env: { CO_RUN_BUDGET: "0.9" }
  });

  assert.equal((await post("/check/c")).response.status, 202);
});

test("a co-run lane does not start beside a lane without a share", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3), n: lane("n") },
    running: { "vllm-n": 5 }
  });

  const ensure = await post("/ensure/a");
  assert.equal(ensure.response.status, 429);
  assert.equal(ensure.response.headers.get("x-dgx-busy-model"), "n");
  assert.deepEqual(starts, []);
});

test("a lane without a share waits for the co-run lane that frees last", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3), n: lane("n") },
    running: { "vllm-a": 500, "vllm-b": 100 },
    env: { IDLE_STOP_SECONDS: "600" }
  });

  const ensure = await post("/ensure/n");
  assert.equal(ensure.response.status, 429);
  assert.equal(ensure.response.headers.get("x-dgx-busy-container"), "vllm-b");
  assert.ok(Number(ensure.response.headers.get("retry-after")) >= 400);
  const check = await post("/check/n");
  assert.equal(check.response.headers.get("x-dgx-busy-container"), "vllm-b");
  assert.ok(Number(check.response.headers.get("retry-after")) >= 400);
  assert.deepEqual(starts, []);
});

test("a running container that models.json does not know blocks a co-run lane", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3) },
    running: { "vllm-stray": 5 }
  });

  const ensure = await post("/ensure/a");
  assert.equal(ensure.response.status, 429);
  assert.equal(ensure.response.headers.get("x-dgx-busy-container"), "vllm-stray");
  assert.deepEqual(starts, []);
});

test("a co-run lane waits until the lane beside it has finished starting", async (t) => {
  const health = { "vllm-a": "starting" };
  const { post, starts, logs } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3) },
    running: { "vllm-a": 5 },
    health,
    env: { HEALTH_TIMEOUT_MS: "20000" }
  });

  assert.equal((await post("/check/b")).response.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.deepEqual(starts, [], "started while the other lane was still starting");
  health["vllm-a"] = "healthy";
  const deadline = Date.now() + 8000;
  while (starts.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(starts, ["vllm-b"], logs.join(""));
});

test("a co-run lane is busy when the lane beside it stays in its start", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3), b: lane("b", 0.3) },
    running: { "vllm-a": 5 },
    health: { "vllm-a": "starting" },
    env: { HEALTH_TIMEOUT_MS: "1500" }
  });

  const ensure = await post("/ensure/b");
  assert.equal(ensure.response.status, 429);
  assert.equal(ensure.body.error.code, "model_busy");
  assert.match(ensure.body.error.message, /waits for it to finish starting/);
  assert.equal(ensure.response.headers.get("x-dgx-busy-model"), "a");
  assert.deepEqual(starts, []);
});

test("a co-run lane stops the utility lane before it starts", async (t) => {
  const { post, stops } = await startWaker(t, {
    models: { a: lane("a", 0.3), util: { container: "vllm-util", maxModelLen: 1, lifecycle: "utility" } },
    running: { "vllm-util": 5 }
  });

  assert.equal((await post("/check/a")).response.status, 202);
  const deadline = Date.now() + 5000;
  while (stops.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(stops, ["vllm-util"]);
});

test("the utility lane does not start while a co-run lane runs", async (t) => {
  const { post, starts } = await startWaker(t, {
    models: { a: lane("a", 0.3), util: { container: "vllm-util", maxModelLen: 1, lifecycle: "utility" } },
    running: { "vllm-a": 5 }
  });

  const ensure = await post("/ensure/util");
  assert.equal(ensure.response.status, 429);
  assert.match(ensure.body.error.message, /runs without it/);
  assert.equal(ensure.response.headers.get("x-dgx-busy-model"), "a");
  assert.deepEqual(starts, []);
});
