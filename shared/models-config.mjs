// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
import { readFileSync } from "node:fs";

// auto-only: tool calls work under tool_choice auto, but the engine does not enforce "required".
const ALLOWED_TOOL_SUPPORT = new Set(["full", "auto-only", "force-required", "none"]);
const ALLOWED_LIFECYCLE = new Set(["normal", "utility", "exclusive"]);
// Serving engine. It decides whether the validator can leave an omitted max_tokens to the
// engine (see BACKEND_OWNS_TOKEN_BUDGET in request-validator).
const ALLOWED_BACKENDS = new Set(["vllm", "sglang", "llamacpp", "maya", "ds4"]);

const ALLOWED_VALIDATOR_PROFILES = new Set([
  "default",
  "small-no-tools",
  "coder-force-tools",
  "vl",
  "llama-tools"
]);

// How the validator rewrites thinking controls. thinkingDefault "off" forces thinking off
// unless the client sets it; "always" marks a model that always thinks (Inkling), which the
// validator leaves as "template" and test-lane checks accordingly. reasoningEffort "binary" maps reasoning_effort onto
// enable_thinking; "graded" maps it onto the levels Qwen3.8 templates accept, "graded-qwen4" onto
// Qwen4's (xhigh, high, low, off), "graded-mistral5" onto Mistral 5's (max, high, low; never off),
// "graded-glimmer" onto Muse Glimmer 1.5's (xhigh, high, medium, low; never off).
const ALLOWED_THINKING_DEFAULTS = new Set(["template", "off", "always"]);
const ALLOWED_REASONING_EFFORT = new Set(["passthrough", "binary", "graded", "graded-qwen4", "graded-mistral5",
  "graded-glimmer"]);
const ALLOWED_REASONING_EFFORT_DEFAULTS = new Set(["none", "low", "medium", "high", "xhigh"]);

// How long a lane may send nothing before its request ends with a 504: the whole wait for a
// response that does not stream, a gap inside one that does. The validator enforces it per
// lane; the gateway's own proxy_read_timeout must stay above the largest.
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 1200;
export const MAX_REQUEST_TIMEOUT_SECONDS = 3600;
const MIN_REQUEST_TIMEOUT_SECONDS = 60;

function formatPath(filePath) {
  return filePath || "<inline-models-config>";
}

function fail(filePath, message) {
  throw new Error(`[models-config] ${formatPath(filePath)}: ${message}`);
}

function assertEnum(filePath, modelId, field, value, allowed) {
  if (!allowed.has(value)) {
    fail(
      filePath,
      `model '${modelId}' has invalid ${field} '${value}' (allowed: ${[...allowed].join(", ")})`
    );
  }
}

function assertPositiveInteger(filePath, modelId, field, value) {
  if (!Number.isInteger(value) || value < 1) {
    fail(filePath, `model '${modelId}' has invalid ${field} '${value}' (must be a positive integer)`);
  }
}

