import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { EventEmitter, once } from "node:events";
import { createConnection } from "node:net";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import {
  MIMO_CLI_VERSION,
  MIMO_CLI_SHA256,
  MIMO_API_BASE,
  MIMO_MAX_OUTPUT_TOKENS,
  parseMimoCliCatalog,
  mimoModelOptions,
  assertMimoSelection,
  mimoCancellationComplete,
} from "./host-mimo-contract.mjs";
import { MIMO_MODELS } from './host-mimo-test-fixture.mjs';
import { describeMimoCandidate } from "./host-mimo-candidate.mjs";
import {
  createMimoRuntime,
  readMimoKey,
  mimoSandboxArgs,
} from "./host-mimo-runtime.mjs";
import { startMimoBroker } from "./host-mimo-broker.mjs";
import { createMimoAdapter } from "./host-mimo-adapter.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { isBeforeTransportRefusal, witnessResume } from "./host-catalog-lease.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
const featureDir = path.dirname(fileURLToPath(import.meta.url)),
  coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);





test('MiMo reads future models and variants from the CLI without copying provider options', () => {
  const output = 'xiaomi/new-fast — window 1M\n' + JSON.stringify({ providerID: 'xiaomi', id: 'new-fast',
    name: 'New Fast', options: { apiKey: 'synthetic-secret' }, limit: { context: 1000000, output: 32000 },
    variants: { low: { reasoningEffort: 'low' }, high: { reasoningEffort: 'high' } } });
  const [model] = parseMimoCliCatalog(output);
  assert.equal(model.id, 'xiaomi/new-fast');
  assert.deepEqual(Object.keys(model.variants), ['low', 'high']);
  assert.equal(model.contextLimit, 1000000);
  assert.doesNotMatch(JSON.stringify(model), /synthetic-secret/);
  assert.throws(() => parseMimoCliCatalog('xiaomi/new-fast\nnot-json'), /CATALOG_INVALID/);
});

test("MiMo selectors expose the models and efforts the CLI advertises", () => {
  const job = {
    configSelections: [
      {
        id: "model",
        type: "select",
        options: MIMO_MODELS.map((id) => ({ value: id + "/high", name: id })),
      },
    ],
  };
  assert.deepEqual(
    mimoModelOptions(job).map((row) => [row.id, row.effortOptions[0].id]),
    MIMO_MODELS.map((id) => [id, "high"]),
  );
  const extra = mimoModelOptions({ configSelections: [{ ...job.configSelections[0], options: [
    { value: MIMO_MODELS[0] }, { value: MIMO_MODELS[0] + '/low' }, { value: MIMO_MODELS[0] + '/max' },
    { value: 'xiaomi/new-model/high' },
  ] }] });
  assert.deepEqual(extra.map(row => [row.id, row.effortOptions.map(effort => effort.id)]),
    [[MIMO_MODELS[0], ['default', 'low', 'max']], ['xiaomi/new-model', ['high']]]);
  for (const options of [
    [],
    [{ value: "unknown/model/high" }],
    MIMO_MODELS.concat(MIMO_MODELS[0]).map((id) => ({ value: id + "/high" })),
  ])
    assert.throws(
      () =>
        mimoModelOptions({
          configSelections: [{ ...job.configSelections[0], options }],
        }),
      /MIMO_MODEL_SELECTOR_INVALID/,
    );
  assert.throws(
    () =>
      assertMimoSelection({ configSelections: [] }, MIMO_MODELS[0] + "/high"),
    /ECHO/,
  );
});





test("MiMo passive inventory does not inspect auth; active auth is private, exact Xiaomi API-only", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mimo-auth-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { PATH: '/usr/bin:/bin' };
  assert.equal((await describeMimoCandidate({ home, env })).status, "cli-missing");
  await mkdir(path.join(home, ".mimocode/bin"), { recursive: true });
  await writeFile(path.join(home, ".mimocode/bin/mimo"), "#!/bin/sh\necho 0.1.16\n", {
    mode: 0o700,
  });
  const candidate = await describeMimoCandidate({ home, env });
  assert.equal(candidate.eligible, false);
  assert.equal(candidate.components.adapter.installedVersion, null);
  assert.equal(candidate.cliInstalledVersion, null, 'passive inventory does not execute the CLI');
  const dir = path.join(home, ".local/share/mimocode");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "auth.json");
  await writeFile(
    file,
    JSON.stringify({
      xiaomi: {
        type: "api",
        key: "synthetic-key",
        metadata: { base_url: MIMO_API_BASE },
      },
    }),
    { mode: 0o600 },
  );
  assert.equal(await readMimoKey(home), "synthetic-key");
  await writeFile(
    file,
    JSON.stringify({
      xiaomi: {
        type: "api",
        key: "synthetic-key",
        metadata: { base_url: "https://attacker.invalid/v1" },
      },
    }),
  );
  await assert.rejects(readMimoKey(home), /NO_LOGIN_ATTEMPTED/);
  await writeFile(
    file,
    JSON.stringify({ xiaomi: { type: "oauth", access: "never accepted" } }),
  );
  await assert.rejects(readMimoKey(home), /NO_LOGIN_ATTEMPTED/);
  const args = mimoSandboxArgs("/private/mimo", "/private/run");
  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-net"));
  assert.ok(args.includes("--disable-userns"));
  assert.ok(args.includes("--clearenv"));
  assert.doesNotMatch(args.join(" "), /auth.json|--no-auth|--share-net/);
  assert.match(args.at(-1), /mimo acp --pure --cwd \/workspace/);
});

