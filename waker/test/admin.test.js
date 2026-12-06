// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
import test from "node:test";
import assert from "node:assert/strict";
import { AdminError, LOCKOUT, createAdminAuth, createHolds, parseAdminRequest } from "../admin.js";

const KEY = "k".repeat(40);

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function refused(fn, status, code) {
  assert.throws(fn, (e) => e instanceof AdminError && e.statusCode === status && (!code || e.code === code));
}

test("the admin API is off without a key of 32 characters or more", () => {
  assert.equal(createAdminAuth(undefined).enabled, false);
  assert.equal(createAdminAuth("").enabled, false);
  assert.equal(createAdminAuth("x".repeat(31)).enabled, false);
  assert.equal(createAdminAuth("x".repeat(32)).enabled, true);
});

test("only the right bearer key passes", () => {
  const auth = createAdminAuth(KEY);
  auth.check(`Bearer ${KEY}`);
  auth.check(`bearer  ${KEY} `);
  for (const header of [undefined, "", KEY, `Bearer ${KEY}x`, "Bearer short", `Basic ${KEY}`]) {
    refused(() => auth.check(header), 401, "invalid_admin_key");
  }
});

test("repeated wrong keys lock every caller out for a while", () => {
  const c = clock();
  const auth = createAdminAuth(KEY, { now: c.now });
  for (let i = 0; i < LOCKOUT.failures - 1; i++) refused(() => auth.check("Bearer wrong"), 401);
  auth.check(`Bearer ${KEY}`);
  refused(() => auth.check("Bearer wrong"), 401);
  refused(() => auth.check(`Bearer ${KEY}`), 429, "admin_locked");
  c.advance(LOCKOUT.lockMs);
  auth.check(`Bearer ${KEY}`);
});

test("wrong keys spread over more than the window do not lock", () => {
  const c = clock();
  const auth = createAdminAuth(KEY, { now: c.now });
  for (let i = 0; i < LOCKOUT.failures * 2; i++) {
    refused(() => auth.check("Bearer wrong"), 401);
    c.advance(LOCKOUT.windowMs / (LOCKOUT.failures - 1));
  }
  auth.check(`Bearer ${KEY}`);
});

test("a hold drains, then runs its length from the stop, then ends", () => {
  const c = clock();
  const holds = createHolds({ now: c.now });
  assert.equal(holds.retryAfter("a"), null);
  holds.drain(["a", "b"], 120_000, 300_000);
  assert.equal(holds.retryAfter("a"), 420);
  assert.equal(holds.list()[0].phase, "draining");
  c.advance(30_000);
  holds.start(["a", "b"]);
  assert.equal(holds.retryAfter("a"), 300);
  assert.equal(holds.list().length, 2);
  assert.equal(holds.list()[0].phase, "held");
  c.advance(299_000);
  assert.equal(holds.retryAfter("b"), 1);
  c.advance(1_000);
  assert.equal(holds.retryAfter("a"), null);
  assert.deepEqual(holds.list(), []);
});

test("release ends holds early", () => {
  const holds = createHolds();
  holds.drain(["a", "b"], 0, 300_000);
  holds.start(["a", "b"]);
  assert.deepEqual(holds.release(["a", "c"]), ["a"]);
  assert.equal(holds.retryAfter("a"), null);
  assert.ok(holds.retryAfter("b") > 0);
});

test("admin requests name one model or all, within bounds", () => {
  const models = ["big", "small"];
  assert.deepEqual(parseAdminRequest('{"model":"big"}', models, { stop: true }),
    { models: ["big"], all: false, drainMs: 120_000, holdMs: 300_000 });
  assert.deepEqual(parseAdminRequest('{"all":true,"drain_seconds":0,"hold_seconds":600}', models, { stop: true }),
    { models: ["big", "small"], all: true, drainMs: 0, holdMs: 600_000 });
  assert.deepEqual(parseAdminRequest('{"model":"small"}', models).models, ["small"]);
  refused(() => parseAdminRequest('{"model":"util"}', models, { stop: true }), 404, "model_not_found");
  for (const body of ["", "{}", "[]", "nope", '{"model":"big","all":true}', '{"all":false}', '{"model":1}',
    '{"model":"big","drain_seconds":901}', '{"model":"big","drain_seconds":1.5}', '{"model":"big","hold_seconds":59}',
    '{"model":"big","hold_seconds":3601}', '{"model":"big","extra":1}']) {
    refused(() => parseAdminRequest(body, models, { stop: true }), 400);
  }
  refused(() => parseAdminRequest('{"model":"big","drain_seconds":10}', models), 400);
  refused(() => parseAdminRequest(`{"model":"${"x".repeat(5000)}"}`, models, { stop: true }), 413);
});
