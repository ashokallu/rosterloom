import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {parseCouncilConfig,ROLE_NAMES,initCouncilDirectory} from './council-config.mjs';
import {checkCouncilRound,planDemandRound,councilRoleIntent} from './council-round.mjs';
import {councilRoleIntent as hostCouncilRoleIntent} from '../../linux-features/acp-task-ui/host-council-continuity.mjs';
import {demandWaves,explainCouncilSeats,PI_API_KEY_SERIAL_PROVIDERS,scheduleDemandWaves} from '../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-demand.mjs';
import {PI_API_KEY_PROVIDERS} from '../../linux-features/acp-task-ui/host-pi-api-key-providers.mjs';
const producer={agent:'codex-acp',model:'writer','reasoning-effort':'high',rank:10};
const judge=n=>({agent:'claude-code',model:'judge-'+n,'reasoning-effort':'high',rank:n*10});
const parallel=(counts={})=>Object.fromEntries(ROLE_NAMES.map(role=>[role,Object.hasOwn(counts,role)?counts[role]:2]));
const capturedTurn=(counts={})=>({turnPreferences:{parallelAgents:parallel(counts)}});
function config(empty=false){return parseCouncilConfig(JSON.stringify({version:2,roles:Object.fromEntries(ROLE_NAMES.map(role=>[role,{quorum:1,width:3,'parallel-agents':2,seats:empty?[]:role==='code-reviewer'?[judge(1),judge(2),judge(3)]:[producer]}]))}));}
const assignment=(id,role,dependsOn=[],reviews=[])=>({id,role,purpose:'bounded '+role,scope:['src/'+(role==='workhorse'?id:'*').replace('*','review')],acceptance:'specified outcome and checks',dependsOn,reviews});
function packet(){return {version:3,threadId:'task',turnId:'turn',outcome:'implement',complexity:'low',complexityReason:'one bounded behavior',risk:'low',riskReason:'local reversible change',rationale:'one author and decisive checks',architectureRequired:false,demand:{workhorse:1},assignments:[assignment('build','workhorse')],verification:{present:true},requiredChecks:['node --test'],grant:{threadId:'task',turnId:'turn',councilWorkflow:capturedTurn(),agents:[{kind:producer.agent,modelId:producer.model,effortId:producer['reasoning-effort'],catalogRevision:'catalog',runtimeRevision:'read',writeRuntimeRevision:'write',targetMode:'isolated-worktree'},...[1,2,3].map(n=>({kind:judge(n).agent,modelId:judge(n).model,effortId:'high',catalogRevision:'catalog',runtimeRevision:'read',targetMode:'read-only'}))]}};}
const artifact=(char='a')=>({sha256:char.repeat(64),bytes:12,baseRevision:'base',sourceRevision:'source',contextDigest:'b'.repeat(64),complete:true});
const binding=a=>JSON.stringify([a.sha256,a.bytes,a.baseRevision,a.sourceRevision,a.contextDigest]);
test('an architectural assignment can start without a Planner or accepted plan',()=>{
 const p=packet();p.architectureRequired=true;p.demand={architect:1};p.assignments=[assignment('design','architect')];
 const result=planDemandRound(config(),p);assert.equal(result.ok,true,result.errors?.join(';'));
  const disabled = config();
  disabled.roles.architect.quorum = 0;
  const blocked = planDemandRound(disabled, p);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.held, true);
  assert.match(blocked.coverage.architect.reason, /disabled/);
 assert.deepEqual(result.assignments[0].dependsOn,[]);assert.equal(result.assignments[0].role,'architect');
});
function complete(p,c=config()){const plan=planDemandRound(c,p);assert.equal(plan.ok,true,plan.errors?.join(';'));return {...p,completion:{grant:structuredClone(p.grant),effectsReconciled:true,verification:[{command:'node --test',passed:true,evidence:'test receipt',targets:Object.fromEntries(plan.assignments.filter(a=>!a.reviews.length).map(a=>[a.id,binding(artifact())]))}],results:plan.assignments.map((a,i)=>({id:a.id,seat:a.seat,childId:plan.council.mainMayExecute?'parent:codex':'child-'+i,lineageId:'lineage-'+i,promptMessageId:'prompt-'+i,complete:true,artifact:artifact(),inputs:Object.fromEntries(a.dependsOn.map(id=>[id,binding(artifact())])),...(a.reviews.length?{verdict:'approve',coverage:'whole target',limits:'source only'}:{})}))}};}
test('small verified fix requires one producer, zero discretionary judges, and final exact evidence',()=>{
 const p=packet();assert.equal(planDemandRound(config(),p).assignments.length,1);const done=complete(p);assert.equal(checkCouncilRound(config(),done).readyToClose,true);
 for(const change of [p=>p.completion.results[0].artifact.complete=false,p=>p.completion.results[0].seat.model='wrong',p=>p.completion.verification=[],p=>p.completion.effectsReconciled=false]){const bad=structuredClone(done);change(bad);assert.equal(checkCouncilRound(config(),bad).readyToClose,false);}
});
test('declared three judges survive capacity two and all review the same final content',()=>{
 const p=packet();p.demand['code-reviewer']=3;p.assignments.push(...[1,2,3].map(n=>assignment('review-'+n,'code-reviewer',['build'],['build'])));
 const plan=planDemandRound(config(),p);assert.deepEqual(plan.coverage['code-reviewer'].waves.map(w=>w.length),[2,1]);assert.equal(checkCouncilRound(config(),complete(p)).readyToClose,true);
 for(const change of [p=>p.completion.results[1].inputs.build='old',p=>p.completion.results[1].lineageId='lineage-0',p=>p.completion.results[2].verdict='changes-requested']){const bad=complete(p);change(bad);assert.equal(checkCouncilRound(config(),bad).readyToClose,false);}
 const pending=complete(p);pending.completion.results.pop();const checked=checkCouncilRound(config(),pending);assert.equal(checked.readyToClose,false);assert.equal(checked.nextAction.assignmentId,'review-3');
});
test('Pi API-key demand queues the same provider across models while another provider overlaps',()=>{
 assert.deepEqual([...PI_API_KEY_SERIAL_PROVIDERS].sort(),PI_API_KEY_PROVIDERS.map(provider=>provider.id).sort());
 const kimi1={agent:'pi',model:'kimi-coding/k3.1-pro','reasoning-effort':'high',rank:10};
 const kimi2={agent:'pi',model:'kimi-coding/kimi-for-coding','reasoning-effort':'max',rank:20};
 const mini={agent:'pi',model:'minimax/MiniMax-M3.1-Flash','reasoning-effort':'xhigh',rank:30};
 const waves=demandWaves([kimi1,kimi2,mini],{required:3,capacity:2,width:3,independent:true});
 assert.equal(waves.ok,true);assert.deepEqual(waves.waves,[[kimi1,mini],[kimi2]]);
 const c=config();c.roles['code-reviewer'].seats=[kimi1,kimi2,mini];
 const checked=parseCouncilConfig(JSON.stringify({version:2,roles:c.roles}));assert.equal(checked.ok,true,checked.errors?.join(';'));
 const p=packet();p.demand['code-reviewer']=3;
 p.assignments.push(...[1,2,3].map(n=>assignment('review-'+n,'code-reviewer',['build'],['build'])));
 p.grant.agents=[p.grant.agents[0],...[kimi1,kimi2,mini].map(seat=>({kind:seat.agent,modelId:seat.model,
  effortId:seat['reasoning-effort'],catalogRevision:'catalog',runtimeRevision:'read',targetMode:'read-only'}))];
 const done=complete(p,checked);done.completion.results=done.completion.results.slice(0,1);
 const result=checkCouncilRound(checked,done);assert.equal(result.ok,true,result.errors?.join(';'));
 assert.deepEqual(result.nextActions.map(action=>action.assignmentId),['review-1','review-3']);
 assert.equal(result.queuedActions.find(action=>action.assignmentId==='review-2')?.reason,'provider-capacity');
 assert.deepEqual(result.coverage['code-reviewer'].waves,[[kimi1,mini],[kimi2]]);
 const plan=planDemandRound(checked,p);
 done.completion.running=[{id:'review-1',seat:plan.assignments.find(a=>a.id==='review-1').seat,
  childId:'live-1',promptMessageId:'prompt-live-1'}];
 const running=checkCouncilRound(checked,done);assert.equal(running.ok,true,running.errors?.join(';'));
 assert.deepEqual(running.nextActions.map(action=>action.assignmentId),['review-3']);
 assert.equal(running.queuedActions.find(action=>action.assignmentId==='review-2')?.reason,'provider-capacity');
 done.completion.running.push({id:'review-2',seat:plan.assignments.find(a=>a.id==='review-2').seat,
  childId:'live-2',promptMessageId:'prompt-live-2'});
 const conflict=checkCouncilRound(checked,done);assert.equal(conflict.dispatchBlocked,true);
 assert.match(conflict.errors.join(' '),/Pi provider capacity exceeded/);
});
test('Pi provider capacity is shared across council roles',()=>{
 const first={agent:'pi',model:'kimi-coding/k3.1-pro','reasoning-effort':'high',rank:10};
 const second={agent:'pi',model:'kimi-coding/kimi-for-coding','reasoning-effort':'max',rank:10};
 const c=config();c.roles.investigator.seats=[first];c.roles.architect.seats=[second];
 const checked=parseCouncilConfig(JSON.stringify({version:2,roles:c.roles}));
 assert.equal(checked.ok,true,checked.errors?.join(';'));
 const p=packet();p.outcome='investigate';p.demand={investigator:1,architect:1};
 p.assignments=[assignment('investigate','investigator'),assignment('design','architect')];
 p.grant.agents=[first,second].map(seat=>({kind:seat.agent,modelId:seat.model,
  effortId:seat['reasoning-effort'],catalogRevision:'catalog',runtimeRevision:'read',targetMode:'read-only'}));
 const result=checkCouncilRound(checked,p);
 assert.equal(result.ok,true,result.errors?.join(';'));
 assert.deepEqual(result.nextActions.map(action=>action.assignmentId),['investigate']);
 assert.equal(result.queuedActions.find(action=>action.assignmentId==='design')?.reason,'provider-capacity');
});
test('assignment graph rejects cycles, overlap, missing coverage, required architecture and malformed rows',()=>{
 for(const change of [p=>p.assignments[0]=null,p=>p.assignments[0].dependsOn=['build'],p=>p.assignments[0].dependsOn=['missing'],p=>p.architectureRequired=true,p=>p.demand.workhorse=2,p=>p.assignments[0].scope=['../outside']]){const p=packet();change(p);assert.equal(planDemandRound(config(),p).ok,false);}
 const p=packet();p.demand.workhorse=2;p.assignments.push({...assignment('other','workhorse'),scope:['src/build']});assert.match(planDemandRound(config(),p).errors.join(' '),/overlapping/);
 const before=checkCouncilRound(config(),packet());assert.deepEqual(before.nextActions.map(a=>a.assignmentId),['build']);
});
test('empty declaration permits authorized Main; populated unavailable and unknown are held',()=>{
 const p=packet();p.grant.agents=[];assert.equal(planDemandRound(config(),p).council.state,'populated-unavailable');
 const empty=config(true);const plan=planDemandRound(empty,p);assert.equal(plan.ok,true);assert.equal(plan.council.mainMayExecute,true);assert.equal(checkCouncilRound(empty,complete(p,empty)).readyToClose,true);
 assert.equal(planDemandRound({ok:false},p).ok,false);
});
test('public CLI checks the new packet and refuses legacy acceptance',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'demand-cli-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));initCouncilDirectory(root);const c=config();fs.writeFileSync(path.join(root,'.codex-council/config.jsonc'),JSON.stringify({version:2,roles:c.roles}));const file=path.join(root,'packet.json'),script=path.resolve('scripts/acp/council-round.mjs');
 const run=()=>spawnSync(process.execPath,[script,'--check',root,file,'--require-ready'],{encoding:'utf8'});
 fs.writeFileSync(file,JSON.stringify(complete(packet())));assert.equal(run().status,0,run().stderr);
 fs.writeFileSync(file,JSON.stringify({version:2}));assert.equal(run().status,1);
});
test('host config and continuity consume the checked canonical demand contract',()=>{
 const source=fs.readFileSync('plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-demand.mjs','utf8');
 assert.equal(fs.readFileSync('linux-features/acp-task-ui/host-council-demand.mjs','utf8'),source);
 for(const name of ['host-council-defaults.mjs','host-council-continuity.mjs'])assert.match(fs.readFileSync('linux-features/acp-task-ui/'+name,'utf8'),/classifyDeclaredCouncil/);
 assert.equal(JSON.parse(fs.readFileSync('linux-features/acp-task-ui/feature.json','utf8')).resources.some(r=>r.source==='host-council-demand.mjs'),true);
});
test('coverage quorum may exceed simultaneous capacity without losing declared demand',()=>{
 const c=config();c.roles['code-reviewer'].quorum=3;
 const p=packet();p.demand['code-reviewer']=3;p.assignments.push(...[1,2,3].map(n=>assignment('review-'+n,'code-reviewer',['build'],['build'])));
 const planned=planDemandRound(c,p);assert.equal(planned.ok,true,planned.errors?.join(';'));assert.deepEqual(planned.coverage['code-reviewer'].waves.map(w=>w.length),[2,1]);
  assert.equal(checkCouncilRound(c, complete(p)).ok, true);
  const role = "code-reviewer";
  for (const continuity of [undefined, {
    projectRoot: "/project", objectiveId: "review", sourceRevision: "baseline",
    briefDigest: "brief", phaseIds: {}, sessions: [],
  }]) {
    const packetWithRoute = { ...p, continuity };
    const partial = structuredClone(c);
    partial.roles[role].seats.pop();
    const held = planDemandRound(partial, packetWithRoute);
    assert.equal(held.ok, false);
    assert.equal(held.held, true);
    assert.equal(checkCouncilRound(partial, { ...complete(p), continuity }).ok, false);

    // Even a single requested judgment needs an eligible quorum.
    const one = structuredClone(packetWithRoute);
    one.demand[role] = 1;
    one.assignments.splice(-2);
    partial.roles[role].quorum = 2;
    partial.roles[role]["parallel-agents"] = 1;
    one.grant.councilWorkflow.turnPreferences.parallelAgents[role] = 1;
    const sequential = structuredClone(one);
    sequential.demand[role] = 2;
    sequential.assignments = packetWithRoute.assignments.slice(0, -1);
    const waves = planDemandRound(partial, sequential);
    assert.equal(waves.ok, true);
    assert.deepEqual(waves.coverage[role].waves.map(wave => wave.length), [1, 1]);
    if (continuity) {
      const ranked = structuredClone(c);
      Object.assign(ranked.roles[role], { width: 2, quorum: 2, "parallel-agents": 1 });
      const [first, second] = ranked.roles[role].seats;
      const busy = structuredClone(sequential);
      busy.continuity.sessions.push({
        childId: role + first.rank, parentTaskId: busy.threadId, projectRoot: continuity.projectRoot,
        agentKind: first.agent, modelId: first.model, effortId: first["reasoning-effort"],
        status: "running", continuity: { history: [{ role }] },
      });
      const plannedBusy = planDemandRound(ranked, busy);
      assert.equal(plannedBusy.ok, true);
      const reviewers = plannedBusy.assignments.filter(row => row.role === role);
      assert.deepEqual(reviewers.map(row => row.seat), [first, second]);
      assert.equal(reviewers[0].action, "queue");
    }
    assert.equal(planDemandRound(partial, one).ok, true);
    partial.roles[role].seats.pop();
    const tooFew = planDemandRound(partial, one);
    assert.equal(tooFew.ok, false);
    assert.equal(tooFew.held, true);
    assert.match(tooFew.coverage[role].reason, /quorum/);
  }
});

