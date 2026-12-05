// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// Waker: starts and stops model containers on demand. One main model runs at a time, except
// lanes with a coRunShare, which run together while their shares fit CO_RUN_BUDGET.

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";
import { makeOpenAIError, writeOpenAIError } from "../shared/error-response.mjs";
import { loadModelsConfig, resolveHealthUrl as resolveConfiguredHealthUrl } from "../shared/models-config.mjs";
import { loadWorkloadsConfig } from "../shared/workloads-config.mjs";
import {
  containerNames,
  discoverExternalWorkloads,
  isBlockingExternalWorkload,
  isManagedLlm,
  parseExternalGpuPolicy,
  parseNameSet
} from "./external-workloads.js";
import { startMonitoring, getModelStats, getAllStats } from "./gpu-monitor.js";
import { missingWeights } from "./weights.js";
import { expireLaneCaches } from "./caches.js";
import { AdminError, createAdminAuth, createHolds, parseAdminRequest } from "./admin.js";

// -------- config --------
const PORT = Number(process.env.PORT || 18080);
const MANAGE_PREFIX = process.env.MANAGE_PREFIX || "vllm-";
const IDLE_STOP_SECONDS = Number(process.env.IDLE_STOP_SECONDS || 0); // 0=disabled
const NO_STOP_BEFORE_SECONDS = Number(process.env.NO_STOP_BEFORE_SECONDS || 30);
const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 900_000);
const DOCKER_STOP_TIMEOUT_SECONDS = Number(process.env.DOCKER_STOP_TIMEOUT_SECONDS || 5);
const TICK_MS = Number(process.env.TICK_MS || 1000);
const STOP_DEBOUNCE_MS = Number(process.env.STOP_DEBOUNCE_MS || 20_000);
const BUSY_STATUS_CODE = Number(process.env.BUSY_STATUS_CODE || 429);
const MODELS_CONFIG_PATH = process.env.MODELS_CONFIG_PATH || "/config/models.json";
// The ./models mount, read-only. Without it the weights check is skipped.
const MODELS_DIR = process.env.MODELS_DIR || "/models";
// ./cache, where each lane keeps its compile, autotune and JIT caches. A lane's caches are
// cleared before a start once they are older than this many days; 0 never clears them.
const CACHE_DIR = process.env.CACHE_DIR || "/cache";
const CACHE_MAX_AGE_DAYS = Number(process.env.CACHE_MAX_AGE_DAYS ?? 14);
const MODEL_HEALTH_URL_TEMPLATE = process.env.MODEL_HEALTH_URL_TEMPLATE || "http://{name}:8000/health";
const EXTERNAL_GPU_POLICY = parseExternalGpuPolicy(process.env.EXTERNAL_GPU_POLICY || "observe");
const EXTERNAL_GPU_CONTAINER_NAMES = parseNameSet(process.env.EXTERNAL_GPU_CONTAINER_NAMES || "");
const WORKLOADS_CONFIG_PATH = process.env.WORKLOADS_CONFIG_PATH || "";
const EXTERNAL_WORKLOAD_PROBE_TIMEOUT_MS = Number(process.env.EXTERNAL_WORKLOAD_PROBE_TIMEOUT_MS || 3000);
const EXTERNAL_BUSY_RETRY_AFTER_SECONDS = Number(process.env.EXTERNAL_BUSY_RETRY_AFTER_SECONDS || 30);
const ENSURE_ERROR_TTL_MS = Number(process.env.ENSURE_ERROR_TTL_MS || 30_000);
const MAX_STARTUP_SECONDS = Number(process.env.MAX_STARTUP_SECONDS || 3_600);
// The most memory share that lanes running together may book; the utility lane is stopped
// meanwhile. The rest is for what each engine uses above its share: at 0.77 two twins under
// agent load left 9 GiB free.
const CO_RUN_BUDGET = Number(process.env.CO_RUN_BUDGET ?? 0.75);

const DOCKER_HOST = process.env.DOCKER_HOST || "unix:///var/run/docker.sock";
const DOCKER_API_VERSION = process.env.DOCKER_API_VERSION || "";

const VERBOSE = (process.env.VERBOSE || "1") !== "0";

// -------- tiny utils --------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const now = () => Date.now();
const fmtS = (ms) => `${Math.floor(ms / 1000)}s`;
function log(...a) { if (VERBOSE) console.log(...a); }
function warn(...a) { console.warn(...a); }
function err(...a) { console.error(...a); }

const MODELS_CONFIG = loadModelsConfig(MODELS_CONFIG_PATH);
const WORKLOADS_CONFIG = loadWorkloadsConfig(WORKLOADS_CONFIG_PATH);
const MODELS_MAP = MODELS_CONFIG.modelMap;
const UTILITY_CONTAINER = MODELS_CONFIG.utilityContainer;
const EXCLUSIVE_CONTAINERS = new Set(MODELS_CONFIG.exclusiveContainers);
// Lanes that run without the utility helper: exclusive lanes, and lanes that may run together,
// whose pair leaves too little memory for it.
const UTILITY_FREE_CONTAINERS = new Set([
  ...EXCLUSIVE_CONTAINERS,
  ...MODELS_CONFIG.entries.filter((entry) => entry.coRunShare !== null).map((entry) => entry.container)
]);
const IGNORE = new Set(
  (process.env.IGNORE_NAMES || "vllm-gateway,vllm-waker,vllm-request-validator")
    .split(",").map(s => s.trim()).filter(Boolean)
);
if (UTILITY_CONTAINER) {
  IGNORE.add(UTILITY_CONTAINER);
}
const isManaged = (n, containerSummary = {}) => isManagedLlm(containerSummary, n, { managePrefix: MANAGE_PREFIX, ignore: IGNORE });

function resolveModelEntry(modelKey) {
  return MODELS_CONFIG.byModel[modelKey] || null;
}

function resolveContainerName(modelKey) {
  const entry = resolveModelEntry(modelKey);
  if (entry) return entry.container;
  return modelKey.startsWith(MANAGE_PREFIX) ? modelKey : `${MANAGE_PREFIX}${modelKey}`;
}

function resolveHealthUrl(modelKey, containerName) {
  return resolveConfiguredHealthUrl(MODELS_CONFIG, modelKey, containerName, MODEL_HEALTH_URL_TEMPLATE);
}

log("[waker] Loaded models config:", {
  path: MODELS_CONFIG_PATH,
  models: Object.keys(MODELS_MAP).length,
  utilityContainer: UTILITY_CONTAINER,
  exclusiveContainers: [...EXCLUSIVE_CONTAINERS]
});
log("[waker] External workload config:", {
  path: WORKLOADS_CONFIG_PATH || null,
  configuredWorkloads: WORKLOADS_CONFIG.entries.length,
  externalGpuPolicy: EXTERNAL_GPU_POLICY,
  externalGpuContainerNames: [...EXTERNAL_GPU_CONTAINER_NAMES],
  externalWorkloadProbeTimeoutMs: EXTERNAL_WORKLOAD_PROBE_TIMEOUT_MS
});