test("MiMo broker binds the selected effort and model before provider contact", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mb-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "b");
  let allowed = false,
    calls = 0,
    bodySent;
  const broker = await startMimoBroker({
    socketPath,
    key: "synthetic-parent-key",
    modelId: MIMO_MODELS[0],
    effortId: 'low',
    maxRequests: 1,
    reserve: () => allowed,
    request: (url, options, callback) => {
      calls++;
      assert.equal(url, MIMO_API_BASE + "/chat/completions");
      assert.equal(options.autoSelectFamily, false);
      assert.equal(
        options.headers.authorization,
        "Bearer synthetic-parent-key",
      );
      const req = new EventEmitter();
      req.end = (body) => {
        bodySent = JSON.parse(body);
        queueMicrotask(() => {
          const res = new PassThrough();
          res.statusCode = 200;
          callback(res);
          res.end("data: [DONE]\n\n");
        });
      };
      return req;
    },
  });
  t.after(() => broker.close());
  const post = (body) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { socketPath, path: "/v1/chat/completions", method: "POST" },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const valid = {
    model: "mimo-v2.6-flash",
    stream: true,
    reasoning_effort: "low",
    messages: [{ role: "user", content: "synthetic" }],
  };
  for (const value of [
    { ...valid, reasoning_effort: "high" },
    { ...valid, model: "mimo-v2.6-pro" },
    { ...valid, max_tokens: 1, max_completion_tokens: 2 },
    { ...valid, max_completion_tokens: -1 },
    valid,
  ])
    assert.equal(await post(value), 403);
  assert.equal(calls, 0);
  allowed = true;
  assert.equal(await post({ ...valid, max_tokens: MIMO_MAX_OUTPUT_TOKENS + 1 }), 200);
  assert.equal(calls, 1);
  assert.equal(bodySent.max_tokens, undefined);
  assert.equal(bodySent.max_completion_tokens, MIMO_MAX_OUTPUT_TOKENS);
  assert.equal(await post(valid), 403);
  assert.equal(calls, 1);
  broker.resetPromptRequests();
  assert.equal(await post({ ...valid, max_completion_tokens: 8192 }), 200);
  assert.equal(bodySent.max_completion_tokens, 8192);
  assert.equal(broker.snapshot().requests, 2, 'aggregate profiling survives a new prompt');
  broker.resetPromptRequests();
  assert.equal(await post(valid), 200);
  assert.equal(bodySent.max_completion_tokens, MIMO_MAX_OUTPUT_TOKENS, 'production defaults to the model ceiling');
  await broker.close();
  assert.equal(broker.snapshot().activeRequests, 0);
  assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
});

test("MiMo default allows more than 128 requests in one prompt but respects revocation", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mb-long-")), socketPath = path.join(root, "b");
  t.after(() => rm(root, { recursive: true, force: true }));
  let allowed = true, calls = 0;
  const broker = await startMimoBroker({ socketPath, key: "synthetic-parent-key", modelId: MIMO_MODELS[0],
    effortId: "low", reserve: () => allowed, request: (_url, _options, callback) => {
      const req = new EventEmitter();
      req.end = () => { calls++; queueMicrotask(() => { const response = new PassThrough();
        response.statusCode = 200; callback(response); response.end("data: [DONE]\n\n"); }); };
      return req;
    } });
  t.after(() => broker.close());
  const post = () => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path: "/v1/chat/completions", method: "POST" }, response => {
      response.resume(); response.on("end", () => resolve(response.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ model: "mimo-v2.6-flash", stream: true, reasoning_effort: "low",
      messages: [{ role: "user", content: "synthetic" }] }));
  });
  for (let index = 0; index < 130; index++) assert.equal(await post(), 200);
  assert.equal(broker.snapshot().maxRequestsPerPrompt, null);
  allowed = false;
  assert.equal(await post(), 403);
  assert.equal(calls, 130);
});

test("MiMo waits for provider drain at turn end and preserves the native abort stream on cancellation", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mbq-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let upstream,
    signal,
    calls = 0;
  const broker = await startMimoBroker({
    socketPath: path.join(root, "b"),
    key: "synthetic-key",
    modelId: MIMO_MODELS[0],
    reserve: () => true,
    request(_url, options, callback) {
      calls++;
      signal = options.signal;
      const request = new EventEmitter();
      request.end = () => {
        upstream = new PassThrough();
        upstream.statusCode = 200;
        callback(upstream);
      };
      return request;
    },
  });
  t.after(() => broker.close());
  const post = () =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        { socketPath: path.join(root, "b"), path: "/v1/chat/completions", method: "POST" },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode));
        },
      );
      req.once("error", reject);
      req.end(JSON.stringify({ model: "mimo-v2.6-flash", stream: true, reasoning_effort: "high", messages: [] }));
    });
  const first = post();
  while (!upstream) await new Promise((resolve) => setTimeout(resolve, 1));
  const queued = post();
  while (!broker.snapshot().queuedRequests) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(await post(), 403, "the request queue is bounded");
  assert.equal(calls, 1, "queued requests do not contact the provider concurrently");
  upstream.end("data: [DONE]\n\n");
  assert.equal(await first, 200);
  while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  upstream.end("data: [DONE]\n\n");
  assert.equal(await queued, 200);

  upstream = null;
  const completedTurn = post();
  while (!upstream) await new Promise((resolve) => setTimeout(resolve, 1));
  const waitingAtTurnEnd = post();
  while (!broker.snapshot().queuedRequests) await new Promise((resolve) => setTimeout(resolve, 1));
  const draining = broker.drainPrompt();
  assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
  assert.equal(await waitingAtTurnEnd, 403);
  assert.equal(await post(), 403);
  assert.equal(signal.aborted, false);
  upstream.end("data: [DONE]\n\n");
  assert.equal(await completedTurn, 200);
  await draining;
  assert.equal(broker.snapshot().activeRequests, 0);
  broker.resetPromptRequests();

  upstream = null;
  const active = post();
  while (!upstream) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
  broker.quiesce();
  assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
  assert.equal(signal.aborted, false);
  assert.equal(await post(), 403);
  assert.equal(calls, 4);
  upstream.end("data: [DONE]\n\n");
  assert.equal(await active, 200);
  assert.equal(await post(), 403);
  assert.equal(calls, 4);
  assert.equal((await broker.close()).closed, true);

  let releaseReservation;
  const held = await startMimoBroker({
    socketPath: path.join(root, "b"),
    key: "synthetic-key",
    modelId: MIMO_MODELS[0],
    reserve: () => new Promise(resolve => { releaseReservation = resolve; }),
    request() { throw Error("a reservation still pending at turn end contacted the provider"); },
  });
  t.after(() => held.close());
  const reserving = post();
  while (!releaseReservation)
    await new Promise(resolve => setTimeout(resolve, 1));
  const reservationDrain = held.drainPrompt();
  releaseReservation(true);
  assert.equal(await reserving, 403);
  await reservationDrain;
  assert.equal(held.snapshot().requests, 0);
  await held.close();
});

