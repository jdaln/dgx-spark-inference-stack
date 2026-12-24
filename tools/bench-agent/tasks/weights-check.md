# Find missing weights before a start

Lanes run offline, with a Hugging Face cache folder mounted at `/models`. A lane whose weights were
never downloaded can only fail. Write a new module, `waker/weights.js`, that finds the missing ones
from a container's command; a later change calls it from the waker. Use Node built-ins only.

`weightTargets(command)` takes the command as an array of strings and returns `{ ref, revision }`
objects:
- the model: the argument after `serve` unless that starts with `-`, otherwise the value of
  `--model`, otherwise the value of `--model-path`. `revision` is the value of `--revision`, or `""`;
- after it, the draft model, when `--speculative-config` holds JSON with a string `model`: that name,
  with the JSON's `revision` or `""`. JSON that does not parse is ignored;
- an empty array when no model is named.

`missingWeights(command, modelsDir)` returns the targets without a complete snapshot in `modelsDir`,
as strings: `ref@revision`, or `ref` when it has no revision.
- `org/name` is in `<modelsDir>/models--org--name/snapshots/<revision>/`. Without a revision, any
  complete snapshot of it will do.
- A ref that starts with `/models/` is a path inside `modelsDir`, checked as a snapshot itself. Any
  other absolute path is not checked and never missing.
- A snapshot is complete when it has `config.json` and at least one `.safetensors`, `.gguf` or `.bin`
  file. Files are often symbolic links into `blobs/`: a link whose target is gone does not count.