// -------- Docker Engine API (socket HTTP) --------
function dockerRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { "Content-Type": "application/json" };
    let data = null;
    if (body !== undefined && body !== null) {
      data = JSON.stringify(body);
      headers["Content-Length"] = Buffer.byteLength(data);
    }

    let reqOpts;
    if (DOCKER_HOST.startsWith("unix://") || DOCKER_HOST.startsWith("/")) {
      const socketPath = DOCKER_HOST.startsWith("unix://") ? DOCKER_HOST.slice(7) : DOCKER_HOST;
      reqOpts = { socketPath, path, method, headers };
    } else {
      const u = new URL(DOCKER_HOST);
      reqOpts = { protocol: u.protocol, hostname: u.hostname, port: u.port || 2375, path, method, headers };
    }

    const rq = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString("utf8");
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (res.statusCode === 204) return resolve(null);
        if (!ok) {
          const error = new Error(`Docker ${method} ${path} -> ${res.statusCode} ${res.statusMessage} ${text}`);
          error.statusCode = res.statusCode;
          return reject(error);
        }
        try { resolve(text ? JSON.parse(text) : null); }
        catch { resolve(text); }
      });
    });
    rq.on("error", reject);
    if (data) rq.write(data);
    rq.end();
  });
}
const d = (p) => (DOCKER_API_VERSION ? `/${DOCKER_API_VERSION}${p}` : p);
const listContainers = (all = true) => dockerRequest("GET", d(`/containers/json?all=${all ? 1 : 0}`));
const inspectContainer = (name) => dockerRequest("GET", d(`/containers/${encodeURIComponent(name)}/json`));
const dockerStart = (name) => dockerRequest("POST", d(`/containers/${encodeURIComponent(name)}/start`));
// Every start clears expired caches first, while the lane is confirmed stopped.
const startContainer = async (name) => {
  await expireCachesBeforeStart(name);
  return dockerStart(name);
};

async function expireCachesBeforeStart(name) {
  if (!(CACHE_MAX_AGE_DAYS > 0)) return;
  try {
    const insp = await inspectContainer(name);
    if (insp?.State?.Running) return;
    if (expireLaneCaches(CACHE_DIR, name, CACHE_MAX_AGE_DAYS) === "wiped") {
      console.log(`[waker] cleared the caches of ${name} (older than ${CACHE_MAX_AGE_DAYS} days); this start rebuilds them`);
    }
  } catch (e) {
    warn(`[waker] cache expiry skipped for ${name}:`, e.message || e);
  }
}
const stopContainer = (name, t) => dockerRequest("POST", d(`/containers/${encodeURIComponent(name)}/stop?t=${t}`));

// Tail of a container's logs, with Docker's 8-byte stream frame headers stripped.
function getContainerLogsTail(name, tail = 40) {
  return new Promise((resolve) => {
    const path = d(`/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=${tail}`);
    let reqOpts;
    if (DOCKER_HOST.startsWith("unix://") || DOCKER_HOST.startsWith("/")) {
      const socketPath = DOCKER_HOST.startsWith("unix://") ? DOCKER_HOST.slice(7) : DOCKER_HOST;
      reqOpts = { socketPath, path, method: "GET" };
    } else {
      const u = new URL(DOCKER_HOST);
      reqOpts = { protocol: u.protocol, hostname: u.hostname, port: u.port || 2375, path, method: "GET" };
    }
    const rq = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const buf = Buffer.concat(chunks);
          // Frame header: stream (1 byte), 3 zero bytes, payload size (4 bytes, big-endian).
          let out = "";
          let i = 0;
          let framed = true;
          while (i + 8 <= buf.length) {
            const stream = buf[i];
            if (stream !== 1 && stream !== 2) { framed = false; break; }
            const size = buf.readUInt32BE(i + 4);
            if (i + 8 + size > buf.length) { framed = false; break; }
            out += buf.slice(i + 8, i + 8 + size).toString("utf8");
            i += 8 + size;
          }
          resolve(framed ? out : buf.toString("utf8"));
        } catch {
          resolve("");
        }
      });
    });
    rq.on("error", () => resolve(""));
    rq.end();
  });
}

// -------- health wait (pure http/https) --------
function httpOk(url, graceMs = 10_000) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), graceMs);
    const req = lib.request({ hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.pathname + (u.search || ""), method: "GET", signal: ac.signal }, (res) => {
      clearTimeout(to);
      res.resume(); // drain
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on("error", () => { clearTimeout(to); resolve(false); });
    req.end();
  });
}

async function waitHttpOk(url, deadlineMs) {
  let attempts = 0;
  while (now() < deadlineMs) {
    attempts++;
    const ok = await httpOk(url, 5_000);
    if (ok) return true;
    await sleep(1_000);
  }
  throw new Error(`health timeout after ${attempts} attempts for ${url}`);
}

// Like waitHttpOk, but throws { reason: "container_exited", exitCode, logsTail } as soon as
// the container exits, instead of waiting out the health timeout.
async function waitHealthyOrExit(url, name, deadlineMs) {
  let attempts = 0;
  while (now() < deadlineMs) {
    attempts++;
    const ok = await httpOk(url, 5_000);
    if (ok) return true;

    try {
      const insp = await inspectContainer(name);
      const status = insp?.State?.Status || "";
      const running = !!insp?.State?.Running;
      if (!running && status && status !== "created" && status !== "restarting") {
        const exitCode = Number(insp?.State?.ExitCode ?? -1);
        const oomKilled = !!insp?.State?.OOMKilled;
        const logsTail = await getContainerLogsTail(name, 120);
        const err = new Error(
          `container '${name}' exited (status=${status}, exitCode=${exitCode}` +
            (oomKilled ? ", OOMKilled=true" : "") + `) before becoming healthy`
        );
        err.reason = "container_exited";
        err.exitCode = exitCode;
        err.containerStatus = status;
        err.oomKilled = oomKilled;
        err.logsTail = logsTail;
        throw err;
      }
    } catch (e) {
      // Re-throw our tagged error; swallow transient inspect failures.
      if (e && e.reason === "container_exited") throw e;
    }

    await sleep(1_000);
  }
  throw new Error(`health timeout after ${attempts} attempts for ${url}`);
}

