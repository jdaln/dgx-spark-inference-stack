---
name: stack-checks
description: The checks to run before committing changes to compose fragments, models.json, request-validator, waker, shared/ or tools/ in this repo. Use after any such edit and before reporting it done.
---

# Stack checks

Every check must leave its result in a file under `tmp/`, so it can be read after the run.
Save console output with `tee`, which runs on the host:

```bash
mkdir -p tmp/checks
```

`tee` hides the exit code: read the log. A failure shows as `FAIL`, `✖`, or a non-zero
`fail` count.

## Offline

No GPU or running stack needed. CI runs the same set.

If you changed a file the soak bundle embeds (`request-validator/index.js`,
`waker/index.js`, `shared/models-config.mjs`, `gateway.conf`), first run
`bash tools/build-soak-bundle.sh`.

```bash
bash tools/validate-stack.sh 2>&1 | tee tmp/checks/validate-stack.log            # compose, lane hardening, cache mounts, models.json, soak bundle
bash tools/check-supply-chain-pinning.sh 2>&1 | tee tmp/checks/pinning.log       # image digests, action pins
bash tools/lib/common.test.sh 2>&1 | tee tmp/checks/common-test.log              # weight helpers
docker run --rm -v "$PWD":/workspace:ro -w /workspace node:24-alpine \
  node tools/bench-lane.mjs --self-test 2>&1 | tee tmp/checks/bench-self-test.log
docker run --rm --network none -v "$PWD":/workspace:ro -w /workspace node:24-alpine \
  node tools/bench-swarm.mjs --self-test 2>&1 | tee tmp/checks/bench-swarm-self-test.log
docker run --rm -v "$PWD":/workspace -w /workspace/request-validator node:24-alpine \
  sh -lc "npm ci && npm test" 2>&1 | tee tmp/checks/validator-tests.log
docker run --rm -v "$PWD":/workspace -w /workspace/waker node:24-alpine \
  sh -lc "npm ci && npm test" 2>&1 | tee tmp/checks/waker-tests.log
docker run --rm --network none -v "$PWD":/workspace:ro -w /workspace/custom-docker-containers/vllm-node-maya \
  python:3.12-slim python -B -m unittest test_maya_lane 2>&1 | tee tmp/checks/maya-lane-tests.log   # the Maya lane's entrypoint
docker run --rm --network none -v "$PWD":/workspace:ro -w /workspace/custom-docker-containers/vllm-node-ds4 \
  python:3.12-slim sh -c 'python -I -m unittest discover -s tests && python -I tests/selftest.py ds4_lane.py tests/fake_ds4.py' \
  2>&1 | tee tmp/checks/ds4-lane-tests.log                                # the ds4 lanes' wrapper, before a fake engine
```

`validate-stack.sh` also runs `check-models.sh` and the soak bundle check.

After editing `tools/bench-agent.mjs` or `tools/bench-agent/`, also run its self-test (not in CI: it
builds the OpenCode image and needs the full git history; about 35 s once built):

```bash
node tools/bench-agent.mjs --self-test 2>&1 | tee tmp/checks/bench-agent-self-test.log   # every task fails before its change and passes after; the sandbox has no way out
```

## Network

Asks the Hugging Face Hub and downloads nothing. CI runs it weekly
(`.github/workflows/weight-pins.yml`). Run it after pinning a new revision.

```bash
bash tools/check-pins.sh 2>&1 | tee tmp/checks/check-pins.log    # every pinned weight revision still on the Hub
```

`GONE` names lanes whose pinned revision was rewritten upstream: the copy in `./models` still
serves, but a fresh install cannot download it. Re-pin and re-validate them. `UNREACHABLE`
(exit 2) is the network: run it again.

## Live, with the stack up

```bash
bash tools/reload-control-plane.sh   # after validator, waker or models.json edits; rebuilds both images first
bash tools/smoke-errors.sh 2>&1 | tee tmp/checks/smoke-errors.log      # error envelope; starts no model
bash tools/test-lane.sh <model-id>                                      # summary in tmp/test-lane/summary-<time>.txt
bash tools/test-maya-lane.sh                                            # the Maya lane: privacy, containment, prompt speed; tmp/test-maya-lane/
bash tools/test-ds4-lane.sh [--token-budget] [<model-id>]               # a ds4 lane: privacy, containment, routes, media, queue, resend; tmp/test-ds4-lane/
bash tools/test-corun.sh <model-a> <model-b>                            # two coRunShare lanes up together; tmp/test-corun/
ADMIN_API_KEY=... bash tools/test-admin.sh [<model-id>]                 # the admin API: key, drain, hold, release; stops that lane; tmp/test-admin/
bash tools/smoke-gateway.sh 2>&1 | tee tmp/checks/smoke-gateway.log    # shared matrix; needs the GPU free
```

## Host or container

Scripts that drive Docker run on the host: `validate-stack`, `check-*`, `download-weights`,
`run-model`, `run-variant`, `inspect-model`, `test-lane`, `test-corun`, `smoke-*` and `bench-lane`.
Everything else runs in a container: unit tests and the bench self-test in
`node:24-alpine`, the context soak in `node:22-bookworm` (it needs `curl`), the Maya
entrypoint's and the ds4 wrapper's tests in `python:3.12-slim`. Python never runs on the host.