test('MiMo explicit probes can retain a smaller token ceiling and invalid bounds fail before launch', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mimo-probe-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'b');
  let forwarded;
  const broker = await startMimoBroker({ socketPath, key: 'synthetic-key', modelId: MIMO_MODELS[0],
    maxOutputTokens: 4096, reserve: () => true,
    request(_url, _options, callback) {
      const request = new EventEmitter();
      request.end = bytes => { forwarded = JSON.parse(bytes); queueMicrotask(() => {
        const response = new PassThrough(); response.statusCode = 200; callback(response);
        response.end('data: [DONE]\n\n');
      }); };
      return request;
    } });
  t.after(() => broker.close());
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path: '/v1/chat/completions', method: 'POST' }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.end(JSON.stringify({ model: 'mimo-v2.6-flash', stream: true, reasoning_effort: 'high',
      messages: [], max_tokens: MIMO_MAX_OUTPUT_TOKENS }));
  });
  assert.equal(status, 200);
  assert.equal(forwarded.max_completion_tokens, 4096);
  assert.equal(broker.snapshot().maxOutputTokens, 4096);
  for (const maxOutputTokens of [0, 1.5, Infinity, MIMO_MAX_OUTPUT_TOKENS + 1]) {
    assert.throws(() => createMimoRuntime({ featureDir, coreDir, maxOutputTokens }), /OUTPUT_BOUND_INVALID/);
    await assert.rejects(startMimoBroker({ socketPath, key: 'synthetic-key', modelId: MIMO_MODELS[0], maxOutputTokens }), /OPTIONS_INVALID/);
  }
});

test("MiMo broker drops a queued pipelined request when its peer closes", { timeout: 5000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mimo-peer-close-"));
  const socketPath = path.join(root, "b");
  let broker, peer, releaseReservation;
  let upstreamCalls = 0;
  const reservation = new Promise(resolve => { releaseReservation = resolve; });
  t.after(async () => {
    releaseReservation(false);
    peer?.destroy();
    await broker?.close();
    await rm(root, { recursive: true, force: true });
  });
  broker = await startMimoBroker({
    socketPath,
    key: "fixture-key",
    modelId: MIMO_MODELS[0],
    reserve: () => reservation,
    request() {
      upstreamCalls++;
      throw Error("Unexpected provider request");
    },
  });
  async function waitForQueuedRequests(expected) {
    const deadline = performance.now() + 1000;
    while (broker.snapshot().queuedRequests !== expected && performance.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(broker.snapshot().queuedRequests, expected);
  }
  peer = createConnection(socketPath);
  await once(peer, "connect");
  const body = JSON.stringify({
    model: MIMO_MODELS[0].split("/")[1],
    stream: true,
    reasoning_effort: "high",
    messages: [],
  });
  const request = "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  peer.write(request.repeat(2));
  await waitForQueuedRequests(1);
  peer.destroy();
  await waitForQueuedRequests(0);
  assert.equal(broker.snapshot().activeRequests, 1);
  assert.throws(() => broker.resetPromptRequests(), /MIMO_PROMPT_NOT_QUIESCENT/);
  releaseReservation(true);
  await broker.drainPrompt();
  assert.equal(upstreamCalls, 0);
  broker.resetPromptRequests();
});

function fixture({
  wrongEcho = false,
  hold = false,
  cancelStopReason = "cancelled",
  controller = null,
  onBeginPrompt = null,
  onEndPrompt = null,
  onReap = null,
  usageHome = null,
  requestDeletePermission = false,
  promptStopReason = "end_turn",
  modelEfforts = ['high'],
} = {}) {
  let changed = false,
    prompts = 0;
  const wires = [],
    frames = [], peers = [], launchOptions = [];
  const runtime = {
    nativeController: () => controller,
    verifyRuntime: async () => ({
      eligible: true,
      cliVersion: MIMO_CLI_VERSION,
      runtimeRevision: changed ? "b".repeat(64) : revision,
      admission: {
        readOnlyRole: {
          roleId: "mimo-native-readonly-contributor",
          admittedBy: "fixture",
          evidence: "synthetic",
        },
      },
    }),
    createConfinedTransport: async options => {
      launchOptions.push(options);
      const pair = createInMemoryTransportPair();
      wires.push(pair.client);
      peers.push(pair.agent);
      let model = MIMO_MODELS[0] + "/high",
        mode = "build",
        active,
        cancelNotified = false;
      const config = () => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: MIMO_MODELS.flatMap(id => modelEfforts.map(effort => ({ value: id + '/' + effort, name: id }))),
        },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: mode,
          options: ["build", "plan"].map((value) => ({ value, name: value })),
        },
      ];
      const reply = (frame, result) =>
        pair.agent.send({ jsonrpc: "2.0", id: frame.id, result });
      pair.agent.onMessage((frame) => {
        frames.push(frame);
        if (frame.method === "initialize")
          reply(frame, {
            protocolVersion: 1,
            authMethods: [],
            agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
          });
        if (frame.method === "session/new")
          reply(frame, { sessionId: "mimo-session", configOptions: config() });
        if (frame.method === "session/resume")
          reply(frame, { configOptions: config() });
        if (frame.method === "session/set_config_option") {
          if (!wrongEcho) {
            if (frame.params.configId === "model") model = frame.params.value;
            else mode = frame.params.value;
          }
          reply(frame, { configOptions: config() });
        }
        if (frame.method === "session/prompt") {
          prompts++;
          active = frame;
          if (requestDeletePermission) {
            pair.agent.send({ jsonrpc: '2.0', id: 'delete-permission', method: 'session/request_permission',
              params: { sessionId: 'mimo-session', toolCall: { toolCallId: 'delete-call', status: 'pending',
                title: 'bash_delete', kind: 'other', rawInput: { command: 'rm /workspace/probe.txt', deletes: ['/workspace/probe.txt'] } },
              options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] } });
          } else if (!hold) {
            pair.agent.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "mimo-session",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "synthetic reply" },
                },
              },
            });
            reply(frame, { stopReason: promptStopReason });
          }
        }
        if (frame.id === 'delete-permission' && frame.result) reply(active, { stopReason: 'end_turn' });
        if (frame.method === "session/cancel" && active) {
          cancelNotified = true;
          reply(active, { stopReason: cancelStopReason });
        }
        if (frame.method === "session/close") reply(frame, {});
      });
      pair.client.reap = async () => {
        pair.client.close();
        return onReap?.() ?? { status: "CONFIRMED_EMPTY", runRootRemoved: true };
      };
      return {
        transport: pair.client,
        confined: true,
        runtimeRevision: (await runtime.verifyRuntime()).runtimeRevision,
        ...(usageHome === null ? {} : { usageHome }),
        attestExecution: async () => { controller?.observe({ type: "execution" }); },
        beginPrompt(jobId) { onBeginPrompt?.(jobId); },
        endPrompt() { return onEndPrompt?.(); },
        stopNewBrokerRequests() {},
        revokeBrokerRequests() {
          if (hold && active)
            assert.equal(cancelNotified, true, "native abort must precede provider-stream teardown");
        },
      };
    },
    shutdown: async () => {
      wires.forEach((wire) => wire.close());
      return { confirmedEmpty: true };
    },
  };
  return {
    runtime,
    frames,
    launchOptions,
    emitLate() { peers.at(-1).send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: "mimo-session", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "late-private-content" } } } }); },
    change() {
      changed = true;
    },
    get prompts() {
      return prompts;
    },
    get launches() {
      return wires.length;
    },
  };
}

