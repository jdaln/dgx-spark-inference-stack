# Troubleshooting

Common failures and what to do. Error codes: [error-contract.md](error-contract.md).
Scripts: [tools/README.md](../tools/README.md).

## Inspecting the stack

```bash
# What the waker sees: running models, idle and uptime counters
curl -s http://localhost:8009/debug/state | jq

# Memory use per model: sessions, min/mean/max MB, last use (needs WAKER_STATS_FILE)
curl -s http://localhost:8009/debug/gpu-stats | jq
curl -s http://localhost:8009/debug/gpu-stats/vllm-oss120b | jq

docker compose ps
```

No logs by default: Docker keeps no container output, nginx has no access log, and vLLM
request, access and stats logging is off. To read logs while testing, recreate the
containers with a log driver, then recreate them without it:

```bash
DOCKER_LOG_DRIVER=local VLLM_LOGGING=1 WAKER_VERBOSE=1 docker compose up -d --force-recreate
docker logs -f vllm-gateway
docker compose up -d --force-recreate                  # back to no logs
```

## HTTP 429: another model holds the GPU

```json
{
  "error": {
    "message": "Model 'gemma4-26b-a4b' cannot start because 'gpt-oss-20b' is already running. Expected to auto-stop in ~180s.",
    "type": "rate_limit_error",
    "param": "model",
    "code": "model_busy"
  }
}
```

The headers say what holds the GPU and when it frees up:

| Header | Meaning |
|---|---|
| `Retry-After` | Seconds to wait before retrying. |
| `X-DGX-Busy-Container`, `X-DGX-Busy-Model` | What holds the GPU. |
| `X-Model-Uptime-Sec`, `X-Model-Idle-Sec` | How long it has run, and been idle. |
| `X-Time-Until-Release-Sec` | Estimated seconds until idle stop. |
| `X-Model-Will-Auto-Stop` | `false` if idle stop is disabled. |

Wait, or stop the running model: `docker stop vllm-oss20b`. Code `external_gpu_busy` means
an external workload such as ComfyUI holds the GPU: see
[comfyui-coexistence.md](comfyui-coexistence.md).

## A model does not start

Check `nvidia-smi`, free disk and the container logs (`docker logs vllm-<name>`).

- `model_weights_missing`, or offline-mode errors about files under `/models`: run
  `bash tools/download-weights.sh <model-id>`.
- `Operation not permitted` (`EPERM`): seccomp blocks a syscall. See
  [security.md](security.md#a-lane-fails-with-operation-not-permitted).
- `Permission denied` under `/root/.cache`: the lane's cache folders are not its uid's (65532).
  `bash tools/download-weights.sh <model-id>` creates them for it, or takes them back.

## Cold start times out

Two timeouts apply:

- `HEALTH_TIMEOUT_MS` on the waker (15 minutes) limits normal requests.
- The model's Docker `healthcheck.start_period` in its compose fragment limits
  `tools/run-model.sh`. `HEALTH_TIMEOUT_MS` does not change it.

A first load of a large model can need more than the 1800 s most lanes set.

The first start after a container is recreated (a compose or image change) or after its caches
expire rebuilds the compile and tuning caches. It takes about a minute longer on most lanes and
about 9 minutes longer on `qwen3.8-flash-next-nvfp4`. Later starts reuse them.

## Host RAM pressure during startup

GPU and system RAM are one pool on DGX Spark. Large models can fail during weight loading,
JIT compilation or CUDA graph capture even when the GPU flags look fine. Persistent swap
gives startup the headroom without falling back to `--enforce-eager`:

```bash
# Enable the swap file listed in /etc/fstab (/swap.img none swap sw 0 0)
sudo chmod 600 /swap.img
sudo mkswap /swap.img
sudo swapon -a
swapon --show

# Use swap for startup peaks only
sudo sysctl vm.swappiness=10
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf

# If /swap.img is missing or invalid, recreate it
sudo swapoff /swap.img 2>/dev/null || true
sudo rm -f /swap.img
sudo fallocate -l 240G /swap.img
sudo chmod 600 /swap.img
sudo mkswap /swap.img
sudo swapon -a
```

If swap stays in heavy use after the model is healthy, the lane asks for too much memory.

## GLM reads long prompts slowly

The GLM lanes read a prompt at about 750 tok/s. When a lane's engine starts with under
about 2 GB of memory truly free, because file cache holds the rest, prompts of several
thousand tokens read about six times slower until the lane is started again. Answers keep
their speed. The lane guards against it at every start; its log says what it did:

```bash
docker logs vllm-glm-5.3-flash-maya-s 2>&1 | grep "maya-lane:"
```

| Line | Meaning |
|---|---|
| `memory at ready: N GB free, ...` | Normal from about 3.5 GB free. |
| `... of file cache that this lane cannot drop is in the way: asking for N GB of headroom` | Cache of files outside `./models` (downloads, image builds) was in the way. Prompts keep their speed, but fewer experts stay in memory and answers come slower. |
| `only N GB is free after the engine took its memory` | The start ended short anyway: long prompts are slow on this start. |

The second line needs no action: the lane works, only slower at writing. To get every
expert back, or after the third line, drop the cache of the large files that hold it and
let the next request start the lane again (`vllm-glm-5.3-flash-maya-s-ablated` for the
ablated lane). This touches only the files you name, not what other programs have cached:

```bash
fincore --bytes <files>                               # how much of each file is cached
dd if=<file> of=/dev/null iflag=nocache count=0       # drop that file's cached pages
docker stop vllm-glm-5.3-flash-maya-s
```

Typical holders are recent downloads and image build outputs. Do not use
`vm.drop_caches`: it empties the cache of everything else running on the host.

`bash tools/test-maya-lane.sh` times a 22K-token prompt through the gateway.

## Models stop too soon

Raise `IDLE_STOP_SECONDS`, or set it to `0` to turn idle stop off. To keep one model
loaded, see [advanced.md](advanced.md#keeping-a-model-loaded).

## "Model does not exist"

The `model` in the request must match `--served-model-name` in compose and the key in
`models.json`. After editing `models.json`, run `bash tools/reload-control-plane.sh`.

## Tool calls arrive as text

Run `bash tools/test-lane.sh <model-id>` and read the response bodies in
`tmp/test-lane/<model-id>/`.

- Raw `<tool_call>...</tool_call>` in `message.content` with empty `message.tool_calls`:
  the tool parser does not match the model's output format. Hermes-style models use
  `--tool-call-parser hermes`. `qwen3_coder` and `qwen3_xml` are for the Qwen families that
  emit those formats.
- The call is in `reasoning`: check `--reasoning-parser` for that checkpoint.

Run `bash tools/validate-stack.sh` and `test-lane.sh` again after a parser change.

## Streaming breaks a client, non-streaming works

Some clients are strict about the shape of streamed tool-call deltas.
`tools/streaming-proxy/` turns a non-streaming tool-call response into SSE. Run it and point
the client at `http://localhost:9000/v1`. See [tools/README.md](../tools/README.md#manual-probes).
