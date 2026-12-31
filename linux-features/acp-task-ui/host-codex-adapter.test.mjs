import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { beforeTransportRefusal, isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { beforePromptWriteRefusal } from "../../scripts/acp/core.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { rpcError } from "../../scripts/acp/protocol-v1.mjs";
import { createCodexReadOnlyAdapter } from "./host-codex-adapter.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);
const offered = [{ id: "gpt-6-luna", label: "Luna",
  effortOptions: [{ id: "low", label: "Low" }] }];

test("an isolated Codex writer releases the host gate before ACP initialization", async () => {
  const order = [];
  let writerInitializeCalls = 0;
  let writerLaunch = null;
  let omitWriterScope = false;
  const config = (mode = 'agent') => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
      options: [{ value: mode, name: mode === 'agent' ? 'Agent' : 'Read only' }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: 'gpt-6-luna', options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select',
      currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
  ];
  const makeTransport = (mode = 'agent') => {
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    const wire = {
      send: frame => pair.agent.send(frame),
      close: reason => pair.agent.close(reason),
      onMessage: handler => pair.agent.onMessage(frame => handler(frame)),
    };
    const agent = new ScriptedAgent(wire, { handlers: {
      initialize(frame, helpers) {
        if (mode === 'agent') writerInitializeCalls += 1;
        order.push('initialize');
        helpers.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } });
      },
      'session/new'(frame, helpers) {
        helpers.sendResult(frame.id, { sessionId: 'scope-fixture', configOptions: config(mode) });
      },
      'session/resume'(frame, helpers) {
        helpers.sendResult(frame.id, { configOptions: config(mode) });
      },
      'session/set_config_option'(frame, helpers) {
        helpers.sendResult(frame.id, { configOptions: config(mode) });
      },
      'session/close'(frame, helpers) { helpers.sendResult(frame.id, {}); },
    } });
    return { pair, agent };
  };
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace',
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async options => {
      const made = makeTransport(options?.targetMode === 'isolated-worktree' ? 'agent' : 'read-only');
      if (options?.targetMode !== 'isolated-worktree')
        return { confined: true, transport: made.pair.client, _agent: made.agent };
      assert.equal(options.writerScopeAuthority.schema, 1);
      assert.match(options.writerScopeAuthority.generationId, /^grant_[a-f0-9]{32}$/u);
      if (omitWriterScope)
        return { confined: true, transport: made.pair.client, _agent: made.agent };
      const generation = {
        schema: 1,
        scopeId: `scope_${'1'.repeat(32)}`,
        scopeDigest: '2'.repeat(64),
      };
      writerLaunch = {
        generation,
        release: async () => {
          assert.equal(writerInitializeCalls, 0, 'ACP initialization must wait for gate release');
          order.push('release');
          return { ok: true, writeCompleted: true, intentRecorded: true,
            authoritative: false, noExecutionProven: false };
        },
        observe: async () => ({ schema: 1, scopeId: generation.scopeId,
          scopeDigest: generation.scopeDigest, closed: true, completeScope: false,
          authoritative: false }),
        snapshot: () => generation,
        retire: async () => ({ ok: true, retired: true, authoritative: false }),
      };
      return { confined: true, transport: made.pair.client,
        writerScopeController: writerLaunch, _agent: made.agent };
    },
  });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const worktree = { path: '/workspace', lifecycleState: 'active', ownerEpoch: 1,
      rootIdentity: '1:2', gitIdentity: '1:3', objectsIdentity: '1:4' };
    const session = await adapter.createSession({
      childId: 'codex_scope', parentTaskId: 'task_1', targetMode: 'isolated-worktree',
      target: '/workspace', worktree,
      writerScopeAuthority: { schema: 1, generationId: `grant_${'a'.repeat(32)}`,
        isCurrent: () => true },
      selection: { modelId: 'gpt-6-luna', effortId: 'low',
        runtimeRevision: revision, catalogRevision: ready.catalogRevision },
    });
    assert.deepEqual(order.slice(-2), ['release', 'initialize']);
    assert.deepEqual(session.writerScopeGeneration, writerLaunch.generation);
    const lifecycle = await session.observeWriterScope();
    assert.equal(lifecycle.closed, true);
    assert.equal(lifecycle.authoritative, false);
    omitWriterScope = true;
    await assert.rejects(() => adapter.createSession({
      childId: 'codex_scope_missing', parentTaskId: 'task_1', targetMode: 'isolated-worktree',
      target: '/workspace', worktree: { ...worktree },
      writerScopeAuthority: { schema: 1, generationId: `grant_${'b'.repeat(32)}`,
        isCurrent: () => true },
      selection: { modelId: 'gpt-6-luna', effortId: 'low',
        runtimeRevision: revision, catalogRevision: ready.catalogRevision },
    }), /ACP_WRITER_SCOPE_UNAVAILABLE/u);
  } finally {
    await adapter.shutdown();
  }
});

