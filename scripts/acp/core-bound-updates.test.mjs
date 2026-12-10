import assert from "node:assert/strict";
import test from "node:test";

import { AcpControlCore, withAcpStartupProfiler } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";
import { rpcNotification } from "./protocol-v1.mjs";
import { createSessionEffortSetter } from "../../linux-features/acp-task-ui/host-agent-config.mjs";

const clock = {
  schedule(callback, delayMs) {
    return setTimeout(callback, delayMs);
  },
  cancel(token) {
    clearTimeout(token);
  },
};

test('startup profiling isolates concurrent sessions and stops after startup', async () => {
  const phases = [[], []];
  const jobs = [[], []];
  const cores = [0, 1].map(index => {
    const pair = createInMemoryTransportPair();
    new ScriptedAgent(pair.agent);
    return new AcpControlCore({ transport: pair.client, clock,
      connectionId: `profile-${index}`, coreInstanceId: `profile-${index}` });
  });
  try {
    await Promise.all(cores.map((core, index) => withAcpStartupProfiler(
      phase => phases[index].push(phase), async () => {
        await core.initialize();
        jobs[index].push(await core.createSession({ cwd: '/workspace' }));
      })));
    for (const entry of phases) assert.deepEqual(entry, ['acp-initialize-begin', 'acp-session-begin']);
    jobs[0].push(await cores[0].createSession({ cwd: '/workspace' }));
    assert.deepEqual(phases[0], ['acp-initialize-begin', 'acp-session-begin']);
    jobs[0].push(await withAcpStartupProfiler(() => { throw Error('diagnostic failure'); },
      () => cores[0].createSession({ cwd: '/workspace' })));
  } finally {
    for (let index = 0; index < cores.length; index++) {
      for (const job of jobs[index]) await cores[index].release(job.jobId);
      cores[index].shutdown();
    }
  }
});

async function readyCore() {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent);
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "bound-update-test",
    coreInstanceId: "bound-update-test",
  });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  return { agent, core, job };
}

const orderedConfig = (currentValue, extra = false) => [{
  id: "model", type: "select", name: "Model", currentValue,
  options: [
    { value: "first", name: "First" }, { value: "second", name: "Second" },
    ...(extra ? [{ value: "third", name: "Third" }] : []),
  ],
}];

async function orderedConfigCore(operation, updateAfterResponse, drift = false, staleResponse = false) {
  const pair = createInMemoryTransportPair();
  const targetMethod = operation === "new" ? "session/new"
    : operation === "resume" ? "session/resume" : operation === "load" ? "session/load" : "session/set_config_option";
  const agent = new ScriptedAgent(pair.agent, {
    capabilities: { resume: {}, close: {} },
    handlers: {
      "session/new"(frame, scriptedAgent) {
        if (operation === "new") exchange(frame, scriptedAgent);
        else scriptedAgent.sendResult(frame.id, {
          sessionId: "ordered-session", configOptions: orderedConfig("first"),
        });
      },
      "session/resume": exchange,
      "session/load": exchange,
      "session/set_config_option": exchange,
      "session/close"(frame, scriptedAgent) { scriptedAgent.sendResult(frame.id, {}); },
    },
  });
  function exchange(frame, scriptedAgent) {
    assert.equal(frame.method, targetMethod);
    const response = () => scriptedAgent.sendResult(frame.id, {
      ...(operation === "new" ? { sessionId: "ordered-session" } : {}),
      configOptions: orderedConfig(operation === "set" && !staleResponse ? "second" : "first"),
    });
    const update = () => scriptedAgent.sendNotification("session/update", {
      sessionId: "ordered-session",
      update: { sessionUpdate: "config_option_update",
        configOptions: orderedConfig(drift ? "first" : "second", true) },
    });
    // Both frames are queued before the request's async continuation runs.
    if (updateAfterResponse) { response(); update(); }
    else { update(); response(); }
  }
  const core = new AcpControlCore({
    transport: pair.client, clock,
    connectionId: "ordered-config-test", coreInstanceId: "ordered-config-test",
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.resume", "session.load", "session.close"],
  });
  await core.initialize();
  let job;
  const run = async () => {
    if (operation === "new") job = await core.createSession({ cwd: "/workspace" });
    else if (operation === "resume") job = await core.resumeSession({
      cwd: "/workspace", sessionId: "ordered-session",
    });
    else if (operation === "load") job = await core.loadSession({
      cwd: "/workspace", sessionId: "ordered-session",
    });
    else {
      job = await core.createSession({ cwd: "/workspace" });
      job = await core.setConfigOption(job.jobId, "model", "second");
    }
    return job;
  };
  return { core, agent, run, async cleanup() {
    if (job && core.state === "READY") { await core.release(job.jobId); core.shutdown(); }
    agent.assertHealthy();
  } };
}