// -------- state --------
const startAtMs = new Map();
const lastSeenMs = new Map();
const lastStopMs = new Map();
const healthyOnce = new Set();
// The utility is started once at boot and again only after the waker stopped it for an
// exclusive lane, so a manual `docker stop` sticks and a crashing utility is not restarted forever.
let utilityRestartPending = Boolean(UTILITY_CONTAINER);
// Requests open on each lane, as the validator reports them (/inflight). Reset when a lane is
// not running, so a validator restart cannot leave a count behind.
const inflight = new Map();
// The admin API (admin.js): off unless ADMIN_API_KEY is set. Holds keep models off the GPU.
const ADMIN = createAdminAuth(process.env.ADMIN_API_KEY);
const HOLDS = createHolds({ now });
// Lanes by their own model id: an adapter id (adapterOf) runs on its base lane and is held with it.
const ADMIN_MODELS = MODELS_CONFIG.entries.filter((e) => e.lifecycle !== "utility" && !e.adapterOf).map((e) => e.model);
let adminBusy = false;
let lastAdminAction = null;
if (process.env.ADMIN_API_KEY && !ADMIN.enabled) {
  warn("[waker] ADMIN_API_KEY is shorter than 32 characters: the admin API stays off");
}

function heldError(modelKey) {
  const retryAfterSec = HOLDS.retryAfter(modelKey);
  if (retryAfterSec === null) return null;
  return new WakerHttpError({
    statusCode: 503,
    message: `Model '${modelKey}' is held off the GPU by an administrator. Retry in ${retryAfterSec} s.`,
    type: "service_unavailable_error",
    param: "model",
    code: "model_held",
    headers: { "Retry-After": String(retryAfterSec) }
  });
}

// -------- busy helper --------
class WakerHttpError extends Error {
  constructor({ statusCode = 500, message, type = "api_error", param = null, code = "internal_error", headers = {}, info = {} }) {
    super(message || "Unexpected waker error");
    this.name = "WakerHttpError";
    this.statusCode = statusCode;
    this.type = type;
    this.param = param;
    this.code = code;
    this.headers = headers;
    this.info = info;
  }
}

class BusyError extends Error {
  constructor({ statusCode = BUSY_STATUS_CODE, message, type = "rate_limit_error", param = "model", code = "model_busy", headers = {}, info = {} }) {
    super(message || "busy");
    this.name = "BusyError";
    this.statusCode = statusCode;
    this.type = type;
    this.param = param;
    this.code = code;
    this.headers = headers;
    this.info = info;
  }
}

function dockerUnavailableError(action) {
  return new WakerHttpError({
    statusCode: 503,
    message: `Docker API is unavailable; cannot ${action}. Retry shortly.`,
    type: "service_unavailable_error",
    param: null,
    code: "docker_unavailable",
    headers: { "Retry-After": "5" }
  });
}

