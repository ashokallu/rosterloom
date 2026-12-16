"use strict";

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createCodexReadOnlyAdapter, probeCodexModelOptions } from "./host-codex-adapter.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);

function fastOptions(advertised) {
  return [{ value: "off", name: "Off" }, { value: advertised === "fast" ? "fast" : "on", name: "Fast" }];
}

function configFor(mode, model, effort, fastAdvertised) {
  const base = [
    { id: "mode", name: "Mode", type: "select", currentValue: mode, options: [{ value: mode, name: "Read only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: model, name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort, options: [{ value: effort, name: "Low" }] },
  ];
  if (fastAdvertised) {
    base.push({
      id: "fast-mode", name: "Fast mode", category: "speed", type: "select", currentValue: "off",
      options: fastOptions(fastAdvertised),
    });
  }
  return base;
}

function makePair(fastAdvertised, fastCurrent = "off") {
  const pair = createInMemoryTransportPair();
  pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, networkClosed: true, networkAccepted: 0, networkDenied: 0, networkTotal: 0, networkAuthorities: [], networkDeniedAuthorities: [] });
  const wire = {
    send: (f) => pair.agent.send(f),
    close: (r) => pair.agent.close(r),
    onMessage: (h) => pair.agent.onMessage((f) => h(f)),
  };
  let fastState = fastCurrent;
  new ScriptedAgent(wire, {
    handlers: {
      initialize(frame, helpers) { helpers.sendResult(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }); },
      "session/new"(frame, helpers) { helpers.sendResult(frame.id, { sessionId: "fast-fixture", configOptions: configFor("read-only", "gpt-6-luna", "low", fastAdvertised) }); },
      "session/resume"(frame, helpers) { helpers.sendResult(frame.id, { configOptions: configFor("read-only", "gpt-6-luna", "low", fastAdvertised) }); },
      "session/set_config_option"(frame, helpers) {
        const { configId, value } = frame.params;
        let cfg;
        if (configId === "model") {
          cfg = [
            { id: "mode", name: "Mode", type: "select", currentValue: "read-only", options: [{ value: "read-only", name: "Read only" }] },
            { id: "model", name: "Model", category: "model", type: "select", currentValue: value, options: [{ value, name: "Luna" }] },
            { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
          ];
          if (fastAdvertised) cfg.push({ id: "fast-mode", name: "Fast mode", category: "speed", type: "select", currentValue: fastState, options: fastOptions(fastAdvertised) });
        } else if (configId === "effort") {
          cfg = [
            { id: "mode", name: "Mode", type: "select", currentValue: "read-only", options: [{ value: "read-only", name: "Read only" }] },
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna", options: [{ value: "gpt-6-luna", name: "Luna" }] },
            { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: value, options: [{ value, name: "Low" }] },
          ];
          if (fastAdvertised) cfg.push({ id: "fast-mode", name: "Fast mode", category: "speed", type: "select", currentValue: fastState, options: fastOptions(fastAdvertised) });
        } else if (configId === "fast-mode") {
          assert.ok(fastOptions(fastAdvertised).some((option) => option.value === value));
          fastState = value;
          cfg = [
            { id: "mode", name: "Mode", type: "select", currentValue: "read-only", options: [{ value: "read-only", name: "Read only" }] },
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna", options: [{ value: "gpt-6-luna", name: "Luna" }] },
            { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
            { id: "fast-mode", name: "Fast mode", category: "speed", type: "select", currentValue: value, options: fastOptions(fastAdvertised) },
          ];
        } else {
          helpers.sendResult(frame.id, { configOptions: configFor("read-only", "gpt-6-luna", "low", fastAdvertised) });
          return;
        }
        helpers.sendResult(frame.id, { configOptions: cfg });
      },
      "session/close"(frame, helpers) { helpers.sendResult(frame.id, {}); },
      "session/prompt"(frame, helpers) { helpers.sendResult(frame.id, { stopReason: "end_turn" }); },
    },
  });
  return pair;
}

async function buildAdapter(fastAdvertised, fastCurrent = "off") {
  // Each launch gets a fresh in-memory transport; sharing would reuse a closed transport after probe's shutdown.
  const createConfinedTransport = async () => {
    const p = makePair(fastAdvertised, fastCurrent);
    return { confined: true, transport: p.client };
  };
  const adapter = await createCodexReadOnlyAdapter({
    featureDir, coreDir,
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision, adapterVersion: "2.10.0", cliVersion: "0.172.0", nodeSha256: "0".repeat(64) }),
    resolveReadOnlyTarget: async () => "/workspace",
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport,
  });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  return { adapter, ready };
}

test("Codex fast-mode probe advertises per-model support when present", async () => {
  const pair = makePair(true);
  const result = await probeCodexModelOptions({
    featureDir, coreDir,
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision, adapterVersion: "2.10.0", cliVersion: "0.172.0", nodeSha256: "0".repeat(64) }),
    createConfinedTransport: async () => ({ confined: true, transport: pair.client }),
  });
  const luna = result.modelOptions.find((m) => m.id === "gpt-6-luna");
  assert.equal(luna.supportsFastMode, true);
  assert.deepEqual(luna.fastModeOptions.map((o) => o.id).sort(), ["off", "on"]);
});