export function normalizeModelsConfig(raw, filePath) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(filePath, "top-level value must be a JSON object keyed by model id");
  }

  const byModel = {};
  const byContainer = {};
  const entries = [];
  let utilityModel = null;

  for (const [modelId, value] of Object.entries(raw)) {
    if (!modelId.trim()) {
      fail(filePath, "model ids must not be empty");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      fail(filePath, `model '${modelId}' must be an object`);
    }

    const container = typeof value.container === "string" ? value.container.trim() : "";
    if (!container) {
      fail(filePath, `model '${modelId}' is missing required field 'container'`);
    }
    // A LoRA adapter served by another model's lane: its own model id, the base lane's
    // container, and the name the lane gives the adapter (--lora-modules NAME=path).
    const adapterOf = value.adapterOf ?? null;
    const lora = value.lora ?? null;
    if ((adapterOf === null) !== (lora === null)) {
      fail(filePath, `model '${modelId}' must set both adapterOf and lora, or neither`);
    }
    if (lora !== null && (typeof lora !== "string" || !/^[A-Za-z0-9_.-]+$/.test(lora))) {
      fail(filePath, `model '${modelId}' has invalid lora '${lora}' (letters, digits, '.', '_' or '-')`);
    }
    if (adapterOf === null && byContainer[container]) {
      fail(filePath, `container '${container}' is assigned to both '${byContainer[container]}' and '${modelId}'`);
    }

    const port = value.port ?? 8000;
    const maxModelLen = value.maxModelLen;
    const toolSupport = value.toolSupport ?? "full";
    const validatorProfile = value.validatorProfile ?? "default";
    const thinkingDefault = value.thinkingDefault ?? "template";
    const reasoningEffort = value.reasoningEffort ?? "passthrough";
    const reasoningEffortDefault = value.reasoningEffortDefault ?? null;
    const backend = value.backend ?? "vllm";
    const lifecycle = value.lifecycle ?? "normal";
    const multimodal = value.multimodal ?? false;
    const normalizeTextContent = value.normalizeTextContent ?? false;
    const speculativeDecoding = value.speculativeDecoding ?? false;
    const reasoningNeedsSpecialTokens = value.reasoningNeedsSpecialTokens ?? false;
    const jsonSchemaInTemplate = value.jsonSchemaInTemplate ?? false;
    const experimental = value.experimental ?? false;
    const sourceRecipe = value.sourceRecipe ?? null;
    const notes = value.notes ?? null;
    const requestTimeoutSeconds = value.requestTimeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;
    // The lane's --gpu-memory-utilization. A lane that has one may run beside other such lanes
    // while their shares fit the waker's CO_RUN_BUDGET; every other lane runs alone.
    const coRunShare = value.coRunShare ?? null;

    if (coRunShare !== null) {
      if (typeof coRunShare !== "number" || !(coRunShare > 0 && coRunShare < 1)) {
        fail(filePath, `model '${modelId}' has invalid coRunShare '${coRunShare}' (a number above 0 and below 1)`);
      }
      if (lifecycle !== "normal") {
        fail(filePath, `model '${modelId}' sets coRunShare but its lifecycle is '${lifecycle}', not 'normal'`);
      }
    }

    assertPositiveInteger(filePath, modelId, "port", port);
    assertPositiveInteger(filePath, modelId, "maxModelLen", maxModelLen);
    if (!Number.isInteger(requestTimeoutSeconds) || requestTimeoutSeconds < MIN_REQUEST_TIMEOUT_SECONDS ||
        requestTimeoutSeconds > MAX_REQUEST_TIMEOUT_SECONDS) {
      fail(filePath, `model '${modelId}' has invalid requestTimeoutSeconds '${requestTimeoutSeconds}' ` +
        `(an integer from ${MIN_REQUEST_TIMEOUT_SECONDS} to ${MAX_REQUEST_TIMEOUT_SECONDS})`);
    }
    assertEnum(filePath, modelId, "toolSupport", toolSupport, ALLOWED_TOOL_SUPPORT);
    assertEnum(filePath, modelId, "validatorProfile", validatorProfile, ALLOWED_VALIDATOR_PROFILES);
    assertEnum(filePath, modelId, "thinkingDefault", thinkingDefault, ALLOWED_THINKING_DEFAULTS);
    assertEnum(filePath, modelId, "reasoningEffort", reasoningEffort, ALLOWED_REASONING_EFFORT);
    if (reasoningEffortDefault !== null) {
      assertEnum(filePath, modelId, "reasoningEffortDefault", reasoningEffortDefault, ALLOWED_REASONING_EFFORT_DEFAULTS);
      if (!reasoningEffort.startsWith("graded")) {
        fail(filePath, `model '${modelId}' sets reasoningEffortDefault but reasoningEffort is '${reasoningEffort}', not graded`);
      }
    }
    assertEnum(filePath, modelId, "backend", backend, ALLOWED_BACKENDS);
    assertEnum(filePath, modelId, "lifecycle", lifecycle, ALLOWED_LIFECYCLE);

    if (typeof multimodal !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid multimodal '${multimodal}' (must be true or false)`);
    }
    if (typeof speculativeDecoding !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid speculativeDecoding '${speculativeDecoding}' (must be true or false)`);
    }
    if (typeof reasoningNeedsSpecialTokens !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid reasoningNeedsSpecialTokens '${reasoningNeedsSpecialTokens}' (must be true or false)`);
    }
    if (typeof jsonSchemaInTemplate !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid jsonSchemaInTemplate '${jsonSchemaInTemplate}' (must be true or false)`);
    }
    if (typeof normalizeTextContent !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid normalizeTextContent '${normalizeTextContent}' (must be true or false)`);
    }
    if (typeof experimental !== "boolean") {
      fail(filePath, `model '${modelId}' has invalid experimental '${experimental}' (must be true or false)`);
    }
    if (sourceRecipe !== null && typeof sourceRecipe !== "string") {
      fail(filePath, `model '${modelId}' has invalid sourceRecipe '${sourceRecipe}' (must be a string)`);
    }
    if (notes !== null && typeof notes !== "string") {
      fail(filePath, `model '${modelId}' has invalid notes '${notes}' (must be a string)`);
    }

    if (lifecycle === "utility") {
      if (utilityModel) {
        fail(filePath, `utility lifecycle assigned to both '${utilityModel}' and '${modelId}'`);
      }
      utilityModel = modelId;
    }

    const upstream = `http://${container}:${port}`;
    // A host whose last dot-separated label is a number parses as an IPv4 address, so a
    // container named like "vllm-model-v1.1" is not a valid URL host and never reports healthy.
    try {
      new URL(upstream);
    } catch {
      fail(filePath, `model '${modelId}' has container '${container}', which is not a valid URL host (a name must not end in "." and a number)`);
    }
    const health = `${upstream}/health`;
    const entry = {
      model: modelId,
      container,
      port,
      maxModelLen,
      toolSupport,
      validatorProfile,
      thinkingDefault,
      reasoningEffort,
      reasoningEffortDefault,
      backend,
      lifecycle,
      multimodal,
      normalizeTextContent,
      speculativeDecoding,
      reasoningNeedsSpecialTokens,
      jsonSchemaInTemplate,
      experimental,
      sourceRecipe,
      notes,
      requestTimeoutSeconds,
      coRunShare,
      adapterOf,
      lora,
      upstream,
      health
    };

    entries.push(entry);
    byModel[modelId] = entry;
    if (adapterOf === null) byContainer[container] = modelId;
  }

  for (const entry of entries.filter((e) => e.adapterOf !== null)) {
    const base = byModel[entry.adapterOf];
    if (!base) {
      fail(filePath, `model '${entry.model}' is an adapter of '${entry.adapterOf}', which is not in the file`);
    }
    if (base.adapterOf !== null) {
      fail(filePath, `model '${entry.model}' is an adapter of '${entry.adapterOf}', which is an adapter itself`);
    }
    if (base.container !== entry.container) {
      fail(filePath, `model '${entry.model}' must use its base's container '${base.container}', not '${entry.container}'`);
    }
  }
  const loraNames = new Set();
  for (const entry of entries.filter((e) => e.adapterOf !== null)) {
    const key = `${entry.container}/${entry.lora}`;
    if (loraNames.has(key)) {
      fail(filePath, `adapter '${entry.lora}' of '${entry.adapterOf}' is named by two model ids`);
    }
    loraNames.add(key);
  }

  return {
    entries,
    byModel,
    byContainer,
    modelMap: Object.fromEntries(entries.map((entry) => [entry.model, entry.container])),
    utilityModel,
    utilityContainer: utilityModel ? byModel[utilityModel].container : null,
    exclusiveModels: entries.filter((entry) => entry.lifecycle === "exclusive").map((entry) => entry.model),
    exclusiveContainers: entries.filter((entry) => entry.lifecycle === "exclusive").map((entry) => entry.container)
  };
}

export function resolveHealthUrl(modelsConfig, modelKey, containerName, fallbackTemplate = "http://{name}:8000/health") {
  const byModelEntry = modelsConfig.byModel[modelKey] || null;
  const byContainerModelId = modelsConfig.byContainer[containerName] || null;
  const byContainerEntry = byContainerModelId ? modelsConfig.byModel[byContainerModelId] : null;
  const entry = byModelEntry || byContainerEntry;

  if (entry?.health) {
    return entry.health;
  }

  return fallbackTemplate.replace("{name}", containerName);
}

export function loadModelsConfig(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    fail(filePath, `unable to read file (${error.message})`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    fail(filePath, `invalid JSON (${error.message})`);
  }

  return normalizeModelsConfig(raw, filePath);
}