test('positive host-captured role counts keep the same enabled-role plan',()=>{
 const p=packet(),plan=planDemandRound(config(),p),checked=checkCouncilRound(config(),p);
 assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.deepEqual(plan.roleIntent,{mode:'roles-enabled',enabledRoles:[...ROLE_NAMES]});
 assert.deepEqual(plan.coverage.workhorse.assigned.map(seat=>seat.model),['writer']);
 assert.deepEqual(checked.nextActions.map(a=>a.assignmentId),['build']);
 assert.equal(checked.dispatchBlocked,false);
});

test('offline role intent uses the host positive-safe-integer predicate',async()=>{
 const {councilRoleIntent}=await import('./council-round.mjs');
 assert.deepEqual(councilRoleIntent({parallelAgents:{workhorse:2,planner:0,architect:1.5,critic:-1,investigator:'1'}}),
  {mode:'roles-enabled',enabledRoles:['workhorse']});
 for(const preferences of [null, {},{parallelAgents:null}])
  assert.deepEqual(councilRoleIntent(preferences),{mode:'unassigned',enabledRoles:[]});
 assert.deepEqual(councilRoleIntent({parallelAgents:parallel(),mainRoles:['workhorse']}),
  {mode:'roles-enabled',enabledRoles:ROLE_NAMES.filter(role=>role!=='workhorse'),mainRoles:['workhorse']});
 assert.deepEqual(councilRoleIntent({parallelAgents:Object.fromEntries(ROLE_NAMES.map(role=>[role,0])),
  mainRoles:['workhorse']}),{mode:'unassigned',enabledRoles:[],mainRoles:[]},
  'a Main-owned role still needs a positive captured count');
 const normalize = intent => ({ ...intent,
   enabledRoles: [...intent.enabledRoles].sort(),
   ...(Object.hasOwn(intent, 'mainRoles') ? { mainRoles: [...intent.mainRoles].sort() } : {}) });
 for (const preferences of [
   null,
   { parallelAgents: { workhorse: 2, planner: 0, architect: 1.5, critic: -1, investigator: '1' } },
   { parallelAgents: parallel() },
   { parallelAgents: parallel(), mainRoles: ['workhorse'] },
   { parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 0])), mainRoles: ['workhorse'] },
 ]) assert.deepEqual(normalize(councilRoleIntent(preferences)), normalize(hostCouncilRoleIntent(preferences)));
});