test('Codex permits only bound host MCP tools once during the current turn', async () => {
  for (const [enabled, diagnosticsEnabled] of [[true, false], [true, true], [false, true], [false, false]]) {
    const pending = new Map(), agents = [], decisions = [], cancelledDecisions = [], launches = []; let turn = 0, pendingPrompt = null, markActive;
    const diagnostics = Object.freeze({ request: async () => ({ ok: false }), close: async () => ({ closed: true }) });
    const active = new Promise(resolve => { markActive = resolve; });
    const config = () => [
      { id: 'mode', name: 'Mode', type: 'select', currentValue: 'read-only', options: [{value:'read-only',name:'Read only'}] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-6-luna', options: [{value:'gpt-6-luna',name:'Luna'}] },
      { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{value:'low',name:'Low'}] },
    ];
    const adapter = await createCodexReadOnlyAdapter({featureDir,coreDir,
      runtimeRole:{roleId:'codex-readonly-contributor',runtimeRevision:revision},
      verifyRuntime:async()=>({prerequisitesVerified:true,runtimeRevision:revision}),
      resolveReadOnlyTarget:async()=>'/workspace',shutdownRuntime:async()=>({confirmedEmpty:true}),
      createConfinedTransport:async(options)=>{
        launches.push(options);
        const pair=createInMemoryTransportPair();pair.client.projectToolsEnabled=enabled;
        pair.client.projectToolsDiagnosticsEnabled=diagnosticsEnabled;
        pair.client.reap=async()=>({status:'CONFIRMED_EMPTY'});
        const wire={send:f=>pair.agent.send(f),close:r=>pair.agent.close(r),onMessage:handler=>pair.agent.onMessage(frame=>{
          handler(frame);if(pending.has(frame.id)){pending.get(frame.id)(frame);pending.delete(frame.id);}
        })};
        const agent=new ScriptedAgent(wire,{handlers:{
          'session/new'(f,a){a.sendResult(f.id,{sessionId:'mcp-fixture',configOptions:config()});},
          'session/set_config_option'(f,a){a.sendResult(f.id,{configOptions:config()});},
          'session/close'(f,a){a.sendResult(f.id,{});},
          'session/cancel'(f,a){
            void(async()=>{
              const response=new Promise(resolve=>pending.set('cancel-late',resolve));
              a.sendRaw({jsonrpc:'2.0',id:'cancel-late',method:'session/request_permission',params:{sessionId:'mcp-fixture',
                _meta:{is_mcp_tool_approval:true},toolCall:{toolCallId:'cancel-bound',kind:'execute',status:'pending'},
                options:[{optionId:'allow',name:'Allow once',kind:'allow_once'},{optionId:'reject',name:'Reject',kind:'reject_once'}]}});
              cancelledDecisions.push((await response).result.outcome);
              a.sendResult(pendingPrompt.id,{stopReason:'cancelled'});
            })().catch(error=>{agent.errors.push(error);agent.close('synthetic cancellation failure');});
          },
          'session/prompt'(f,a){
            void(async()=>{
              const thisTurn=++turn;
              if(thisTurn===3){pendingPrompt=f;
                a.sendNotification('session/update',{sessionId:'mcp-fixture',update:{sessionUpdate:'tool_call',
                  toolCallId:'cancel-bound',title:'Host MCP tool',kind:'execute',status:'in_progress',
                  _meta:{is_mcp_tool_call:true},rawInput:{server:'codex-project-tools',tool:'shell',arguments:{command:'pwd'}}}});
                markActive();return;
              }
              const cases=thisTurn===1?[
                {id:'shell',tool:'shell',allow:true},{id:'shell',tool:'shell',replay:true,allow:false},
                {id:'search',tool:'web_search',allow:true},
                {id:'diagnostics',tool:'host_diagnostics',allow:diagnosticsEnabled},
                {id:'diagnostics',tool:'host_diagnostics',replay:true,allow:false},
                {id:'diagnostics-foreign',tool:'host_diagnostics',server:'other',allow:false},
                {id:'diagnostics-changed',tool:'host_diagnostics',permissionInput:{server:'other'},allow:false},
                {id:'diagnostics-ambiguous',tool:'host_diagnostics',ambiguous:true,allow:false},
                {id:'foreign',tool:'shell',server:'other',allow:false},
                {id:'unknown',tool:'unknown',allow:false},{id:'completed',tool:'shell',completed:true,allow:false},
                {id:'untyped',tool:'shell',typed:false,allow:false},{id:'ambiguous',tool:'shell',ambiguous:true,allow:false},
                {id:'native',tool:'shell',mcp:false,allow:false},
                {id:'changed-request',tool:'shell',permissionInput:{server:'other'},allow:false},
                {id:'edit-request',tool:'shell',permissionKind:'edit',allow:false},
              ]:[{id:'shell',tool:'shell',replay:true,allow:false},{id:'shell',tool:'shell',allow:true}];
              for(const item of cases){
                const update={sessionUpdate:'tool_call',toolCallId:item.id,title:'Host MCP tool',kind:'execute',status:'in_progress',
                  _meta:{is_mcp_tool_call:item.mcp!==false},rawInput:{server:item.server??'codex-project-tools',tool:item.tool,arguments:{command:'pwd'}}};
                if(!item.replay)a.sendNotification('session/update',{sessionId:'mcp-fixture',update});
                if(item.completed)a.sendNotification('session/update',{sessionId:'mcp-fixture',update:{sessionUpdate:'tool_call_update',toolCallId:item.id,status:'completed'}});
                const id=thisTurn+'-'+item.id,response=new Promise(resolve=>pending.set(id,resolve));
                a.sendRaw({jsonrpc:'2.0',id,method:'session/request_permission',params:{sessionId:'mcp-fixture',
                  _meta:{is_mcp_tool_approval:item.typed!==false},toolCall:{toolCallId:item.id,kind:item.permissionKind??'execute',status:'pending',
                    ...(item.permissionInput?{rawInput:item.permissionInput}:{})},
                  options:[{optionId:'allow',name:'Allow once',kind:'allow_once'},
                    ...(item.ambiguous?[{optionId:'also-allow',name:'Allow once',kind:'allow_once'}]:[]),
                    {optionId:'always',name:'Always',kind:'allow_always'},{optionId:'reject',name:'Reject',kind:'reject_once'}]}});
                decisions.push({id:item.id,turn:thisTurn,outcome:(await response).result.outcome,expected:enabled&&item.allow?'allow':'reject'});
              }
              // Codex reports the last request total over the wire and no
              // cost. The adapter must hand the raw observation to the host.
              a.sendNotification('session/update',{sessionId:'mcp-fixture',update:{sessionUpdate:'usage_update',used:100+thisTurn,size:200000}});
              a.sendNotification('session/update',{sessionId:'mcp-fixture',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}});
              a.sendResult(f.id,{stopReason:'end_turn'});
            })().catch(error=>{agent.errors.push(error);agent.close('synthetic permission failure');});
          },
        }});agents.push(agent);return {confined:true,transport:pair.client};
      }});
    try{
      await adapter.discoverModelOptions();const ready=await adapter.readinessCheck();
      const responses=[];
      const child=await adapter.createSession({childId:'mcp',targetMode:'read-only',target:'/workspace',onPromptResponse:value=>responses.push(value),
        projectRoot:'/synthetic-project', ...(diagnosticsEnabled ? { diagnostics } : {}),
        selection:{modelId:'gpt-6-luna',effortId:'low',runtimeRevision:revision,catalogRevision:ready.catalogRevision}});
      assert.equal(launches.at(-1).diagnostics, diagnosticsEnabled ? diagnostics : undefined);
      let jobId=child.jobId;
      for(let i=0;i<2;i++){const result=await adapter.sendMessage({childId:'mcp',sessionId:child.sessionId,jobId,text:'fixture'});assert.equal(result.turnComplete,true);
        assert.equal(result.usageObservation?.update?.sessionUpdate,'usage_update',JSON.stringify({enabled,turn:i+1}));
        assert.equal(result.usageObservation?.update?.used,100+i+1,JSON.stringify({enabled,turn:i+1}));
        jobId=result.nextJobId;}
      assert.equal(responses.length,2);
      assert.ok(responses.every(value=>value.wireStopReason==='end_turn'));
      assert.equal(decisions.length,18);
      for(const row of decisions)assert.deepEqual(row.outcome,{outcome:'selected',optionId:row.expected},JSON.stringify({enabled,diagnosticsEnabled,id:row.id,turn:row.turn}));
      const running=adapter.sendMessage({childId:'mcp',sessionId:child.sessionId,jobId,text:'cancel fixture'});
      await active;
      assert.equal((await adapter.cancel({childId:'mcp',sessionId:child.sessionId,jobId})).reconciled,true);
      assert.equal((await running).cancelled,true);
      assert.deepEqual(cancelledDecisions,[{outcome:'cancelled'}]);
      agents.forEach(agent=>agent.assertHealthy());
    }finally{assert.equal((await adapter.shutdown()).confirmedEmpty,true);}
  }
});

test('Codex refresh adopts an upgraded runtime without accepting stale selections', async () => {
  let launches = 0;
  let installedRevision = revision;
  const config = [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'read-only',
      options: [{ value: 'read-only', name: 'Read only' }] },
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'gpt-6-luna',
      options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
    { id: 'effort', name: 'Effort', type: 'select', category: 'thought_level', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({featureDir,coreDir,
    runtimeRole:{roleId:'codex-readonly-contributor',runtimeRevision:revision},
    verifyRuntime:async()=>({prerequisitesVerified:true,runtimeRevision:installedRevision}),
    resolveReadOnlyTarget:async()=>'/workspace',shutdownRuntime:async()=>({confirmedEmpty:true}),
    createConfinedTransport:async()=>{
      launches++;
      const pair=createInMemoryTransportPair();
      pair.client.reap=async()=>({status:'CONFIRMED_EMPTY'});
      new ScriptedAgent(pair.agent,{handlers:{
        'session/new'(frame,agent){agent.sendResult(frame.id,{sessionId:'upgrade-fixture',configOptions:config});},
        'session/set_config_option'(frame,agent){agent.sendResult(frame.id,{configOptions:config});},
        'session/close'(frame,agent){agent.sendResult(frame.id,{});},
      }});
      return {confined:true,transport:pair.client};
    }});
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed,true);
    const oldReady=await adapter.readinessCheck();
    const selection={modelId:'gpt-6-luna',effortId:'low',runtimeRevision:revision,
      catalogRevision:oldReady.catalogRevision};
    installedRevision='2'.repeat(64);
    assert.equal((await adapter.readinessCheck()).eligible,false);
    await assert.rejects(adapter.createSession({childId:'revoked',targetMode:'read-only',target:'/workspace',selection}),/stale/);
    assert.equal(launches,1,'a stale selection cannot start a transport');
    assert.equal((await adapter.discoverModelOptions()).refreshed,true);
    const ready=await adapter.readinessCheck();
    assert.equal(ready.eligible,true);
    assert.equal(ready.runtimeRevision,installedRevision);
    await assert.rejects(adapter.createSession({childId:'old',targetMode:'read-only',target:'/workspace',selection}),/stale/);
    const session=await adapter.createSession({childId:'new',targetMode:'read-only',target:'/workspace',
      selection:{...selection,runtimeRevision:installedRevision,catalogRevision:ready.catalogRevision}});
    assert.ok(session.sessionId);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty,true);
  }
});

