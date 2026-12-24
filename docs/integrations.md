# Integrations

Client setup for Cline, OpenCode, pi and Goose. Every client uses the same endpoint:
`http://localhost:8009/v1`, with `VLLM_API_KEY` as the bearer token (default
`63TestTOKEN0REPLACEME`). From another machine, forward port 8009 over SSH first: see
[security.md](security.md#remote-access).

Model ids and context sizes: [models.md](models.md).

## Cline (VS Code)

1. API Provider: `OpenAI Compatible`.
2. Base URL: `http://localhost:8009/v1`.
3. API Key: your `VLLM_API_KEY`.
4. Model ID: a model id, for example `muse-glimmer-1.5-30b`.
5. Context Window: the model's `limit.context` in [`opencode.json`](../opencode.json).

- "Connection error": port 8009 is not reachable from the client; check the SSH tunnel.
- "Invalid API Response": Cline could not parse a tool call; try another model.

## OpenCode

[`opencode.json`](../opencode.json) in the repo root defines a `dgx` provider with the validated
models and their limits. The main model is `dgx/muse-glimmer-1.5-30b`, the
default; the small model is `dgx/lfm2.5-1.2b`.
Models without validation evidence are left out.

If your endpoint or key differ, edit `provider.dgx.options.baseURL` and
`provider.dgx.options.apiKey`. To switch models, set `model` and `small_model` to
`dgx/<model-id>`.

Two other models have an adapter trained inside OpenCode's agent loop:
`dgx/qwen3.8-27b-nvfp4-dflash2-opencode` and, as an `xhigh` preview,
`dgx/qwen4-35b-a3b-nvfp4-opencode`. See [Harness adapters](models.md#harness-adapters).

## pi

Copy the provider config into pi's registry:

```bash
mkdir -p ~/.pi/agent
cp integrations/pi/models.json ~/.pi/agent/models.json
```

If you already have a registry, merge the `dgx` block instead. The file lists the same
models and limits as `opencode.json`, with `input: ["text", "image"]` on multimodal models.
Replace the shipped `apiKey` with `"$VLLM_API_KEY"` to read it from the environment.

The default is `muse-glimmer-1.5-30b`. `qwen3.8-27b-nvfp4-dflash2-pi` is Qwen3.8 27B with the pi
harness adapter, and
`qwen3.8-27b-nvfp4-dflash2-think-pi` the one trained with thinking on; `-super` is one adapter
for pi, OpenCode and Hermes. `qwen4-35b-a3b-nvfp4-pi` is Qwen4 with its pi adapter. The file
also lists `qwen4-35b-a3b-nvfp4-omp`, the Oh My Pi adapter's `xhigh` preview. See
[Harness adapters](models.md#harness-adapters).

## Goose

Copy the provider file, set the key and start a session:

```bash
mkdir -p ~/.config/goose/custom_providers
cp integrations/goose/dgx.json ~/.config/goose/custom_providers/
export VLLM_API_KEY=63TestTOKEN0REPLACEME
goose session --provider dgx --model muse-glimmer-1.5-30b
```

To make it Goose's default, add this to `~/.config/goose/config.yaml`:

```yaml
active_provider: dgx
providers:
  dgx:
    enabled: true
    model: muse-glimmer-1.5-30b
    configured: true
```

The file lists the same models and limits as `opencode.json`, without the adapters trained for other
agents. Tested with Goose 1.64.0:

- Silence: by default Goose gives up after ten silent minutes and asks again. The file sets an hour,
  the gateway's own limit.
- Effort: Goose does not send its thinking setting for these models, so each runs at its default. To
  change one, add `"reasoning_effort": "xhigh"` to the model's `request_params`.
- Goose also asks the model for a session title. `GOOSE_DISABLE_SESSION_NAMING=true` saves that.
- It compacts a session at 225,000 tokens or 80% of the window, whichever comes first.
  `GOOSE_AUTO_COMPACT_TOKEN_LIMIT` changes the first.

## Hermes Agent

Point Hermes Agent at the gateway as an OpenAI-compatible endpoint: base URL
`http://<host>:8009/v1`, the stack's API key, and model `muse-glimmer-1.5-30b`, the default
(context 524288, output up to 32768), or one with a Hermes harness adapter:
`qwen3.8-27b-nvfp4-dflash2-hermes` (context 262144, output up to 32768),
`inkling-2-mini-hermes`, Inkling 2 Mini with its Hermes adapter, or
`qwen4-35b-a3b-nvfp4-hermes`, the Qwen4 adapter's `xhigh` preview. See
[Harness adapters](models.md#harness-adapters).

## Codex CLI

Point Codex at the gateway as a custom OpenAI-compatible provider: base URL
`http://<host>:8009/v1`, the stack's API key, and model `inkling-2-mini-codex`, Inkling 2 Mini
with the Codex harness adapter (context 262144, output up to 32768), or
`qwen4-35b-a3b-nvfp4-codex`, the Qwen4 adapter's `xhigh` preview. See
[Harness adapters](models.md#harness-adapters).

## DeepSeek Harness

Point DeepSeek Harness (`dsh`) at the gateway as an OpenAI-compatible endpoint: base URL
`http://<host>:8009/v1`, the stack's API key, and model `qwen4-35b-a3b-nvfp4-dsh`, Qwen4 with
the DeepSeek Harness adapter's `xhigh` preview (context 262144, output up to 32768). See
[Harness adapters](models.md#harness-adapters).

## Client notes

- Effort: the OpenCode and pi files list each model's own levels. In OpenCode pick one with
  `--variant` or the variant switch, in pi with `/thinking`. OpenCode offers none by itself for Qwen
  and GLM models, and neither offers a level above `high` unless its file names it. On
  `muse-glimmer-1.5-30b` leave it unset: the default, `high`, scored no lower than `xhigh` on the
  quality set.
- Silence: vLLM sends a Muse Glimmer tool call only once it is complete, so a long file write is
  silent for minutes; so are a fresh prompt of about 400k tokens and a slow first start. OpenCode
  hangs up after five silent minutes and asks again from the start;
  `opencode.json` sets `headerTimeout` and `chunkTimeout` to an hour, the gateway's own limit
  (`timeout: false` does not cover this; tested on OpenCode 1.19.6). pi has the same limit in its
  settings, not in the registry: set `"httpIdleTimeoutMs": 3600000` in `~/.pi/agent/settings.json`.
  For Codex, set `stream_idle_timeout_ms` on the provider.
- Size: in our OpenCode coding sessions no prompt passed 110k tokens and no answer reached the
  32768-token limit, so the shipped limits leave room.
- Pictures: all three files mark the models that take images; for the others the client leaves the
  picture out. Attach one (`--file` in OpenCode, `@file` in pi, its path in the prompt in Goose) or let
  the agent open it. None of the three sends video or sound; the API takes them on the models that do.
- Roster context limits are the measured client ceilings, at most the served context.
  Output is capped at 8192 tokens, less on small models. `ornith-1.5-122b-nvfp4` gets 32768:
  its thinking has no shorter effort level. The Qwen3.8 27B models (with their adapters, the
  abliterated ones and the twins), the Qwen4 models and `lfm3-1.7b` get 32768: on hard problems
  they think past 12k tokens (measured 2026-12-05). The GLM lanes get 40960: at `max` they
  think up to 32768 tokens.
- `reasoning: true` in a roster marks models where `reasoning_effort` controls thinking: the
  validator maps it onto the model's switch, or the engine reads it.
- The Qwen3.8 models default to `medium` effort. Send `reasoning_effort: "xhigh"` (or
  `"high"`) for complex tasks; `low` and `none` also work.
- The Qwen4 adapter previews (`-opencode`, `-hermes`, `-codex`, `-dsh`, `-omp`) think at `xhigh`,
  where they were trained, unless the client sends another effort.
- The GLM lanes default to `high`. `reasoning_effort` takes GLM's own `low`, `high` and
  `max`, sent as written: `max` is one step above `high` and can take tens of minutes on a
  coding task, so stream it.