test('a zero count is not enabling intent: the named role is held and not dispatchable',()=>{
 const p=packet();p.grant.councilWorkflow=capturedTurn({workhorse:0});
 const plan=planDemandRound(config(),p);
 assert.equal(plan.ok,false);
 assert.equal(plan.dispatchBlocked,true);
 assert.equal(plan.readyToClose,false);
 assert.equal(plan.coverage.workhorse.code,'ROLE_NOT_ENABLED_THIS_TURN');
 assert.ok(plan.errors.some(error=>error.includes('workhorse')&&error.includes('ROLE_NOT_ENABLED_THIS_TURN')),plan.errors.join(';'));
 assert.deepEqual(plan.nextActions??[],[]);
});

test('a missing parallelAgents entry is not enabled intent',()=>{
 const p=packet(),counts=parallel();delete counts.workhorse;
 p.grant.councilWorkflow={turnPreferences:{parallelAgents:counts}};
 const plan=planDemandRound(config(),p);
 assert.equal(plan.ok,false);
 assert.equal(plan.coverage.workhorse.code,'ROLE_NOT_ENABLED_THIS_TURN');
 assert.match(plan.errors.join(' '),/workhorse/);
 assert.deepEqual(plan.nextActions??[],[]);
});

test('non-integer, string, null and negative counts are refused without planning the role',()=>{
 for(const invalid of [1.5,'2',null,-1]){
  const p=packet();p.grant.councilWorkflow=capturedTurn({workhorse:invalid});
  const plan=planDemandRound(config(),p);
  assert.equal(plan.ok,false,String(invalid));
  assert.equal(plan.dispatchBlocked,true,String(invalid));
  assert.match(plan.errors.join(' '),/workhorse/,String(invalid));
  assert.deepEqual(plan.nextActions??[],[]);
 }
});