for (const operation of ["new", "resume", "load", "set"]) {
  for (const updateAfterResponse of [false, true]) {
    test(`session/${operation} preserves config frame order with update ${updateAfterResponse ? "after" : "before"} response`, async () => {
      const fixture = await orderedConfigCore(operation, updateAfterResponse);
      try {
        const job = await fixture.run();
        assert.equal(job.phase, "BOUND");
        assert.equal(job.configSelections[0].currentValue,
          updateAfterResponse || operation === "set" ? "second" : "first");
        assert.equal(job.configSelections[0].options.some(({ value }) => value === "third"),
          updateAfterResponse);
      } finally { await fixture.cleanup(); }
    });
  }
}

test("a config response cannot hide a subsequent update that changes the selected value", async () => {
  const fixture = await orderedConfigCore("set", true, true);
  try {
    await assert.rejects(fixture.run(), (error) => error.code === "IDENTITY_MISMATCH");
    assert.equal(fixture.core.state, "FAULTED");
  } finally { await fixture.cleanup(); }
});

for (const delayedEcho of [false, true]) test(`bounded config settlement requires a live exact echo (${delayedEcho})`, async () => {
  const pair = createInMemoryTransportPair();
  let requests = 0, timer;
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    'session/new'(frame, peer) { peer.sendResult(frame.id, { sessionId: 'settling', configOptions: orderedConfig('first') }); },
    'session/set_config_option'(frame, peer) {
      requests++;
      peer.sendResult(frame.id, { configOptions: orderedConfig('first') });
      if (delayedEcho) timer = setTimeout(() => peer.sendNotification('session/update', {
        sessionId: 'settling', update: { sessionUpdate: 'config_option_update', configOptions: orderedConfig('second') },
      }), 25);
    },
    'session/close'(frame, peer) { peer.sendResult(frame.id, {}); },
  } });
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: 'settlement-test', coreInstanceId: 'settlement-test' });
  try {
    await core.initialize(); const job = await core.createSession({ cwd: '/workspace' });
    const selected = core.setConfigOption(job.jobId, 'model', 'second', { settleTimeoutMs: 100 });
    if (delayedEcho) {
      const result = await selected;
      assert.equal(result.phase, 'BOUND'); assert.equal(result.configSelections[0].currentValue, 'second');
      await core.release(job.jobId);
    } else await assert.rejects(selected, error => error.code === 'IDENTITY_MISMATCH');
    assert.equal(requests, 1);
  } finally { clearTimeout(timer); core.shutdown(); agent.assertHealthy(); }
});

for (const afterResponse of [false, true]) test(`stale config responses accept only a newer exact confirmation (${afterResponse})`, async () => {
  const fixture = await orderedConfigCore('set', afterResponse, false, true);
  try {
    if (afterResponse) {
      const job = await fixture.run();
      assert.equal(job.phase, 'BOUND');
      assert.equal(job.configSelections[0].currentValue, 'second');
    } else {
      await assert.rejects(fixture.run(), error => error.code === 'IDENTITY_MISMATCH');
      assert.equal(fixture.core.state, 'FAULTED');
    }
  } finally { await fixture.cleanup(); }
});

test("accepts one control update immediately before its session/new response", async () => {
  const pair = createInMemoryTransportPair();
  const updates = [];
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      "session/new"(frame, scriptedAgent) {
        scriptedAgent.sendNotification("session/update", {
          sessionId: "prebound-session",
          update: { sessionUpdate: "available_commands_update", availableCommands: [] },
        });
        scriptedAgent.sendResult(frame.id, { sessionId: "prebound-session" });
      },
      "session/prompt"(frame, scriptedAgent) {
        scriptedAgent.sendResult(frame.id, { stopReason: "end_turn" });
      },
      "session/close"(frame, scriptedAgent) {
        scriptedAgent.sendResult(frame.id, {});
      },
    },
  });
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "prebound-update-test",
    coreInstanceId: "prebound-update-test",
    onSessionUpdate(update, attribution) {
      updates.push({ update, attribution });
    },
  });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  assert.equal(core.state, "READY");
  assert.equal(job.sessionId, "prebound-session");
  assert.deepEqual(job.events.map(({ type }) => type), [
    "SESSION_PREBOUND",
    "SESSION_UPDATE",
    "SESSION_BOUND",
  ]);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].attribution.jobId, job.jobId);
  assert.equal(updates[0].attribution.sessionId, job.sessionId);
  const terminal = await core.prompt(job.jobId, "finish");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("rejects a session/new response that changes a provisional session identity", async () => {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      "session/new"(frame, scriptedAgent) {
        scriptedAgent.sendNotification("session/update", {
          sessionId: "prebound-session",
          update: { sessionUpdate: "available_commands_update", availableCommands: [] },
        });
        scriptedAgent.sendResult(frame.id, { sessionId: "different-session" });
      },
    },
  });
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "prebound-mismatch-test",
    coreInstanceId: "prebound-mismatch-test",
  });
  await core.initialize();
  await assert.rejects(
    core.createSession({ cwd: "/workspace" }),
    (error) => error.code === "IDENTITY_MISMATCH",
  );
  assert.equal(core.state, "FAULTED");
  agent.assertHealthy();
});

