# Model ids for LoRA adapters

A lane can serve LoRA adapters beside its base model. Give each adapter a model id of its own.

In `models.json` an entry may set two fields, always together:
- `adapterOf`: the id of the entry whose container serves it, the base;
- `lora`: the name the engine knows the adapter by: letters, digits, `.`, `_` and `-`, starting with
  a letter or a digit.

`normalizeModelsConfig` in `shared/models-config.mjs`:
- An adapter entry has the same `container` as its base. This is the only case in which two entries
  may share a container. `byContainer[container]` names the base, whatever the order in the file. Two
  ordinary entries with one container stay today's error.
- Every normalized entry has `adapterOf` and `lora`, `null` when absent.
- These are errors; the message contains the quoted words:
  - only one of the two fields is set: "both adapterOf and lora"
  - the base is not in the file: "not in the file"
  - the container differs from the base's: "base's container"
  - the base is an adapter: "adapter itself"
  - two entries give the same `lora` for one base: "named by two"
  - `lora` breaks the naming rule: "invalid lora"

In `request-validator/index.js`, `processBody` sends a request on with `model` set to the target
lane's `lora` when it has one. Every other request keeps its `model`.