test('a packet without any captured turnPreferences does not enable every role',()=>{
 const p=packet();delete p.grant.councilWorkflow;
 const plan=planDemandRound(config(),p);
 assert.equal(plan.ok,false);
 assert.equal(plan.dispatchBlocked,true);
 assert.equal(plan.coverage.workhorse.code,'ROLE_NOT_ENABLED_THIS_TURN');
 assert.match(plan.errors.join(' '),/workhorse/);
 assert.match(plan.errors.join(' '),/no host-captured turnPreferences\.parallelAgents/);
 assert.deepEqual(plan.nextActions??[],[]);
});

test('zero demand with zero capacity is a satisfied no-op, not an error',()=>{
 assert.deepEqual(scheduleDemandWaves([],{capacity:0}),[]);
 assert.throws(()=>scheduleDemandWaves([producer],{capacity:0}),/positive when seats are assigned/);
 const p=packet();p.demand={workhorse:1,architect:0};p.grant.councilWorkflow=capturedTurn({architect:0});
 const plan=checkCouncilRound(config(),p);
 assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.equal(plan.held,false);
 assert.equal(plan.coverage.architect.code,'ZERO_DEMAND_ZERO_CAPACITY');
 assert.deepEqual(plan.coverage.architect.assigned,[]);
 assert.deepEqual(plan.coverage.architect.waves,[]);
 assert.deepEqual(plan.nextActions.map(a=>a.assignmentId),['build']);
});