// Throws docker_unavailable when the container list cannot be read: fail closed.
async function getRunningManagedExcept(exceptName) {
  let cs;
  try { cs = await listContainers(true); } catch (e) {
    err("[waker] docker list error:", e.message || e);
    throw dockerUnavailableError("verify GPU availability");
  }
  const names = new Set();
  for (const c of cs) {
    if (c.State !== "running") continue;
    for (const raw of c.Names || []) {
      const n = raw.replace(/^\//, "");
      if (!isManaged(n, c)) continue;
      if (n === exceptName) continue;
      names.add(n);
    }
  }
  return [...names];
}

const coRunShareOf = (container) => MODELS_CONFIG.byModel[MODELS_CONFIG.byContainer[container]]?.coRunShare ?? null;

// The running lanes that keep `name` from starting, the one that frees last first. None when
// every lane involved has a coRunShare and together they fit CO_RUN_BUDGET. A container that
// models.json does not know has no share, so it blocks. Same fail-closed contract as
// getRunningManagedExcept.
async function getBlockingManaged(name) {
  const others = await getRunningManagedExcept(name);
  if (others.length === 0) return [];
  const shares = [name, ...others].map(coRunShareOf);
  // In hundredths: 0.3 + 0.3 must fit 0.6.
  const booked = shares.reduce((sum, share) => sum + Math.round((share ?? 0) * 100), 0);
  if (shares.every((share) => share !== null) && booked <= Math.round(CO_RUN_BUDGET * 100)) return [];
  const summaries = await Promise.all(others.map(getContainerSummary));
  return summaries.sort((a, b) => (b.timeUntilReleaseSec ?? Infinity) - (a.timeUntilReleaseSec ?? Infinity));
}

// Two engines that start at once each count the other's growing memory as their own and find
// no room for their KV cache. So a co-run lane that is not running yet starts only once every
// other running lane has left Docker's "starting" health state. Runs under the ensure lock,
// which serializes the starts; the lane being waited on finishes its health wait outside it.
async function waitForCoRunStarts(modelKey, name) {
  try {
    if ((await inspectContainer(name))?.State?.Running) return;
  } catch { /* the start path reports Docker errors */ }
  const deadline = now() + HEALTH_TIMEOUT_MS;
  let logged = false;
  for (;;) {
    const settling = [];
    for (const other of await getRunningManagedExcept(name)) {
      let insp;
      try { insp = await inspectContainer(other); } catch { continue; }
      if (insp?.State?.Health?.Status === "starting") settling.push(other);
    }
    if (settling.length === 0) return;
    if (now() >= deadline) {
      const busyModelId = MODELS_CONFIG.byContainer[settling[0]] || settling[0];
      throw new BusyError({
        message: `Model '${modelKey}' can run beside '${busyModelId}', but waits for it to finish starting. Retry shortly.`,
        code: "model_busy",
        headers: {
          "Retry-After": "30",
          "X-DGX-Busy-Container": settling[0],
          "X-DGX-Busy-Model": busyModelId,
          "X-Busy-Model": busyModelId
        },
        info: { busy: true, starting: settling }
      });
    }
    if (!logged) {
      log(`[waker] ${name} waits for ${settling.join(", ")} to finish starting`);
      logged = true;
    }
    await sleep(2000);
  }
}

// Same fail-closed contract as getRunningManagedExcept.
async function getRunningExternalWorkloads() {
  let cs;
  try {
    cs = await listContainers(true);
  } catch (e) {
    err("[waker] docker list error:", e.message || e);
    throw dockerUnavailableError("verify external GPU workloads");
  }

  const running = cs.filter((container) => container.State === "running");
  return discoverExternalWorkloads(running, {
    workloadsConfig: WORKLOADS_CONFIG,
    externalNames: EXTERNAL_GPU_CONTAINER_NAMES
  });
}

async function getRunningManagedSummaries() {
  let cs = [];
  try {
    cs = await listContainers(true);
  } catch (e) {
    err("[waker] docker list error:", e.message || e);
    return [];
  }

  const out = [];
  const seen = new Set();
  const debugIgnore = new Set(IGNORE);
  if (UTILITY_CONTAINER) {
    debugIgnore.delete(UTILITY_CONTAINER);
  }
  for (const c of cs) {
    if (c.State !== "running") continue;
    for (const n of containerNames(c)) {
      if (!isManagedLlm(c, n, { managePrefix: MANAGE_PREFIX, ignore: debugIgnore }) || seen.has(n)) continue;
      seen.add(n);
      const modelId = MODELS_CONFIG.byContainer[n] || null;
      out.push({
        name: n,
        model: modelId,
        kind: modelId ? "llm" : "managed",
        lifecycle: modelId ? MODELS_CONFIG.byModel[modelId]?.lifecycle || "normal" : "unknown",
        state: c.State
      });
    }
  }
  return out;
}

async function withExternalHealth(workload) {
  if (!workload.healthUrl) {
    return { ...workload, health: "unknown", queue: "unknown" };
  }
  const ok = await httpOk(workload.healthUrl, EXTERNAL_WORKLOAD_PROBE_TIMEOUT_MS);
  return { ...workload, health: ok ? "ok" : "unreachable", queue: "unknown" };
}

async function getContainerSummary(name) {
  try {
    const insp = await inspectContainer(name);
    const startedAt = Date.parse(insp?.State?.StartedAt || "") || 0;
    const lastSeen = lastSeenMs.get(name) || startedAt;
    const uptimeMs = startedAt ? (now() - startedAt) : 0;
    const idleMs = startedAt ? (now() - lastSeen) : 0;

    let timeUntilReleaseSec = null;
    let willAutoStop = false;
    if (IDLE_STOP_SECONDS > 0 && startedAt) {
      const idleTimeoutMs = IDLE_STOP_SECONDS * 1000;
      const minUptimeMs = NO_STOP_BEFORE_SECONDS * 1000;
      const remainingIdleMs = Math.max(0, idleTimeoutMs - idleMs);
      const remainingMinUptimeMs = Math.max(0, minUptimeMs - uptimeMs);
      const remainingMs = Math.max(remainingIdleMs, remainingMinUptimeMs);
      timeUntilReleaseSec = Math.ceil(remainingMs / 1000);
      // The minimum uptime is already in timeUntilReleaseSec; a young container still auto-stops.
      willAutoStop = true;
    }

    return {
      name,
      startedAt,
      startedAtISO: startedAt ? new Date(startedAt).toISOString() : null,
      uptimeSec: startedAt ? Math.round(uptimeMs / 1000) : null,
      idleSec: startedAt ? Math.round(idleMs / 1000) : null,
      lastSeenISO: lastSeen ? new Date(lastSeen).toISOString() : null,
      timeUntilReleaseSec,
      willAutoStop,
      healthUrl: resolveHealthUrl(name, name),
      state: insp?.State?.Status || insp?.State?.State || "unknown"
    };
  } catch {
    return { name, state: "unknown" };
  }
}

// -------- ensure (start + wait) --------
let ensureQueue = Promise.resolve();

function withEnsureLock(fn) {
  const run = ensureQueue.then(fn, fn);
  ensureQueue = run.catch(() => {});
  return run;
}

// `starting` counts in-flight ensures per container so overlapping ones don't clear each other.
function beginStarting(name) {
  starting.set(name, (starting.get(name) || 0) + 1);
}

function endStarting(name) {
  const count = (starting.get(name) || 0) - 1;
  if (count > 0) starting.set(name, count);
  else starting.delete(name);
}

// Only the guard and start hold the lock. The health wait runs outside it, so one cold start
// does not stall other lanes; the guard still sees the started container as running.
async function ensureModel(modelKey) {
  const entry = resolveModelEntry(modelKey);
  const name = entry?.container || resolveContainerName(modelKey);
  beginStarting(name);
  try {
    const url = await withEnsureLock(() => prepareModelLocked(modelKey));
    await waitModelHealthy(modelKey, name, url);
    lastEnsureError.delete(name);
    return { name, healthUrl: url };
  } catch (e) {
    lastEnsureError.set(name, { error: e, atMs: now() });
    throw e;
  } finally {
    endStarting(name);
  }
}

// Name of a lane that runs without the utility helper and is running or starting, else null.
// Pass the running
// names from a fresh container list to skip the per-container inspect.
async function activeExclusiveContainer(runningNames = null) {
  for (const name of UTILITY_FREE_CONTAINERS) {
    if (starting.has(name)) return name;
    if (runningNames) {
      if (runningNames.has(name)) return name;
      continue;
    }
    try {
      const insp = await inspectContainer(name);
      if (insp?.State?.Running) return name;
    } catch { }
  }
  return null;
}

// Guard, exclusive handoff and start. Returns the health URL to wait on.
async function prepareModelLocked(modelKey) {
  const entry = resolveModelEntry(modelKey);
  if (!entry) {
    throw new WakerHttpError({
      statusCode: 404,
      message: `Model '${modelKey}' is not configured in models.json.`,
      type: "not_found_error",
      param: "model",
      code: "model_not_found"
    });
  }

  const name = entry.container || resolveContainerName(modelKey);
  log(`[waker] ensure request for model key: ${modelKey} -> container: ${name}`);

  // Held by the admin API: draining, stopped, or kept off until the hold ends.
  const held = heldError(entry.adapterOf || entry.model || modelKey);
  if (held) throw held;

  // Missing weights can only fail: report them before the busy checks and before stopping anything.
  if (fs.existsSync(MODELS_DIR)) {
    let insp = null;
    try { insp = await inspectContainer(name); } catch { /* the start path reports Docker errors */ }
    const command = [...(insp?.Config?.Entrypoint || []), ...(insp?.Config?.Cmd || [])];
    const missing = insp && !insp.State?.Running ? missingWeights(command, MODELS_DIR) : [];
    if (missing.length > 0) {
      throw new WakerHttpError({
        statusCode: 503,
        message: `Model '${modelKey}' has no weights on this host (missing ${missing.join(", ")}). ` +
          `Download them with: bash tools/download-weights.sh ${modelKey}`,
        type: "service_unavailable_error",
        param: "model",
        code: "model_weights_missing",
        info: { missing }
      });
    }
  }

  // single-tenant guard, except lanes that may run together
  if (isManaged(name)) {
    const blockers = await getBlockingManaged(name);
    if (blockers.length > 0) {
      const current = blockers[0];
      const retryAfterSec = current.timeUntilReleaseSec ?? Math.max(1, Math.ceil(HEALTH_TIMEOUT_MS / 1000));
      const busyModelId = MODELS_CONFIG.byContainer[current.name] || current.name;
      const releaseHint = current.willAutoStop && current.timeUntilReleaseSec !== null
        ? `Expected to auto-stop in ~${current.timeUntilReleaseSec}s.`
        : "It will not auto-stop; stop it manually to free the GPU.";
      log(`[waker] BUSY: ${current.name} is running; refusing to start ${name}.`);
      throw new BusyError({
        message: `Model '${modelKey}' cannot start because '${busyModelId}' is already running. ${releaseHint}`,
        code: "model_busy",
        headers: {
          "Retry-After": String(retryAfterSec),
          "X-DGX-Busy-Container": current.name || "unknown",
          "X-DGX-Busy-Model": busyModelId || "unknown",
          "X-Busy-Model": busyModelId || "unknown",
          "X-Model-Uptime-Sec": String(current.uptimeSec || 0),
          "X-Model-Idle-Sec": String(current.idleSec || 0),
          "X-Time-Until-Release-Sec": String(current.timeUntilReleaseSec || retryAfterSec),
          "X-Model-Will-Auto-Stop": String(current.willAutoStop || false)
        },
        info: {
          busy: true,
          currentModel: current,
          running: blockers,
          retryAfterSec
        }
      });
    }
    if (coRunShareOf(name) !== null) await waitForCoRunStarts(modelKey, name);
  }

  if (entry.lifecycle !== "utility") {
    const runningExternal = await getRunningExternalWorkloads();
    const blockingExternal = runningExternal.filter(isBlockingExternalWorkload);
    if (runningExternal.length > 0) {
      if (EXTERNAL_GPU_POLICY === "observe") {
        log(`[waker] external GPU workload observed while starting ${name}: ${runningExternal.map((w) => w.container).join(", ")}`);
      } else if (EXTERNAL_GPU_POLICY === "block" && blockingExternal.length > 0) {
        const blocker = blockingExternal[0];
        throw new BusyError({
          statusCode: 429,
          message: `GPU is busy with external workload '${blocker.name}'. Retry in ${EXTERNAL_BUSY_RETRY_AFTER_SECONDS}s, stop it manually, or set EXTERNAL_GPU_POLICY=observe.`,

          code: "external_gpu_busy",
          headers: {
            "Retry-After": String(EXTERNAL_BUSY_RETRY_AFTER_SECONDS),
            "X-DGX-Busy-Workload": blocker.name || blocker.container || "unknown",
            "X-DGX-External-GPU-Policy": EXTERNAL_GPU_POLICY
          },
          info: {
            busy: true,
            externalBusy: true,
            runningExternal,
            retryAfterSec: EXTERNAL_BUSY_RETRY_AFTER_SECONDS
          }
        });
      } else if (EXTERNAL_GPU_POLICY === "block") {
        log(
          `[waker] external GPU workloads observed while starting ${name}, but none are configured to block managed models: ${runningExternal.map((w) => `${w.container}:${w.policy}`).join(", ")}`
        );
      }
    }
  }

  // Exclusive and co-run lanes start without the utility helper.
  if (UTILITY_FREE_CONTAINERS.has(name)) {
    try {
      const utilInsp = await inspectContainer(UTILITY_CONTAINER);
      if (utilInsp?.State?.Running) {
        log(`[waker] stopping ${UTILITY_CONTAINER} to make room for ${name}`);
        await stopContainer(UTILITY_CONTAINER, DOCKER_STOP_TIMEOUT_SECONDS);
        utilityRestartPending = true;
        log(`[waker] waiting 15s for GPU memory reclamation...`);
        await sleep(15000);
      }
    } catch (e) { /* ignore if not found */ }
  }

  let insp;
  try {
    insp = await inspectContainer(name);
  } catch (e) {
    warn(`[waker] container inspect failed for ${name}:`, e.message || e);
    if (e?.statusCode === 404) {
      throw new WakerHttpError({
        statusCode: 404,
        message: `Container '${name}' for model '${modelKey}' is not available. Create it with the models profile before requesting the model.`,
        type: "not_found_error",
        param: "model",
        code: "model_not_found"
      });
    }
    // Anything else (daemon down, 5xx) is a transient Docker failure, not a missing model.
    throw new WakerHttpError({
      statusCode: 503,
      message: `Docker API is unavailable while preparing model '${modelKey}'. Retry shortly.`,
      type: "service_unavailable_error",
      param: null,
      code: "docker_unavailable",
      headers: { "Retry-After": "5" }
    });
  }

  const running = !!insp?.State?.Running;
  if (!running) {
    // A lane that runs without the utility may still be loading; don't bring the utility back under it.
    const exclusive = entry.lifecycle === "utility" ? await activeExclusiveContainer() : null;
    if (exclusive) {
      const exclusiveModel = MODELS_CONFIG.byContainer[exclusive] || exclusive;
      const current = await getContainerSummary(exclusive);
      throw new BusyError({
        message: `Model '${modelKey}' cannot start while '${exclusiveModel}', which runs without it, holds the GPU.`,
        headers: {
          "Retry-After": String(current.timeUntilReleaseSec ?? Math.ceil(HEALTH_TIMEOUT_MS / 1000)),
          "X-DGX-Busy-Container": exclusive,
          "X-DGX-Busy-Model": exclusiveModel
        }
      });
    }
    log(`[waker] starting ${name}...`);
    try {
      await startContainer(name);
    } catch (e) {
      warn(`[waker] start failed for ${name}:`, e.message || e);
      throw new WakerHttpError({
        statusCode: 500,
        message: `Docker failed to start container '${name}' for model '${modelKey}'. Check waker logs for details.`,
        type: "api_error",
        param: "model",
        code: "internal_error"
      });
    }
    await sleep(300);
    insp = await inspectContainer(name);
  }

  const started = Date.parse(insp?.State?.StartedAt || "") || now();
  startAtMs.set(name, started);
  lastSeenMs.set(name, started);

  return resolveHealthUrl(modelKey, name);
}

async function waitModelHealthy(modelKey, name, url) {
  log(`[waker] waiting health ${url} up to ${fmtS(HEALTH_TIMEOUT_MS)}`);
  try {
    await waitHealthyOrExit(url, name, now() + HEALTH_TIMEOUT_MS);
  } catch (e) {
    if (e && e.reason === "container_exited") {
      const tail = (e.logsTail || "").trim();
      // Cap by lines and bytes: one wide traceback line must not bloat the response.
      const MAX_TAIL_BYTES = 8000;
      let tailForMsg;
      if (!tail) {
        tailForMsg = "(no container logs captured)";
      } else {
        tailForMsg = tail.split("\n").slice(-60).join("\n");
        if (Buffer.byteLength(tailForMsg, "utf8") > MAX_TAIL_BYTES) {
          tailForMsg = "…(truncated)…\n" + tailForMsg.slice(-MAX_TAIL_BYTES);
        }
      }
      warn(
        `[waker] container '${name}' exited (exitCode=${e.exitCode}` +
          (e.oomKilled ? ", OOMKilled=true" : "") + `) during ensure; last logs:\n${tail || "(empty)"}`
      );
      throw new WakerHttpError({
        statusCode: 502,
        message:
          `Model '${modelKey}' failed to start: container '${name}' exited with status=${e.containerStatus} ` +
          `exitCode=${e.exitCode}` + (e.oomKilled ? " (OOMKilled)" : "") +
          ` before reporting healthy.\nLast container log lines:\n${tailForMsg}`,
        type: "api_error",
        param: "model",
        code: "model_start_failed",
        info: {
          container: name,
          exitCode: e.exitCode,
          containerStatus: e.containerStatus,
          oomKilled: e.oomKilled,
          healthUrl: url
        }
      });
    }
    throw new WakerHttpError({
      statusCode: 503,
      message: `Model '${modelKey}' did not report healthy before the health timeout.`,
      type: "service_unavailable_error",
      param: "model",
      code: "model_health_timeout",
      headers: {
        "Retry-After": String(Math.max(1, Math.ceil(HEALTH_TIMEOUT_MS / 1000)))
      },
      info: { healthUrl: url, error: e.message || String(e) }
    });
  }

  lastSeenMs.set(name, now());
  healthyOnce.add(name);
  log(`[waker] ${name} is healthy`);
}

// -------- check (non-blocking status) --------
// In-flight starts per container.
const starting = new Map();
// Last ensure failure per container, so /check can surface it briefly
// instead of restarting a crash-looping container on every poll.
const lastEnsureError = new Map();

async function checkModel(modelKey) {
  const entry = resolveModelEntry(modelKey);
  if (!entry) {
    return {
      status: "error",
      statusCode: 404,
      message: `Model '${modelKey}' is not configured in models.json.`,
      type: "not_found_error",
      param: "model",
      code: "model_not_found"
    };
  }

  const name = entry.container || resolveContainerName(modelKey);
  log(`[waker] check request for model key: ${modelKey} -> container: ${name}`);

  const held = heldError(entry.adapterOf || entry.model || modelKey);
  if (held) {
    return { status: "error", statusCode: 503, message: held.message, type: held.type, param: held.param,
      code: held.code, headers: held.headers };
  }

  let blockers;
  try {
    blockers = await getBlockingManaged(name);
  } catch (e) {
    return {
      status: "error",
      statusCode: e.statusCode || 503,
      message: e.message || "Docker API is unavailable.",
      type: e.type || "service_unavailable_error",
      param: e.param ?? null,
      code: e.code || "docker_unavailable"
    };
  }
  if (blockers.length > 0) {
    const current = blockers[0];
    log(`[waker] BUSY on check: ${current.name} is running.`);
    return { status: "busy", ...current };
  }

  let insp;
  try {
    insp = await inspectContainer(name);
  } catch (e) {
    if (e?.statusCode === 404) {
      return {
        status: "error",
        message: `Container '${name}' for model '${modelKey}' is not available.`,
        statusCode: 404,
        type: "not_found_error",
        param: "model",
        code: "model_not_found"
      };
    }
    return {
      status: "error",
      message: `Docker API is unavailable while checking model '${modelKey}'. Retry shortly.`,
      statusCode: 503,
      type: "service_unavailable_error",
      param: null,
      code: "docker_unavailable"
    };
  }

  if (insp?.State?.Running) {
    const healthUrl = resolveHealthUrl(modelKey, name);
    const isHealthy = await httpOk(healthUrl, 2000); // Quick 2s timeout for check.
    if (isHealthy) {
      log(`[waker] READY on check: ${name} is running and healthy.`);
      healthyOnce.add(name);
      lastEnsureError.delete(name);
      lastSeenMs.set(name, now()); // Touch the model to keep it alive.
      return { status: "ready", name };
    } else {
      log(`[waker] INITIALIZING on check: ${name} is running but not healthy yet.`);
      return { status: "initializing", name, message: "Container is running but not yet healthy" };
    }
  }

  // Stopped: start it in the background unless a start is already running.
  if (!starting.has(name)) {
    const recent = lastEnsureError.get(name);
    if (recent && now() - recent.atMs < ENSURE_ERROR_TTL_MS) {
      const e = recent.error;
      log(`[waker] ERROR on check: reporting recent ensure failure for ${name} (${e.code || "internal_error"}).`);
      return {
        status: "error",
        statusCode: e.statusCode || 500,
        message: e.message || "Model start failed.",
        type: e.type || "api_error",
        param: e.param ?? "model",
        code: e.code || "internal_error",
        headers: e.headers || {}
      };
    }
    lastEnsureError.delete(name);
    log(`[waker] STARTING on check: ${name} was stopped, initiating start.`);
    beginStarting(name);
    ensureModel(modelKey)
      .then(() => log(`[waker] background ensure for ${name} completed.`))
      .catch((e) => warn(`[waker] background ensure for ${name} failed:`, e.message))
      .finally(() => endStarting(name));
  } else {
    log(`[waker] INITIALIZING on check: ${name} is already in the process of starting.`);
  }

  return { status: "initializing", name, message: "Container is starting" };
}

// -------- idle/stop loop --------
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    let cs = [];
    try { cs = await listContainers(true); }
    catch (e) { err("[waker] docker list error:", e.message || e); return; }

    // Only running containers need an inspect; the list already says which ones those are.
    const running = new Set();
    const managed = new Set();
    for (const c of cs) {
      if (c.State !== "running") continue;
      for (const raw of c.Names || []) {
        const n = raw.replace(/^\//, "");
        running.add(n);
        if (isManaged(n, c)) managed.add(n);
      }
    }

    for (const name of inflight.keys()) {
      if (!running.has(name)) inflight.delete(name);
    }

    for (const name of managed) {
      let insp;
      try { insp = await inspectContainer(name); }
      catch { continue; }
      if (!insp?.State?.Running) continue;

      const started = Date.parse(insp.State.StartedAt || "") || now();
      const prev = startAtMs.get(name);
      if (!prev || prev !== started) {
        startAtMs.set(name, started);
        lastSeenMs.set(name, now());
        healthyOnce.delete(name);
        continue; // grace on fresh start
      }

      const healthStatus = insp?.State?.Health?.Status || "";
      if (healthStatus === "healthy") {
        healthyOnce.add(name);
      }

      // Never healthy yet means still downloading or loading (first runs can take 30-50 min,
      // past Docker's start_period), so keep it, but only for MAX_STARTUP_SECONDS.
      const firstStart = !healthyOnce.has(name) && now() - started < MAX_STARTUP_SECONDS * 1000;
      if (starting.has(name) || healthStatus === "starting" || (healthStatus === "unhealthy" && firstStart)) {
        lastSeenMs.set(name, now());
        continue;
      }

      if (IDLE_STOP_SECONDS <= 0) continue;

      const idleMs = IDLE_STOP_SECONDS * 1000;
      const graceMs = NO_STOP_BEFORE_SECONDS * 1000;
      const uptime = now() - started;
      const lastSeen = lastSeenMs.get(name) ?? started;
      const idleFor = now() - lastSeen;
      const eligible = uptime >= idleMs && uptime >= graceMs && idleFor >= idleMs;

      const lastStop = lastStopMs.get(name) || 0;
      const debounced = now() - lastStop < STOP_DEBOUNCE_MS;

      if (eligible && !debounced) {
        console.log(`[waker] stopping ${name} (idle ${fmtS(idleFor)} | uptime ${fmtS(uptime)})`);
        stopContainer(name, DOCKER_STOP_TIMEOUT_SECONDS).catch((e) => warn(`[waker] stop error ${name}:`, e.message || e));
        lastStopMs.set(name, now());
      }
    }

    // Bring the utility back once no exclusive or co-run lane is running or starting.
    if (utilityRestartPending && !(await activeExclusiveContainer(running))) {
      utilityRestartPending = false;
      if (!running.has(UTILITY_CONTAINER)) {
        log(`[waker] starting ${UTILITY_CONTAINER} (no exclusive or co-run lanes are active)`);
        startContainer(UTILITY_CONTAINER).catch(e => warn(`[waker] failed to start ${UTILITY_CONTAINER}:`, e.message));
      }
    }
  } finally {
    ticking = false;
  }
}

