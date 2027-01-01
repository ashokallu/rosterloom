// Model discovery proves the runtime once per operation. These tests count real
// AGY sandbox runs and Codex verifier calls, and check that sharing a proof
// never hides a failed check or a replaced runtime.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";

// Record the commands the runtime really runs. The modules bind execFile when
// they load, so they are imported after this.
const commands = [];
const execFile = childProcess.execFile;
const recordedExecFile = (...args) => execFile(...args);
recordedExecFile[promisify.custom] = (file, args, options) => {
  commands.push([file, ...args].join(" "));
  return execFile[promisify.custom](file, args, options);
};
childProcess.execFile = recordedExecFile;
syncBuiltinESMExports();
const agyRuntimeModule = await import("./host-agy-runtime.mjs");
const { createAgyReadOnlyAdapter, probeAgyHostModelOptions, probeAgySessionOptions } =
  await import("./host-agy-adapter.mjs");
const { createCodexReadOnlyAdapter, probeCodexModelOptions } = await import("./host-codex-adapter.mjs");
childProcess.execFile = execFile;
syncBuiltinESMExports();

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");

const AGY_CLI = ({ acp = true } = {}) => [
  "#!/bin/sh",
  'case "$1" in',
  acp ? '  acp) printf "Usage: agy acp [flags]\\n --stdio\\n" ;;' : "  acp) exit 8 ;;",
  '  --version) printf "1.5.8\\n" ;;',
  "  models)",
  '    if test -e "$HOME/replace-while-listing"; then echo "# replaced" >> "$0"; fi',
  '    printf "gemini-4-argon-high  Gemini 4 Argon (High)\\n" ;;',
  "  *) exit 11 ;;",
  "esac",
  "",
].join("\n");

async function agyFixture(t, { acp = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-proofs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, ".local/bin");
  const cli = path.join(bin, "agy");
  await mkdir(bin, { recursive: true });
  await writeFile(cli, AGY_CLI({ acp }), { mode: 0o755 });
  for (const scope of ["sandbox", "trusted-host"]) {
    await agyRuntimeModule.ensureAgyCredentialHome(home, scope);
    const profile = path.join(agyRuntimeModule.agyCredentialHome(home, scope), "gemini/antigravity-acp");
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await writeFile(path.join(profile, "antigravity-oauth-token"), "synthetic fixture", { mode: 0o600 });
  }
  const runtime = agyRuntimeModule.createAgy111CandidateRuntime({ featureDir, coreDir, home,
    env: { PATH: "/usr/bin:/bin" } });
  t.after(() => runtime.shutdown());
  commands.length = 0;
  return { cli, home, runtime,
    sandboxProofs: () => commands.filter(command => command.includes("printf isolated")).length,
    listings: () => commands.filter(command => command === `${cli} models`).length };
}

// The same catalog route host-runtime.mjs gives the adapter.
async function agyAdapter({ runtime, home }, { beforeListing = async () => {} } = {}) {
  return createAgyReadOnlyAdapter({ featureDir, coreDir, ownerHome: home,
    verifyRuntime: runtime.verifyRuntime, createLeasedTransport: runtime.createLeasedTransport,
    discoverCatalog: async () => {
      const proof = await runtime.verifyRuntime({ fresh: true });
      await beforeListing();
      if (proof.cliPath) return probeAgyHostModelOptions(runtime.listHostModels);
      if (!proof.eligible) throw new Error(proof.reason);
      return probeAgySessionOptions({ featureDir, coreDir,
        verifyRuntime: runtime.verifyRuntime, createLeasedTransport: runtime.createLeasedTransport });
    },
    shutdownRuntime: runtime.shutdown, resolveReadOnlyTarget: runtime.resolveReadOnlyTarget,
    runtimeRole: { roleId: agyRuntimeModule.AGY_ROLE_ID, runtimeRevision: "0".repeat(64) } });
}

test("AGY discovery runs one sandbox proof, and the check after it runs its own", async t => {
  const fixture = await agyFixture(t);
  const adapter = await agyAdapter(fixture);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(fixture.sandboxProofs(), 1);
  assert.equal(fixture.listings(), 1);

  assert.equal((await adapter.readinessCheck({ fresh: true })).eligible, true);
  assert.equal(fixture.sandboxProofs(), 2, "post-discovery validation is never shared");
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(fixture.sandboxProofs(), 3, "each discovery proves the runtime again");
});

test("AGY discovery refuses a CLI replaced before or during the listing", async t => {
  for (const when of ["before", "during"]) {
    const fixture = await agyFixture(t);
    const adapter = await agyAdapter(fixture, {
      beforeListing: async () => { if (when === "before") await appendFile(fixture.cli, "# replaced\n"); } });
    if (when === "during") await writeFile(path.join(fixture.home, "replace-while-listing"), "");
    await assert.rejects(adapter.discoverModelOptions(), /installation changed/u);
    assert.equal(fixture.listings(), when === "before" ? 0 : 1);
    assert.equal((await adapter.readinessCheck({ fresh: true })).eligible, false);
  }
});

test("a CLI replaced after AGY discovery fails post-discovery validation", async t => {
  const fixture = await agyFixture(t);
  const adapter = await agyAdapter(fixture);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  await appendFile(fixture.cli, "# replaced\n");
  const readiness = await adapter.readinessCheck({ fresh: true });
  assert.equal(readiness.eligible, false);
  assert.equal(readiness.status, "model-discovery-required");
});

