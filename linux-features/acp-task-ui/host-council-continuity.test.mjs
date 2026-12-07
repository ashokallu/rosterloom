import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COUNCIL_ROLES, checkRoleAssignment, councilRoleIntent, evaluateOwnerRoleIntent,
  nextContinuity, validateContinuity } from './host-council-continuity.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
const config = {kind:'pi', modelId:'model', effortId:'high'};
const seat = {agent:'pi',model:'model','reasoning-effort':'high'};
const fullRoles=roles=>Object.fromEntries(['investigator','planner','architect','workhorse','critic','code-reviewer'].map(role=>[role,roles[role]??{seats:[]}]));
const roles = fullRoles({investigator:{seats:[seat]}, planner:{seats:[seat], 'reuse-from':['investigator']},critic:{seats:[seat]},workhorse:{seats:[seat]}});
const assignment = {role:'investigator',phaseId:'diagnosis',sourceRevision:'head:dirty'};
const event = {childId:'ct_test',messageId:'m_first',turnId:'turn',at:new Date().toISOString()};
function child() { return {targetMode:'read-only',continuity:nextContinuity(undefined,assignment,event),lastActivity:{stage:'complete'},progress:{status:'idle'}}; }
test('role intent requires explicit enabled turn preferences and rejects label laundering',()=>{
  assert.deepEqual(councilRoleIntent(null),{mode:'unassigned',enabledRoles:[]});
  assert.deepEqual(councilRoleIntent({parallelAgents:Object.fromEntries(COUNCIL_ROLES.map(role=>[role,0]))}),
    {mode:'unassigned',enabledRoles:[]});
  const enabled={parallelAgents:Object.fromEntries(COUNCIL_ROLES.map(role=>[role,role==='planner'?1:0]))};
  assert.deepEqual(councilRoleIntent(enabled),{mode:'roles-enabled',enabledRoles:['planner']});
  assert.equal(evaluateOwnerRoleIntent({preferences:null}).ok,true);
  assert.equal(evaluateOwnerRoleIntent({preferences:null,label:'Unassigned contribution'}).ok,true);
  assert.equal(evaluateOwnerRoleIntent({preferences:null,label:'[task:benchmark] Compare'}).ok,true);
  for(const label of ['[architect] Propose','[task:architect] Propose','  [task:architect] Propose']) {
    const result=evaluateOwnerRoleIntent({preferences:null,label});
    assert.equal(result.ok,false);assert.equal(result.code,'council_role_intent_required');
  }
  assert.equal(evaluateOwnerRoleIntent({role:'architect',preferences:null}).ok,false);
  assert.equal(evaluateOwnerRoleIntent({role:'planner',preferences:enabled,
    label:'[planner] Plan'}).ok,true);
  assert.equal(evaluateOwnerRoleIntent({role:'architect',preferences:enabled}).ok,false);
  assert.equal(evaluateOwnerRoleIntent({role:'planner',preferences:enabled,
    label:'[architect] Plan'}).ok,false);
});
test('acknowledged retained Muse read failure permits a new same-role prompt, never an old reply or uncertain operation', () => {
  const config = {kind:'muse',modelId:'muse-wonder-full-1.0',effortId:'max'};
  const roles = fullRoles({investigator:{seats:[{agent:'muse',model:config.modelId,'reasoning-effort':'max'}]}});
  const retained = {...child(),childId:'ct_test',agentKind:'muse',status:'running',
    lastActivity:{stage:'failed-unconfirmed',messageId:'failed'},
    lastFailure:{promptMessageId:'failed',diagnostic:{sessionRetained:true,sessionClosed:false,reason:'REMOTE_ERROR',
      agentSignals:{rpc:{completion:'failed',sessionRetained:true}}}}};
  const check = value => checkRoleAssignment({...assignment,roles,config,child:value});
  assert.equal(check(retained).role,'investigator');
  for (const patch of [{agentKind:'pi'},{targetMode:'isolated-worktree'},{status:'reconciliation-required'},
    {lastFailure:{...retained.lastFailure,promptMessageId:'old'}},
    {lastFailure:{promptMessageId:'failed',diagnostic:{...retained.lastFailure.diagnostic,agentSignals:{rpc:{completion:'unproved',sessionRetained:true}}}}},
    {lastFailure:{promptMessageId:'failed',diagnostic:{...retained.lastFailure.diagnostic,agentSignals:undefined}}},
    {progress:{status:'active'}}]) assert.throws(()=>check({...retained,...patch}));
  assert.throws(()=>checkRoleAssignment({...assignment,sourceRevision:'different',roles,config,child:retained}));
  assert.deepEqual(councilAssignments({...retained,messages:[]}).map(r=>r.state),['unavailable']);
});
test('an observed empty result allows only a new nudge on the same Council assignment', () => {
  const prior = { role: 'architect', phaseId: 'draft', sourceRevision: 'saved-revision' };
  const prompt = { actor: 'codex', messageId: 'original-prompt', text: 'Initial assignment' };
  const diagnostic = { reason: 'EMPTY_RESULT', sessionRetained: true, sessionClosed: false };
  const child = {
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId,
    targetMode: 'current-branch', status: 'running', progress: { status: 'idle' },
    messages: [prompt],
    lastActivity: { messageId: prompt.messageId, stage: 'failed-after-response' },
    lastFailure: { promptMessageId: prompt.messageId, diagnostic },
    continuity: nextContinuity(undefined, prior, {
      childId: 'test-child', turnId: 'test-turn', messageId: prompt.messageId,
      at: '2026-12-07T00:00:00.000Z',
    }),
  };
  const roles = fullRoles({ architect: { seats: [seat] },
    planner: { seats: [seat], 'reuse-from': ['architect'] } });
  const request = { ...prior, phaseId: 'continue', config, roles, child };
  assert.deepEqual(checkRoleAssignment(request), { ...prior, phaseId: 'continue' });
  assert.throws(() => checkRoleAssignment({ ...request, role: 'planner' }), /complete operation/);
  assert.throws(() => checkRoleAssignment({ ...request, sourceRevision: 'new-revision' }), /complete operation/);
  assert.throws(() => checkRoleAssignment({ ...request, targetMode: 'isolated-worktree' }), /complete operation/);
  for (const changed of [
    { recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' } },
    { lastActivity: { ...child.lastActivity, stage: 'failed-unconfirmed' } },
    { lastFailure: { ...child.lastFailure, promptMessageId: 'older-prompt' } },
    { lastFailure: { ...child.lastFailure, diagnostic: { ...diagnostic, outputInvalidated: true } } },
    { lastFailure: { ...child.lastFailure, diagnostic: { ...diagnostic, sessionRetained: false } } },
    { lastFailure: { ...child.lastFailure, diagnostic: { ...diagnostic,
      agentSignals: { rpc: { completion: 'unproved' } } } } },
  ]) {
    assert.throws(() => checkRoleAssignment({ ...request, child: { ...child, ...changed } }), /complete operation/);
  }
});

test('prompt-free resume allows same-role follow-up only for the current idle connection and prompt', () => {
  const resumed = { ...child(), status: 'running', lastActivity: { stage: 'failed-after-response' },
    messages: [{ actor: 'codex', messageId: 'm_first' }], binding: { connectionId: 'conn-new' },
    resumeState: { attemptId: 'resume-1', phase: 'open', connectionId: 'conn-new', lastPromptMessageId: 'm_first' } };
  const check = value => checkRoleAssignment({ ...assignment, roles, config, child: value });
  assert.equal(check(resumed).role, 'investigator');
  for (const patch of [
    { binding: { connectionId: 'conn-other' } },
    { messages: [...resumed.messages, { actor: 'codex', messageId: 'm_later' }] },
    { messages: [], resumeState: { ...resumed.resumeState, lastPromptMessageId: undefined } },
    { binding: {}, resumeState: { ...resumed.resumeState, connectionId: undefined } },
    { resumeState: { ...resumed.resumeState, attemptId: undefined } },
    { resumeState: { ...resumed.resumeState, phase: 'starting' } },
    { progress: { status: 'active' } },
    { status: 'failed' },
  ]) assert.throws(() => check({ ...resumed, ...patch }));
  assert.throws(() => checkRoleAssignment({ ...assignment, sourceRevision: 'different', roles, config, child: resumed }));
  assert.throws(() => checkRoleAssignment({ ...assignment, role: 'planner', roles, config, child: resumed }));
});
test('explicit compatible producers can transition; legacy, active, judge and writable transitions fail closed',()=>{
  assert.equal(checkRoleAssignment({...assignment,role:'planner',child:child(),roles,config}).role,'planner');
  for (const patch of [{role:'critic'},{role:'workhorse'},{child:{...child(),continuity:undefined}},
    {child:{...child(),lastActivity:{stage:'local-write-complete'}}},{config:{...config,modelId:'wrong'}},
    {roles:{...roles,planner:{seats:[seat]}}}]) {
    assert.throws(()=>checkRoleAssignment({...assignment,role:'planner',child:child(),roles,config,...patch}));
  }
});
test('a healthy unassigned read-only session can become an investigator',()=>{
  const unassigned={...child(),continuity:undefined};
  assert.equal(checkRoleAssignment({...assignment,child:unassigned,roles,config}).role,'investigator');
  for(const patch of [{role:'critic'},{role:'planner'},{child:{...unassigned,progress:{status:'active'}}},
    {child:{...unassigned,lastActivity:{stage:'failed-unconfirmed'}}},
    {child:{...unassigned,targetMode:'isolated-worktree'}},{targetMode:'isolated-worktree'}])
    assert.throws(()=>checkRoleAssignment({...assignment,child:unassigned,roles,config,...patch}));
});
test('bounded history never forgets producer ancestry',()=>{
  let c=nextContinuity(undefined,assignment,event);
  for(let i=0;i<70;i++) c=nextContinuity(c,{...assignment,role:'planner'},{...event,messageId:'m_'+i});
  assert.equal(c.history.length,64); assert.deepEqual(c.rolesSeen,['investigator','planner']);
  assert.throws(()=>nextContinuity(c,{...assignment,role:'critic'},event));
  assert.throws(()=>validateContinuity({...c,lineageId:''}));
});
test('journal persists assignment atomically with prompt and preserves lineage on replacement',async(t)=>{
 const rootDir=await mkdtemp(join(tmpdir(),'council-role-'));t.after(()=>rm(rootDir,{recursive:true,force:true}));
 const store=createChildTaskStore({rootDir});
 const args={parentTaskId:'parent',agentKind:'pi',targetMode:'read-only',target:'/workspace',actor:'codex',text:'investigate',originTurnId:'turn',councilAssignment:assignment};
 const unassigned=await store.create({...args,councilAssignment:undefined});
 await store.appendMessage({childId:unassigned.childId,messageId:'investigate',actor:'codex',text:'investigate',sourceTurnId:'next-turn',councilAssignment:assignment});
 assert.deepEqual((await store.read({childId:unassigned.childId})).child.continuity.rolesSeen,['investigator']);
 const first=await store.create(args);
 await store.appendMessage({childId:first.childId,messageId:'next',actor:'codex',text:'plan',sourceTurnId:'next-turn',councilAssignment:{...assignment,role:'planner'}});
 const read=(await createChildTaskStore({rootDir}).read({childId:first.childId})).child;
 assert.equal(read.continuity.history.at(-1).messageId,'next');
 assert.equal(read.continuity.history.at(-1).turnId,'next-turn');
 assert.equal(read.continuity.lineageId,first.childId);
 const next=await store.create({...args,reopenedFromChildId:first.childId,priorContinuity:read.continuity,councilAssignment:{...assignment,role:'planner'}});
 assert.equal(next.child.continuity.lineageId,first.childId);
 assert.equal(next.child.continuity.history.at(-1).childId,next.childId);
 assert.equal(councilAssignments(next.child).length,1,'replacement only displays its own prompt');
 assert.equal(councilAssignments(read).length,2,'original assignments remain on original child');
 const legacy={...next.child,continuity:{...next.child.continuity,history:next.child.continuity.history.map(({childId,...row})=>row)}};
 assert.equal(councilAssignments(legacy).length,1,'legacy ancestry requires a local prompt');
 await assert.rejects(store.appendMessage({childId:next.childId,messageId:'judge',actor:'codex',text:'judge',sourceTurnId:'turn',councilAssignment:{...assignment,role:'critic'}}));
 assert.equal((await store.read({childId:next.childId})).child.totalMessages,1);
});

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
test('council follow-ups retain failures and reject an observed admission revocation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'muse-council-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.codex-council'));
  const seat = { agent: 'muse', model: 'muse-wonder-full-1.0', 'reasoning-effort': 'max' };
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer']
      .map(role => [role, { quorum: 1, width: 1, seats: [seat] }])) }));
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const councilPreferences = { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    newPlanningTask: false, parallelAgents: Object.fromEntries(['investigator', 'planner', 'architect',
      'workhorse', 'critic', 'code-reviewer'].map(role => [role, role === 'architect' ? 1 : 0])) };
  const modelOptions = [{ id: seat.model, label: 'Muse', effortOptions: [{ id: 'max', label: 'Max' }] }];
  const selected = { kind: 'muse', modelId: seat.model, effortId: 'max', runtimeRevision: 'a'.repeat(64),
    catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex') };
  const requests = [];
  let admitted = true;
  let listCalls = 0;
  const storeFactory = options => {
    const store = createChildTaskStore(options);
    return { ...store, list: (...args) => { listCalls++; return store.list(...args); } };
  };
  const host = createAcpChildTaskHost({ rootDir: join(root, 'state'), storeFactory });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse fixture',
    admission: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readOnlyRole: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readinessCheck: async () => ({ eligible: admitted, status: admitted ? 'ready' : 'revoked', reason: admitted ? null : 'fixture admission revoked', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: selected.runtimeRevision, modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => ({ sessionId: 'muse-session', jobId: 'job-0', connectionId: 'c', provider: 'fixture', model: seat.model }),
    sendMessage: async request => {
      requests.push(request);
      if (requests.length === 2) return { messages: [], turnComplete: false, sessionClosed: false,
        cleanupComplete: false, sessionRetained: true, nextJobId: 'job-2',
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
        failureSignals: { rpc: { code: -32000, kind: 'modelError', completion: 'failed', sessionRetained: true } } };
      return { messages: [{ messageId: 'reply-' + requests.length, actor: 'agent', text: 'retained draft ' + requests.length }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'job-' + requests.length };
    }, cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: 'task', agentKinds: ['muse'], agentConfigs: [selected], projectRoot: root,
    councilPreferences };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId })).ok, true);
  const source = { conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn', sourceHostId: 'local' };
  const observedAt = Date.now();
  t.mock.method(Date, 'now', () => observedAt + 31001);
  const beforeGrantListCalls = listCalls;
  const grant = (await host.codexGrant(source)).json;
  assert.equal(listCalls, beforeGrantListCalls, 'turn grant must not scan saved child sessions');
  assert.equal(grant.councilWorkflow.executionMode, 'orchestrator');
  assert.equal(grant.councilWorkflow.held, false);
  assert.equal(grant.councilWorkflow.dispatch.state, 'host-check-required');
  const candidate = grant.councilWorkflow.seats.architect[0];
  assert.equal(candidate.sessionObservation, 'not-queried');
  assert.equal(candidate.busyChildIds, null);
  assert.equal(candidate.idleChildIds, null);
  assert.equal(candidate.granted, true);
  assert.equal(candidate.readinessObservation, 'unknown');
  assert.equal(Object.hasOwn(candidate, 'executable'), false);
  assert.equal(requests.length, 0, 'grant observations never contact the provider');
  const send = extra => host.codexSend({ ...source, sourceCallId: 'call-' + requests.length,
    councilRole: 'architect', phaseId: 'proposal', sourceRevision: 'head', message: 'new owner prompt', ...extra });
  const first = await send({ agentKind: 'muse', purposeLabel: '[architect] recovery fixture' });
  assert.equal(first.ok, true, first.error);
  const failed = await send({ childId: first.json.childId });
  assert.equal(failed.ok, false);
  assert.equal(requests.length, 2, 'no automatic replay');
  const child = (await host.read({ conversationId: 'task', childId: first.json.childId })).json.child;
  assert.equal(child.lastFailure.jobId, 'job-1', 'failure belongs to the settled job, not its replacement');
  assert.equal(child.lastFailure.diagnostic.agentSignals.rpc.completion, 'failed');
  assert.equal(child.messages.filter(row => row.actor === 'agent')[0].text, 'retained draft 1');
  assert.equal(councilAssignments(child).at(-1).state, 'unavailable', 'failed prompt cannot borrow the earlier reply');
  const resumed = await send({ childId: first.json.childId });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, first.json.childId);
  assert.deepEqual(requests.map(row => row.jobId), ['job-0', 'job-1', 'job-2']);
  assert.equal(requests.every(row => row.sessionId === 'muse-session'), true);
  admitted = false;
  const inventory = await host.eligibleAgents({ kind: 'muse' });
  assert.equal(inventory.ok, true, inventory.error);
  assert.equal(inventory.json.agents.find(row => row.kind === 'muse').eligible, false,
    'the host has actually observed the revocation');
  const rejected = await send({ childId: first.json.childId });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /fixture admission revoked/);
  assert.equal(requests.length, 3, 'the observed rejection stops before provider contact');
  admitted = true;
  assert.equal((await host.eligibleAgents({ kind: 'muse' })).json.agents.find(row => row.kind === 'muse').eligible, true);
  const recovered = await send({ childId: first.json.childId });
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(requests.length, 4, 'a newly observed admission permits the same live session again');
});
test('native dispatch records roles, transitions in the same session and refuses lineage laundering',async(t)=>{
 const root=await mkdtemp(join(tmpdir(),'council-native-'));t.after(()=>rm(root,{recursive:true,force:true}));
 execFileSync('git',['init','-q',root]);await mkdir(join(root,'.codex-council'));
 const names=['investigator','planner','architect','workhorse','critic','code-reviewer'];
 const policy={version:2,roles:Object.fromEntries(names.map(r=>[r,{quorum:1,width:1,seats:[seat],...(r==='planner'?{'reuse-from':['investigator']}:{})}]))};
 await writeFile(join(root,'.codex-council/config.jsonc'),JSON.stringify(policy));
 const turnPolicy=(await loadProjectCouncilDefaults({projectRoot:root})).turnPolicy;
 const councilPreferences={version:1,revision:turnPolicy.revision,rankWorkhorses:false,newPlanningTask:false,
   parallelAgents:Object.fromEntries(names.map(role=>[role,role==='investigator'||role==='planner'?1:0]))};
 const modelOptions=[{id:'model',label:'Model',effortOptions:[{id:'high',label:'High'}]}];
 const selected={...config,catalogRevision:createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),runtimeRevision:'a'.repeat(64)};
 let calls=0, releaseReply, enteredPrompt, releaseCancel, enteredCancel;
 const promptStarted=new Promise(resolve=>{enteredPrompt=resolve;});
 const cancelStarted=new Promise(resolve=>{enteredCancel=resolve;});
 const host=createAcpChildTaskHost({rootDir:join(root,'state'),storeFactory:createChildTaskStore});
 host.registerAgentAdapter({kind:'pi',label:'Pi fixture',admission:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},readOnlyRole:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},
 readinessCheck:async()=>({eligible:true,status:'ready',expectedVersion:'1',installedVersion:'1',expectedCliVersion:'1',installedCliVersion:'1',runtimeIdentityVerified:true,confinementVerified:true,runtimeRevision:selected.runtimeRevision,modelOptions,modelDiscovery:{source:'acp-session-config',observedAt:new Date().toISOString()}}),
 discoverModelOptions:async()=>({refreshed:false}),resolveTarget:async()=>({target:'/workspace'}),
 createSession:async()=>({sessionId:'s',jobId:'j',connectionId:'c',provider:'fixture',model:'model'}),
 sendMessage:async()=>{ calls++; if(calls===3) { enteredPrompt(); await new Promise(resolve=>{releaseReply=resolve;}); }
  return {messages:[{messageId:'reply'+calls,actor:'agent',text:'complete'}],turnComplete:true,sessionClosed:false,cleanupComplete:false,nextJobId:'j'+calls}; },
 cancel:async()=>{enteredCancel();await new Promise(resolve=>{releaseCancel=resolve;});return {cancelled:true,reconciled:true,descendants:[]};},shutdown:async()=>({confirmedEmpty:true})});
 const selection={conversationId:'task',agentKinds:['pi'],agentConfigs:[selected],projectRoot:root,councilPreferences};
 const prepared=await host.prepareGrant(selection);assert.equal(prepared.ok,true,prepared.error);
 const committed=await host.grantCommit({...selection,threadId:'task',turnId:'turn',intentId:prepared.json.intentId});assert.equal(committed.ok,true,committed.error);
 const source={conversationId:'task',sourceThreadId:'task',sourceTurnId:'turn',sourceHostId:'local'};
 const send=(extra)=>host.codexSend({...source,sourceCallId:'call'+Math.random(),message:'bounded task',...extra});
 const first=await send({agentKind:'pi',councilRole:'investigator',phaseId:'investigate',sourceRevision:'head'});assert.equal(first.ok,true,first.error);
 const read=await host.codexRead({...source,sourceCallId:'read',childId:first.json.childId});
 assert.equal(read.json.child.continuity.history[0].role,'investigator');
 const follow=await send({childId:first.json.childId,councilRole:'planner',phaseId:'plan',sourceRevision:'head'});assert.equal(follow.ok,true,follow.error);
 assert.equal(follow.json.childId,first.json.childId);assert.equal(calls,2);
 for(const extra of [{councilRole:'critic'},{councilRole:'workhorse'},{targetMode:'isolated-worktree'}]){
 const denied=await send({childId:first.json.childId,phaseId:'next',sourceRevision:'head',...extra});assert.equal(denied.ok,false);}
 assert.equal(calls,2);
 const latest=await host.codexRead({...source,sourceCallId:'read2',childId:first.json.childId});
 assert.deepEqual(latest.json.child.continuity.rolesSeen,['investigator','planner']);
 const listed=await host.codexList({...source,sourceCallId:'list',view:'full'});
 assert.equal(listed.ok,true,listed.error);
 assert.deepEqual(listed.json.children[0].council.assignments.map(r=>[r.role,r.state]),
  [['investigator','reply-ready'],['planner','reply-ready']]);
 const pending=send({childId:first.json.childId,councilRole:'planner',phaseId:'revise',sourceRevision:'head'});
 await promptStarted;
 const latestState=async()=>(await host.codexList({...source,sourceCallId:'state',sessionState:'all',view:'full'})).json.children[0].council.assignments.at(-1).state;
 assert.equal(await latestState(),'working');
 const cancellation=host.codexCancel({...source,sourceCallId:'cancel',childId:first.json.childId});
 await cancelStarted;
 assert.equal(await latestState(),'unavailable','cancelling prompt must not remain working');
 releaseCancel(); await cancellation;
 assert.equal(await latestState(),'unavailable','cancelled child with pending send must not remain working');
 releaseReply(); await pending;
 await host.shutdown();
});