// -------- admin: drain, stop, hold --------
// New requests to the models are refused at once (the hold); requests already open may finish
// for drainMs; then their lanes stop, and the hold runs holdMs from there.
async function adminStop({ models, drainMs, holdMs }) {
  HOLDS.drain(models, drainMs, holdMs);
  const containers = [...new Set(models.map((m) => MODELS_CONFIG.byModel[m]?.container).filter(Boolean))];
  const deadline = now() + drainMs;
  const open = () => containers.reduce((sum, c) => sum + (inflight.get(c) || 0), 0);
  while (open() > 0 && now() < deadline) await sleep(500);
  const cut = open();

  const stopped = [];
  try {
    // Lanes running now, including any that started while draining.
    let running;
    try {
      running = new Set((await listContainers(false)).flatMap((c) => (c.Names || []).map((n) => n.replace(/^\//, ""))));
    } catch {
      throw dockerUnavailableError("stop lanes");
    }
    for (const name of containers) {
      if (!running.has(name) && !starting.has(name)) continue;
      log(`[waker] admin: stopping ${name}`);
      await stopContainer(name, DOCKER_STOP_TIMEOUT_SECONDS);
      lastStopMs.set(name, now());
      inflight.delete(name);
      stopped.push(MODELS_CONFIG.byContainer[name] || name);
    }
  } finally {
    // The hold runs from here even when a stop failed: it must never outlive holdMs.
    HOLDS.start(models);
  }
  return { stopped, requestsCut: cut, held: HOLDS.list() };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new AdminError(413, "The admin request is too large.", "invalid_admin_request"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleAdmin(req, res, pathname) {
  ADMIN.check(req.headers.authorization);
  if (req.method === "GET" && pathname === "/admin/status") {
    let lanes = [];
    try { lanes = await getRunningManagedSummaries(); } catch { /* status degrades without Docker */ }
    return json(res, 200, {
      running: lanes.map((l) => ({ model: MODELS_CONFIG.byContainer[l.name] || l.name, uptimeSec: l.uptimeSec,
        idleSec: l.idleSec, openRequests: inflight.get(l.name) || 0 })),
      held: HOLDS.list(),
      busy: adminBusy,
      lastAction: lastAdminAction
    });
  }
  if (req.method !== "POST" || !["/admin/stop", "/admin/release"].includes(pathname)) {
    throw new AdminError(404, "Not an admin route.", "route_not_found");
  }
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    throw new AdminError(415, "Send the admin request as application/json.", "invalid_admin_request");
  }
  const stop = pathname === "/admin/stop";
  const request = parseAdminRequest(await readBody(req, 4096), ADMIN_MODELS, { stop });
  if (!stop) {
    const released = HOLDS.release(request.models);
    lastAdminAction = { action: "release", models: request.all ? "all" : request.models, atISO: new Date(now()).toISOString() };
    return json(res, 200, { released, held: HOLDS.list() });
  }
  if (adminBusy) throw new AdminError(409, "Another admin stop is running.", "admin_busy");
  adminBusy = true;
  try {
    const out = await adminStop(request);
    lastAdminAction = { action: "stop", models: request.all ? "all" : request.models, stopped: out.stopped,
      requestsCut: out.requestsCut, atISO: new Date(now()).toISOString() };
    return json(res, 200, out);
  } finally {
    adminBusy = false;
  }
}

// -------- http helpers --------
function json(res, code, obj, extraHeaders) {
  const s = JSON.stringify(obj);
  res.statusCode = code;
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.setHeader("content-length", Buffer.byteLength(s));
  res.end(s);
}

function notFound(res, msg = "not found") {
  writeOpenAIError(res, 404, {
    message: msg,
    type: "not_found_error",
    param: null,
    code: "route_not_found"
  });
}

function writeWakerError(res, error) {
  const statusCode = error?.statusCode || 500;
  return json(
    res,
    statusCode,
    makeOpenAIError({
      message: error?.message || "Internal waker error.",
      type: error?.type || "api_error",
      param: error?.param ?? null,
      code: error?.code || "internal_error"
    }),
    error?.headers || {}
  );
}

// -------- server --------
const server = http.createServer(async (req, res) => {
  const startT = now();
  const { method, url: rawUrl } = req;
  try {
    const u = new URL(rawUrl, `http://${req.headers.host || "localhost"}`);
    log(`[waker] ${method} ${u.pathname}${u.search || ""}`);

    if (u.pathname === "/healthz") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("ok");
      return;
    }

    if (method === "GET" && u.pathname === "/debug/state") {
      // Read-only, so it degrades instead of failing closed when Docker is unreachable.
      let running = [];
      let externalWorkloads = [];
      try {
        running = await getRunningManagedExcept("__none__");
        externalWorkloads = await getRunningExternalWorkloads();
      } catch (e) {
        warn("[waker] /debug/state docker unavailable:", e.message || e);
      }
      const current = running.length ? await getContainerSummary(running[0]) : null;
      const runningManaged = await getRunningManagedSummaries();
      const runningExternal = await Promise.all(externalWorkloads.map(withExternalHealth));
      return json(res, 200, {
        config: {
          PORT, MANAGE_PREFIX, IGNORE: [...IGNORE],
          IDLE_STOP_SECONDS, NO_STOP_BEFORE_SECONDS,
          HEALTH_TIMEOUT_MS, DOCKER_STOP_TIMEOUT_SECONDS,
          TICK_MS, STOP_DEBOUNCE_MS, CO_RUN_BUDGET, MODELS_CONFIG_PATH,
          DOCKER_HOST, DOCKER_API_VERSION,
          EXTERNAL_GPU_POLICY,
          EXTERNAL_GPU_CONTAINER_NAMES: [...EXTERNAL_GPU_CONTAINER_NAMES],
          WORKLOADS_CONFIG_PATH,
          EXTERNAL_WORKLOAD_PROBE_TIMEOUT_MS
        },
        modelsConfig: {
          utilityContainer: UTILITY_CONTAINER,
          exclusiveContainers: [...EXCLUSIVE_CONTAINERS],
          modelMap: MODELS_MAP
        },
        startAtMs: Object.fromEntries(startAtMs),
        lastSeenMs: Object.fromEntries(lastSeenMs),
        lastStopMs: Object.fromEntries(lastStopMs),
        busyWith: current,
        runningManaged,
        runningExternal,
        externalGpuPolicy: EXTERNAL_GPU_POLICY,
        now: now()
      });
    }

    if (method === "GET" && u.pathname === "/debug/gpu-stats") {
      const stats = await getAllStats();
      return json(res, 200, { stats });
    }

    if (method === "GET" && u.pathname.startsWith("/debug/gpu-stats/")) {
      const model = decodeURIComponent(u.pathname.split("/").pop());
      const stats = await getModelStats(model);
      if (!stats) {
        return writeOpenAIError(res, 404, {
          message: `No GPU stats found for model '${model}'.`,
          type: "not_found_error",
          param: "model",
          code: "stats_not_found"
        });
      }
      return json(res, 200, { model, stats });
    }

    if (method === "POST" && u.pathname.startsWith("/touch/")) {
      const name = decodeURIComponent(u.pathname.split("/").pop());
      if (!isManaged(name)) {
        return writeOpenAIError(res, 400, {
          message: `Container '${name}' is not managed by this waker.`,
          type: "invalid_request_error",
          param: "model",
          code: "model_not_found"
        });
      }
      lastSeenMs.set(name, now());
      return json(res, 200, { ok: true, name, lastSeen: lastSeenMs.get(name) });
    }

    // Requests the validator has open on a lane: +1 when it proxies one, -1 when it ends.
    if (method === "POST" && u.pathname.startsWith("/inflight/")) {
      const name = decodeURIComponent(u.pathname.split("/").pop());
      const delta = Number(u.searchParams.get("delta"));
      if (!isManaged(name) || (delta !== 1 && delta !== -1)) {
        return writeOpenAIError(res, 400, {
          message: "Name a managed container and delta 1 or -1.",
          type: "invalid_request_error",
          param: null,
          code: "invalid_inflight"
        });
      }
      const count = Math.max(0, (inflight.get(name) || 0) + delta);
      if (count) inflight.set(name, count);
      else inflight.delete(name);
      return json(res, 200, { ok: true, name, open: count });
    }

    // The admin API: only routes that exist once ADMIN_API_KEY is set; the gateway forwards
    // these three paths and no other waker route.
    if (ADMIN.enabled && ["/admin/status", "/admin/stop", "/admin/release"].includes(u.pathname)) {
      try {
        return await handleAdmin(req, res, u.pathname);
      } catch (e) {
        if (e instanceof AdminError || e instanceof WakerHttpError) return writeWakerError(res, e);
        throw e;
      }
    }

    if (method === "POST" && (u.pathname === "/ensure" || u.pathname.startsWith("/ensure/"))) {
      const short =
        u.searchParams.get("model") ||
        (u.pathname.includes("/ensure/") ? decodeURIComponent(u.pathname.split("/").pop()) : null);
      if (!short) {
        return writeOpenAIError(res, 400, {
          message: "Missing model for ensure request.",
          type: "invalid_request_error",
          param: "model",
          code: "missing_model"
        });
      }
      try {
        const out = await ensureModel(short);
        return json(res, 200, { ok: true, ...out });
      } catch (e) {
        if (e instanceof BusyError) {
          return writeWakerError(res, e);
        }
        if (e instanceof WakerHttpError) {
          return writeWakerError(res, e);
        }
        return writeWakerError(res, new WakerHttpError({
          message: "Internal waker error.",
          type: "api_error",
          param: null,
          code: "internal_error",
          info: { error: e.message || String(e) }
        }));
      }
    }

    if (method === "POST" && u.pathname.startsWith("/check/")) {
      const modelKey = decodeURIComponent(u.pathname.split("/").pop());
      if (!modelKey) {
        return writeOpenAIError(res, 400, {
          message: "Missing model for check request.",
          type: "invalid_request_error",
          param: "model",
          code: "missing_model"
        });
      }

      const result = await checkModel(modelKey);

      if (result.status === "ready") {
        return json(res, 200, { status: "ready", model: result.name });
      }
      if (result.status === "busy") {
        const retryAfterSec = Math.max(1, result.timeUntilReleaseSec ?? Math.ceil(HEALTH_TIMEOUT_MS / 1000));
        const headers = {
          "Retry-After": String(retryAfterSec),
          "X-DGX-Busy-Container": result.name || "unknown",
          "X-DGX-Busy-Model": MODELS_CONFIG.byContainer[result.name] || result.name || "unknown"
        };
        return writeOpenAIError(res, 429, {
          message: `Model '${modelKey}' cannot start because managed LLM container '${result.name}' is already running. Retry when it is released.`,
          type: "rate_limit_error",
          param: "model",
          code: "model_busy"
        }, headers);
      }
      if (result.status === "initializing") {
        return json(res, 202, { status: "initializing", model: result.name, message: result.message });
      }
      return writeOpenAIError(res, result.statusCode || 500, {
        message: result.message || "Model check failed.",
        type: result.type || "api_error",
        param: result.param ?? null,
        code: result.code || "internal_error"
      }, result.headers || {});
    }

    return notFound(res);
  } catch (e) {
    err("[waker] handler error:", e?.message || e);
    try {
      return writeOpenAIError(res, 500, {
        message: "Internal waker error.",
        type: "api_error",
        param: null,
        code: "internal_error"
      });
    }
    catch { res.destroy(); }
  } finally {
    log(`[waker] -> ${method} ${rawUrl} handled in ${fmtS(now() - startT)}`);
  }
});

// boot
server.setTimeout(0);
server.listen(PORT, () => {
  console.log(`[waker] listening on ${PORT} | idle-stop=${IDLE_STOP_SECONDS}s | no-stop-before=${NO_STOP_BEFORE_SECONDS}s | health-timeout=${fmtS(HEALTH_TIMEOUT_MS)}`);

  // The monitor needs only listContainers from a dockerode-like client.
  const dockerode = { listContainers: () => dockerRequest("GET", d("/containers/json?all=false")) };
  startMonitoring(dockerode, { isMainModel: isManaged }).catch(e => err("[waker] gpu-monitor error:", e?.message || e));
});
setInterval(tick, TICK_MS);
process.on("unhandledRejection", (e) => err("[waker] unhandledRejection:", e?.message || e));
process.on("uncaughtException", (e) => err("[waker] uncaughtException:", e?.message || e));