test("accepts control metadata updates while a session is bound and idle", async () => {
  const { agent, core, job } = await readyCore();
  for (const update of [
    { sessionUpdate: "available_commands_update", availableCommands: [] },
    { sessionUpdate: "config_option_update", configOptions: [] },
    { sessionUpdate: "current_mode_update", currentModeId: "default" },
    { sessionUpdate: "session_info_update", title: "Bound session" },
    { sessionUpdate: "usage_update", used: 1, size: 100 },
  ]) {
    agent.sendNotification("session/update", { sessionId: job.sessionId, update });
    await new Promise((resolve) => setImmediate(resolve));
  }
  const observed = core.observe(job.jobId);
  assert.equal(observed.phase, "BOUND");
  assert.equal(observed.events.filter(({ type }) => type === "SESSION_UPDATE").length, 5);
  const terminal = await core.prompt(job.jobId, "finish");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  core.shutdown();
});

test("accepts a bounded usage update during session configuration", async () => {
  const pair = createInMemoryTransportPair();
  const configOptions = (currentValue) => [{
    id: "model", type: "select", name: "Model", currentValue,
    options: [{ value: "first", name: "First" }, { value: "second", name: "Second" }],
  }];
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      "session/new"(frame, scriptedAgent) {
        scriptedAgent.sendResult(frame.id, { sessionId: "usage-session", configOptions: configOptions("first") });
      },
      "session/set_config_option"(frame, scriptedAgent) {
        scriptedAgent.sendNotification("session/update", {
          sessionId: "usage-session",
          update: { sessionUpdate: "usage_update", used: 2, size: 100 },
        });
        scriptedAgent.sendResult(frame.id, { configOptions: configOptions(frame.params.value) });
      },
      "session/close"(frame, scriptedAgent) { scriptedAgent.sendResult(frame.id, {}); },
    },
  });
  const core = new AcpControlCore({
    transport: pair.client, clock,
    connectionId: "config-usage-test", coreInstanceId: "config-usage-test",
  });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const configured = await core.setConfigOption(job.jobId, "model", "second");
  assert.equal(core.state, "READY");
  assert.equal(configured.phase, "BOUND");
  assert.equal(configured.events.filter(({ type }) => type === "SESSION_UPDATE").length, 1);
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("content updates outside an active turn are counted and withheld, not fatal", async () => {
  const { agent, core, job } = await readyCore();
  agent.sendRaw(rpcNotification("session/update", {
    sessionId: job.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unexpected" } },
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.state, "READY");
  assert.equal(core.diagnostics.strayUpdates, 1);
  const observed = core.observe(job.jobId);
  assert.equal(observed.phase, "BOUND");
  assert.equal(observed.updateCount, 0);
  const terminal = await core.prompt(job.jobId, "still fine");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  core.shutdown();
});

for (const operation of ['resume', 'load']) {
  test(`content during session/${operation} is ${operation === 'load' ? 'replay' : 'counted as stray'}`, async () => {
    const pair = createInMemoryTransportPair();
    const agent = new ScriptedAgent(pair.agent, { handlers: {
      [`session/${operation}`](frame, scriptedAgent) {
        scriptedAgent.sendNotification('session/update', { sessionId: frame.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'history' } } });
        scriptedAgent.sendResult(frame.id, {});
      },
    } });
    const core = new AcpControlCore({ transport: pair.client, clock, connectionId: 'binding-test',
      coreInstanceId: 'binding-test', hostCapabilities: ['session.new', 'session.prompt', 'session.cancel',
        'session.update', 'session.resume', 'session.load', 'session.close'] });
    try {
      await core.initialize();
      const options = { cwd: '/workspace', sessionId: 'previous-session' };
      const job = operation === 'load' ? await core.loadSession(options) : await core.resumeSession(options);
      assert.equal(core.diagnostics.strayUpdates, operation === 'resume' ? 1 : 0);
      assert.equal(core.observe(job.jobId).updateCount, 0);
      await core.release(job.jobId);
      agent.assertHealthy();
    } finally { core.shutdown(); }
  });
}