test('MiMo permits its shell-delete request only for a selected writer', async () => {
  for (const writable of [false, true]) {
    const f = fixture({ requestDeletePermission: true });
    const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
    try {
      await adapter.discoverModelOptions();
      const ready = await adapter.readinessCheck();
      const session = await adapter.createSession({ childId: 'mimo-delete-fixture',
        targetMode: writable ? 'isolated-worktree' : 'read-only',
        target: writable ? '/fixture/mimo-clone' : '/workspace',
        ...(writable ? { worktree: { path: '/fixture/mimo-clone', lifecycleState: 'active' } } : {}),
        selection: { modelId: MIMO_MODELS[0], effortId: 'high',
          catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } });
      await adapter.sendMessage({ childId: 'mimo-delete-fixture', ...session, text: 'fixture' });
      const response = f.frames.find(frame => frame.id === 'delete-permission' && frame.result);
      assert.equal(response?.result?.outcome?.optionId, writable ? 'once' : 'reject');
    } finally { await adapter.shutdown(); }
  }
});
test("MiMo reports late output and observes a rejected asynchronous persistence callback", async (t) => {
  const f = fixture();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId: MIMO_MODELS[0], effortId: "high",
    catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  let resolveOutput, calls = 0; const notices = [];
  const output = new Promise(resolve => { resolveOutput = resolve; });
  const session = await adapter.createSession({ childId: "output-rejection", targetMode: "read-only",
    target: "/workspace", selection, onOutputChunk: () => ++calls === 1 ? output : Promise.reject(Error("synthetic persistence failure")),
    onUnexpectedOutput: notice => notices.push(notice) });
  const pending = adapter.sendMessage({ childId: "output-rejection", ...session, text: "first" });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(calls, 1); assert.equal(settled, false); } finally { resolveOutput(); }
  const first = await pending;
  assert.equal(first.turnComplete, true);
  assert.equal(calls, 1);
  f.emitLate();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, [{ reason: "BETWEEN_TURNS_OUTPUT", jobId: session.jobId }]);
  assert.equal(calls, 1);
  const followUp = await adapter.sendMessage({ childId: "output-rejection", ...session,
    jobId: first.nextJobId, text: "follow-up" });
  assert.equal(calls, 2);
  assert.equal(followUp.turnComplete, false);
});
test("MiMo drains accepted output before releasing a failed prompt", async () => {
  const f = fixture({ promptStopReason: "max_tokens" });
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  let resolveOutput;
  const output = new Promise(resolve => { resolveOutput = resolve; });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "failed-output", targetMode: "read-only",
      target: "/workspace", selection: { modelId: MIMO_MODELS[0], effortId: "high",
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision },
      onOutputChunk: () => output });
    const pending = adapter.sendMessage({ childId: "failed-output", ...session, text: "test" });
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    resolveOutput();
    const result = await pending;
    assert.equal(result.turnComplete, false);
    assert.equal(result.terminalSummary.outcome, "FAILED");
    assert.equal(result.sessionClosed, true);
    assert.equal(result.cleanupComplete, true);
  } finally {
    resolveOutput();
    await adapter.shutdown();
  }
});
test("MiMo High sessions accept host-normalized public catalog revisions only", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "mimo-host-catalog-"));
  const f = fixture();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  try {
    const pending = await adapter.readinessCheck();
    assert.equal(pending.eligible, false);
    assert.equal(pending.status, "model-discovery-required");
    const refreshed = await host.refreshAgentModels({ kind: "mimo" });
    assert.equal(refreshed.ok, true, refreshed.error);
    const discoveryModes = f.frames.filter(frame => frame.method === "session/set_config_option" &&
      frame.params.configId === "mode");
    assert.equal(discoveryModes.length, 0, 'listing the catalog needs no per-model admission probes');
    assert.deepEqual(
      refreshed.json.modelOptions.map(model => [model.id, model.effortOptions.map(effort => effort.id)]),
      MIMO_MODELS.map(modelId => [modelId, ["high"]]),
    );
    assert.ok(refreshed.json.modelOptions.every(model => !Object.hasOwn(model, "wireValues")));
    const ready = await adapter.readinessCheck();
    assert.equal(ready.catalogRevision, refreshed.json.catalogRevision);
    for (const modelId of MIMO_MODELS) {
      const selection = { modelId, effortId: "high", catalogRevision: refreshed.json.catalogRevision,
        runtimeRevision: refreshed.json.runtimeRevision };
      const childId = "host-catalog-" + modelId;
      const session = await adapter.createSession({ childId, targetMode: "read-only", target: "/workspace", selection });
      assert.equal(session.observedModelId, modelId);
      assert.equal(session.observedEffortId, "high");
      assert.equal(f.frames.filter(frame => frame.method === "session/set_config_option" &&
        frame.params.configId === "model").at(-1).params.value, modelId + "/high");
      assert.equal(f.frames.filter(frame => frame.method === "session/set_config_option" &&
        frame.params.configId === "mode").at(-1).params.value, "build");
      assert.equal((await adapter.cancel({ childId, ...session })).reconciled, true);
      const before = f.launches;
      await assert.rejects(adapter.createSession({ childId: childId + "-stale", targetMode: "read-only",
        target: "/workspace", selection: { ...selection, catalogRevision: "0".repeat(64) } }), /EXACT_READ/);
      await assert.rejects(adapter.createSession({ childId: childId + "-writer", targetMode: "isolated-worktree",
        target: "/workspace", selection }), /EXACT_READ/);
      assert.equal(f.launches, before, "stale revisions and writable targets must fail before transport creation");
    }
    assert.equal(f.prompts, 0);
  } finally {
    assert.equal((await host.shutdown()).confirmedEmpty, true);
    await rm(rootDir, { recursive: true, force: true });
  }
});
test('MiMo opens a session with the advertised selected effort', async () => {
  const f = fixture({ modelEfforts: ['low', 'high'] });
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: MIMO_MODELS[0], effortId: 'low', catalogRevision: ready.catalogRevision,
      runtimeRevision: ready.runtimeRevision };
    const session = await adapter.createSession({ childId: 'low-effort', targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(session.observedEffortId, 'low');
    assert.equal(f.launchOptions.at(-1).effortId, 'low');
    assert.equal(f.frames.filter(frame => frame.method === 'session/set_config_option' && frame.params.configId === 'model').at(-1).params.value,
      MIMO_MODELS[0] + '/low');
    assert.equal((await adapter.cancel({ childId: 'low-effort', ...session })).reconciled, true);
  } finally { await adapter.shutdown(); }
});