test("Codex fast-mode probe reports no fast support when absent", async () => {
  const pair = makePair(false);
  const result = await probeCodexModelOptions({
    featureDir, coreDir,
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision, adapterVersion: "2.10.0", cliVersion: "0.172.0", nodeSha256: "0".repeat(64) }),
    createConfinedTransport: async () => ({ confined: true, transport: pair.client }),
  });
  const luna = result.modelOptions.find((m) => m.id === "gpt-6-luna");
  assert.equal(luna.supportsFastMode, false);
});

test("Codex adapter applies fast-mode off by default and on when opted in", async () => {
  const { adapter, ready } = await buildAdapter(true, "off");
  const selDefault = { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision, catalogRevision: ready.catalogRevision };
  const sess1 = await adapter.createSession({ childId: "c1", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: selDefault });
  assert.equal(sess1.observedFastModeId, "off");
  await adapter.cancel({ childId: "c1", sessionId: sess1.sessionId, jobId: sess1.jobId });
  await adapter.shutdown({ deadlineMs: 2000 });

  const { adapter: a2, ready: r2 } = await buildAdapter(true, "off");
  const selOn = { modelId: "gpt-6-luna", effortId: "low", fastMode: true, runtimeRevision: revision, catalogRevision: r2.catalogRevision };
  const sess2 = await a2.createSession({ childId: "c2", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: selOn });
  assert.equal(sess2.observedFastModeId, "on");
  const res = await a2.sendMessage({ childId: "c2", sessionId: sess2.sessionId, jobId: sess2.jobId, text: "hello" });
  assert.ok(res.turnComplete === true || res.sessionClosed === true || res.nextJobId != null);
  await a2.cancel({ childId: "c2", sessionId: sess2.sessionId, jobId: res.nextJobId ?? sess2.jobId });
  await a2.shutdown({ deadlineMs: 2000 });
});

test("Codex adapter keeps the picker on/off contract with the newer Fast wire value", async () => {
  const { adapter, ready } = await buildAdapter("fast");
  const model = ready.modelOptions.find((entry) => entry.id === "gpt-6-luna");
  assert.equal(model.supportsFastMode, true);
  assert.deepEqual(model.fastModeOptions.map((option) => option.id), ["off", "on"]);

  const childId = "fast-modern-fixture";
  try {
    const session = await adapter.createSession({
      childId, parentTaskId: "parent", targetMode: "read-only", target: "/workspace",
      selection: { modelId: model.id, effortId: "low", fastMode: true,
        runtimeRevision: revision, catalogRevision: ready.catalogRevision },
    });
    assert.equal(session.observedFastModeId, "on");
    await adapter.cancel({ childId, sessionId: session.sessionId, jobId: session.jobId });
  } finally {
    await adapter.shutdown({ deadlineMs: 2000 });
  }
});

test("Codex adapter rejects fast-mode on when model does not advertise it", async () => {
  const { adapter, ready } = await buildAdapter(false);
  const selOn = { modelId: "gpt-6-luna", effortId: "low", fastMode: true, runtimeRevision: revision, catalogRevision: ready.catalogRevision };
  await assert.rejects(
    () => adapter.createSession({ childId: "bad1", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: selOn }),
    /fast-mode.*not advertised/
  );
  await adapter.shutdown({ deadlineMs: 2000 });
});

test("Codex adapter normalizes fastModeId and rejects malformed values", async () => {
  const { adapter, ready } = await buildAdapter(true);
  const bad = { modelId: "gpt-6-luna", effortId: "low", fastModeId: "maybe", runtimeRevision: revision, catalogRevision: ready.catalogRevision };
  await assert.rejects(
    () => adapter.createSession({ childId: "bad2", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: bad }),
    /fast-mode selection must be 'on' or 'off'/
  );
  await adapter.shutdown({ deadlineMs: 2000 });

  const { adapter: a2, ready: r2 } = await buildAdapter(true);
  const ok = { modelId: "gpt-6-luna", effortId: "low", fastModeId: "on", runtimeRevision: revision, catalogRevision: r2.catalogRevision };
  const sess = await a2.createSession({ childId: "c_ok", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: ok });
  assert.equal(sess.observedFastModeId, "on");
  await a2.cancel({ childId: "c_ok", sessionId: sess.sessionId, jobId: sess.jobId });
  await a2.shutdown({ deadlineMs: 2000 });
});

test("Codex adapter preserves fast-mode across resume after explicit selection", async () => {
  const { adapter, ready } = await buildAdapter(true, "off");
  const selOn = { modelId: "gpt-6-luna", effortId: "low", fastMode: true, runtimeRevision: revision, catalogRevision: ready.catalogRevision };
  const sess = await adapter.createSession({ childId: "c_resume", parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: selOn });
  assert.equal(sess.observedFastModeId, "on");
  const oldSessionId = sess.sessionId;
  await adapter.cancel({ childId: "c_resume", sessionId: sess.sessionId, jobId: sess.jobId });
  const resumed = await adapter.resumeSession({ childId: "c_resumed", sessionId: oldSessionId, parentTaskId: "t1", targetMode: "read-only", target: "/workspace", selection: selOn });
  assert.equal(resumed.observedFastModeId, "on");
  await adapter.cancel({ childId: "c_resumed", sessionId: resumed.sessionId, jobId: resumed.jobId });
  await adapter.shutdown({ deadlineMs: 2000 });
});