test("an AGY discovery operation never shares a failed proof or outlives its work", async t => {
  const fixture = await agyFixture(t, { acp: false });
  const { runtime } = fixture;
  const adapter = await agyAdapter(fixture);
  assert.equal((await adapter.discoverModelOptions()).refreshed, false);
  assert.equal(fixture.listings(), 0);

  let late;
  await agyRuntimeModule.runAgyDiscoveryOperation(async () => {
    assert.equal((await runtime.verifyRuntime({ fresh: true })).eligible, false);
    await writeFile(fixture.cli, AGY_CLI());
    assert.equal((await runtime.verifyRuntime({ fresh: true })).eligible, true, "a failure is checked again");

    const proved = fixture.sandboxProofs();
    await runtime.verifyRuntime({ fresh: true });
    assert.equal(fixture.sandboxProofs(), proved);
    assert.equal((await runtime.trustedHostRuntimeDescriptor({ fresh: true })).ok, true);
    assert.equal(fixture.sandboxProofs(), proved + 1, "launch identity is never shared");
    late = new Promise(resolve => setTimeout(resolve, 50)).then(() => runtime.verifyRuntime({ fresh: true }));
  });
  const settled = fixture.sandboxProofs();
  await late;
  assert.equal(fixture.sandboxProofs(), settled + 1, "work left running after discovery proves again");
});

test("an AGY discovery operation does not relax a concurrent fresh check", async t => {
  const fixture = await agyFixture(t);
  const { runtime } = fixture;
  let proved, resume;
  const firstProof = new Promise(resolve => { proved = resolve; });
  const held = new Promise(resolve => { resume = resolve; });
  const discovery = agyRuntimeModule.runAgyDiscoveryOperation(async () => {
    const before = await runtime.verifyRuntime({ fresh: true });
    proved();
    await held;
    return [before, await runtime.verifyRuntime({ fresh: true })];
  });
  await firstProof;
  await appendFile(fixture.cli, "# replaced\n");
  const outside = await runtime.verifyRuntime({ fresh: true });
  assert.equal(fixture.sandboxProofs(), 2);
  resume();
  const [before, after] = await discovery;
  assert.notEqual(outside.runtimeRevision, before.runtimeRevision);
  assert.equal(after.runtimeRevision, outside.runtimeRevision, "discovery sees the newer proof, not its own older one");
});

async function codexFixture() {
  const state = { revision: "a".repeat(64), verified: true, proofs: [], launches: 0, onLaunch: null };
  const verifyRuntime = async options => {
    state.proofs.push(options?.fresh === true);
    return state.verified ? { prerequisitesVerified: true, runtimeRevision: state.revision }
      : { prerequisitesVerified: false, reason: "fixture runtime unavailable" };
  };
  const createConfinedTransport = async () => {
    state.launches++;
    await state.onLaunch?.();
    const select = (id, category, value) => ({ id, name: id, type: "select", ...(category ? { category } : {}),
      currentValue: value, options: [{ value, name: value }] });
    const configOptions = [select("mode", null, "read-only"), select("model", "model", "gpt-6-luna"),
      select("effort", "thought_level", "low")];
    const pair = createInMemoryTransportPair();
    new ScriptedAgent(pair.agent, { handlers: {
      "session/new"(frame, agent) { agent.sendResult(frame.id, { sessionId: "proof-count", configOptions }); },
      "session/set_config_option"(frame, agent) { agent.sendResult(frame.id, { configOptions }); },
      "session/close"(frame, agent) { agent.sendResult(frame.id, {}); },
    } });
    pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: true });
    return { confined: true, transport: pair.client };
  };
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir, verifyRuntime, createConfinedTransport,
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: state.revision },
    resolveReadOnlyTarget: async () => "/workspace", shutdownRuntime: async () => ({ confirmedEmpty: true }) });
  return { adapter, state, verifyRuntime, createConfinedTransport };
}

test("Codex discovery runs one fresh proof, and the check after it runs its own", async () => {
  const { adapter, state } = await codexFixture();
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.deepEqual(state.proofs, [true]);
    assert.equal(state.launches, 1);
    assert.equal((await adapter.readinessCheck({ fresh: true })).eligible, true);
    assert.deepEqual(state.proofs, [true, true]);
  } finally { await adapter.shutdown(); }
});

test("Codex discovery refuses a failed proof and a runtime replaced during or after discovery", async () => {
  const { adapter, state } = await codexFixture();
  try {
    state.verified = false;
    assert.equal((await adapter.discoverModelOptions()).refreshed, false);
    assert.equal(state.launches, 0, "an unverified runtime is never launched");

    state.verified = true;
    state.onLaunch = async () => {
      state.onLaunch = null;
      state.revision = "b".repeat(64);
      await adapter.readinessCheck({ fresh: true });
    };
    assert.match((await adapter.discoverModelOptions()).reason, /different runtime revision/u);
    assert.equal((await adapter.readinessCheck({ fresh: true })).eligible, false);

    // Nothing observes this replacement until the mandatory check after discovery.
    state.onLaunch = async () => { state.onLaunch = null; state.revision = "c".repeat(64); };
    await adapter.discoverModelOptions();
    assert.equal((await adapter.readinessCheck({ fresh: true })).eligible, false);
  } finally { await adapter.shutdown(); }
});

test("the exported Codex probe verifies for itself and ignores a supplied proof", async () => {
  const { adapter, state, verifyRuntime, createConfinedTransport } = await codexFixture();
  try {
    state.verified = false;
    const forged = { prerequisitesVerified: true, runtimeRevision: "f".repeat(64) };
    await assert.rejects(probeCodexModelOptions({ featureDir, coreDir, verifyRuntime, createConfinedTransport,
      proof: forged, runtimeProof: forged }), /fixture runtime unavailable/u);
    assert.deepEqual(state.proofs, [true]);
    assert.equal(state.launches, 0);
  } finally { await adapter.shutdown(); }
});