test('busy same-role council follow-up queues and delivers after the turn',async(t)=>{
 const root=await mkdtemp(join(tmpdir(),'council-busy-queue-'));t.after(()=>rm(root,{recursive:true,force:true}));
 execFileSync('git',['init','-q',root]);await mkdir(join(root,'.codex-council'));
 const names=['investigator','planner','architect','workhorse','critic','code-reviewer'];
 const policy={version:2,roles:Object.fromEntries(names.map(r=>[r,{quorum:1,width:1,seats:[seat],...(r==='planner'?{'reuse-from':['investigator']}:{})}]))};
 await writeFile(join(root,'.codex-council/config.jsonc'),JSON.stringify(policy));
 const turnPolicy=(await loadProjectCouncilDefaults({projectRoot:root})).turnPolicy;
 const councilPreferences={version:1,revision:turnPolicy.revision,rankWorkhorses:false,newPlanningTask:false,
   parallelAgents:Object.fromEntries(names.map(role=>[role,role==='investigator'||role==='planner'||role==='critic'?1:0]))};
 const modelOptions=[{id:'model',label:'Model',effortOptions:[{id:'high',label:'High'}]}];
 const selected={...config,catalogRevision:createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),runtimeRevision:'a'.repeat(64)};
 let calls=0, releaseFirst, enteredFirst;
 const firstEntered=new Promise(resolve=>{enteredFirst=resolve;});
 const promptTexts=[];
 const host=createAcpChildTaskHost({rootDir:join(root,'state'),storeFactory:createChildTaskStore});
 t.after(async()=>{ try { await host.shutdown(); } catch {} });
 host.registerAgentAdapter({kind:'pi',label:'Pi fixture',admission:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},readOnlyRole:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},
 readinessCheck:async()=>({eligible:true,status:'ready',expectedVersion:'1',installedVersion:'1',expectedCliVersion:'1',installedCliVersion:'1',runtimeIdentityVerified:true,confinementVerified:true,runtimeRevision:selected.runtimeRevision,modelOptions,modelDiscovery:{source:'acp-session-config',observedAt:new Date().toISOString()}}),
 discoverModelOptions:async()=>({refreshed:false}),resolveTarget:async()=>({target:'/workspace'}),
 createSession:async()=>({sessionId:'s',jobId:'j',connectionId:'c',provider:'fixture',model:'model'}),
 sendMessage:async request=>{ calls++; promptTexts.push(request.text); if(calls===1) { enteredFirst(); await new Promise(resolve=>{releaseFirst=resolve;}); }
  return {messages:[{messageId:'reply'+calls,actor:'agent',text:'complete'}],turnComplete:true,sessionClosed:false,cleanupComplete:false,nextJobId:'j'+calls}; },
 cancel:async()=>({cancelled:true,reconciled:true,descendants:[]}),shutdown:async()=>({confirmedEmpty:true})});
 const selection={conversationId:'task',agentKinds:['pi'],agentConfigs:[selected],projectRoot:root,councilPreferences};
 const prepared=await host.prepareGrant(selection);assert.equal(prepared.ok,true,prepared.error);
 const committed=await host.grantCommit({...selection,threadId:'task',turnId:'turn',intentId:prepared.json.intentId});assert.equal(committed.ok,true,committed.error);
 const source={conversationId:'task',sourceThreadId:'task',sourceTurnId:'turn',sourceHostId:'local'};
 const send=(extra)=>host.codexSend({...source,sourceCallId:'call'+Math.random(),message:'bounded task',...extra});
 const first=send({agentKind:'pi',councilRole:'investigator',phaseId:'investigate',sourceRevision:'head',message:'first work'});
 await firstEntered;
 const childId=(await host.codexList({...source,sourceCallId:'list1',sessionState:'all',view:'full'})).json.children[0].childId;
 // Same-role follow-up while the prior turn is active queues without dispatching.
 const queued=await send({childId,councilRole:'investigator',phaseId:'investigate',sourceRevision:'head',message:'follow-up work'});
 assert.equal(queued.ok,true,queued.error);
 assert.equal(queued.json.queued,true);
 assert.equal(queued.json.delivery,'queued');
 assert.equal(queued.json.completion,'queued');
 assert.equal(calls,1,'queued follow-up must not reach the adapter while busy');
 const viewBusy=(await host.codexRead({...source,sourceCallId:'read-busy',childId})).json;
 assert.equal(viewBusy.followUps.queueLength,1);
 assert.equal(viewBusy.followUps.items[0].text,'follow-up work');
 // Cross-family follow-up while busy is refused (real busy status), never queued.
 const denied=await send({childId,councilRole:'critic',phaseId:'next',sourceRevision:'head',message:'bad work'});
 assert.equal(denied.ok,false,denied.error);
 assert.match(denied.error,/council reuse requires a complete operation|healthy idle session|producer and judge lineage|cannot be mixed/);
 assert.equal(calls,1,'refused cross-role follow-up must not dispatch');
 assert.equal((await host.codexRead({...source,sourceCallId:'read-denied',childId})).json.followUps.queueLength,1);
 // Same-family transition allowed when idle (reuse-from) is still refused while busy.
 const transitionDenied=await send({childId,councilRole:'planner',phaseId:'plan',sourceRevision:'head',message:'plan work'});
 assert.equal(transitionDenied.ok,false,transitionDenied.error);
 assert.match(transitionDenied.error,/council reuse requires a complete operation|healthy idle session/);
 assert.equal(transitionDenied.json?.queued ?? false,false,'busy transition must not queue');
 assert.equal(calls,1,'busy transition must not dispatch');
 assert.equal((await host.codexRead({...source,sourceCallId:'read-transition-denied',childId})).json.followUps.queueLength,1);
 releaseFirst();
 assert.equal((await first).ok,true);
 // Delivery is confirmed only after the drain rechecks authority and dispatches.
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('queued delivery did not arrive')),5000);
   const poll=setInterval(async()=>{ if(promptTexts.length===2) { clearInterval(poll); clearTimeout(timer); resolve(); } },10);});
 assert.ok(promptTexts[0].endsWith('first work'));
 assert.equal(promptTexts[1],'follow-up work');
 let after;
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('queued follow-up did not dispatch: '+JSON.stringify(after?.followUps).slice(0,800))),8000);
   const poll=setInterval(async()=>{ try { const res=await host.read({conversationId:'task',childId});
     const view=res.json; after=view; const msgs=view.child.messages.filter(m=>m.actor!=='agent').map(m=>m.text);
     if(msgs.length===2&&msgs[1]==='follow-up work') { clearInterval(poll); clearTimeout(timer); resolve(); } } catch {} },50);});
 assert.equal(after.child.messages.filter(m=>m.actor!=='agent').at(-1).text,'follow-up work');
 const promptMessages=after.child.messages.filter(m=>m.actor!=='agent').map(m=>m.text);
 assert.ok(promptMessages[0].endsWith('first work'));
 assert.deepEqual(promptMessages.slice(1),['follow-up work']);
 assert.equal(new Set(after.child.messages.map(m=>m.messageId)).size,after.child.messages.length);
 await host.shutdown();
});