test("MiMo forwards selected host diagnostics to its project runtime", async () => {
  const f = fixture(), diagnostics = { request: async () => ({}), close: async () => ({ closed: true }) };
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    await adapter.createSession({ childId: "diagnostics", targetMode: "read-only", target: "/workspace",
      projectRoot: "/fixture/project", diagnostics,
      selection: { modelId: MIMO_MODELS[0], effortId: "high", catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } });
    assert.equal(f.launchOptions.at(-1).diagnostics, diagnostics);
  } finally { await adapter.shutdown(); }
});

// A local stand-in for the MiMo CLI. It answers the catalog and version probes,
// and its ACP mode starts the MCP servers it is given and records their tools.
const FAKE_MIMO_CLI = `#!/usr/bin/python3 -I
import json, os, subprocess, sys
MODELS = ${JSON.stringify(MIMO_MODELS)}
if sys.argv[1:] == ['--version']:
    print('0.0.0-fixture'); sys.exit(0)
if sys.argv[1:2] == ['models']:
    for model in MODELS:
        provider, name = model.split('/')
        print(model)
        print(json.dumps({'id': name, 'providerID': provider, 'variants': {'high': {'reasoningEffort': 'high'}}}))
    sys.exit(0)
if sys.argv[1:2] != ['acp']:
    sys.exit(2)
clients = []
def list_tools(server):
    env = dict(os.environ, **{row['name']: row['value'] for row in server.get('env', [])})
    client = subprocess.Popen([server['command'], *server.get('args', [])], env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
    clients.append(client)
    def send(frame): client.stdin.write(json.dumps({'jsonrpc': '2.0', **frame}) + '\\n')
    def call(number, method, params):
        send({'id': number, 'method': method, 'params': params})
        for line in client.stdout:
            frame = json.loads(line)
            if frame.get('id') == number: return frame['result']
        raise RuntimeError('MCP server closed')
    call(1, 'initialize', {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'mimo-fixture', 'version': '1'}})
    send({'method': 'notifications/initialized'})
    return [tool['name'] for tool in call(2, 'tools/list', {})['tools']]
for line in sys.stdin:
    frame = json.loads(line)
    if 'id' not in frame or 'method' not in frame: continue
    reply = {'jsonrpc': '2.0', 'id': frame['id']}
    if frame['method'] == 'initialize':
        reply['result'] = {'protocolVersion': 1, 'agentCapabilities': {'sessionCapabilities': {'close': {}}}, 'authMethods': []}
    elif frame['method'] == 'session/new':
        try:
            tools = [name for server in frame['params']['mcpServers'] for name in list_tools(server)]
            with open(os.path.join(os.environ['HOME'], 'fixture-tools.json'), 'w') as out: json.dump(tools, out)
            reply['result'] = {'sessionId': 'fixture-session'}
        except Exception as error:
            reply['error'] = {'code': -32603, 'message': type(error).__name__}
    elif frame['method'] == 'session/close':
        reply['result'] = {}
    else:
        reply['error'] = {'code': -32601, 'message': 'unsupported fixture method'}
    print(json.dumps(reply), flush=True)
`;

