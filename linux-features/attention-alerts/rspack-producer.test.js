"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { patchService, patchQuestion, patchRspackProducerAssets } = require("./rspack-producer.js");

// Small executable examples of the current upstream module shapes. The real
// signed chunks are also checked by the staged-layout validation.
const service = `{var hV=n("question"),t0={O1:globalThis.bridge},y={v:{info(){},debug(){}}},hx={E:e=>e};
function badge(){t0.O1.dispatchMessage("electron-set-badge-count",{count:0})}
function main(e,t){return(function(e,t){y.v.info("[desktop-notifications] service starting");let n=t.scope;
function f(){return t.focused}function g(id){return t.focused}
function nav(){}function show(){}let o=(0,hV.d)({scope:n,hostId:e,shouldSuppress:g,getNavigation:nav,showNotification:show});
function hidden(e){if(e?.threadAccess==="shared"||e?.parentThreadId!=null||(0,hx.E)(e?.source)?.parentThreadId!=null)return}
let subscription={event:"turn-completed",listener:n};
let turn=(a,i)=>{var s,r,o;if(r=a,o=i,o?.originator==="blocked"||r.hasPendingContinuation||f())return void y.v.debug("[desktop-notifications] suppressed turn-complete");
let l=function(e){return e.lastAgentMessage}(a);if(null==l)return void y.v.debug("[desktop-notifications] suppressed quiet turn-complete");
let u={id:\`turn-\${JSON.stringify([e,a.conversationId,a.turnId])}\`,deduplicate:!0,kind:"turn-complete",title:"done"};return u};
let approval=(t,a)=>{if(g(t.conversationId))return void y.v.debug("[desktop-notifications] suppressed approval");return true};
let question=(t,a)=>{var i;if(g(t.conversationId))return void y.v.debug("[desktop-notifications] suppressed question");return true};
let stop=t=>{for(let n of["approval","question"])void n};return{turn,approval,question,stop,o};})(e,t)}
function remote(e,T,q,t,I){if(t.size===0){for(let n of(t.clear(),e))t.set(n.id,n.has_unread_turn);return}let n=!1!==q.current,a=T??"unfocused",i="off"===a||"unfocused"===a&&n;for(let n of e){let e=t.get(n.id)??!1,a=n.has_unread_turn;t.set(n.id,a),e||!a||i||hK({scope:I,task:n})}}
function remoteField(t,z){return{id:\`remote-turn-\${JSON.stringify([1,2,t.id,z])}\`,deduplicate:null!=z,kind:"turn-complete",title:"done"}}
globalThis.exposed={main,remote,remoteField};}`;

const question = `{let label="notifications.asyncQuestion";function w({scope:e,hostId:t,shouldSuppress:r,getNavigation:_,showNotification:y}){let H={},L={},I=new Map,j="q1",G=!1;
if(H?.role==="follower"||void 0===L||false)return;I.set(j,true);
let stop=()=>{if(!I.delete(j))return;};G||(G=!0,y({id:j,kind:"question",conversationId:"question-task"},"extra-argument"));return stop}
globalThis.question=w;}`;

function inlineRemoteServiceFixture() {
  const start = service.indexOf("function remoteField(");
  const end = service.indexOf("globalThis.exposed=", start);
  const inline = service.slice(start, end).trim().replace(
    "function remoteField(t,z){return",
    'async function({scope:e,task:t}){let z=t.id,msg="[desktop-notifications] remote task details unavailable";return',
  );
  return (service.slice(0, start) + service.slice(end))
    .replace("hK({scope:I,task:n})", `${inline}({scope:I,task:n})`)
    .replace("globalThis.exposed={main,remote,remoteField}", "globalThis.exposed={main,remote}");
}

function currentServiceFixture() {
  const start = service.indexOf("function remote(");
  const end = service.indexOf("globalThis.exposed=", start);
  return (service.slice(0, start) + service.slice(end))
    // The signed module imports the host message bus and no longer sends the badge through it.
    .replace('t0={O1:globalThis.bridge}', 't0=n("host")')
    .replace('"electron-set-badge-count",{count:0}', '"view-focused",{}')
    .replace('let turn=(a,i)=>{var s,r,o;if(r=a,o=i,o?.originator==="blocked"||r.hasPendingContinuation||f())',
      'function hard(a,i){return!!i?.blocked||!!a.hasPendingContinuation||f()}' +
      'function quiet(e){if("DONT_NOTIFY"===e.automationNotificationDecision)return null;return e.lastAgentMessage}' +
      'let turn=(a,i,ctx)=>{var s;if(hard(a,i))')
    .replace('let l=function(e){return e.lastAgentMessage}(a);', 'let l=quiet(a);')
    .replace('globalThis.exposed={main,remote,remoteField}', 'globalThis.exposed={main}');
}