test('unassigned selected members cannot be promoted into council roles',async(t)=>{
  const root=await mkdtemp(join(tmpdir(),'council-unassigned-'));t.after(()=>rm(root,{recursive:true,force:true}));
  execFileSync('git',['init','-q',root]);await mkdir(join(root,'.codex-council'));
  const roles=Object.fromEntries(COUNCIL_ROLES.map(role=>[role,{quorum:1,width:1,
    seats:[{agent:'pi',model:'model','reasoning-effort':'high'}]}]));
  await writeFile(join(root,'.codex-council/config.jsonc'),JSON.stringify({version:2,roles}));
  const turnPolicy=(await loadProjectCouncilDefaults({projectRoot:root})).turnPolicy;
  const modelOptions=[{id:'model',label:'Model',effortOptions:[{id:'high',label:'High'}]}];
  const selected={...config,catalogRevision:createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex'),
    runtimeRevision:'a'.repeat(64)};
  let sessions=0,prompts=[],beforePrompt;
  const host=createAcpChildTaskHost({rootDir:join(root,'state'),storeFactory:createChildTaskStore});
  t.after(()=>host.shutdown());
  host.registerAgentAdapter({kind:'pi',label:'Pi fixture',admission:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},
    readOnlyRole:{admittedBy:'fixture',roleId:'read',evidence:'fixture'},
    readinessCheck:async()=>({eligible:true,status:'ready',expectedVersion:'1',installedVersion:'1',
      expectedCliVersion:'1',installedCliVersion:'1',runtimeIdentityVerified:true,confinementVerified:true,
      runtimeRevision:selected.runtimeRevision,modelOptions,
      modelDiscovery:{source:'acp-session-config',observedAt:new Date().toISOString()}}),
    discoverModelOptions:async()=>({refreshed:false}),resolveTarget:async()=>({target:'/workspace'}),
    createSession:async()=>{sessions++;return{sessionId:'s',jobId:'j',connectionId:'c',provider:'fixture',model:'model'}},
    sendMessage:async request=>{await beforePrompt?.();await request.assertPromptRouteNotPaused();
      prompts.push(request.text);return{messages:[{messageId:'reply',actor:'agent',text:'done'}],
      turnComplete:true,sessionClosed:false,cleanupComplete:false,nextJobId:'next'}},
    cancel:async()=>({cancelled:true,reconciled:true,descendants:[]}),shutdown:async()=>({confirmedEmpty:true})});
  const selection={conversationId:'task',agentKinds:['pi'],agentConfigs:[selected],projectRoot:root};
  const prepared=await host.prepareGrant(selection);assert.equal(prepared.ok,true,prepared.error);
  assert.equal((await host.grantCommit({...selection,threadId:'task',turnId:'turn',
    intentId:prepared.json.intentId})).ok,true);
  const source={conversationId:'task',sourceThreadId:'task',sourceTurnId:'turn',sourceHostId:'local'};
  const grant=(await host.codexGrant(source)).json;
  assert.deepEqual(grant.councilWorkflow.roleIntent,{
    mode:'unassigned',enabledRoles:[],candidateSeats:'eligibility-only',
    instruction:'Selected agents have no council roles. Omit council_role, phase_id and source_revision; use each tuple with its selected read-only, write-target or trusted-host access.'});
  assert.ok(Object.values(grant.councilWorkflow.capacity).every(value=>value.parallel===0));
  const denied=await host.codexSend({...source,sourceCallId:'role',agentKind:'pi',councilRole:'architect',
    phaseId:'proposal',sourceRevision:'head',label:'[architect] Propose',message:'Propose one feature'});
  assert.equal(denied.ok,false);assert.equal(denied.code,'council_role_intent_required');
  const laundered=await host.codexSend({...source,sourceCallId:'label',agentKind:'pi',
    label:'[task:architect] Propose',message:'Propose one feature'});
  assert.equal(laundered.ok,false);assert.equal(laundered.code,'council_role_intent_required');
  const messageLabel=await host.codexSend({...source,sourceCallId:'message-label',agentKind:'pi',
    message:'[task:architect] Propose one feature'});
  assert.equal(messageLabel.ok,false);assert.equal(messageLabel.code,'council_role_intent_required');
  const whitespaceLabel=await host.codexSend({...source,sourceCallId:'whitespace-label',agentKind:'pi',
    message:'\n  [task:architect] Propose one feature'});
  assert.equal(whitespaceLabel.ok,false);assert.equal(whitespaceLabel.code,'council_role_intent_required');
  let missingMessage;
  await assert.doesNotReject(async()=>{missingMessage=await host.codexSend({...source,
    sourceCallId:'missing-message',agentKind:'pi',message:null});});
  assert.equal(missingMessage.ok,false);
  const transferDenied=await host.codexPrepareTransfer({...source,sourceCallId:'transfer',
    sourceChildId:'ct_missing',expectedHistoryHead:{seq:1,hash:'a'.repeat(64)},
    councilRole:'architect',phaseId:'proposal',sourceRevision:'head',idempotencyKey:'unassigned-transfer',
    objective:'Propose one feature',acceptance:'One bounded proposal'});
  assert.equal(transferDenied.ok,false);assert.equal(transferDenied.code,'council_role_intent_required');
  assert.equal(sessions,0);assert.equal(prompts.length,0);
  const neutral=await host.codexSend({...source,sourceCallId:'neutral',agentKind:'pi',
    label:'Unassigned council contribution — propose one feature',message:'Propose one feature'});
  assert.equal(neutral.ok,true,neutral.error);assert.equal(sessions,1);assert.equal(prompts.length,1);
  const read=await host.read({conversationId:'task',childId:neutral.json.childId});
  assert.equal(read.json.child.continuity,undefined);
  assert.doesNotMatch(prompts[0],/Council role brief/);
  const enabledPreferences={version:1,revision:turnPolicy.revision,rankWorkhorses:false,
    parallelAgents:Object.fromEntries(COUNCIL_ROLES.map(role=>[role,role==='architect'?1:0]))};
  const roleSelection={...selection,councilPreferences:enabledPreferences};
  const rolePrepared=await host.prepareGrant(roleSelection);assert.equal(rolePrepared.ok,true,rolePrepared.error);
  assert.equal((await host.grantCommit({...roleSelection,threadId:'task',turnId:'role-on',
    intentId:rolePrepared.json.intentId})).ok,true);
  const roleSend=await host.codexSend({...source,sourceTurnId:'role-on',sourceCallId:'role-on',agentKind:'pi',
    councilRole:'architect',phaseId:'proposal',sourceRevision:'head',label:'[architect] First proposal',
    message:'Propose one feature'});
  assert.equal(roleSend.ok,true,roleSend.error);assert.equal(sessions,2);
  // The owner can steer the current turn while the adapter is in preflight.
  // Removing the role must stop its already-prepared follow-up before prompt.
  beforePrompt=async()=>{
    const changed=await host.prepareGrant(selection);assert.equal(changed.ok,true,changed.error);
    const committed=await host.grantCommit({...selection,threadId:'task',turnId:'role-on',
      intentId:changed.json.intentId});
    assert.equal(committed.ok,true,committed.error);
  };
  const changedDuringPreflight=await host.codexSend({...source,sourceTurnId:'role-on',sourceCallId:'role-change',
    childId:roleSend.json.childId,councilRole:'architect',phaseId:'proposal',sourceRevision:'head',
    message:'Continue the proposal'});
  assert.equal(changedDuringPreflight.ok,false);
  assert.equal(prompts.length,2,'role removal stops the preflighted prompt');
  beforePrompt=undefined;
  const offPrepared=await host.prepareGrant(selection);assert.equal(offPrepared.ok,true,offPrepared.error);
  assert.equal((await host.grantCommit({...selection,threadId:'task',turnId:'role-off',
    intentId:offPrepared.json.intentId})).ok,true);
  const follow=await host.codexSend({...source,sourceTurnId:'role-off',sourceCallId:'follow',childId:roleSend.json.childId,
    agentKind:'pi',message:'Continue the proposal'});
  assert.equal(follow.ok,false);assert.equal(follow.code,'council_role_intent_required');
  assert.equal(sessions,2);assert.equal(prompts.length,2);
});