test('an enabled role with no eligible exact tuple is held as NO_ELIGIBLE_SEAT',()=>{
 const p=packet();p.grant.agents.shift();
 p.grant.councilWorkflow=capturedTurn();
 const plan=planDemandRound(config(),p);
 assert.equal(plan.ok,false,p.errors?.join(';'));
 assert.equal(plan.coverage.workhorse.code,'NO_ELIGIBLE_SEAT');
 assert.match(plan.errors.join(' '),/workhorse/);
 assert.deepEqual(plan.nextActions??[],[]);
});

test('actionable demand obeys capacity and retains accepted owners across changed busy snapshots',()=>{
 const c=config(),p=packet();p.outcome='investigate';p.demand={investigator:3};p.assignments=[1,2,3].map(n=>assignment('scan-'+n,'investigator'));
 c.roles.investigator.seats=[1,2,3].map(n=>judge(n));
 const first=checkCouncilRound(c,p);assert.equal(first.ok,true,first.errors?.join(';'));assert.deepEqual(first.nextActions.map(a=>a.assignmentId),['scan-1','scan-2']);assert.equal(first.queuedActions.find(a=>a.assignmentId==='scan-3').reason,'capacity');
 const done=complete(p,c);p.completion={...done.completion,results:[],running:first.assignments.slice(0,2).map((a,i)=>({id:a.id,seat:a.seat,childId:'child-'+i,promptMessageId:'prompt-'+i}))};
 const busy=checkCouncilRound(c,p);assert.equal(busy.ok,true,busy.errors?.join(';'));assert.deepEqual(busy.nextActions,[]);
 p.completion.results=[done.completion.results[0]];p.completion.running.shift();
 const free=checkCouncilRound(c,p);assert.equal(free.ok,true,free.errors?.join(';'));assert.deepEqual(free.nextActions.map(a=>a.assignmentId),['scan-3']);assert.deepEqual(free.assignments.map(a=>a.seat),first.assignments.map(a=>a.seat));
 p.completion.running.push({...p.completion.running[0],id:'scan-3'});assert.equal(checkCouncilRound(c,p).ok,false);
});