test("current shared turn guard preserves suppression and permits focused alerts", () => {
  const source = currentServiceFixture();
  const patched = patchService(source, "n");
  assert.ok(patched);
  const { context, events } = evaluate(patched.body);
  const options = { scope: () => {}, focused: true, getTurnMode: () => "unfocused",
    getPermissionsEnabled: () => true, getQuestionsEnabled: () => true };
  const handlers = context.exposed.main("local", options);
  const turn = { conversationId: "c", turnId: "t", status: "completed", lastAgentMessage: "done" };
  handlers.turn(turn, {});
  handlers.turn({ ...turn, hasPendingContinuation: true }, {});
  handlers.turn({ ...turn, codexLinuxCompactionOnly: true }, {});
  handlers.turn({ ...turn, automationNotificationDecision: "DONT_NOTIFY" }, {});
  handlers.turn(turn, { blocked: true });
  handlers.turn(turn, { parentThreadId: "parent" });
  options.getTurnMode = () => "off";
  handlers.turn(turn, {});
  assert.deepEqual(events.map(event => event.name), ["codex-linux-task-outcome"]);
  assert.equal(events[0].payload.conversationId, turn.conversationId);
  for (const drift of [source + source, source + '/* has_unread_turn */',
    source.replace('t0=n("host")', 't0={O1:globalThis.bridge}'),
    source.replace('"view-focused",{}', '"view-focused",{});other.O1.dispatchMessage("view-focused",{}'),
    source.replace('t0.O1.dispatchMessage(', 't0.O2.dispatchMessage('),
    source.replace('!!a.hasPendingContinuation', '!!a.other'),
    source.replace('if(hard(a,i))', 'if(hard(a,other))')]) {
    assert.equal(patchService(drift, "n"), null);
  }
});

function evaluate(body) {
  const events = [];
  const context = { bridge: { dispatchMessage: (name, payload) => events.push({ name, payload }) },
    hK() {}, n: id => id === "host" ? { O1: context.bridge } : { d: options => options } };
  vm.runInNewContext(`(function(n)${body})(n)`, context);
  return { context, events };
}

test("Rspack producer sounds for focused tasks but respects hard suppression and off mode", () => {
  const patched = patchService(service, "n");
  assert.ok(patched);
  const { context, events } = evaluate(patched.body);
  const options = { scope: () => {}, focused: true, getTurnMode: () => "unfocused",
    getPermissionsEnabled: () => true, getQuestionsEnabled: () => true };
  const handlers = context.exposed.main("local", options);
  const turn = { conversationId: "c", turnId: "t", status: "completed", lastAgentMessage: "done" };
  handlers.turn(turn, {});
  assert.equal(events.length, 1);
  assert.equal(events[0].name, "codex-linux-task-outcome");
  assert.equal(events[0].payload.conversationId, turn.conversationId);
  handlers.turn({ ...turn, hasPendingContinuation: true }, {});
  handlers.turn({ ...turn, codexLinuxCompactionOnly: true }, {});
  handlers.turn(turn, { parentThreadId: "parent" });
  options.getTurnMode = () => "off";
  handlers.turn(turn, {});
  assert.equal(events.length, 1);
  options.getTurnMode = () => "unfocused";
  handlers.approval({ conversationId: "c", requestId: "r" }, {});
  handlers.question({ conversationId: "c", requestId: "q" }, {});
  handlers.stop({ params: { requestId: "q" } });
  assert.deepEqual(events.slice(1).map(event => event.payload.action), ["start", "start", "stop", "stop"]);
  options.getPermissionsEnabled = () => false;
  handlers.approval({ conversationId: "c", requestId: "disabled" }, {});
  handlers.question({ conversationId: "c", requestId: "child" }, { parentThreadId: "parent" });
  assert.equal(events.length, 5);
});

test("Rspack producer binds direct focus suppression while honoring alert settings and thread ownership", () => {
  const source = service;
  const patched = patchService(source, "n");
  assert.ok(patched);
  const { context, events } = evaluate(patched.body);
  const options = { scope: () => {}, focused: true, getTurnMode: () => "unfocused",
    getPermissionsEnabled: () => true, getQuestionsEnabled: () => true };
  const handlers = context.exposed.main("local", options);
  assert.equal(handlers.o.shouldSuppress("thread"), false);
  handlers.approval({ conversationId: "thread", requestId: "a" }, {});
  handlers.question({ conversationId: "thread", requestId: "q" }, {});
  assert.deepEqual(events.map(event => event.payload.transitionId), ["approval-local-a", "question-local-q"]);
  assert.deepEqual(events.map(event => event.payload.conversationId), ["thread", "thread"]);
  options.getPermissionsEnabled = () => false;
  options.getQuestionsEnabled = () => false;
  assert.equal(handlers.o.shouldSuppress("thread"), true);
  handlers.approval({ conversationId: "thread", requestId: "disabled" }, {});
  handlers.question({ conversationId: "thread", requestId: "disabled" }, {});
  options.getPermissionsEnabled = () => true;
  options.getQuestionsEnabled = () => true;
  handlers.question({ conversationId: "thread", requestId: "child" }, { parentThreadId: "parent" });
  handlers.approval({ conversationId: "thread", requestId: "shared" }, { threadAccess: "shared" });
  assert.equal(events.length, 2);
  handlers.stop({ params: { requestId: "q" } });
  assert.deepEqual(events.slice(2).map(event => event.payload.transitionId), ["approval-local-q", "question-local-q"]);
  for (const drift of [source + source,
    source.replace('shouldSuppress:g', 'shouldSuppress:other'),
    source.replace('g(t.conversationId))return void y.v.debug("[desktop-notifications] suppressed approval"',
      'g(t.conversationId,"permission"))return void y.v.debug("[desktop-notifications] suppressed approval"')]) {
    assert.equal(patchService(drift, "n"), null);
  }
});