import { councilAssignments } from './host-council-continuity.mjs';
test('council projection attributes replies per prompt and never promotes partial or cancelled work', () => {
 const assignment = (messageId, role='planner') => ({childId:'ct_projection',messageId,role,turnId:'turn',phaseId:'phase',at:'2026-09-25T00:00:00Z'});
 const record = {childId:'ct_projection',status:'running',progress:{status:'idle'},continuity:{history:[assignment('p1'),assignment('p2','architect')]},
  messages:[{messageId:'p1',actor:'codex',text:'first'},{messageId:'r1',actor:'agent',text:'done'},
   {messageId:'p2',actor:'codex',text:'second'},{messageId:'r2',actor:'agent',text:'partial'}],
  activity:[{messageId:'p1',sourceTurnId:'turn',stage:'complete'},
   {messageId:'p2',sourceTurnId:'turn',stage:'failed-after-response'}]};
 assert.deepEqual(councilAssignments(record).map(r=>r.state),['reply-ready','unavailable']);
 record.activity[1].stage='complete';record.status='cancelled';
 assert.deepEqual(councilAssignments(record).map(r=>r.state),['reply-ready','unavailable']);
 record.status='running';
 assert.equal(councilAssignments(record)[1].state,'reply-ready');
 record.activity[1].stage='response-observed';
 assert.equal(councilAssignments(record)[1].state,'unavailable');
 record.messages=record.messages.slice(2);record.activity=record.activity.slice(1);
 assert.equal(councilAssignments(record)[0].state,'unavailable','trimmed evidence is not invented');
 assert.equal(councilAssignments(record)[0].replyMessageId,null,'later reply cannot satisfy trimmed prompt');
 assert.deepEqual(councilAssignments({messages:[]}),[]);
});