test("Codex shutdown retains an unproven child, then reaps it by exact identity", async () => {
  const current = { model: "gpt-6-luna", effort: "low" };
  let launches = 0;
  let sessionReaps = 0;
  const launchOptions = [];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.0.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async (options = undefined) => {
      const pair = createInMemoryTransportPair();
      const launch = ++launches;
      launchOptions.push(options);
      const mode = ["isolated-worktree", "current-branch"].includes(options?.targetMode) ? "agent" : "read-only";
      pair.client.reap = async () => ({ status: launch === 1 || ++sessionReaps >= 2
        ? "CONFIRMED_EMPTY" : "UNPROVEN" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: `codex-fixture-${launch}`,
            configOptions: [
              { id: "mode", name: "Mode", type: "select", currentValue: mode,
                options: [{ value: mode, name: mode }] },
              { id: "model", name: "Model", type: "select", category: "model", currentValue: current.model,
                options: [{ value: "gpt-6-luna", name: "Luna" }] },
              { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: current.effort,
                options: [{ value: "low", name: "Low" }] },
            ] });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: [
            { id: "mode", name: "Mode", type: "select", currentValue: mode,
              options: [{ value: mode, name: mode }] },
            { id: "model", name: "Model", type: "select", category: "model", currentValue: current.model,
              options: [{ value: "gpt-6-luna", name: "Luna" }] },
            { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: current.effort,
              options: [{ value: "low", name: "Low" }] },
          ] });
        },
        "session/prompt"(frame, scripted) { scripted.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      const writerScopeController = mode === "agent" ? {
        snapshot: () => ({ scopeId: `scope_${'3'.repeat(32)}`, scopeDigest: '4'.repeat(64) }),
        release: async () => ({ ok: true, writeCompleted: true, intentRecorded: true,
          authoritative: false, noExecutionProven: false }),
        retire: async () => ({ ok: true, retired: true, authoritative: false }),
        observe: async () => ({ schema: 1, closed: true, completeScope: false, authoritative: false }),
      } : null;
      return { confined: true, transport: pair.client,
        ...(writerScopeController ? { writerScopeController } : {}) };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.equal(ready.expectedVersion, TESTED_ACP_VERSIONS['codex-acp'].adapter);
  assert.equal(ready.expectedCliVersion, TESTED_ACP_VERSIONS['codex-acp'].cli);
  const child = await adapter.createSession({ childId: "codex-child", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision } });
  // The host persists exactly this shape as the child binding before any
  // prompt is dispatched; a shape the store rejects settles the start into
  // reconciliation with no agent reached.
  await assertBindingPersists("codex-acp", child);
  const first = await adapter.cancel({ childId: "codex-child", sessionId: child.sessionId,
    jobId: child.jobId });
  assert.equal(first.reconciled, false);
  assert.deepEqual(await adapter.resolveTarget({ targetMode: "isolated-worktree" }),
    { target: "/workspace" });
  const worktree = { path: "/tmp/codex-fixture-worktree", lifecycleState: "active" };
  const writeChild = await adapter.createSession({ childId: "codex-write-child",
    parentTaskId: "parent-task", targetMode: "isolated-worktree", target: worktree.path,
    worktree, selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision } });
  assert.deepEqual(launchOptions[2], { childId: "codex-write-child", parentTaskId: "parent-task",
    targetMode: "isolated-worktree", target: worktree.path, worktree });
  const empty = await adapter.sendMessage({ childId: "codex-write-child",
    sessionId: writeChild.sessionId, jobId: writeChild.jobId, text: "reply" });
  assert.equal(empty.turnComplete, false);
  assert.equal(empty.terminalSummary.reason, "EMPTY_RESULT");
  // An empty reply ends the turn, not the child: the session is retained for
  // a follow-up, and the retired job cannot be replayed.
  assert.equal(empty.sessionRetained, true);
  assert.equal(empty.sessionClosed, false);
  await assert.rejects(adapter.sendMessage({ childId: "codex-write-child",
    sessionId: writeChild.sessionId, jobId: writeChild.jobId, text: "replay" }), /available session/);
  const cancelledWrite = await adapter.cancel({ childId: "codex-write-child",
    sessionId: writeChild.sessionId, jobId: empty.nextJobId });
  assert.equal(cancelledWrite.reconciled, true);
  const checkoutWriterProof = { checkoutPath: worktree.path }, verifyCurrentCheckout = async () => checkoutWriterProof;
  const direct = await adapter.createSession({ childId: 'codex-direct-child', parentTaskId: 'parent-task',
    targetMode: 'current-branch', target: worktree.path, projectRoot: worktree.path, checkoutWriterProof, verifyCurrentCheckout,
    selection: { modelId: 'gpt-6-luna', effortId: 'low', runtimeRevision: ready.runtimeRevision,
      catalogRevision: ready.catalogRevision } });
  assert.equal(launchOptions.at(-1).modelId, 'gpt-6-luna'); assert.equal(launchOptions.at(-1).effortId, 'low');
  assert.equal((await adapter.cancel({ childId: 'codex-direct-child', sessionId: direct.sessionId, jobId: direct.jobId })).reconciled, true);
  const shutdown = await adapter.shutdown();
  assert.deepEqual(shutdown, { confirmedEmpty: true, ownedProcessesConfirmedEmpty: true, cleanedChildIds: ["codex-child"],
    unreconciledChildIds: [], unreconciledTransportCount: 0, pendingLaunchCount: 0,
    runtimePendingStartupCount: 0, runtimeActiveLeaseCount: 0 });
  assert.equal(sessionReaps, 4);
  await assert.rejects(adapter.createSession({ childId: "later", targetMode: "read-only",
    target: "/workspace", selection: {} }), /shutting down/);
});

