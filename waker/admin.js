// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// The admin API's rules, without Docker: who may call it, which models are held off the GPU
// and until when, and what a request may ask. index.js wires them to routes and containers.
import { createHash, timingSafeEqual } from "node:crypto";

export const ADMIN_KEY_MIN_LENGTH = 32;
export const DRAIN_SECONDS = { default: 120, max: 900 };
export const HOLD_SECONDS = { default: 300, min: 60, max: 3600 };
// Wrong keys allowed in a window before every admin call is refused for a while, a right key too.
export const LOCKOUT = { failures: 10, windowMs: 10 * 60_000, lockMs: 15 * 60_000 };
export const ADMIN_BODY_MAX_BYTES = 4096;

const digest = (text) => createHash("sha256").update(text).digest();

export class AdminError extends Error {
  constructor(statusCode, message, code, headers = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.headers = headers;
    this.type = statusCode === 401 ? "authentication_error"
      : statusCode === 429 ? "rate_limit_error"
        : statusCode >= 500 ? "service_unavailable_error" : "invalid_request_error";
  }
}

// Off unless ADMIN_API_KEY is set and long enough: then the routes do not exist.
export function createAdminAuth(key, { now = Date.now } = {}) {
  const enabled = typeof key === "string" && key.length >= ADMIN_KEY_MIN_LENGTH;
  const expected = enabled ? digest(key) : null;
  let failures = [];
  let lockedUntil = 0;

  return {
    enabled,
    // Throws AdminError unless the Authorization header carries the key and no lockout runs.
    check(header) {
      const t = now();
      if (t < lockedUntil) {
        const retry = Math.ceil((lockedUntil - t) / 1000);
        throw new AdminError(429, "Too many wrong admin keys; the admin API is locked for a while.",
          "admin_locked", { "Retry-After": String(retry) });
      }
      const match = /^Bearer\s+(.+)$/i.exec(header || "");
      if (match && timingSafeEqual(digest(match[1].trim()), expected)) return;
      failures = failures.filter((at) => t - at < LOCKOUT.windowMs);
      failures.push(t);
      if (failures.length >= LOCKOUT.failures) {
        lockedUntil = t + LOCKOUT.lockMs;
        failures = [];
      }
      throw new AdminError(401, "Missing or wrong admin key.", "invalid_admin_key");
    }
  };
}

// Models held off the GPU. A hold drains first (no end yet), then runs holdMs from the stop.
export function createHolds({ now = Date.now } = {}) {
  const holds = new Map();

  const current = (model) => {
    const hold = holds.get(model);
    if (hold && hold.until !== null && now() >= hold.until) {
      holds.delete(model);
      return null;
    }
    return hold || null;
  };

  return {
    drain(models, drainMs, holdMs) {
      for (const model of models) holds.set(model, { phase: "draining", until: null, drainEnds: now() + drainMs, holdMs });
    },
    start(models) {
      for (const model of models) {
        const hold = holds.get(model);
        if (hold) holds.set(model, { phase: "held", until: now() + hold.holdMs, holdMs: hold.holdMs });
      }
    },
    release(models) {
      const released = models.filter((model) => holds.has(model));
      for (const model of released) holds.delete(model);
      return released;
    },
    // Seconds until the model may start again, or null when it is not held.
    retryAfter(model) {
      const hold = current(model);
      if (!hold) return null;
      const end = hold.until ?? hold.drainEnds + hold.holdMs;
      return Math.max(1, Math.ceil((end - now()) / 1000));
    },
    list() {
      return [...holds.keys()].map((model) => [model, current(model)]).filter(([, hold]) => hold)
        .map(([model, hold]) => ({
          model,
          phase: hold.phase,
          untilISO: hold.until === null ? null : new Date(hold.until).toISOString(),
          retryAfterSec: this.retryAfter(model)
        }));
    }
  };
}

function seconds(value, { default: fallback, min = 0, max }, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AdminError(400, `${name} must be a whole number from ${min} to ${max}.`, "invalid_admin_request");
  }
  return value;
}

// {"model": "<id>"} or {"all": true}, for stop also drain_seconds and hold_seconds. `models`
// is every model id a stop may name: the utility lane is not one of them.
export function parseAdminRequest(text, models, { stop = false } = {}) {
  if (Buffer.byteLength(text || "") > ADMIN_BODY_MAX_BYTES) {
    throw new AdminError(413, "The admin request is too large.", "invalid_admin_request");
  }
  let body;
  try {
    body = JSON.parse(text || "{}");
  } catch {
    throw new AdminError(400, "The admin request is not JSON.", "invalid_admin_request");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AdminError(400, "The admin request must be a JSON object.", "invalid_admin_request");
  }
  const allowed = new Set(stop ? ["model", "all", "drain_seconds", "hold_seconds"] : ["model", "all"]);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new AdminError(400, `Unknown field: ${unknown.join(", ")}.`, "invalid_admin_request");
  }
  const all = body.all === true;
  if (all === (typeof body.model === "string")) {
    throw new AdminError(400, 'Name one "model", or "all": true.', "invalid_admin_request");
  }
  if (!all && !models.includes(body.model)) {
    throw new AdminError(404, `Model '${body.model}' is not one the admin API can stop.`, "model_not_found");
  }
  return {
    models: all ? [...models] : [body.model],
    all,
    drainMs: stop ? seconds(body.drain_seconds, DRAIN_SECONDS, "drain_seconds") * 1000 : 0,
    holdMs: stop ? seconds(body.hold_seconds, HOLD_SECONDS, "hold_seconds") * 1000 : 0
  };
}
