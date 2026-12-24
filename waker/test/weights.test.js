// Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { missingWeights, weightTargets } from "../weights.js";

const tmpRoot = path.resolve(process.cwd(), "..", "tmp");

async function snapshot(modelsDir, repoDir, rev, withWeights) {
  const dir = path.join(modelsDir, repoDir, "snapshots", rev);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(modelsDir, repoDir, "blobs"), { recursive: true });
  await fs.writeFile(path.join(dir, "config.json"), "{}");
  if (withWeights) {
    await fs.writeFile(path.join(modelsDir, repoDir, "blobs", `w-${rev}`), "");
    await fs.symlink(`../../blobs/w-${rev}`, path.join(dir, "model.safetensors"));
  }
}

test("weight targets come from serve, --model or --model-path, plus a named draft", () => {
  assert.deepEqual(weightTargets(["vllm", "serve", "org/m", "--revision", "aaa"]), [{ ref: "org/m", revision: "aaa" }]);
  assert.deepEqual(weightTargets(["python3", "-m", "x", "--model-path", "org/m"]), [{ ref: "org/m", revision: "" }]);
  assert.deepEqual(
    weightTargets(["vllm", "serve", "org/m", "--speculative-config", '{"method":"dflash","model":"org/d","revision":"ddd"}']),
    [{ ref: "org/m", revision: "" }, { ref: "org/d", revision: "ddd" }]
  );
  assert.deepEqual(weightTargets(["vllm", "serve", "org/m", "--speculative-config", '{"method":"mtp"}']), [{ ref: "org/m", revision: "" }]);
  assert.deepEqual(weightTargets(["bash", "-c", "vllm serve org/m"]), []);
});

test("missing weights are reported per target", async () => {
  await fs.mkdir(tmpRoot, { recursive: true });
  const modelsDir = await fs.mkdtemp(path.join(tmpRoot, "waker-weights-test-"));
  try {
    await snapshot(modelsDir, "models--org--m", "aaa", true);
    await snapshot(modelsDir, "models--org--m", "bbb", false);
    await snapshot(modelsDir, "models--org--d", "ddd", true);

    assert.deepEqual(missingWeights(["vllm", "serve", "org/m", "--revision", "aaa"], modelsDir), []);
    assert.deepEqual(missingWeights(["vllm", "serve", "org/m"], modelsDir), []);
    assert.deepEqual(missingWeights(["vllm", "serve", "org/m", "--revision", "bbb"], modelsDir), ["org/m@bbb"]);
    assert.deepEqual(missingWeights(["vllm", "serve", "org/absent"], modelsDir), ["org/absent"]);
    assert.deepEqual(missingWeights(["vllm", "serve", "/models/models--org--m/snapshots/aaa"], modelsDir), []);
    assert.deepEqual(
      missingWeights(["vllm", "serve", "/models/models--org--m/snapshots/bbb"], modelsDir),
      ["/models/models--org--m/snapshots/bbb"]
    );
    assert.deepEqual(
      missingWeights(["vllm", "serve", "org/m", "--revision", "aaa", "--speculative-config", '{"model":"org/d","revision":"eee"}'], modelsDir),
      ["org/d@eee"]
    );
    // A weight symlink whose blob is gone does not count.
    await fs.rm(path.join(modelsDir, "models--org--m", "blobs", "w-aaa"));
    assert.deepEqual(missingWeights(["vllm", "serve", "org/m", "--revision", "aaa"], modelsDir), ["org/m@aaa"]);
    // A sharded snapshot needs every shard its index names.
    await snapshot(modelsDir, "models--org--s", "sss", true);
    const sharded = path.join(modelsDir, "models--org--s", "snapshots", "sss");
    await fs.writeFile(
      path.join(sharded, "model.safetensors.index.json"),
      JSON.stringify({ weight_map: { a: "model.safetensors", b: "model-00002-of-00002.safetensors" } })
    );
    assert.deepEqual(missingWeights(["vllm", "serve", "org/s", "--revision", "sss"], modelsDir), ["org/s@sss"]);
    await fs.writeFile(path.join(sharded, "model-00002-of-00002.safetensors"), "");
    assert.deepEqual(missingWeights(["vllm", "serve", "org/s", "--revision", "sss"], modelsDir), []);
    // A release with SHA256SUMS needs every weight file it lists.
    await snapshot(modelsDir, "models--org--r", "rrr", false);
    const release = path.join(modelsDir, "models--org--r", "snapshots", "rrr");
    await fs.writeFile(path.join(release, "SHA256SUMS"), `${"a".repeat(64)}  body.gguf\n${"b".repeat(64)}  layer-01.gguf\n${"c".repeat(64)}  config.json\n`);
    await fs.writeFile(path.join(release, "body.gguf"), "");
    const ds4 = ["ds4-lane", "--model-path", "/models/models--org--r/snapshots/rrr"];
    assert.deepEqual(missingWeights(ds4, modelsDir), ["/models/models--org--r/snapshots/rrr"]);
    await fs.writeFile(path.join(release, "layer-01.gguf"), "");
    assert.deepEqual(missingWeights(ds4, modelsDir), []);

    // A GGUF repository: no config.json, one folder of split files per variant, served by path.
    const tierPath = "/models/models--org--g/snapshots/ggg/Tier-S";
    const tier = path.join(modelsDir, tierPath.slice("/models/".length));
    const blobs = path.join(modelsDir, "models--org--g", "blobs");
    await fs.mkdir(tier, { recursive: true });
    await fs.mkdir(blobs, { recursive: true });
    const addPart = async (n) => {
      await fs.writeFile(path.join(blobs, `part-${n}`), "");
      await fs.symlink(`../../../blobs/part-${n}`, path.join(tier, `m-0000${n}-of-00003.gguf`));
    };
    const gguf = ["engine", "--model-path", tierPath];
    await addPart(1);
    await addPart(2);
    assert.deepEqual(missingWeights(gguf, modelsDir), [tierPath]);
    await addPart(3);
    assert.deepEqual(missingWeights(gguf, modelsDir), []);
    await fs.symlink("../../../blobs/absent", path.join(tier, "other.gguf"));
    assert.deepEqual(missingWeights(gguf, modelsDir), [tierPath]);
    await fs.rm(path.join(tier, "other.gguf"));
    // Any other /models path the command names must exist: here a pack built beside the weights.
    const withPack = [...gguf, "--pack", `${tierPath}/pack`];
    assert.deepEqual(missingWeights(withPack, modelsDir), [`${tierPath}/pack`]);
    await fs.mkdir(path.join(tier, "pack"));
    assert.deepEqual(missingWeights(withPack, modelsDir), []);
  } finally {
    await fs.rm(modelsDir, { recursive: true, force: true });
  }
});