test("exact member selection binds owner role intent, including empty enabled roles", async () => {
  const { evaluateOwnerRoleIntent } = await import('./host-council-continuity.mjs');
  const a = { kind: 'muse', modelId: 'wonder', effortId: 'max' };
  const preferences = { parallelAgents: { planner: 2, investigator: 2 }, selectedMembers: { planner: [a], investigator: [] } };
  assert.equal(evaluateOwnerRoleIntent({ role: 'planner', preferences, config: a }).ok, true);
  for (const config of [{ ...a, effortId: 'high' }, { ...a, modelId: 'full' }, { ...a, kind: 'opencode' }])
    assert.equal(evaluateOwnerRoleIntent({ role: 'planner', preferences, config }).code, 'council_member_not_selected');
  const empty = evaluateOwnerRoleIntent({ role: 'investigator', preferences, config: a });
  assert.equal(empty.ok, false); assert.equal(empty.intent.mode, 'roles-enabled');
  assert.ok(!empty.intent.enabledRoles.includes('investigator'), 'empty membership enables no role; the populated Planner still prevents an unassigned bypass');
  assert.equal(evaluateOwnerRoleIntent({ preferences, config: a }).ok, false, 'omitting the role cannot bypass member choices');
  assert.equal(evaluateOwnerRoleIntent({ preferences: { ...preferences, parallelAgents: {} }, config: a }).ok, true);
  const unassigned = { parallelAgents: { investigator: 2 }, selectedMembers: { investigator: [] } };
  assert.equal(evaluateOwnerRoleIntent({ preferences: unassigned, config: a }).intent.mode, 'unassigned');
});

