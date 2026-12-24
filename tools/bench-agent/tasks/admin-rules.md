# Rules for an admin API

The waker will get an admin API that stops lanes and keeps them off the GPU for a while. Write
its rules as a new module, `waker/admin.js`, with no Docker and no HTTP: a later change wires them
to routes. Use Node built-ins only. The module exports:

`class AdminError extends Error`: `new AdminError(statusCode, message, code, headers = {})`, each
readable as a property of that name.

`LOCKOUT`: `{ failures: 10, windowMs: 600000, lockMs: 900000 }`.

`createAdminAuth(key, { now = Date.now } = {})` returns `{ enabled, check(header) }`. `now` gives the
time in milliseconds.
- `enabled` is true when the key is a string of 32 characters or more.
- `check(header)` gets the `Authorization` header. `Bearer <key>` passes and returns nothing: the
  scheme in any letter case, spaces around the key ignored. Anything else throws an `AdminError`
  401 with code `invalid_admin_key`. Compare keys in constant time.
- Failed checks are counted. The one that makes `LOCKOUT.failures` within `LOCKOUT.windowMs` (a
  failure exactly that old no longer counts) still throws 401, and starts a lock: for the next
  `LOCKOUT.lockMs` every check, the right key included, throws an `AdminError` 429 with code
  `admin_locked` and a `Retry-After` header in seconds. After a lock the count starts from zero. A
  right key in between does not reset the count.

`createHolds({ now = Date.now } = {})`, models held off the GPU:
- `drain(models, drainMs, holdMs)`: each model is held from now on, in phase `draining`, while its
  open requests get up to `drainMs` to finish.
- `start(models)`: the drain is over; phase `held` for the `holdMs` given to `drain`, counted from
  now. The hold then ends by itself.
- `retryAfter(model)`: whole seconds, rounded up, until the model may start again. While draining:
  the rest of the drain plus the full hold. While held: the rest of the hold. `null` when the model
  is not held.
- `release(models)`: ends the holds of these models and returns the ones that had a hold.
- `list()`: one `{ model, phase, untilISO, retryAfterSec }` per current hold, in the order added.
  `untilISO` is the end of the hold as an ISO date, `null` while draining.

`parseAdminRequest(text, models, { stop = false } = {})` reads a request body (JSON text) and returns
`{ models, all, drainMs, holdMs }`. `models` lists the ids that may be named.
- The body has exactly one of `"model": "<id>"` (returns `models: [id]`, `all: false`) and
  `"all": true` (returns every id, `all: true`).
- With `stop`, it may also have `drain_seconds`, a whole number from 0 to 900, default 120, and
  `hold_seconds`, from 60 to 3600, default 300. They are returned in milliseconds. Without `stop`
  they are unknown fields.
- Errors are `AdminError`s. A body over 4096 bytes: 413. An id not in `models`: 404, code
  `model_not_found`. Anything else (not JSON, not an object, an unknown field, both or neither of
  `model` and `all`, a wrong type or range): 400, code `invalid_admin_request`.