test("a bounded stream of small response chunks can continue the same session", async () => {
  const pair = createInMemoryTransportPair();
  let prompts = 0;
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      "session/prompt"(frame, scriptedAgent) {
        prompts += 1;
        if (prompts === 1) {
          for (let index = 0; index < 512; index += 1) {
            scriptedAgent.sendNotification("session/update", {
              sessionId: frame.params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } },
            });
          }
        }
        scriptedAgent.sendResult(frame.id, { stopReason: "end_turn" });
      },
      "session/close"(frame, scriptedAgent) {
        scriptedAgent.sendResult(frame.id, {});
      },
    },
  });
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "bounded-stream-continuation",
    coreInstanceId: "bounded-stream-continuation",
  });
  await core.initialize();
  const first = await core.createSession({ cwd: "/workspace" });
  const terminal = await core.prompt(first.jobId, "first");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.completeness, "COMPLETE");
  assert.equal(terminal.admissible, true);
  const second = core.continueSession(first.jobId);
  assert.equal(second.sessionId, first.sessionId);
  const followUp = await core.prompt(second.jobId, "second");
  assert.equal(followUp.outcome, "SUCCEEDED");
  assert.equal(followUp.completeness, "COMPLETE");
  assert.equal(prompts, 2);
  await core.release(second.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("an explicitly smaller evidence bound still refuses continuation", async () => {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      "session/prompt"(frame, scriptedAgent) {
        for (let index = 0; index < 12; index += 1) {
          scriptedAgent.sendNotification("session/update", {
            sessionId: frame.params.sessionId,
            update: { sessionUpdate: index % 2 ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: "x" } },
          });
        }
        scriptedAgent.sendResult(frame.id, { stopReason: "end_turn" });
      },
    },
  });
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "small-bound-still-fails-closed",
    coreInstanceId: "small-bound-still-fails-closed",
    maxEventsPerJob: 8,
  });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const terminal = await core.prompt(job.jobId, "first");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.reason, "EVIDENCE_BOUND_EXCEEDED");
  assert.equal(terminal.admissible, false);
  assert.throws(() => core.continueSession(job.jobId), { code: "INVALID_TRANSITION" });
  assert.equal(core.observe(job.jobId).events.some(event => event.type === "SESSION_CONTINUED"), false);
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("same-session effort drift before prompt prevents a wire write", async () => {
  const pair = createInMemoryTransportPair();
  const configOptions = currentValue => [{
    id: "effort", type: "select", name: "Effort", category: "thought_level", currentValue,
    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  }];
  const sessionId = "effort-core-fixture";
  let promptWrites = 0;
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/new": (frame, peer) => peer.sendResult(frame.id, { sessionId, configOptions: configOptions("high") }),
    "session/set_config_option": (frame, peer) => {
      assert.equal(frame.params.sessionId === sessionId, true);
      peer.sendResult(frame.id, { configOptions: configOptions(frame.params.value) });
    },
    "session/prompt": (frame, peer) => {
      promptWrites += 1;
      peer.sendResult(frame.id, { stopReason: "end_turn" });
    },
  } });
  const core = new AcpControlCore({ transport: pair.client, clock,
    connectionId: "effort-core-connection", coreInstanceId: "effort-core-instance" });
  let job;
  try {
    await core.initialize();
    job = await core.createSession({ cwd: "/workspace" });
    const childId = "effort-core-child";
    const session = { core, sessionId: job.sessionId, jobId: job.jobId };
    const setSessionEffort = createSessionEffortSetter(new Map([[childId, session]]),
      () => ({ id: "effort", defaultValue: "high" }));
    const result = await setSessionEffort({ childId, sessionId: job.sessionId, jobId: job.jobId,
      effortId: "low", authorize: () => true });
    assert.equal(result.outcome, "confirmed");
    assert.equal(result.sessionId === job.sessionId, true);
    assert.equal(core.observe(job.jobId).configSelections[0].currentValue, "low");

    agent.sendNotification("session/update", { sessionId, update: {
      sessionUpdate: "config_option_update", configOptions: configOptions("high"),
    } });
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(core.prompt(job.jobId, "Should remain local.", { expectedEffort: session.promptEffort }),
      { code: "PROMPT_PRE_WRITE_REFUSED" });
    assert.equal(promptWrites, 0);
    assert.equal(core.observe(job.jobId).phase, "BOUND");
  } finally {
    if (job) await core.release(job.jobId);
    core.shutdown();
  }
});