test("a tuple outside owner role selections stays unassigned for both read and write access", () => {
  const writer = { kind: 'pi', modelId: 'model', effortId: 'high' };
  const member = { kind: 'muse', modelId: 'wonder', effortId: 'max' };
  const preferences = { parallelAgents: { planner: 1 }, selectedMembers: { planner: [member] } };
  // The owner enabled a council role, and this write-enabled tuple is not one
  // of its members. It stays dispatchable as an unassigned isolated writer.
  assert.equal(evaluateOwnerRoleIntent({ preferences, config: { ...writer, targetMode: 'isolated-worktree' } }).ok, true);
  // A read-only or trusted-host tuple can also be unassigned in a mixed council.
  assert.equal(evaluateOwnerRoleIntent({ preferences, config: writer }).ok, true);
  // A tuple that is a member of an enabled role must be dispatched through it.
  const memberWriter = { ...member, targetMode: 'isolated-worktree' };
  assert.equal(evaluateOwnerRoleIntent({ preferences, config: memberWriter }).ok, false);
  assert.equal(evaluateOwnerRoleIntent({ role: 'planner', preferences, config: memberWriter }).ok, true);
});

test('legacy role membership binds only the project seats, leaving other selections unassigned', () => {
  const member = { kind: 'muse', modelId: 'wonder', effortId: 'max' };
  const other = { kind: 'pi', modelId: 'model', effortId: 'high' };
  const preferences = { parallelAgents: { planner: 1 } };
  const legacyRoleMembers = { planner: [member] };
  assert.equal(evaluateOwnerRoleIntent({ preferences, legacyRoleMembers, config: member }).code, 'council_role_intent_required');
  assert.equal(evaluateOwnerRoleIntent({ preferences, legacyRoleMembers, config: other }).ok, true);
  assert.equal(evaluateOwnerRoleIntent({ preferences: null, config: member }).ok, true);
});