// The installed CLI and the owner's profile are used only by explicit opt-in.
const realMimo = process.env.CODEX_MIMO_NATIVE_PREPARATION === "1";
const mimoVariants = [
  { label: "a local fixture CLI", real: false, skip: false },
  { label: "the installed CLI", real: true, skip: realMimo ? false : "requires CODEX_MIMO_NATIVE_PREPARATION=1" },
];
// Source-only resolution accepts the Desktop Node or a mise install, and a CI
// runner has neither. This fixture core supplies the Node running the tests;
// the project-tools server still checks it against the pinned digests.
async function mimoFixtureCore(directory) {
  const real = name => JSON.stringify(pathToFileURL(path.join(coreDir, name)).href);
  await mkdir(directory);
  await writeFile(path.join(directory, "stdio-transport.mjs"), `export * from ${real("stdio-transport.mjs")};\n`);
  await writeFile(path.join(directory, "project-tools-transport.mjs"),
    `import { createProjectToolsTransport as create } from ${real("project-tools-transport.mjs")};
export const createProjectToolsTransport = (Transport, options, tools) =>
  create(Transport, options, { ...tools, node: process.execPath });
`);
  return directory;
}
async function mimoCliRuntime(t, { real }) {
  if (real) return { runtime: createMimoRuntime({ featureDir, coreDir }), selection: {} };
  const probe = spawnSync("/usr/bin/bwrap", ["--unshare-user", "--ro-bind", "/", "/", "--", "/usr/bin/true"], { timeout: 5000 });
  if (probe.status !== 0) { t.skip("Bubblewrap user namespaces are unavailable"); return null; }
  const home = await mkdtemp(path.join(os.tmpdir(), "mm-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) {
    const previousHome = process.env.HOME;
    process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
    t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  }
  const fixtureCore = await mimoFixtureCore(path.join(home, "core"));
  const bin = path.join(home, ".local/bin"), auth = path.join(home, ".local/share/mimocode");
  for (const directory of [bin, auth, path.join(home, ".cache/codex-desktop-dev")]) await mkdir(directory, { recursive: true });
  await writeFile(path.join(bin, "mimo"), FAKE_MIMO_CLI, { mode: 0o755 });
  await writeFile(path.join(auth, "auth.json"), JSON.stringify({ xiaomi: { type: "api", key: "fixture-key",
    metadata: { base_url: MIMO_API_BASE } } }), { mode: 0o600 });
  return { runtime: createMimoRuntime({ featureDir, coreDir: fixtureCore, home, env: { PATH: `${bin}:/usr/bin:/bin`, LANG: "C.UTF-8" } }),
    selection: { modelId: MIMO_MODELS[0], effortId: "high" } };
}
async function assertMimoTools(instance, { real }) {
  if (real) return;
  const tools = JSON.parse(await readFile(path.join(instance.usageHome, "fixture-tools.json"), "utf8"));
  assert.ok(tools.includes("shell"), tools.join());
  assert.ok(tools.includes("host_diagnostics"), tools.join());
}

for (const variant of mimoVariants) test(`the MiMo writer exposes managed tools and selected diagnostics with ${variant.label}`, { timeout: 30000, skip: variant.skip }, async t => {
  const cli = await mimoCliRuntime(t, variant);
  if (!cli) return;
  const { runtime, selection } = cli;
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "mimo-write-project-"));
  await mkdir(path.join(projectRoot, ".git"));
  let instance, core, job;
  t.after(async () => {
    if (core && job) await core.release(job.jobId).catch(() => {});
    core?.shutdown();
    if (instance) await instance.transport.reap({ allowEscalated: true }).catch(() => {});
    await runtime.shutdown();
    await rm(projectRoot, { recursive: true, force: true });
  });
  const proof = await runtime.verifyRuntime();
  if (variant.real && !proof.eligible) { t.skip("retained MiMo runtime is unavailable"); return; }
  assert.equal(proof.eligible, true, proof.reason);
  instance = await runtime.createConfinedTransport({ targetMode: "isolated-worktree", target: projectRoot,
    projectRoot, worktree: { path: projectRoot, lifecycleState: "active" }, ...selection, discovery: true,
    diagnostics: { request: async () => ({ ok: true }), close: async () => ({ closed: true }) } });
  assert.equal(instance.runtimeRevision, proof.runtimeRevision, 'a launch names the runtime it verified');
  const config = JSON.parse(await readFile(path.join(instance.usageHome, '.config/mimocode/mimocode.json'), 'utf8'));
  assert.equal(config.permission.bash_delete, 'ask');
  assert.equal(instance.transport.projectToolsEnabled, true);
  assert.equal(instance.transport.projectToolsDiagnosticsEnabled, true);
  const { AcpControlCore } = await import("../../scripts/acp/core.mjs");
  core = new AcpControlCore({ transport: instance.transport, connectionId: "mimo-offline-writer-test",
    coreInstanceId: "mimo-offline-writer-test", clock: { schedule: setTimeout, cancel: clearTimeout },
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"] });
  await core.initialize();
  job = await core.createSession({ cwd: "/workspace" });
  assert.ok(job.sessionId);
  assert.equal(instance.brokerSnapshot().requests, 0);
  await assertMimoTools(instance, variant);
});

for (const variant of mimoVariants) test(`the MiMo runtime accepts the managed project server without a provider prompt with ${variant.label}`, { timeout: 30000, skip: variant.skip }, async t => {
  const cli = await mimoCliRuntime(t, variant);
  if (!cli) return;
  const { runtime, selection } = cli;
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "mimo-project-"));
  let instance, core, job;
  t.after(async () => {
    if (core && job) await core.release(job.jobId).catch(() => {});
    core?.shutdown();
    if (instance) await instance.transport.reap({ allowEscalated: true }).catch(() => {});
    await runtime.shutdown();
    await rm(projectRoot, { recursive: true, force: true });
  });
  const proof = await runtime.verifyRuntime();
  if (variant.real && !proof.eligible) { t.skip("retained MiMo runtime is unavailable"); return; }
  assert.equal(proof.eligible, true, proof.reason);
  instance = await runtime.createConfinedTransport({ targetMode: "read-only", target: "/workspace",
    projectRoot, ...selection, discovery: true,
    diagnostics: { request: async () => ({ ok: true }), close: async () => ({ closed: true }) } });
  assert.equal(instance.transport.projectToolsEnabled, true);
  assert.equal(instance.transport.projectToolsDiagnosticsEnabled, true);
  const { AcpControlCore } = await import("../../scripts/acp/core.mjs");
  core = new AcpControlCore({ transport: instance.transport, connectionId: "mimo-offline-project-test",
    coreInstanceId: "mimo-offline-project-test", clock: { schedule: setTimeout, cancel: clearTimeout },
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"] });
  await core.initialize();
  job = await core.createSession({ cwd: "/workspace" });
  assert.ok(job.sessionId);
  assert.equal(instance.brokerSnapshot().requests, 0);
  await assertMimoTools(instance, variant);
  // The CLI catches MCP startup errors internally. Verify it actually kept
  // the managed stdio client alive instead of only accepting session/new.
  const children = [instance.transport.identity.pid], seen = new Set();
  let managedClient = false;
  while (children.length) {
    const pid = children.shift();
    if (!Number.isSafeInteger(pid) || seen.has(pid)) continue;
    seen.add(pid);
    try {
      const command = await readFile(`/proc/${pid}/cmdline`);
      if (command.subarray(0, command.indexOf(0)).toString() === "/opt/acp-project-tools/client") managedClient = true;
      const raw = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8");
      children.push(...raw.trim().split(/\s+/).filter(Boolean).map(Number));
    } catch { /* A short-lived process may exit during enumeration. */ }
  }
  assert.equal(managedClient, true, "MiMo must start its managed MCP client");
});

test("MiMo captures its session usage before cleanup", async () => {
  const f = fixture({ usageHome: "/fixture/mimo-home" });
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const responses = [];
    const session = await adapter.createSession({ childId: "usage", targetMode: "read-only", target: "/workspace",
      onPromptResponse: value => responses.push(value),
      selection: { modelId: MIMO_MODELS[0], effortId: "high", catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } });
    let locator;
    const result = await adapter.sendMessage({ childId: "usage", ...session, text: "test",
      captureUsageArtifact: async value => { locator = value; return { tokens: { outputTokens: 20, source: "agent-artifact" } }; } });
    assert.deepEqual(locator, { agentKind: "mimo", root: "/fixture/mimo-home", sessionId: session.sessionId });
    assert.equal(result.usageCaptured.tokens.outputTokens, 20);
    assert.deepEqual(result.usageArtifact, locator);
    assert.equal(responses.length, 1);
    assert.equal(responses[0].wireStopReason, "end_turn");
  } finally { await adapter.shutdown(); }
});