test("Codex keeps the child session after a provider error and continues it on the next message", async () => {
  const current = { model: "gpt-6-luna", effort: "low" };
  let prompts = 0;
  let reaps = 0;
  let refuseBeforeWrite = false;
  let onPreWriteRefusal = null;
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", type: "select", category: "model", currentValue: current.model,
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: current.effort,
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.0.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => { reaps += 1; return { status: "CONFIRMED_EMPTY" }; };
      const send = pair.client.send.bind(pair.client);
      pair.client.send = frame => {
        if (frame.method === "session/prompt" && refuseBeforeWrite) {
          refuseBeforeWrite = false;
          onPreWriteRefusal?.();
          throw beforePromptWriteRefusal(Object.assign(new Error("authority changed"),
            { code: "TRUSTED_HOST_AUTHORITY_CHANGED" }));
        }
        return send(frame);
      };
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-recover", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          prompts += 1;
          if (prompts === 1) {
            scripted.sendRaw(rpcError(frame.id, -32000, "upstream 503"));
            return;
          }
          scripted.sendNotification("session/update", { sessionId: "codex-recover",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "recover", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  // Discovery launched and reaped its own probe; the child's process must not be reaped by a failed turn.
  const reapsAfterStart = reaps;
  refuseBeforeWrite = true;
  const refused = await adapter.sendMessage({ childId: "recover", sessionId: child.sessionId,
    jobId: child.jobId, text: "not delivered" });
  assert.equal(refused.turnComplete, false);
  assert.equal(refused.sessionRetained, true);
  assert.equal(refused.nextJobId, child.jobId);
  assert.equal(refused.terminalSummary.reason, "PROMPT_PRE_WRITE_REFUSED");
  assert.equal(refused.terminalSummary.failure.transportCause, "trusted-host-authority-changed");
  assert.equal(prompts, 0, "the refused prompt is not replayed");
  assert.equal(reaps, reapsAfterStart);
  const failed = await adapter.sendMessage({ childId: "recover", sessionId: child.sessionId,
    jobId: child.jobId, text: "first" });
  assert.equal(failed.turnComplete, false);
  assert.equal(failed.sessionClosed, false);
  assert.equal(failed.sessionRetained, true);
  assert.equal(failed.terminalSummary.reason, "REMOTE_ERROR");
  const originalFailure = JSON.parse(failed.originalTerminalJson);
  assert.equal(originalFailure.reason, "REMOTE_ERROR");
  assert.equal(originalFailure.admissible, false);
  assert.equal(originalFailure.cleanup, failed.terminalSummary.cleanup);
  assert.ok(failed.nextJobId);
  assert.notEqual(failed.nextJobId, child.jobId);
  assert.equal(reaps, reapsAfterStart);
  await assert.rejects(adapter.sendMessage({ childId: "recover", sessionId: child.sessionId,
    jobId: child.jobId, text: "stale job" }), /exact available session/);
  const next = await adapter.sendMessage({ childId: "recover", sessionId: child.sessionId,
    jobId: failed.nextJobId, text: "second" });
  assert.equal(next.turnComplete, true);
  assert.equal(JSON.parse(next.originalTerminalJson).admissible, true);
  assert.deepEqual(next.messages.map((message) => message.text), ["second answer"]);
  assert.equal(prompts, 2);
  const race = await adapter.createSession({ childId: "cancel-race", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  let racingCancel;
  refuseBeforeWrite = true;
  onPreWriteRefusal = () => {
    racingCancel = adapter.cancel({ childId: "cancel-race", sessionId: race.sessionId, jobId: race.jobId });
  };
  await assert.rejects(adapter.sendMessage({ childId: "cancel-race", sessionId: race.sessionId,
    jobId: race.jobId, text: "cancelled while refused" }), { code: "PROMPT_PRE_WRITE_REFUSED" });
  await racingCancel;
  assert.equal(prompts, 2, "cancellation cannot replay the refused prompt");
  assert.equal(reaps, reapsAfterStart + 1, "a cancellation race must not retain the session");
  const cancelled = await adapter.cancel({ childId: "recover", sessionId: child.sessionId,
    jobId: next.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.equal(reaps, reapsAfterStart + 2);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Codex completes a long agentic turn with far more tool events than the core default", async () => {
  const current = { model: "gpt-6-luna", effort: "low" };
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", type: "select", category: "model", currentValue: current.model,
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: current.effort,
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.0.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-long", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          // 600 tool steps are 1200 evidence events; the core default was 256.
          for (let index = 0; index < 600; index += 1) {
            const toolCallId = `tool-${index}`;
            scripted.sendNotification("session/update", { sessionId: "codex-long", update: {
              sessionUpdate: "tool_call", toolCallId, title: "Read file", kind: "read", status: "in_progress" } });
            scripted.sendNotification("session/update", { sessionId: "codex-long", update: {
              sessionUpdate: "tool_call_update", toolCallId, status: "completed" } });
          }
          scripted.sendNotification("session/update", { sessionId: "codex-long",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "long answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "long", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  const result = await adapter.sendMessage({ childId: "long", sessionId: child.sessionId,
    jobId: child.jobId, text: "review everything" });
  assert.equal(result.turnComplete, true);
  assert.equal(result.sessionClosed, false);
  assert.deepEqual(result.messages.map((message) => message.text), ["long answer"]);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Codex forces fresh verification on discovery only, never on the open path", async () => {
  const current = { model: "gpt-6-luna", effort: "low" };
  const freshFlags = [];
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", type: "select", category: "model", currentValue: current.model,
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", type: "select", category: "thought_level", currentValue: current.effort,
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async (options) => {
      freshFlags.push(options?.fresh === true);
      return { prerequisitesVerified: true, runtimeRevision: revision,
        adapterVersion: "2.0.1", cliVersion: "0.159.2" };
    },
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-fresh-pin", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "codex-fresh-pin",
            update: { sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "pinned answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.ok(freshFlags.some(Boolean), "discovery must force at least one fresh verification");
  freshFlags.length = 0;
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const child = await adapter.createSession({ childId: "fresh-pin", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  const result = await adapter.sendMessage({ childId: "fresh-pin", sessionId: child.sessionId,
    jobId: child.jobId, text: "prove the path verified" });
  assert.equal(result.turnComplete, true);
  assert.ok(freshFlags.length >= 3, "every open step must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Codex names its own usage home and captures the artifact before the run is released", async () => {
  const usageHome = "/host/codex-usage-root";
  const order = [];
  let captured = null;
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.5.0", cliVersion: "0.166.0" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => { order.push("reap"); return { status: "CONFIRMED_EMPTY" }; };
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-usage", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "codex-usage",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client, usageHome };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "usage", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  order.length = 0;
  const result = await adapter.sendMessage({ childId: "usage", sessionId: child.sessionId,
    jobId: child.jobId, text: "hello",
    captureUsageArtifact: async (locator) => { order.push("capture"); captured = locator;
      // The host's own capture contract: a normalized token record and the
      // request-rate summary derived from the same read.
      return { tokens: { inputTokens: 1200, outputTokens: 150, cacheReadTokens: 900,
          source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" },
        speed: { requestCount: 1, meanTokensPerSecond: 150, medianTokensPerSecond: 150,
          source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" } }; } });
  // The adapter names the child's own home and the child's own session; it
  // never reads the artifact itself.
  assert.deepEqual(captured, { agentKind: "codex", root: usageHome, sessionId: child.sessionId });
  assert.deepEqual(result.usageArtifact, captured);
  assert.equal(result.usageCaptured.tokens.inputTokens, 1200);
  assert.equal(result.usageCaptured.tokens.cacheReadTokens, 900);
  assert.equal(result.usageCaptured.speed.meanTokensPerSecond, 150);
  // The capture runs before the run is released, so the artifact is still
  // there when the host persists the result.
  assert.deepEqual(order, ["capture"]);
  assert.equal(result.turnComplete, true);
  const failedCaptures = [];
  await assert.rejects(adapter.sendMessage({ childId: "usage", sessionId: child.sessionId,
    jobId: result.nextJobId, text: "follow-up", captureUsageArtifact: async locator => {
      failedCaptures.push(locator);
      if (failedCaptures.length === 1) throw Error("capture failed");
      return { tokens: { inputTokens: 1 } };
    } }), error => {
    assert.deepEqual(error.usageArtifact, { agentKind: "codex", root: usageHome, sessionId: child.sessionId });
    return /capture failed/.test(error.message);
  });
  assert.equal(failedCaptures.length, 2);
  assert.deepEqual(failedCaptures[1], failedCaptures[0]);
});

test("a trusted Codex session names the owner's own history as its usage artifact", async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const ownerHome = mkdtempSync(path.join(tmpdir(), "codex-owner-home-"));
  const projectRoot = mkdtempSync(path.join(tmpdir(), "codex-owner-project-"));
  const configOptions = mode => [
    { id: "mode", name: "Mode", type: "select", currentValue: mode,
      options: [{ value: mode, name: mode === "agent-full-access" ? "Agent" : "Read only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const makeTransport = mode => {
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
    const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
      onMessage: handler => pair.agent.onMessage(frame => handler(frame)) };
    const agent = new ScriptedAgent(wire, { handlers: {
      initialize(frame, helpers) { helpers.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }); },
      "session/new"(frame, helpers) { helpers.sendResult(frame.id,
        { sessionId: "codex-owner-session", configOptions: configOptions(mode) }); },
      "session/set_config_option"(frame, helpers) { helpers.sendResult(frame.id, { configOptions: configOptions(mode) }); },
      "session/close"(frame, helpers) { helpers.sendResult(frame.id, {}); },
    } });
    return pair.client;
  };
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => "/workspace", shutdownRuntime: async () => ({ confirmedEmpty: true }),
    ownerHome,
    createConfinedTransport: async () => ({ confined: true, transport: makeTransport("read-only") }),
    // A host launch has no private usage home: the CLI writes into the owner's
    // own Codex history instead.
    createTrustedHostTransport: async () => ({ confined: false,
      hostAccess: { runHostCommands: true, readHost: true, writeHost: true },
      transport: makeTransport("agent-full-access") }),
  });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const child = await adapter.createSession({ childId: "owner-usage", parentTaskId: "task",
      projectRoot, targetMode: "read-only", target: "/workspace",
      selection: { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision,
        catalogRevision: ready.catalogRevision }, trustedHost: { selection: {} } });
    assert.equal(child.accessMode, "trusted-full-host");
    // The owner's home plus this child's own session id names this child's
    // rollout in the owner's history, and nothing else.
    assert.deepEqual(child.usageArtifact,
      { agentKind: "codex", root: ownerHome, sessionId: child.sessionId });
    const stopped = await adapter.cancel({ childId: "owner-usage", sessionId: child.sessionId, jobId: child.jobId });
    assert.equal(stopped.reconciled, false);
    assert.equal(stopped.cancelled, false);
    assert.equal(stopped.hostCleanup.ownedProcessGroupEmpty, true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const drained = await adapter.shutdown();
      assert.equal(drained.confirmedEmpty, false);
      assert.ok(drained.unreconciledChildIds.includes("owner-usage"));
    }
  } finally {
    await adapter.shutdown();
  }
});

test("a live trusted Codex session continues once with update proof and stays on equality without evidence", async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const ownerHome = mkdtempSync(path.join(tmpdir(), "codex-owner-home-"));
  const projectRoot = mkdtempSync(path.join(tmpdir(), "codex-owner-project-"));
  const configOptions = mode => [
    { id: "mode", name: "Mode", type: "select", currentValue: mode,
      options: [{ value: mode, name: mode === "agent-full-access" ? "Agent" : "Read only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const hostAgents = [];
  const makeTransport = mode => {
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
    const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
      onMessage: handler => pair.agent.onMessage(frame => handler(frame)) };
    const agent = new ScriptedAgent(wire, { handlers: {
      initialize(frame, helpers) { helpers.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }); },
      "session/new"(frame, helpers) { helpers.sendResult(frame.id,
        { sessionId: "codex-owner-session", configOptions: configOptions(mode) }); },
      "session/set_config_option"(frame, helpers) { helpers.sendResult(frame.id, { configOptions: configOptions(mode) }); },
      "session/prompt"(frame, helpers) {
        helpers.sendNotification("session/update", { sessionId: frame.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } } });
        helpers.sendResult(frame.id, { stopReason: "end_turn" });
      },
      "session/close"(frame, helpers) { helpers.sendResult(frame.id, {}); },
    } });
    if (mode === "agent-full-access") hostAgents.push(agent);
    return pair.client;
  };
  const digest = value => createHash("sha256").update(value).digest("hex");
  const evidence = cli => ({ fixed: digest("fixed"), account: digest("account"),
    components: [{ name: "cli", path: "/fixture/codex", slot: "/fixture/codex", owner: 1000, sha256: digest(cli) }] });
  let installed = { updateIdentity: evidence("one") };
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision, ...installed }),
    resolveReadOnlyTarget: async () => "/workspace", shutdownRuntime: async () => ({ confirmedEmpty: true }),
    ownerHome,
    createConfinedTransport: async () => ({ confined: true, transport: makeTransport("read-only") }),
    // A host launch has no private usage home: the CLI writes into the owner's
    // own Codex history instead.
    createTrustedHostTransport: async () => ({ confined: false,
      hostAccess: { runHostCommands: true, readHost: true, writeHost: true },
      transport: makeTransport("agent-full-access") }),
  });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const start = childId => adapter.createSession({ childId, parentTaskId: "task",
      projectRoot, targetMode: "read-only", target: "/workspace",
      selection: { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision,
        catalogRevision: ready.catalogRevision }, trustedHost: { selection: {} } });
    const child = await start("proven");
    const live = adapter.liveHostRuntime("proven");
    assert.equal(live.hostAccess, true);
    assert.deepEqual(live.updateIdentity, evidence("one"));
    installed = {};
    await start("unproven");
    assert.equal(adapter.liveHostRuntime("unproven"), null, "no evidence was recorded at launch");
    const updated = digest("two"), asked = [];
    installed = { runtimeRevision: updated, updateIdentity: evidence("two") };
    assert.deepEqual(await adapter.installedHostRuntime("proven"), { runtimeRevision: updated, updateIdentity: evidence("two") });
    assert.deepEqual(await adapter.sessionRuntime("unproven"), { launched: revision, installed: updated });
    const prompts = () => hostAgents.map(agent => agent.received.filter(frame => frame.method === "session/prompt").length);
    const continued = await adapter.sendMessage({ childId: "proven", sessionId: child.sessionId, jobId: child.jobId, text: "continue",
      verifyRuntimeUpdate: async (...observation) => { asked.push(observation); return true; } });
    assert.equal(continued.turnComplete, true);
    assert.deepEqual(continued.messages.map(message => message.text), ["continued"]);
    assert.deepEqual(asked, [[updated, evidence("two")]]);
    // Two host processes exist, one per child: no replacement was launched,
    // and only the original one was prompted.
    assert.deepEqual(prompts(), [1, 0]);
    assert.equal(adapter.liveHostRuntime("proven").runtimeRevision, revision, "the launch runtime stays the anchor");
    // One accepted update does not vouch for the next message.
    await assert.rejects(adapter.sendMessage({ childId: "proven", sessionId: child.sessionId, jobId: continued.nextJobId, text: "again",
      verifyRuntimeUpdate: async (...observation) => { asked.push(observation); return false; } }), /runtime changed before prompt/u);
    assert.deepEqual(asked, [[updated, evidence("two")], [updated, evidence("two")]]);
    assert.deepEqual(prompts(), [1, 0]);
  } finally {
    await adapter.shutdown();
  }
});

test("Codex confirms a cancel that lands during the usage capture instead of latching the session", async () => {
  const usageHome = "/host/codex-usage-root";
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.5.0", cliVersion: "0.166.0" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-capture", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "codex-capture",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client, usageHome };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "capture-cancel", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  let enteredCapture;
  const captureEntered = new Promise(resolve => { enteredCapture = resolve; });
  let releaseCapture;
  const captureReleased = new Promise(resolve => { releaseCapture = resolve; });
  const sending = adapter.sendMessage({ childId: "capture-cancel", sessionId: child.sessionId,
    jobId: child.jobId, text: "hello",
    captureUsageArtifact: async () => { enteredCapture(); await captureReleased;
      return { tokens: { inputTokens: 1200, outputTokens: 150, source: "agent-artifact" } }; } });
  await captureEntered;
  const cancelling = adapter.cancel({ childId: "capture-cancel", sessionId: child.sessionId,
    jobId: child.jobId });
  releaseCapture();
  const [result, cancellation] = await Promise.all([sending, cancelling]);
  // The turn is not continued and does not report a success the owner never
  // asked for.
  assert.equal(result.turnComplete, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, true);
  // The cancel is confirmed against the exact job that was cancelled.
  assert.equal(cancellation.cancelled, true);
  assert.equal(cancellation.reconciled, true);
  assert.equal(cancellation.jobId, child.jobId);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Codex turn controls keep the live provider session after cancellation", async (t) => {
  const configOptions = [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "test-model",
      options: [{ value: "test-model", name: "Test model" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const entered = Promise.withResolvers();
  const prompts = [];
  let closed = 0;
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.12.1", cliVersion: "0.172.0" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) {
          agent.sendResult(frame.id, { protocolVersion: 1, _meta: { steering: { supported: true } } });
        },
        "session/new"(frame, agent) {
          agent.sendResult(frame.id, { sessionId: "test-session", configOptions });
        },
        "session/set_config_option"(frame, agent) {
          agent.sendResult(frame.id, { configOptions });
        },
        "session/prompt"(frame, agent) {
          prompts.push(frame);
          if (prompts.length === 1) { entered.resolve(); return; }
          agent.sendNotification("session/update", { sessionId: frame.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          agent.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "_session/steering"(frame, agent) {
          agent.sendResult(frame.id, { outcome: "injected" });
        },
        "session/cancel"(_frame, agent) {
          agent.sendResult(prompts[0].id, { stopReason: "cancelled" });
        },
        "session/close"(frame, agent) { closed++; agent.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const childId = "test-child";
  const child = await adapter.createSession({ childId, targetMode: "read-only",
    target: "/workspace", selection: { modelId: "test-model", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  const exact = { childId, sessionId: child.sessionId, jobId: child.jobId };
  const first = adapter.sendMessage({ ...exact, text: "original" });
  await entered.promise;
  assert.deepEqual(adapter.turnControls(exact), { steer: true, interrupt: true });
  assert.equal((await adapter.steerMessage({ ...exact, text: "steer",
    assertPromptRouteNotPaused: () => {} })).steered, true);
  assert.equal((await adapter.cancelTurn(exact)).cancelled, true);
  const retained = await first;
  assert.equal(retained.sessionRetained, true);
  assert.equal((await adapter.cancelTurn(exact)).sent, false);
  const next = await adapter.sendMessage({ ...exact, jobId: retained.nextJobId, text: "correction" });
  assert.equal(next.turnComplete, true);
  assert.equal(closed, 0);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].params.sessionId, prompts[0].params.sessionId);
});

test('trusted Codex sessions use the selected host workspace and recheck its authority', async () => {
  const launches = [], cwds = [], agents = [], initializations = [];
  let workspaceCurrent = true;
  const startupError = beforeTransportRefusal(new Error('checkout reservation is busy'));
  let refuseHostStartup = false;
  let resumeCwd, duplicateCwd;
  const options = mode => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-6-luna',
      options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }] },
  ];
  function makeTransport(mode) {
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
      onMessage: handler => pair.agent.onMessage(handler) };
    const agent = new ScriptedAgent(wire, { handlers: {
      "session/resume"(frame, helpers) {
        helpers.sendResult(frame.id, { configOptions: options(mode), ...(resumeCwd ? { cwd: resumeCwd } : {}) });
        if (duplicateCwd) helpers.sendResult(frame.id, { cwd: duplicateCwd });
      },
      initialize(frame, helpers) { initializations.push(mode); helpers.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }); },
      'session/new'(frame, helpers) { cwds.push({ mode, cwd: frame.params.cwd });
        helpers.sendResult(frame.id, { sessionId: `session-${cwds.length}`, configOptions: options(mode) }); },
      'session/set_config_option'(frame, helpers) { helpers.sendResult(frame.id, { configOptions: options(mode) }); },
      'session/close'(frame, helpers) { helpers.sendResult(frame.id, {}); },
    } });
    agents.push(agent); return pair.client;
  }
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => ({ confined: true, transport: makeTransport('read-only') }),
    createTrustedHostTransport: async request => {
      if (refuseHostStartup) return { ok: false, reason: 'concurrency-refused', startupError };
      launches.push(request); request.assertTargetCurrent();
      return { confined: false, hostAccess: { runHostCommands: true, readHost: true, writeHost: true },
        transport: makeTransport('agent-full-access') };
    },
  });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const selection = { modelId: 'gpt-6-luna', effortId: 'low', runtimeRevision: revision,
      catalogRevision: ready.catalogRevision };
    const { mkdirSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const realWork = mkdtempSync(path.join(tmpdir(), "codex-trusted-work-"));
    const realProject = mkdtempSync(path.join(tmpdir(), "codex-trusted-proj-"));
    const worktree = { path: realWork, lifecycleState: 'active' };
    const authority = { schema: 1, generationId: 'grant_fixture', isCurrent: () => workspaceCurrent };
    refuseHostStartup = true;
    await assert.rejects(adapter.createSession({ childId: 'host-queued-refusal', parentTaskId: 'task',
      projectRoot: realProject, targetMode: 'isolated-worktree', target: worktree.path, worktree,
      writerScopeAuthority: authority, selection, trustedHost: { selection: {} } }),
    error => error === startupError);
    refuseHostStartup = false;
    const isolated = await adapter.createSession({ childId: 'host-isolated', parentTaskId: 'task',
      projectRoot: realProject, targetMode: 'isolated-worktree', target: worktree.path, worktree,
      writerScopeAuthority: authority, selection, trustedHost: { selection: {} } });
    assert.equal(isolated.accessMode, 'trusted-full-host');
    assert.equal(isolated.writerScopeGeneration, undefined, 'a host process does not claim a sandbox scope');
    assert.deepEqual(launches[0].workspaceClaim, { targetMode: 'isolated-worktree', root: realWork });
    assert.deepEqual(cwds.at(-1), { mode: 'agent-full-access', cwd: realWork });
    workspaceCurrent = false;
    assert.throws(() => launches[0].assertTargetCurrent(), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    await assert.rejects(() => adapter.createSession({ childId: 'host-stale', parentTaskId: 'task',
      projectRoot: '/work/project', targetMode: 'isolated-worktree', target: worktree.path, worktree,
      writerScopeAuthority: authority, selection, trustedHost: { selection: {} } }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    assert.equal(launches.length, 1, 'a stale worktree never launches');
    const checkoutProof = { checkoutPath: realProject, headCommit: 'b'.repeat(40) };
    const checkout = await adapter.createSession({ childId: 'host-checkout', parentTaskId: 'task',
      projectRoot: realProject, targetMode: 'current-branch', target: realProject, checkoutWriterProof: checkoutProof,
      verifyCurrentCheckout: async () => checkoutProof, selection, trustedHost: { selection: {} } });
    assert.equal(checkout.accessMode, 'trusted-full-host');
    assert.deepEqual(launches[1].workspaceClaim, { targetMode: 'current-branch', root: realProject });
    assert.deepEqual(cwds.at(-1), { mode: 'agent-full-access', cwd: realProject });
    await assert.rejects(() => adapter.createSession({ childId: 'host-checkout-stale', parentTaskId: 'task',
      projectRoot: realProject, targetMode: 'current-branch', target: realProject, checkoutWriterProof: checkoutProof,
      verifyCurrentCheckout: async () => ({ ...checkoutProof, headCommit: 'c'.repeat(40) }),
      selection, trustedHost: { selection: {} } }), /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/);
    assert.equal(launches.length, 2, 'a stale current checkout never launches');
    let checks = 0;
    await assert.rejects(() => adapter.createSession({ childId: 'host-checkout-race', parentTaskId: 'task',
      projectRoot: realProject, targetMode: 'current-branch', target: realProject, checkoutWriterProof: checkoutProof,
      verifyCurrentCheckout: async () => ++checks === 1 ? checkoutProof : { ...checkoutProof, headCommit: 'c'.repeat(40) },
      selection, trustedHost: { selection: {} } }), /CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED/);
    assert.equal(launches.length, 3);
    assert.equal(initializations.filter(mode => mode === 'agent-full-access').length, 2,
      'a changed checkout is reaped before ACP initialization');
    workspaceCurrent = true;
    const relocated = {
      childId: "relocated-test", parentTaskId: "parent", sessionId: isolated.sessionId,
      projectRoot: realProject, targetMode: "isolated-worktree", target: worktree.path, worktree,
      writerScopeAuthority: authority, selection, trustedHost: { selection: {} },
      relocatedWorkspace: { expectedPath: realWork, previousPath: realProject },
    };
    await assert.rejects(adapter.resumeSession(relocated), { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    duplicateCwd = realWork;
    await assert.rejects(adapter.resumeSession(relocated), { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    duplicateCwd = undefined;
    resumeCwd = realProject;
    await assert.rejects(adapter.resumeSession(relocated), { code: "ACP_RELOCATED_CWD_UNPROVEN" });
    resumeCwd = realWork;
    duplicateCwd = realProject;
    const resumed = await adapter.resumeSession(relocated);
    assert.equal(resumed.sessionId, isolated.sessionId);
    assert.equal(resumed.relocatedCwdProof?.source, "wire-cwd");
  } finally {
    await adapter.shutdown();
    agents.forEach(agent => agent.close('test complete'));
  }
});

test('Codex can resume a prior sessionId without a new session/new', async () => {
  const agents = [];
  const mode = 'read-only';
  const current = { mode, model: 'gpt-5.6-sol', effort: 'high' };
  const config = (value) => [
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: value, options: [{ value, name: value }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-5.6-sol', options: [{ value: 'gpt-5.6-sol', name: 'Sol' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace',
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    probeModelOptions: async () => ({ modelOptions: [{ id: 'gpt-5.6-sol', label: 'Sol', effortOptions: [{ id: 'high', label: 'High' }] }],
      runtimeRevision: revision, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
      const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
        onMessage: handler => pair.agent.onMessage(frame => handler(frame)) };
      const agent = new ScriptedAgent(wire, { handlers: {
        'session/new'(frame, helpers) { helpers.sendResult(frame.id, { sessionId: 'codex-resume-fixture', configOptions: config(mode) }); },
        'session/resume'(frame, helpers) { helpers.sendResult(frame.id, { configOptions: config(mode) }); },
        'session/set_config_option'(frame, helpers) { helpers.sendResult(frame.id, { configOptions: config(mode) }); },
        'session/close'(frame, helpers) { helpers.sendResult(frame.id, {}); },
        'session/prompt'(frame, helpers) {
          helpers.sendNotification('session/update', { sessionId: 'codex-resume-fixture', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } });
          helpers.sendResult(frame.id, { stopReason: 'end_turn' });
        },
      } });
      agents.push(agent);
      return { confined: true, transport: pair.client };
    },
  });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const selection = { modelId: 'gpt-5.6-sol', effortId: 'high', runtimeRevision: revision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: 'codex-resume-source', parentTaskId: 'task',
      targetMode: 'read-only', target: '/workspace', selection });
    const resumed = await adapter.resumeSession({ childId: 'codex-resume-target', sessionId: first.sessionId,
      parentTaskId: 'task', targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    const result = await adapter.sendMessage({ childId: 'codex-resume-target', ...resumed, text: 'follow-up' });
    assert.equal(result.turnComplete, true);
    await assert.rejects(adapter.resumeSession({ childId: 'codex-resume-bad', sessionId: '',
      parentTaskId: 'task', targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'codex-resume-stale', sessionId: 'saved-session', parentTaskId: 'task', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /selection, target, or runtime is stale/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally {
    await adapter.shutdown();
    agents.forEach(agent => agent.close('test complete'));
  }
});

test('Codex readinessCheck forwards fresh: true and reports upgraded runtime as model-discovery-required without admitting stale selection', async () => {
  const newRevision = '2'.repeat(64);
  let liveRevision = revision;
  const seenFresh = [];
  const config = [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'read-only',
      options: [{ value: 'read-only', name: 'Read only' }] },
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'gpt-6-luna',
      options: [{ value: 'gpt-6-luna', name: 'Luna' }] },
    { id: 'effort', name: 'Effort', type: 'select', category: 'thought_level', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision: revision },
    verifyRuntime: async (options) => {
      seenFresh.push(options?.fresh === true);
      return { prerequisitesVerified: true, runtimeRevision: options?.fresh === true ? liveRevision : revision };
    },
    resolveReadOnlyTarget: async () => '/workspace',
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
      new ScriptedAgent(pair.agent, { handlers: {
        'session/new'(frame, agent) { agent.sendResult(frame.id, { sessionId: 'codex-upgrade-fresh', configOptions: config }); },
        'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: config }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    } });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const oldReady = await adapter.readinessCheck();
    liveRevision = newRevision;
    seenFresh.length = 0;
    assert.equal((await adapter.readinessCheck()).eligible, true);
    const upgraded = await adapter.readinessCheck({ fresh: true });
    assert.deepEqual(seenFresh, [false, true]);
    assert.equal(upgraded.eligible, false);
    assert.equal(upgraded.status, 'model-discovery-required');
    assert.equal(upgraded.runtimeRevision, newRevision);
    await assert.rejects(adapter.createSession({ childId: 'stale-open', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'gpt-6-luna', effortId: 'low', runtimeRevision: revision,
        catalogRevision: oldReady.catalogRevision } }), /stale/);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Codex readinessCheck maps verification failureStage cleanly and late runtime proof loss fails closed without sending", async () => {
  const revision = "c".repeat(64);
  const current = { model: "gpt-6-luna", effort: "low" };
  let verifyState = {
    prerequisitesVerified: true, runtimeRevision: revision, adapterVersion: "2.0.1", cliVersion: "0.159.2",
  };
  let verifyCalls = 0;
  let promptCalls = 0;
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.effort,
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({
    featureDir,
    coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => {
      verifyCalls += 1;
      return verifyState;
    },
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "codex-late-proof", configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) {
          promptCalls += 1;
          scripted.sendNotification("session/update", {
            sessionId: "codex-late-proof",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late proof ok" } },
          });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) {
          scripted.sendResult(frame.id, {});
        },
      } });
      return { confined: true, transport: pair.client };
    },
    resolveReadOnlyTarget: async () => "/workspace",
  });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const child = await adapter.createSession({
      childId: "codex-late-proof", targetMode: "read-only", target: "/workspace",
      selection: {
        modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision,
        catalogRevision: (await adapter.readinessCheck()).catalogRevision,
      },
    });
    const firstTurn = await adapter.sendMessage({
      childId: "codex-late-proof", sessionId: child.sessionId, jobId: child.jobId, text: "turn one",
    });
    assert.equal(firstTurn.turnComplete, true);
    assert.equal(promptCalls, 1);

    for (const [stage, expected] of [
      ["login", /sign-in/i],
      ["confinement", /local isolation/i],
      ["source", /packaged integration/i],
      ["runtime", /installed CLI and adapter/i],
    ]) {
      verifyState = { prerequisitesVerified: false, failureStage: stage };
      const ready = await adapter.readinessCheck({ fresh: true });
      assert.equal(ready.eligible, false);
      assert.match(ready.reason, expected);
    }

    const beforeCalls = verifyCalls;
    await assert.rejects(adapter.sendMessage({
      childId: "codex-late-proof", sessionId: child.sessionId, jobId: firstTurn.nextJobId, text: "must refuse late",
    }), /runtime changed before prompt/i);
    assert.ok(verifyCalls > beforeCalls, "late follow-up re-checked verifyRuntime");
    assert.equal(promptCalls, 1, "failed late runtime proof must never write a prompt");
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Codex finds scoped native sessions and resumes or branches one without prompting", async () => {
  const agents = [];
  const launches = [];
  const configOptions = () => [
    { id: "mode", name: "Mode", type: "select", currentValue: "read-only",
      options: [{ value: "read-only", name: "read-only" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
      options: [{ value: "gpt-6-luna", name: "Luna" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
      options: [{ value: "low", name: "Low" }] },
  ];
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: revision,
      adapterVersion: "2.12.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async (options) => {
      launches.push(options);
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      const agent = new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) {
          scripted.sendResult(frame.id, { protocolVersion: 1, agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} } } });
        },
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "native-1", configOptions: configOptions() });
        },
        "session/list"(frame, scripted) {
          assert.equal(frame.params.cwd, "/workspace");
          if (frame.params.cursor === undefined) {
            scripted.sendResult(frame.id, { sessions: [
              { sessionId: "other-checkout", cwd: "/other/checkout", title: "Not this scope" },
              { sessionId: "unrecorded-workspace", cwd: "/workspace", title: "Same cwd, not recorded" },
            ], nextCursor: "fixture-next-page" });
            return;
          }
          assert.equal(frame.params.cursor, "fixture-next-page");
          scripted.sendResult(frame.id, { sessions: [
            { sessionId: "native-1", cwd: "/workspace", title: "Earlier work",
              updatedAt: "2026-01-01T00:00:00Z" },
          ], nextCursor: null });
        },
        "session/fork"(frame, scripted) {
          assert.equal(frame.params.sessionId, "native-1");
          scripted.sendResult(frame.id, { sessionId: "native-1-branch", configOptions: configOptions() });
        },
        "session/resume"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: configOptions() });
        },
        "session/prompt"(frame, scripted) { scripted.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      agents.push(agent);
      return { confined: true, transport: pair.client, usageHome: "/state/session-homes/child-1" };
    },
  });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: "gpt-6-luna", effortId: "low",
      runtimeRevision: revision, catalogRevision: ready.catalogRevision };
    // /workspace alone never proves the binding: an exact project is required.
    await assert.rejects(adapter.listNativeSessions({ targetMode: "read-only", target: "/workspace" }),
      /exact project root/);
    // A shared confined profile cannot prove project identity from
    // "/workspace": the route is held until Desktop-recorded IDs are supplied.
    await assert.rejects(adapter.listNativeSessions({ projectRoot: "/project-a",
      targetMode: "read-only", target: "/workspace" }), { code: "CODEX_NATIVE_LIST_HELD" });
    // Recorded IDs alone no longer launch: a confined list with neither a
    // recorded child identity nor its exact verified session home is held.
    await assert.rejects(adapter.listNativeSessions({ projectRoot: "/project-a",
      targetMode: "read-only", target: "/workspace", recordedSessionIds: ["native-1"] }),
      { code: "CODEX_NATIVE_LIST_HELD" });
    const found = await adapter.listNativeSessions({ projectRoot: "/project-a",
      targetMode: "read-only", target: "/workspace", recordedSessions: [{
        sessionId: "native-1", sessionHome: "/state/session-homes/child-1",
        sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" }] });
    const historyLaunch = launches.at(-1);
    assert.equal(historyLaunch.historyReadOnly, true);
    assert.equal(historyLaunch.sessionHome, "/state/session-homes/child-1");
    assert.equal(historyLaunch.sessionHomeChildId, "child-1");
    assert.equal(historyLaunch.sessionHomeIdentity, "1:2");
    assert.equal(historyLaunch.childId, undefined);
    assert.deepEqual(found.sessions.map((entry) => entry.sessionId), ["native-1"]);
    assert.equal(found.sessions[0].checkout, "/project-a");
    assert.equal(found.outOfScopeCount, 2);
    assert.equal(JSON.stringify(found).includes("unrecorded-workspace"), false);
    assert.equal(JSON.stringify(found).includes("other-checkout"), false);
    assert.equal(found.runtimeRevision, revision);
    const listedAgent = agents.at(-1);
    assert.equal(listedAgent.received.filter((frame) => frame.method === "session/prompt").length, 0);

    const branched = await adapter.forkSession({ childId: "branch-child", sessionId: "native-1",
      targetMode: "read-only", target: "/workspace", selection });
    assert.equal(branched.forked, true);
    assert.equal(branched.forkedFromSessionId, "native-1");
    assert.equal(branched.sessionId, "native-1-branch");
    assert.equal(agents.at(-1).received.filter((frame) => frame.method === "session/prompt").length, 0);

    // Mixed homes: one verified home is unavailable, the other still lists.
    const mixed = await adapter.listNativeSessions({ projectRoot: "/project-a",
      targetMode: "read-only", target: "/workspace", recordedSessions: [
        { sessionId: "native-1", sessionHome: "/state/session-homes/child-1",
          sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" },
        { sessionId: "native-2", sessionHome: "/state/session-homes/child-2",
          sessionHomeChildId: "child-2", sessionHomeIdentity: "not-an-identity" }] });
    assert.deepEqual(mixed.sessions.map((entry) => entry.sessionId), ["native-1"]);
    assert.equal(mixed.unavailableHomeCount, 1);

    const resumed = await adapter.resumeSession({ childId: "resumed-child", sessionId: found.sessions[0].sessionId,
      targetMode: "read-only", target: "/workspace", selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, "native-1");
    assert.equal(agents.at(-1).received.filter((frame) => frame.method === "session/prompt").length, 0);

    // One writer per native profile: a fork into a home a live session
    // already owns is refused before any new provider session is bound.
    await assert.rejects(adapter.forkSession({ childId: "busy-branch", sessionId: "native-1",
      targetMode: "read-only", target: "/workspace", selection }),
      { code: "CODEX_NATIVE_PROFILE_BUSY" });
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("a Codex session is not prompted after its installed runtime changes", async () => {
  const selects = [["mode", "read-only"], ["model", "gpt-6-luna"], ["effort", "low"]].map(([id, value]) => ({ id, name: id,
    type: "select", ...(id === "mode" ? {} : { category: id === "model" ? "model" : "thought_level" }),
    currentValue: value, options: [{ value, name: value }] }));
  let runtimeRevision = revision, prompts = 0;
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision, adapterVersion: "2.0.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "codex-drift", configOptions: selects }); },
        "session/set_config_option"(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selects }); },
        "session/prompt"(frame, scripted) { prompts += 1; scripted.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "drift", targetMode: "read-only", target: "/workspace",
    selection: { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  await assertRuntimeChangeStopsSession(adapter, { childId: "drift", ...child }, {
    change: (changed) => { runtimeRevision = changed; }, prompts: () => prompts });
  // The adapter itself now follows the new runtime; only the old session stays behind.
  assert.equal((await adapter.readinessCheck()).runtimeRevision, runtimeRevision);
  await adapter.shutdown();
});

test("Codex compacts on the exact retained transport after an adapter update", async () => {
  const selects = [["mode", "read-only"], ["model", "gpt-6-luna"], ["effort", "low"]].map(([id, value]) => ({ id, name: id,
    type: "select", ...(id === "mode" ? {} : { category: id === "model" ? "model" : "thought_level" }),
    currentValue: value, options: [{ value, name: value }] }));
  let runtimeRevision = revision, prompts = 0, exactLiveIdentity = true;
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision, adapterVersion: "2.0.1", cliVersion: "0.159.2" }),
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.hasExactLiveIdentity = () => exactLiveIdentity;
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "codex-drift", configOptions: selects }); },
        "session/set_config_option"(frame, scripted) { scripted.sendResult(frame.id, { configOptions: selects }); },
        "session/prompt"(frame, scripted) { prompts += 1; scripted.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const child = await adapter.createSession({ childId: "drift", targetMode: "read-only", target: "/workspace",
    selection: { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: revision, catalogRevision: ready.catalogRevision } });
  runtimeRevision = "b".repeat(64);
  const binding = { childId: "drift", sessionId: child.sessionId, jobId: child.jobId, runtimeRevision: revision };
  assert.equal(adapter.retainedCompactAvailable({ ...binding, text: "/compact" }), true);
  assert.equal(adapter.retainedCompactAvailable({ ...binding, text: "ordinary follow-up" }), false);
  assert.equal(adapter.retainedCompactAvailable({ ...binding, runtimeRevision, text: "/compact" }), false);
  exactLiveIdentity = false;
  assert.equal(adapter.retainedCompactAvailable({ ...binding, text: "/compact" }), false);
  exactLiveIdentity = true;
  await adapter.sendMessage({ ...binding, text: "/compact", retainedCompactRevision: revision });
  assert.equal(prompts, 1);
  await adapter.shutdown();
});

async function refreshFixture() {
  const state = { revision, models: ["gpt-6-luna", "gpt-6-other"], onLaunch: null, launches: 0, prompts: 0, reaped: 0 };
  const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { roleId: "codex-readonly-contributor", runtimeRevision: revision },
    verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision: state.revision }),
    resolveReadOnlyTarget: async () => "/workspace", shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async options => {
      state.launches++;
      const models = [...state.models], values = { mode: "read-only", model: models[0], effort: "low" };
      await state.onLaunch?.(options);
      const select = (id, category, options) => ({ id, name: id, type: "select", ...(category ? { category } : {}),
        currentValue: values[id], options: options.map(value => ({ value, name: value })) });
      const config = () => [select("mode", null, ["read-only"]), select("model", "model", models),
        select("effort", "thought_level", ["low"])];
      const pair = createInMemoryTransportPair();
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, agent) { agent.sendResult(frame.id, { sessionId: `refresh-${state.launches}`, configOptions: config() }); },
        "session/set_config_option"(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: config() });
        },
        "session/prompt"(frame, agent) { state.prompts++; agent.sendResult(frame.id, { stopReason: "end_turn" }); },
        "session/close"(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      pair.client.reap = async () => { state.reaped++; return { status: "CONFIRMED_EMPTY", runRootRemoved: true }; };
      return { confined: true, transport: pair.client };
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const open = childId => adapter.createSession({ childId, targetMode: "read-only", target: "/workspace",
    selection: { modelId: "gpt-6-luna", effortId: "low", runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision } });
  return { adapter, state, open };
}

test("a slow Codex refresh cannot replace the result of a newer one", async () => {
  const { adapter, state } = await refreshFixture();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    state.onLaunch = () => { state.onLaunch = null; return held; };
    const older = adapter.discoverModelOptions();
    while (state.onLaunch !== null) await new Promise(setImmediate);
    state.models = ["gpt-6-other"];
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    release();
    await older;
    assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id), ["gpt-6-other"]);
  } finally { release(); await adapter.shutdown(); }
});

test("Codex drops a starting session only when a refresh withdraws its model or runtime", async () => {
  for (const [change, opens] of [
    [state => { state.models = ["gpt-6-luna", "gpt-6-new"]; }, true],
    [state => { state.models = ["gpt-6-other"]; }, false],
    [state => { state.revision = "2".repeat(64); }, false],
  ]) {
    const { adapter, state, open } = await refreshFixture();
    try {
      state.onLaunch = async () => {
        state.onLaunch = null;
        change(state);
        assert.equal((await adapter.discoverModelOptions()).refreshed, true);
      };
      const reaped = state.reaped;
      if (opens) assert.equal(typeof (await open("racing")).sessionId, "string");
      else {
        await assert.rejects(open("racing"), /stale/u);
        assert.equal(state.reaped >= reaped + 2, true, "the refresh and the dropped session are both reaped");
      }
      assert.equal(state.prompts, 0);
    } finally { await adapter.shutdown(); }
  }
});
