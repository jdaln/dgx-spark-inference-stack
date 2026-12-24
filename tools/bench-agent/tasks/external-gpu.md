# Recognise other GPU users

The waker only knows its own containers, but ComfyUI and other programs use the same GPU. Write three
new modules that recognise them; a later change uses them in the waker. Use Node built-ins only.

`shared/error-response.mjs` exports `makeOpenAIError({ message, type = "api_error", param = null,
code = null })`, which returns `{ error: { message, type, param, code } }`. A `type` other than
`invalid_request_error`, `authentication_error`, `permission_error`, `not_found_error`,
`rate_limit_error`, `api_error` and `service_unavailable_error` becomes `api_error`.

`shared/workloads-config.mjs` exports `normalizeWorkloadsConfig(raw, filePath)`. `raw` is
`{ "workloads": { "<id>": { ... } } }`; `filePath` is for error messages. A workload has `container`
(required), `kind` (default `external`), `healthUrl` and `busyUrl` (default `null`), `gpuPolicy`
(`external-exclusive`, the default, or `observe`), `idleAction` (default `observe`) and
`restartAfterExclusiveLlm` (default `false`). It returns `{ workloads, byContainer, entries }`:
`workloads[id]` has these fields filled in plus `id` and `name`, both the id; `byContainer` maps a
container to its id; `entries` lists the workloads. It throws an `Error` for a container used twice
(message contains "assigned to both"), another `gpuPolicy` ("invalid gpuPolicy") and a missing
`container`.

`waker/external-workloads.js` exports the functions below. A `container` is an item of Docker's
container list: `Names` (each with a leading slash), `Labels`, `State`.
- `parseNameSet(text)`: a `Set` of the comma-separated names, trimmed, without empty ones.
- `parseExternalGpuPolicy(value)`: `block` or `observe`; any other value is `observe`.
- `isManagedLlm(container, name, { managePrefix, ignore })`: true when the label `dgx.spark.managed` is
  `"true"`, or when the name starts with `managePrefix` and is not in the set `ignore`.
- `isExternalGpuWorkload(container, name, externalNames)`: true when the label
  `dgx.spark.gpu-workload` is `"true"`, or when the name is in the set `externalNames`.
- `isBlockingExternalWorkload(workload)`: true when its `policy` is `external-exclusive`.
- `discoverExternalWorkloads(containers, { workloadsConfig, externalNames })`: one object for each
  container that has the label `dgx.spark.gpu-workload: "true"`, is in the workloads config, or is in
  `externalNames`:
  - `container`: its name without the slash; `state`: its `State`;
  - `source`: `label`, `config` or `env`, the first of the three that applies, in that order;
  - `policy`: the label `dgx.spark.scheduler.policy`, else the config's `gpuPolicy`, else
    `external-exclusive`;
  - `name`, `kind`, `healthUrl` and `busyUrl`: the labels `dgx.spark.workload.name`,
    `dgx.spark.workload.kind`, `dgx.spark.health-url` and `dgx.spark.busy-url`, else the config's
    values, else the container's name, `external`, `null` and `null`.