test("MiMo captures failed prompt usage before releasing its session", async () => {
  const f = fixture({ usageHome: "/fixture/mimo-home", onBeginPrompt() { throw Error("prompt failed"); } });
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: "failed-usage", targetMode: "read-only", target: "/workspace",
      selection: { modelId: MIMO_MODELS[0], effortId: "high", catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } });
    const captured = { tokens: { outputTokens: 20, source: "agent-artifact" },
      cost: { amount: 0.02, source: "estimated", observedAt: "2026-11-06T10:00:00.000Z" } };
    await assert.rejects(adapter.sendMessage({ childId: "failed-usage", ...session, text: "test",
      captureUsageArtifact: async locator => {
        assert.deepEqual(locator, { agentKind: "mimo", root: "/fixture/mimo-home", sessionId: session.sessionId });
        return captured;
      } }), error => {
      assert.match(error.message, /prompt failed/);
      assert.deepEqual(error.usageCaptured, captured);
      assert.equal(error.sessionClosed, true);
      return true;
    });
  } finally { await adapter.shutdown(); }
});
test("MiMo adapter binds native model/High and build echoes; follow-up and cancellation keep ownership", async () => {
  for (const hold of [false, true]) {
    const f = fixture({ hold }),
      adapter = await createMimoAdapter({
        featureDir,
        coreDir,
        runtime: f.runtime,
      });
    try {
      const discovery = await adapter.discoverModelOptions();
      assert.equal(discovery.refreshed, true, discovery.reason);
      assert.equal(f.prompts, 0);
      const inventory = await adapter.readinessCheck(),
        selection = {
          modelId: MIMO_MODELS[0],
          effortId: "high",
          catalogRevision: inventory.catalogRevision,
          runtimeRevision: inventory.runtimeRevision,
        };
      await assert.rejects(
        adapter.createSession({
          childId: "bad",
          targetMode: "isolated-worktree",
          target: "/workspace",
          selection,
        }),
        /EXACT_READ/,
      );
      const session = await adapter.createSession({
        childId: "child",
        targetMode: "read-only",
        target: "/workspace",
        selection,
      });
      const send = adapter.sendMessage({
        childId: "child",
        ...session,
        text: "fixture",
      });
      if (hold) {
        while (!f.prompts)
          await new Promise((resolve) => setTimeout(resolve, 1));
        const cancelled = await adapter.cancel({
          childId: "child",
          ...session,
        });
        assert.equal(cancelled.reconciled, true);
        assert.equal(cancelled.cancelled, true);
        assert.deepEqual(cancelled.descendants, []);
        const terminal = await send;
        assert.equal(terminal.turnComplete, false);
        assert.equal(
          mimoCancellationComplete(JSON.parse(terminal.originalTerminalJson)),
          true,
        );
      } else {
        const first = await send;
        assert.equal(first.turnComplete, true);
        assert.equal(first.messages[0].text, "synthetic reply");
        assert.equal(
          (
            await adapter.sendMessage({
              childId: "child",
              ...session,
              jobId: first.nextJobId,
              text: "follow-up",
            })
          ).turnComplete,
          true,
        );
        f.change();
        assert.equal((await adapter.readinessCheck()).eligible, false);
      }
    } finally {
      assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    }
  }
  const f = fixture({ wrongEcho: true }),
    adapter = await createMimoAdapter({
      featureDir,
      coreDir,
      runtime: f.runtime,
    });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    await assert.rejects(adapter.createSession({ childId: 'wrong-echo', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: MIMO_MODELS[1], effortId: 'high', catalogRevision: ready.catalogRevision,
        runtimeRevision: ready.runtimeRevision } }), /confirm the requested config value|ECHO/);
    assert.equal(f.prompts, 0);
  } finally {
    await adapter.shutdown();
  }
});





