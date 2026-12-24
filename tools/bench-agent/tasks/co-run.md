# Let some lanes share the GPU

The waker (`waker/index.js`) runs one main model container, a "lane", at a time. Some lanes are
small enough to run together. Add that.

In `models.json` an entry may set `coRunShare`: a number above 0 and below 1, the share of GPU
memory the lane books. `shared/models-config.mjs` checks it (only lanes with lifecycle `normal`
may set it) and passes it on, `null` when absent. The waker reads `CO_RUN_BUDGET` from its
environment, default 0.75.

- Lanes with a `coRunShare` may run at the same time while their shares add up to at most the
  budget. Floating-point rounding must not turn away shares that add up to exactly the budget.
- A co-run lane that would exceed the budget gets today's `model_busy` answer (429) from both
  `POST /ensure/<model>` and `POST /check/<model>`, and nothing is started.
- A lane without a `coRunShare` still runs alone: it does not start beside a co-run lane, nor a
  co-run lane beside it. The busy answer names the blocking lane in the headers it uses today
  (`x-dgx-busy-model`, `x-dgx-busy-container`). When several co-run lanes block it, name the one
  that will free up last and compute `Retry-After` from that one. Both routes do so.
- A running managed container that `models.json` does not know blocks a co-run lane too, and is
  named in `x-dgx-busy-container`.
- One start at a time: while the lane beside it is still starting (its Docker health is
  `starting`), a co-run lane waits, and starts once the other is healthy. `/check` answers 202
  meanwhile. When the wait passes `HEALTH_TIMEOUT_MS`, `/ensure` answers `model_busy`, names that
  lane in `x-dgx-busy-model`, and the message contains "waits for it to finish starting".
- The utility lane (lifecycle `utility`) does not run beside co-run lanes. Starting a co-run lane
  first stops a running utility lane. A request for the utility lane while a co-run lane runs
  gets `model_busy`, names the co-run lane, and the message contains "runs without it".

Lanes without a `coRunShare` must otherwise behave as before.