test("a checkpoint in Mistral's own format needs params.json, tekken.json and every consolidated shard", async () => {
  await fs.mkdir(tmpRoot, { recursive: true });
  const modelsDir = await fs.mkdtemp(path.join(tmpRoot, "waker-weights-mistral-test-"));
  try {
    const ref = "/models/models--org--mistral/snapshots/mmm";
    const dir = path.join(modelsDir, "models--org--mistral", "snapshots", "mmm");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "consolidated.safetensors.index.json"), JSON.stringify({
      weight_map: { a: "consolidated-00001-of-00002.safetensors", b: "consolidated-00002-of-00002.safetensors" }
    }));
    await fs.writeFile(path.join(dir, "params.json"), "{}");
    await fs.writeFile(path.join(dir, "consolidated-00001-of-00002.safetensors"), "");
    const command = ["vllm", "serve", ref, "--load-format", "mistral"];
    assert.deepEqual(missingWeights(command, modelsDir), [ref]);
    await fs.writeFile(path.join(dir, "tekken.json"), "{}");
    assert.deepEqual(missingWeights(command, modelsDir), [ref]);
    await fs.writeFile(path.join(dir, "consolidated-00002-of-00002.safetensors"), "");
    assert.deepEqual(missingWeights(command, modelsDir), []);
  } finally {
    await fs.rm(modelsDir, { recursive: true, force: true });
  }
});

test("LoRA adapters named in --lora-modules are weight targets, complete with their weights", async () => {
  const pi = "/models/models--org--pi/snapshots/ppp";
  assert.deepEqual(
    weightTargets(["vllm", "serve", "org/m", "--enable-lora", "--lora-modules", `pi=${pi}`, "--max-loras", "4"]),
    [{ ref: "org/m", revision: "" }, { ref: pi, revision: "" }]
  );
  await fs.mkdir(tmpRoot, { recursive: true });
  const modelsDir = await fs.mkdtemp(path.join(tmpRoot, "waker-weights-lora-test-"));
  try {
    await snapshot(modelsDir, "models--org--m", "aaa", true);
    const adapter = path.join(modelsDir, "models--org--pi", "snapshots", "ppp");
    await fs.mkdir(adapter, { recursive: true });
    await fs.writeFile(path.join(adapter, "adapter_config.json"), "{}");
    const command = ["vllm", "serve", "org/m", "--revision", "aaa", "--lora-modules", `pi=${pi}`];
    assert.deepEqual(missingWeights(command, modelsDir), [pi]);
    await fs.writeFile(path.join(adapter, "adapter_model.safetensors"), "");
    assert.deepEqual(missingWeights(command, modelsDir), []);
  } finally {
    await fs.rm(modelsDir, { recursive: true, force: true });
  }
});