test("MiMo disables CLI Git bookkeeping in both sandbox modes without weakening mounts", async (t) => {
  const project = await mkdtemp(path.join(os.tmpdir(), "mimo-git-startup-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const worktree = { path: "/exact/clone", lifecycleState: "active" };
  for (const options of [{ targetMode: "read-only", target: "/workspace" },
    { targetMode: "isolated-worktree", target: worktree.path, worktree }]) {
    const args = mimoSandboxArgs("/retained/mimo", "/private/run", project, options);
    const flag = args.indexOf("MIMOCODE_DISABLE_GIT");
    assert.equal(args.filter(value => value === "MIMOCODE_DISABLE_GIT").length, 1);
    assert.equal(args[flag - 1], "--setenv");
    assert.equal(args[flag + 1], "true");
    assert.ok(flag < args.indexOf("--"));
    assert.ok(args.includes("--unshare-net"));
    assert.ok(args.includes("--disable-userns"));
    assert.ok(args.includes("--clearenv"));
    if (options.targetMode === "read-only") assert.ok(args.some((value, index) =>
      value === "--ro-bind" && args[index + 1] === project && args[index + 2] === "/workspace"));
    else assert.ok(args.some((value, index) => value === "--ro-bind" &&
      args[index + 1] === worktree.path + "/.git" && args[index + 2] === "/workspace/.git"));
  }
});

test("MiMo sandbox binds only an active exact clone and protects its Git metadata", async () => {
  const worktree = { path: "/exact/clone", lifecycleState: "active" };
  const args = mimoSandboxArgs("/retained/mimo", "/private/run", null, { targetMode: "isolated-worktree", target: worktree.path, worktree });
  assert.ok(args.some((value, index) => value === "--bind" && args[index + 1] === worktree.path && args[index + 2] === "/workspace"));
  assert.ok(args.some((value, index) => value === "--ro-bind" && args[index + 1] === worktree.path + "/.git" && args[index + 2] === "/workspace/.git"));
  for (const invalid of [{ target: "/workspace", worktree }, { target: worktree.path, worktree: null },
    { target: worktree.path, worktree: { ...worktree, lifecycleState: "unavailable" } }])
    assert.throws(() => mimoSandboxArgs("/retained/mimo", "/private/run", null, { targetMode: "isolated-worktree", ...invalid }), /EXACT_ISOLATED/);
});

test("MiMo cancellation before prompt dispatch and active shutdown both clean their exact session", async () => {
  for (const early of [true, false]) {
    const f = fixture({ hold: true });
    const adapter = await createMimoAdapter({
      featureDir, coreDir, runtime: f.runtime,
    });
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({
      childId: "shutdown", targetMode: "read-only", target: "/workspace",
      selection: {
        modelId: MIMO_MODELS[0], effortId: "high",
        catalogRevision: ready.catalogRevision,
        runtimeRevision: ready.runtimeRevision,
      },
    });
    const pending = adapter.sendMessage({
      childId: "shutdown", ...session, text: "synthetic held prompt",
    }).then(result => ({ result }), error => ({ error }));
    if (early) {
      const cancel = await adapter.cancel({ childId: "shutdown", ...session });
      assert.equal(cancel.reconciled, true);
      assert.equal(cancel.cancelled, false);
      assert.match((await pending).error.message, /PROMPT_RETIRED/);
      assert.equal(f.prompts, 0);
    } else {
      while (!f.prompts) await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    if (!early) assert.equal((await pending).result.cancelled, true);
  }
});

test("MiMo adapter preserves prompt outcomes when drain fails", { timeout: 5000 }, async (t) => {
  for (const scenario of ["prompt error", "confirmed cancellation", "successful prompt"]) {
    await t.test(scenario, async (t) => {
      const childId = scenario.replaceAll(" ", "-");
      const drainError = Error("MIMO_PROVIDER_REQUEST_STILL_ACTIVE");
      let cleanupProven = true;
      const f = fixture({
        hold: scenario === "confirmed cancellation",
        async onEndPrompt() { throw drainError; },
        onReap: () => ({ status: "CONFIRMED_EMPTY", runRootRemoved: cleanupProven }),
      });
      const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
      t.after(async () => {
        cleanupProven = true;
        await adapter.shutdown();
      });
      assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      const ready = await adapter.readinessCheck();
      const session = await adapter.createSession({
        childId,
        targetMode: "read-only",
        target: "/workspace",
        selection: {
          modelId: MIMO_MODELS[0],
          effortId: "high",
          catalogRevision: ready.catalogRevision,
          runtimeRevision: ready.runtimeRevision,
        },
      });
      const prompt = { childId, ...session, text: "Inspect the workspace" };
      if (scenario === "prompt error") {
        await assert.rejects(adapter.sendMessage({ ...prompt, text: [] }), {
          code: "INVALID_REQUEST",
          promptDrainError: drainError.message,
        });
      } else if (scenario === "confirmed cancellation") {
        const pending = adapter.sendMessage(prompt);
        while (!f.prompts && !t.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1));
        assert.ok(f.prompts);
        const [cancel, result] = await Promise.all([
          adapter.cancel({ childId, ...session }),
          pending,
        ]);
        assert.equal(cancel.cancelled, true);
        assert.equal(cancel.promptDrainError, drainError.message);
        assert.equal(result.cancelled, true);
        assert.equal(result.cleanupComplete, true);
        assert.equal(result.promptDrainError, drainError.message);
        assert.equal(mimoCancellationComplete(JSON.parse(result.originalTerminalJson)), true);
      } else {
        cleanupProven = false;
        const completed = await adapter.sendMessage(prompt);
        assert.equal(completed.sessionClosed, false);
        assert.equal(completed.turnComplete, false);
        assert.equal(completed.terminalSummary.outcome, "SUCCEEDED");
        assert.equal(completed.promptDrainError, drainError.message);
        assert.ok(completed.messages.length > 0, "the completed provider reply survives the drain error");
        await assert.rejects(adapter.sendMessage(prompt), /MIMO_PROMPT_OWNERSHIP_REQUIRED/);
      }
    });
  }
});

test("MiMo cleanup never upgrades an end_turn-after-cancel race into complete cancellation", async () => {
  const f = fixture({ hold: true, cancelStopReason: "end_turn" });
  const adapter = await createMimoAdapter({
    featureDir,
    coreDir,
    runtime: f.runtime,
  });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const inventory = await adapter.readinessCheck();
    const session = await adapter.createSession({
      childId: "cancel-race",
      targetMode: "read-only",
      target: "/workspace",
      selection: {
        modelId: MIMO_MODELS[0],
        effortId: "high",
        catalogRevision: inventory.catalogRevision,
        runtimeRevision: inventory.runtimeRevision,
      },
    });
    const pending = adapter.sendMessage({
      childId: "cancel-race",
      ...session,
      text: "synthetic cancellation race",
    });
    while (!f.prompts) await new Promise((resolve) => setTimeout(resolve, 1));
    const cancellation = await adapter.cancel({
      childId: "cancel-race",
      ...session,
    });
    const result = await pending;
    assert.equal(cancellation.reconciled, true);
    assert.equal(cancellation.cancelled, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.cleanupComplete, true);
    const terminal = JSON.parse(result.originalTerminalJson);
    assert.equal(terminal.completeness, "INCOMPLETE");
    assert.equal(terminal.reason, "CANCEL_RACE_UNRECONCILED");
    assert.equal(mimoCancellationComplete(terminal), false);
    assert.equal(
      mimoCancellationComplete({ ...terminal, completeness: "COMPLETE" }),
      false,
    );
    assert.equal(mimoCancellationComplete(null), false);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});


test("MiMo sends in a selected isolated worktree without a qualification controller", async () => {
  const f = fixture();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  const worktree = { path: "/exact/host-owned-clone", lifecycleState: "active" };
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: MIMO_MODELS[0], effortId: "high",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const session = await adapter.createSession({ childId: "writer", targetMode: "isolated-worktree",
      target: worktree.path, worktree, selection });
    assert.equal(f.frames.filter(frame => frame.method === "session/set_config_option" &&
      frame.params.configId === "mode").at(-1).params.value, "build");
    const result = await adapter.sendMessage({ childId: "writer", ...session, text: "update the project" });
    assert.equal(result.turnComplete, true);
    assert.equal(f.prompts, 1);
    assert.equal((await adapter.cancel({ childId: "writer", ...session, jobId: result.nextJobId })).reconciled, true);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("MiMo can resume a prior sessionId without a new session/new", async () => {
  const f = fixture();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime: f.runtime });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: MIMO_MODELS[0], effortId: "high",
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: "mimo-resume-source", targetMode: "read-only",
      target: "/workspace", selection });
    const resumed = await adapter.resumeSession({ childId: "mimo-resume-target", sessionId: first.sessionId,
      targetMode: "read-only", target: "/workspace", selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    const result = await adapter.sendMessage({ childId: "mimo-resume-target", ...resumed, text: "follow-up" });
    assert.equal(result.turnComplete, true);
    await assert.rejects(adapter.resumeSession({ childId: "mimo-resume-bad", sessionId: "",
      targetMode: "read-only", target: "/workspace", selection }), /prior sessionId/);
    const staleResume = { childId: "mimo-resume-stale", sessionId: "saved-session", targetMode: "read-only", target: "/workspace",
      selection: { ...selection, runtimeRevision: "f".repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /MIMO_EXACT_READ_SELECTION_REQUIRED/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});