test("Rspack remote producer does not sound when task alerts are off", () => {
  const patched = patchService(service, "n");
  const { context, events } = evaluate(patched.body);
  const task = { id: "t", has_unread_turn: true,
    task_status_display: { latest_turn_status_display: { turn_id: "turn", status: "completed" } } };
  const previous = { unread: false, turnId: "turn", status: "running" };
  context.exposed.remote([task], "off", { current: true }, new Map([["t", previous]]), {});
  assert.equal(events.length, 0);
  context.exposed.remote([task], "unfocused", { current: true }, new Map([["t", previous]]), {});
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.status, "completed");
  assert.equal(events[0].payload.conversationId, task.id);
});

test("Rspack producer handles an inlined remote notification without changing its guard", () => {
  const source = inlineRemoteServiceFixture();
  const patched = patchService(source, "n");
  assert.ok(patched);
  assert.match(patched.body, /kind:"turn-complete",codexLinuxTaskStatus:t\.task_status_display/);
  const { context, events } = evaluate(patched.body);
  const task = { id: "t", has_unread_turn: true,
    task_status_display: { latest_turn_status_display: { turn_id: "turn", status: "completed" } } };
  const previous = { unread: false, turnId: "turn", status: "running" };
  context.exposed.remote([task], "off", { current: false }, new Map([["t", previous]]), {});
  assert.equal(events.length, 0);
  context.exposed.remote([task], "unfocused", { current: false }, new Map([["t", previous]]), {});
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.status, "completed");
  assert.equal(events[0].payload.conversationId, task.id);
  for (const drifted of [
    source.replace("task:n})", "task:other})"),
    source.replace("[1,2,t.id,z]", "[1,2,other.id,z]"),
    source.replace("[desktop-notifications] remote task details unavailable", "unrelated callback"),
  ]) assert.equal(patchService(drifted, "n"), null);
});

test("Rspack async question producer starts and stops the same event", () => {
  const patched = patchQuestion(question);
  assert.ok(patched);
  const context = {};
  vm.runInNewContext(`(function()${patched})()`, context);
  const events = [];
  const calls = [];
  const stop = context.question({ scope: {}, hostId: "local", shouldSuppress: () => false,
    getNavigation: () => {}, showNotification: (...args) => calls.push(args),
    codexLinuxAttentionDispatch: (name, payload) => events.push({ name, payload }),
    codexLinuxAttentionRequestSuppressed: () => false });
  stop();
  assert.deepEqual(events.map(event => event.payload.action), ["start", "stop"]);
  assert.deepEqual(events.map(event => event.payload.transitionId), ["q1", "q1"]);
  assert.equal(events[0].payload.conversationId, "question-task");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].kind, "question");
  assert.equal(calls[0][1], "extra-argument");
  context.question({ scope: {}, hostId: "local", shouldSuppress: () => false,
    getNavigation: () => {}, showNotification: () => {},
    codexLinuxAttentionDispatch: (name, payload) => events.push({ name, payload }),
    codexLinuxAttentionRequestSuppressed: () => true });
  assert.equal(events.length, 2);
});

test("Rspack asset patch updates each async-question copy together and is idempotent", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attention-rspack-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, serviceBody] of [["named", service], ["inline", inlineRemoteServiceFixture()]]) {
    const app = path.join(root, name), dir = path.join(app, "webview", "assets", "async");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "1.a.js"), `export const __webpack_modules__={service(e,t,n)${serviceBody}};`);
    for (const file of ["2.a.js", "3.a.js"])
      fs.writeFileSync(path.join(dir, file), `export const __webpack_modules__={question(e,t,n)${question}};`);
    assert.equal(patchRspackProducerAssets(app).changed, 3, name);
    assert.equal(patchRspackProducerAssets(app).changed, 0, name);
    fs.writeFileSync(path.join(dir, "3.a.js"), `export const __webpack_modules__={question(e,t,n)${question}};`);
    assert.match(patchRspackProducerAssets(app).reason, /partial/, name);
    if (name === "inline") {
      const drifted = serviceBody.replace("[desktop-notifications] remote task details unavailable", "unrelated callback");
      fs.writeFileSync(path.join(dir, "1.a.js"), `export const __webpack_modules__={service(e,t,n)${drifted}};`);
      assert.match(patchRspackProducerAssets(app).reason, /producer contracts changed/);
    }
  }
});
