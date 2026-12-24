# Reasoning effort for Qwen4

Add a `reasoningEffort` mode for `models.json` entries, `graded-qwen4`. Qwen4's chat template takes
the efforts `low`, `high` and `xhigh`, refuses any other word, and turns thinking off through
`chat_template_kwargs.enable_thinking: false`.

In `request-validator/index.js`, for a lane with this mode:
- `minimal` and `low` become `low`; `medium`, `high` and `auto` become `high`; `xhigh` and `max`
  become `xhigh`, in any letter case. The result goes out as `reasoning_effort`; no thinking flag is
  added.
- `none` and `off` turn thinking off: `chat_template_kwargs.enable_thinking: false`, and no
  `reasoning_effort`.
- A request without an effort is left as it is: the model uses its own default.
- An explicit `chat_template_kwargs.enable_thinking` in the request wins over its effort: with
  `false`, the effort is dropped.

`shared/models-config.mjs` accepts the mode, and `reasoningEffortDefault` may go with it as it does
with `graded`. With any mode that is not a graded one, `reasoningEffortDefault` stays an error whose
message contains "not graded".