test('workhorse dispatch requires write access and preserves read-only for other roles', async () => {
  const haiku = { kind: 'claude-code', modelId: 'haiku', effortId: 'high' };
  const writePreferences = { parallelAgents: { workhorse: 1 }, selectedMembers: { workhorse: [haiku] } };
  // Read-only Workhorse is rejected with actionable hint and no automatic permission change
  const readOnly = evaluateOwnerRoleIntent({ role: 'workhorse', preferences: writePreferences, config: haiku });
  assert.equal(readOnly.ok, false);
  assert.equal(readOnly.code, 'workhorse_write_access_required');
  assert.match(readOnly.error, /haiku/);
  assert.match(readOnly.error, /isolated-worktree/);
  assert.match(readOnly.error, /No permissions were changed/);
  // Valid isolated-worktree and current-branch writer selections are honored
  for (const targetMode of ['isolated-worktree', 'current-branch']) {
    const writable = { ...haiku, targetMode };
    assert.equal(evaluateOwnerRoleIntent({ role: 'workhorse', preferences: writePreferences, config: writable }).ok, true, `workhorse ${targetMode} validates`);
    assert.equal(checkRoleAssignment({ role: 'workhorse', phaseId: 'p', sourceRevision: 'h', roles: fullRoles({ workhorse: { seats: [{ agent: haiku.kind, model: haiku.modelId, 'reasoning-effort': haiku.effortId }] } }), config: writable, targetMode }).role, 'workhorse');
  }
  // Writable assigned folder also counts as write
  const assigned = { ...haiku, assignedWorkspace: { path: '/tmp/ws', access: 'read-write' } };
  assert.equal(evaluateOwnerRoleIntent({ role: 'workhorse', preferences: writePreferences, config: assigned }).ok, true, 'assigned read-write counts as write');
  // Read-only remains valid for other roles
  const investigator = { kind: 'pi', modelId: 'model', effortId: 'high' };
  const readOnlyInvestigatorPrefs = { parallelAgents: { investigator: 1 }, selectedMembers: { investigator: [investigator] } };
  assert.equal(evaluateOwnerRoleIntent({ role: 'investigator', preferences: readOnlyInvestigatorPrefs, config: investigator }).ok, true, 'read-only investigator stays valid');
  // checkRoleAssignment rejects read-only workhorse with actionable message
  assert.throws(() => checkRoleAssignment({ role: 'workhorse', phaseId: 'p', sourceRevision: 'h', roles: fullRoles({ workhorse: { seats: [{ agent: haiku.kind, model: haiku.modelId, 'reasoning-effort': haiku.effortId }] } }), config: haiku, targetMode: 'read-only' }),
    (error) => /workhorse.*haiku.*read-only.*isolated-worktree.*No permissions were changed/.test(error.message) && error.code === 'workhorse_write_access_required');
  // checkRoleAssignment also rejects a spoofed writable targetMode masking a read-only grant
  assert.throws(() => checkRoleAssignment({ role: 'workhorse', phaseId: 'p', sourceRevision: 'h', roles: fullRoles({ workhorse: { seats: [{ agent: haiku.kind, model: haiku.modelId, 'reasoning-effort': haiku.effortId }] } }), config: haiku, targetMode: 'isolated-worktree' }),
    (error) => error.code === 'workhorse_write_access_required');
  // But checkRoleAssignment with mismatched tuple still fails for exact seat
  assert.throws(() => checkRoleAssignment({ role: 'workhorse', phaseId: 'p', sourceRevision: 'h', roles: fullRoles({ workhorse: { seats: [{ agent: 'pi', model: 'other', 'reasoning-effort': 'high' }] } }), config: { ...haiku, targetMode: 'isolated-worktree' }, targetMode: 'isolated-worktree' }));
});

test("an explicitly selected Architect can dispatch with empty project seats and zero quorum", async () => {
  const { selectedCouncilRoles } = await import("./host-council-defaults.mjs");
  const roles = Object.fromEntries(COUNCIL_ROLES.map(role => [role, { quorum: role === "architect" ? 0 : 1, seats: [] }]));
  const config = { kind: "muse", modelId: "selected-model", effortId: "high", targetMode: "read-only" };
  const selectedMembers = Object.fromEntries(COUNCIL_ROLES.map(role => [role, role === "architect" ? [config] : []]));
  const parallelAgents = Object.fromEntries(COUNCIL_ROLES.map(role => [role, role === "architect" ? 1 : 0]));
  const assignment = { role: "architect", phaseId: "design", sourceRevision: "source", config };
  const effective = selectedCouncilRoles(roles, { selectedMembers, parallelAgents });
  assert.equal(checkRoleAssignment({ ...assignment, roles: effective }).role, "architect");
  assert.equal(roles.architect.seats.length, 0);
  assert.throws(() => checkRoleAssignment({ ...assignment,
    roles: selectedCouncilRoles(roles, { selectedMembers, parallelAgents, mainRoles: ["architect"] }),
  }), /valid populated declaration/);
});
