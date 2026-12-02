// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
// POST to the gateway, plain or streamed (server-sent events), for the bench tools.
import http from "node:http";
import https from "node:https";

// node:http, not fetch: undici's 300 s headers timeout would cut off long requests, and the
// gateway holds a request's headers while its lane cold-starts.
// config: { url, apiKey, requestTimeoutMs }. onEvent(json, now) gets each streamed event.
export function request(config, path, body, { onEvent } = {}) {
  return new Promise((resolvePromise) => {
    const url = new URL(path, config.url);
    const payload = JSON.stringify(body);
    const started = performance.now();
    const lib = url.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise({ ...value, elapsedMs: performance.now() - started });
    };
    const req = lib.request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
        "content-length": Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = "";
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (!onEvent || res.statusCode !== 200) {
          raw += chunk;
          return;
        }
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            onEvent(JSON.parse(data), performance.now());
          } catch {
            // ignore keep-alive or malformed lines
          }
        }
      });
      res.on("end", () => {
        let json = null;
        if (raw) {
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
        }
        finish({ status: res.statusCode, json, raw: json ? undefined : raw.slice(0, 300) });
      });
      res.on("error", (error) => finish({ status: 0, error: String(error) }));
    });
    req.setTimeout(config.requestTimeoutMs, () => req.destroy(new Error("client timeout")));
    req.on("error", (error) => finish({ status: 0, error: String(error) }));
    req.end(payload);
  });
}

export const errorText = (res) => res.error ?? res.json?.error?.message ?? res.raw ?? `HTTP ${res.status}`;