test('healthy same-phase incumbent wins over a newly higher ranked seat; ineligible snapshots never reuse',()=>{
 const c=config(),p=packet();p.outcome='investigate';p.demand={investigator:1};p.assignments=[assignment('scan','investigator')];c.roles.investigator.seats=[judge(1),judge(2),judge(3)];
 const session={childId:'incumbent',parentTaskId:p.threadId,projectRoot:'/project',status:'running',progress:{status:'idle'},lastActivity:{stage:'complete'},agentKind:judge(2).agent,modelId:judge(2).model,effortId:'high',catalogRevision:'catalog',runtimeRevision:'read',targetMode:'read-only',continuity:{version:1,lineageId:'l',rolesSeen:['investigator'],history:[{role:'investigator',phaseId:'scan-phase',sourceRevision:'old'}]}};
 p.continuity={projectRoot:'/project',objectiveId:'task',sourceRevision:'new',briefDigest:'brief',phaseIds:{investigator:'scan-phase'},sessions:[session]};
 const plan=planDemandRound(c,p);assert.equal(plan.ok,true,plan.errors?.join(';'));assert.equal(plan.assignments[0].seat.model,'judge-2');assert.equal(plan.assignments[0].childId,'incumbent');assert.equal(plan.assignments[0].contextRefreshRequired,true);
 const completed=complete(p,c);p.continuity.sessions[0].progress.status='working';p.completion=completed.completion;
 assert.equal(checkCouncilRound(c,p).readyToClose,true);assert.equal(checkCouncilRound(c,p).assignments[0].seat.model,'judge-2');
 delete p.completion;const next=checkCouncilRound(c,p);assert.equal(next.assignments[0].seat.model,'judge-1');assert.equal(next.assignments[0].childId,null);
 session.progress.status='idle';p.continuity.sessions=[session,{...structuredClone(session),childId:'other'}];assert.equal(planDemandRound(c,p).ok,false);
});

test('seat explanation joins grant, observed admission and busy state without granting dispatch',()=>{
 const c=config(),p=packet(),now=100000;
 const observations={'codex-acp':{observedAt:now,ready:{eligible:true,catalogRevision:'catalog',runtimeRevision:'read'}}};
 const children=[{agentKind:producer.agent,modelId:producer.model,effortId:'high',childId:'active',busy:true}];
 const row=explainCouncilSeats(c.roles,p.grant.agents,observations,children,now).workhorse[0];assert.equal(row.readinessObservation,'matching-observation');assert.deepEqual(row.busyChildIds,['active']);assert.equal(row.readinessCheck,'required-at-dispatch');
 assert.equal(Object.hasOwn(row,'executable'),false);
 assert.equal(explainCouncilSeats(c.roles,[],observations,children,now).workhorse[0].reason,'not in current exact grant');
 const unobserved=explainCouncilSeats(c.roles,p.grant.agents,observations,[],now+30001).workhorse[0];
 assert.equal(unobserved.readinessObservation,'unknown');assert.equal(unobserved.granted,true);
 assert.match(unobserved.reason,/not a rejection/);assert.equal(unobserved.readinessCheck,'required-at-dispatch');
});

test('one eligible producer serves two sequenced assignments; independent comparison still requires two',()=>{
 const c=config(),p=packet();p.demand.workhorse=2;p.assignments.push(assignment('next','workhorse',['build']));
 const initial=checkCouncilRound(c,p);assert.equal(initial.ok,true,initial.errors?.join(';'));assert.equal(initial.assignments.length,2);assert.deepEqual(initial.nextActions.map(a=>a.assignmentId),['build']);assert.deepEqual(initial.assignments[0].seat,initial.assignments[1].seat);
 const done=complete(p,c);assert.equal(checkCouncilRound(c,done).readyToClose,true);
 done.completion.results.pop();assert.equal(checkCouncilRound(c,done).nextAction.assignmentId,'next');
 p.comparison=true;assert.equal(planDemandRound(c,p).ok,false);
});

