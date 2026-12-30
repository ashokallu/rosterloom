import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createOpenCode2012RouteRuntime } from "./host-opencode-runtime.mjs";

test("provider-free xAI ACP candidate echoes exact model and reaps every isolated resource", async () => {
  const featureRoot = path.resolve("linux-features/acp-task-ui");
  const source = readFileSync(path.join(featureRoot, "host-opencode-runtime.mjs"), "utf8");
  const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(body);
  const files = [...body.matchAll(/(["'])([^"']+)\1/g)].map((match) => match[2]);
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-opencode-xai-"));
  const stage = path.join(root, "stage");
  const home = path.join(root, "home");
  let runtime;
  try {
    for (const relative of files) {
      const original = relative.startsWith("acp/")
        ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
      const destination = path.join(stage, relative);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(original, destination);
    }
    const authFile = path.join(home, ".local/share/opencode/auth.json");
    mkdirSync(path.dirname(authFile), { recursive: true });
    writeFileSync(authFile, JSON.stringify({ xai: { type: "oauth", access: "fake-access",
      refresh: "fake-refresh", expires: Date.now() + 60 * 60_000 } }),
    { mode: 0o600, flag: "wx" });

    runtime = createOpenCode2012RouteRuntime({ featureDir: stage,
      modelId: "xai/grok-4.6", home });
    assert.equal(runtime.prerequisite.connectAuthority, "api.x.ai:443");
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    const options = await runtime.probeModelOptions();
    assert.equal(options.modelOptions.length, 1);
    assert.equal(options.modelOptions[0].id, "xai/grok-4.6");
    assert.equal(options.modelDiscovery.source, "acp-session-config");
    assert.equal(options.runtimeRevision, proof.runtimeRevision);
    assert.equal((await runtime.drainRetainedInstances()).confirmedEmpty, true);
  } finally {
    if (runtime) {
      const drained = await runtime.drainRetainedInstances();
      if (!drained.confirmedEmpty) {
        throw new Error("xAI provider-free test retains an unconfirmed ACP process");
      }
    }
    rmSync(root, { recursive: true, force: false });
  }
});