test('selecting only critic or code-reviewer without checking Main plans and completes a judge-only ACP round',()=>{
 for(const role of ['critic','code-reviewer']){
  const c=config();c.roles[role].seats=[judge(1)];
  const p=packet();p.outcome=role==='critic'?'plan':'implement';p.demand={[role]:1};p.assignments=[assignment('judge-1',role,['main-result'],['main-result'])];
  p.externalTargets=[{id:'main-result',producerChildId:'parent:codex',producerLineageId:'lineage-main',artifact:artifact()}];
  p.grant.councilWorkflow={turnPreferences:{parallelAgents:Object.fromEntries(ROLE_NAMES.map(r=>[r,r===role?1:0]))}};
  const plan=planDemandRound(c,p);
  assert.equal(plan.ok,true,plan.errors?.join(';'));
  assert.deepEqual(plan.roleIntent,{mode:'roles-enabled',enabledRoles:[role]});
  assert.equal(plan.assignments[0].seat.model,'judge-1');
  const checked=checkCouncilRound(c,p);
  assert.equal(checked.ok,true,checked.errors?.join(';'));
  assert.deepEqual(checked.nextActions.map(a=>a.assignmentId),['judge-1']);
  p.completion={grant:structuredClone(p.grant),effectsReconciled:true,verification:[{command:'node --test',passed:true,evidence:'test receipt',targets:{'main-result':binding(artifact())}}],results:[{id:'judge-1',seat:plan.assignments[0].seat,childId:'child-0',lineageId:'lineage-0',promptMessageId:'prompt-0',complete:true,artifact:artifact(),inputs:{'main-result':binding(artifact())},verdict:role==='critic'?'accept':'approve',coverage:'whole target',limits:'source only'}]};
  const done=checkCouncilRound(c,p);
  assert.equal(done.ok,true,done.errors?.join(';'));
  assert.equal(done.readyToClose,true);
  for(const change of [p=>p.completion.results[0].inputs['main-result']='stale',
    p=>p.completion.verification[0].targets['main-result']='stale',
    p=>p.completion.results[0].lineageId='lineage-main',
    p=>p.externalTargets[0].artifact.sha256='c'.repeat(64)]){
   const bad=structuredClone(p);change(bad);assert.equal(checkCouncilRound(c,bad).readyToClose,false);
  }
  const noTarget=structuredClone(p);noTarget.assignments[0].dependsOn=[];noTarget.assignments[0].reviews=[];delete noTarget.externalTargets;
  assert.equal(planDemandRound(c,noTarget).ok,false,'a judge cannot complete without a review target');
 }
});

test('role-member selection, including a newly selected tuple, controls eligible seats',()=>{
 const c=config(),p=packet();p.demand={'code-reviewer':1};
 p.externalTargets=[{id:'main-result',producerChildId:'parent:codex',producerLineageId:'lineage-main',artifact:artifact()}];
 p.assignments=[assignment('review','code-reviewer',['main-result'],['main-result'])];
 const preferences={parallelAgents:parallel({'code-reviewer':1}),selectedMembers:Object.fromEntries(ROLE_NAMES.map(role=>[role,[]]))};
 p.grant.councilWorkflow={turnPreferences:preferences};
 preferences.selectedMembers['code-reviewer']=[{kind:judge(2).agent,modelId:judge(2).model,effortId:'high'}];
 const selected=planDemandRound(c,p);assert.equal(selected.ok,true,selected.errors?.join(';'));
 assert.equal(selected.assignments[0].seat.model,'judge-2','higher-ranked unselected judge-1 must not be chosen');
 preferences.selectedMembers['code-reviewer']=[{kind:judge(3).agent,modelId:judge(3).model,effortId:'high'}];
 c.roles['code-reviewer'].seats=[judge(1),judge(2)];
 const added=planDemandRound(c,p);assert.equal(added.ok,true,added.errors?.join(';'));
 assert.equal(added.assignments[0].seat.model,'judge-3','a granted member selected for the turn need not be a project default');
 for(const role of ROLE_NAMES)c.roles[role].seats=[];
 const addedToEmpty=planDemandRound(c,p);assert.equal(addedToEmpty.ok,true,addedToEmpty.errors?.join(';'));
 assert.equal(addedToEmpty.council.state,'populated');
 assert.equal(addedToEmpty.assignments[0].seat.model,'judge-3','an owner-selected member makes the effective declaration populated');
 p.grant.agents=p.grant.agents.filter(a=>a.modelId!=='judge-3');
 assert.equal(planDemandRound(c,p).ok,false,'a selection without its exact current grant remains held');
});

test('an explicitly Main-owned role requires its brief even for an empty council',()=>{
 const p=packet();p.grant.agents=[];p.grant.councilWorkflow={turnPreferences:{parallelAgents:parallel({workhorse:1}),mainRoles:['workhorse']}};
 const plan=planDemandRound(config(true),p);assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.equal(plan.coverage.workhorse.roleBriefRequired,true);
});

test('an unselected empty council executes ordinary work through Main without a role brief',()=>{
 const p=packet();p.grant.agents=[];p.grant.councilWorkflow={turnPreferences:{parallelAgents:parallel({workhorse:0})}};
 const plan=planDemandRound(config(true),p);assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.equal(plan.coverage.workhorse.main,true);
 assert.equal(plan.coverage.workhorse.roleBriefRequired,false);
 assert.equal(plan.assignments[0].childId,'parent:codex');
 assert.equal(plan.assignments[0].action,'main');
});

test('a Main-owned role remains executable when all saved ACP role members are paused',()=>{
 const p=packet();p.grant.agents=[];p.grant.councilWorkflow={turnPreferences:{
  parallelAgents:parallel({workhorse:1}),mainRoles:['workhorse'],
  selectedMembers:Object.fromEntries(ROLE_NAMES.map(role=>[role,[]]))}};
 const plan=planDemandRound(config(),p);assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.equal(plan.assignments[0].childId,'parent:codex');
 assert.equal(plan.coverage.workhorse.roleBriefRequired,true);
});

test('malformed selected-member snapshots fail closed when planning and checking completion',()=>{
 const p=packet();const done=complete(p);
 p.grant.councilWorkflow.turnPreferences.selectedMembers={'code-reviewer':'not-an-array'};
 assert.equal(planDemandRound(config(),p).ok,false);
 done.completion.grant.councilWorkflow.turnPreferences.selectedMembers={'code-reviewer':'not-an-array'};
 assert.equal(checkCouncilRound(config(),done).readyToClose,false);
});

test('explicitly selecting Main for a producer role binds that role to parent:codex while enabled ACP judges review it',()=>{
 const c=config(),p=packet();
 p.demand={workhorse:1,'code-reviewer':1};
 p.assignments=[assignment('build','workhorse'),assignment('review-1','code-reviewer',['build'],['build'])];
 p.grant.councilWorkflow={turnPreferences:{mainRoles:['workhorse'],parallelAgents:Object.fromEntries(ROLE_NAMES.map(r=>[r,r==='workhorse'||r==='code-reviewer'?1:0]))}};
 const plan=planDemandRound(c,p);
 assert.equal(plan.ok,true,plan.errors?.join(';'));
 assert.deepEqual(plan.roleIntent,{mode:'roles-enabled',enabledRoles:['code-reviewer'],mainRoles:['workhorse']});
 assert.equal(plan.coverage.workhorse.main,true);
 assert.equal(plan.coverage.workhorse.code,'MAIN_EXECUTES_ROLE');
 assert.equal(plan.coverage.workhorse.roleBriefRequired,true);
 assert.equal(plan.assignments[0].seat,null);
 assert.equal(plan.assignments[0].childId,'parent:codex');
 assert.equal(plan.assignments[1].seat.model,'judge-1');
 p.completion={grant:structuredClone(p.grant),effectsReconciled:true,verification:[{command:'node --test',passed:true,evidence:'test receipt',targets:{build:binding(artifact())}}],results:[
  {id:'build',seat:null,childId:'parent:codex',lineageId:'lineage-main',promptMessageId:'prompt-main',complete:true,artifact:artifact(),inputs:{}},
  {id:'review-1',seat:plan.assignments[1].seat,childId:'child-1',lineageId:'lineage-1',promptMessageId:'prompt-1',complete:true,artifact:artifact(),inputs:{build:binding(artifact())},verdict:'approve',coverage:'whole target',limits:'source only'},
 ]};
 const done=checkCouncilRound(c,p);
 assert.equal(done.ok,true,done.errors?.join(';'));
 assert.equal(done.readyToClose,true);
});

test('changing selected role members invalidates completion even when counts stay unchanged',()=>{
 const p=packet(),member={kind:producer.agent,modelId:producer.model,effortId:producer['reasoning-effort']};
 p.grant.councilWorkflow.turnPreferences.selectedMembers=Object.fromEntries(ROLE_NAMES.map(role=>
  [role,role==='workhorse'?[member]:[]]));
 const done=complete(p);assert.equal(checkCouncilRound(config(),done).readyToClose,true);
 const changed=structuredClone(done);
 changed.completion.grant.councilWorkflow.turnPreferences.selectedMembers.workhorse=[];
 const checked=checkCouncilRound(config(),changed);
 assert.equal(checked.readyToClose,false);
 assert.match(checked.errors.join(' '),/completion grant differs/);
});

test("v4 round routes a configured seat but never converts a proposal to host authority", async () => {
  const { CONTRACT: contract } = await import("./council-contract/index.mjs");
  const { migrateRoundV3 } = await import("../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-adapters.mjs");
  const proposal = migrateRoundV3({ packet: packet() }).packet;
  proposal.assignments[0].effects = [{ kind: "product_write", target: "src" }];
  const oldClient = checkCouncilRound(config(), proposal);
  assert.equal(oldClient.dispatchBlocked, true);
  const checked = checkCouncilRound(config(), proposal, { contract });
  assert.equal(checked.ok, true);
  assert.equal(checked.advisory, true);
  assert.equal(checked.dispatchAuthorized, false);
  assert.equal(checked.readyToClose, false);
  const unknown = checkCouncilRound(config(), { ...proposal, mandatoryRules: ["future"] }, { contract });
  assert.equal(unknown.dispatchBlocked, true);
  assert.equal(unknown.ok, false);
});
