"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { patchService, patchQuestion, patchRspackProducerAssets, QUESTION_MARKER } = require("./rspack-producer.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");

// Reduced model of the current signed notification service: one handler for
// completed turns and ready results, and focus suppression inside the shared
// hard guard.
const service = `{var mO=n("question"),sV=n("bus");
function bX(){sV.O.dispatchMessage("view-focused",{})}
function mR(e){if("DONT_NOTIFY"===e.automationNotificationDecision)return null;return e.lastAgentMessage}
function main(e,t){return(function(e,t){S.v.info("[desktop-notifications] service starting");let{scope:n}=t,a=new AbortController,r=new Set;
function s(t,r){return mT.h(n,e,t,t=>r(t,t.thread,()=>!0))}
let c=mO.d({scope:n,hostId:e,shouldSuppress:y,getNavigation:x,showNotification:m}),u=s((t,n)=>t.subscribe({type:"event",key:{hostId:e},event:"turn-completed",includeReadyResult:!0,listener:n}),function(t,a,r){var i;let l="summary"in t;if(g(t,a))return void S.v.debug("[desktop-notifications] suppressed task notification",{});let{body:q}=l?{body:t.summary,fallbackTitle:"Result ready",idPrefix:"ready",replyPlaceholder:void 0}:{body:mR(t),fallbackTitle:"Turn complete",idPrefix:"turn",replyPlaceholder:"Reply"};if(null==q)return void S.v.debug("[desktop-notifications] suppressed quiet turn-complete",{});let d="turn",f={id:\`\${d}-\${JSON.stringify([e,t.conversationId,t.turnId])}\`,deduplicate:!0,kind:"turn-complete",body:q};m(f,a)}),
h=s((t,n)=>t.subscribe({type:"event",key:{hostId:e},event:"approval-request",listener:n}),(t,r)=>{if(y(t.conversationId))return void S.v.debug("[desktop-notifications] suppressed approval",{});m({kind:"permission"},r)}),
p=mT.h(n,e,(t,n)=>t.subscribe({type:"notification",methods:"serverRequest/resolved",listener:n}),t=>{for(let n of["approval","question"])void n}),
f=s((t,n)=>t.subscribe({type:"event",key:{hostId:e},event:"user-input-request",listener:n}),(t,a)=>{var r;if(y(t.conversationId))return void S.v.debug("[desktop-notifications] suppressed question",{});m({kind:"question"},a)});
function g(t,a){return!!(a?.originator==="blocked")||"hasPendingContinuation"in t&&!!t.hasPendingContinuation||b()}
function y(n){return null!=n&&t.getIsWindowFocused()}
function b(){let e=t.getTurnMode?.()??"unfocused";return"off"===e||"always"!==e&&t.getIsWindowFocused()}
function x(){}
function m(s,c){if(a.signal.aborted||c?.threadAccess==="shared"||c?.isSubagent||s.drop)return;globalThis.shown.push(s.kind)}
return()=>{a.abort(),c(),u(),h(),p(),f()}})(e,t)}
globalThis.exposed={main};}`;
const question = `{let label="notifications.asyncQuestion";function w({scope:e,hostId:t,shouldSuppress:r,getNavigation:_,showNotification:y}){let H={},L={},I=new Map,j="q1",G=!1;
if(H?.role==="follower"||void 0===L||false)return;I.set(j,true);
let stop=()=>{if(!I.delete(j))return;};G||(G=!0,y({id:j,kind:"question",conversationId:"question-task"},"extra-argument"));return stop}
globalThis.question=w;}`;

// Run the service module and expose its subscriptions and bridge traffic.
function start(body, options = {}) {
  const sent = [], shown = [], subscriptions = [], question = {};
  const settings = { mode: "unfocused", focused: true, permissions: true, questions: true, ...options };
  const context = {
    AbortController, shown,
    S: { v: { info() {}, debug() {} } },
    mT: { h: (_scope, _host, subscribe, handler) => subscribe({ subscribe(subscription) {
      subscriptions.push(subscription);
      return () => { subscription.disposed = true; };
    } }, handler) },
  };
  const modules = {
    question: { d(value) { Object.assign(question, value); return () => {}; } },
    bus: { O: { dispatchMessage: (type, payload) => sent.push({ type, ...payload }) } },
  };
  // Signed Rspack factories are strict, so an injected assignment needs a binding.
  vm.runInNewContext(`((n)=>{"use strict";${body.slice(1)})`, context)(name => modules[name]);
  const stop = context.exposed.main("local", {
    scope: {},
    getIsWindowFocused: () => settings.focused,
    getTurnMode: () => settings.mode,
    getPermissionsEnabled: () => settings.permissions,
    getQuestionsEnabled: () => settings.questions,
  });
  const find = (event, option) => subscriptions.find(item => item.event === event && Boolean(item[option]) === true);
  const request = event => subscriptions.find(item => item.event === event);
  return {
    sent, shown, subscriptions, question, stop,
    ready: request("turn-completed") && find("turn-completed", "includeReadyResult"),
    completed: find("turn-completed", "includeCompletedTurn"),
    request,
    resolved: subscriptions.find(item => item.type === "notification"),
  };
}
const turn = extra => ({ conversationId: "c", turnId: "t1", status: "completed", lastAgentMessage: "done", ...extra });
const answer = { turn: { items: [{ type: "agentMessage", phase: "final_answer", text: "done" }] } };

test("focused tasks alert on completion while hard suppression and off mode stay silent", () => {
  const patched = patchService(service, "n");
  assert.notEqual(patched, null);
  assert.equal(patched.questionModuleId, "question");
  const outcomes = (event, options, completedTurn = answer) => {
    const app = start(patched.body, options);
    app.completed.listener({ event, completedTurn });
    return app.sent.filter(item => item.type === "codex-linux-task-outcome");
  };
  assert.deepEqual(outcomes(turn()).map(item => [item.transitionId, item.status]), [["turn-t1", "completed"]]);
  for (const [event, options] of [
    [turn(), { mode: "off" }],
    [turn({ thread: { originator: "blocked" } })],
    [turn({ thread: { threadAccess: "shared" } })],
    [turn({ thread: { isSubagent: true } })],
    [turn({ hasPendingContinuation: true })],
    [turn({ automationNotificationDecision: "DONT_NOTIFY" })],
    [turn({ turnId: "" })],
  ]) assert.deepEqual(outcomes(event, options), []);
  assert.deepEqual(outcomes(turn(), {}, { turn: { items: [{ type: "contextCompaction" }] } }), []);
});

test("upstream ready results are untouched and never duplicate a task outcome", () => {
  const app = start(patchService(service, "n").body, { focused: false });
  assert.equal(app.ready.includeCompletedTurn, undefined);
  app.ready.listener({ conversationId: "c", turnId: "t1", summary: "ready" });
  assert.deepEqual(app.shown, ["turn-complete"]);
  assert.deepEqual(app.sent, []);
  assert.equal(app.completed.disposed, undefined);
  app.stop();
  assert.equal(app.completed.disposed, true);
  assert.equal(app.ready.disposed, true);
});

test("approval and question alerts start before focus suppression and stop on resolution", () => {
  const body = patchService(service, "n").body;
  const request = extra => ({ conversationId: "c", requestId: 7, ...extra });
  const app = start(body);
  app.request("approval-request").listener(request());
  app.request("user-input-request").listener(request());
  assert.deepEqual(app.shown, []);
  assert.deepEqual(app.sent.map(item => [item.action, item.kind, item.transitionId]), [
    ["start", "permission", "approval-local-7"], ["start", "question", "question-local-7"]]);
  app.sent.length = 0;
  app.resolved.listener({ params: { requestId: 7 } });
  assert.deepEqual(app.sent.map(item => [item.action, item.transitionId]), [
    ["stop", "approval-local-7"], ["stop", "question-local-7"]]);
  const quiet = start(body, { permissions: false, questions: false });
  quiet.request("approval-request").listener(request());
  quiet.request("user-input-request").listener(request());
  quiet.request("approval-request").listener(request({ thread: { isSubagent: true } }));
  assert.deepEqual(quiet.sent, []);
  assert.equal(app.question.shouldSuppress("c"), false);
  assert.equal(quiet.question.shouldSuppress("c"), true);
});

// Apply a minifier's renames to the fixture; every anchor must still be there.
function renamed(source, changes) {
  return changes.reduce((text, [from, to]) => {
    assert.ok(text.includes(from), from);
    return text.replaceAll(from, () => to);
  }, source);
}

test("producers survive other minified names and a split subscription declaration", () => {
  const swapped = renamed(service, [
    ["(function(e,t){S.v", "(function(t,e){S.v"], ["let{scope:n}=t,", "let{scope:n}=e,"],
    ["function s(t,r){return mT.h(n,e,t,t=>r(t,t.thread,()=>!0))}", "function s(i,r){return mT.h(n,t,i,i=>r(i,i.thread,()=>!0))}"],
    ["hostId:e", "hostId:t"], ["(t,n)=>t.subscribe", "(i,n)=>i.subscribe"], ["mT.h(n,e,", "mT.h(n,t,"],
    ["(t,r)=>{if(y(t.", "(i,r)=>{if(y(i."], ["(t,a)=>{var r;if(y(t.", "(i,a)=>{var r;if(y(i."],
    ["t=>{for(let n of", "i=>{for(let n of"],
    ["t.getIsWindowFocused", "e.getIsWindowFocused"],
    ['let e=t.getTurnMode?.()??"unfocused";return"off"===e||"always"!==e&&', 'let i=e.getTurnMode?.()??"unfocused";return"off"===i||"always"!==i&&'],
    ["})(e,t)}", "})(e,t)}"],
  ]);
  const split = renamed(service, [["showNotification:m}),u=s(", "showNotification:m}),u,h,p,f;u=s("]]);
  for (const [name, source] of [["swapped host and options", swapped], ["split declaration", split]]) {
    const patched = patchService(source, "n");
    assert.notEqual(patched, null, name);
    const app = start(patched.body);
    app.completed.listener({ event: turn(), completedTurn: answer });
    app.request("approval-request").listener({ conversationId: "c", requestId: 7 });
    assert.deepEqual(app.sent.map(item => item.transitionId), ["turn-t1", "approval-local-7"], name);
    const quiet = start(patched.body, { permissions: false });
    quiet.request("approval-request").listener({ conversationId: "c", requestId: 7 });
    assert.deepEqual(quiet.sent, [], name);
    app.stop();
    assert.ok(app.subscriptions.every(item => item.disposed), name);
  }
});

test("a handler that rebinds the service host is refused", () => {
  for (const [from, to] of [
    ["(t,r)=>{if(y(t.", "(t,e)=>{if(y(t."],
    ["(t,a)=>{var r;if(y(t.", "(t,e)=>{var r;if(y(t."],
    ["t=>{for(let n of", "e=>{for(let n of"],
  ]) assert.equal(patchService(renamed(service, [[from, to]]), "n"), null, to);
});

test("drifted notification contracts are refused", () => {
  for (const drift of [
    service + service,
    service.replace("includeReadyResult:!0,", ""),
    service.replace("a=new AbortController", "a=controller()"),
    service.replace('return()=>{a.abort(),', "return()=>{"),
    service.replace('return"off"===e||', "return "),
    service.replace("c?.isSubagent", "c?.other"),
    service.replace('sV.O.dispatchMessage("view-focused",{})', 'sV.P.dispatchMessage("view-focused",{})'),
    service.replace('idPrefix:"turn"', 'idPrefix:"other"'),
  ]) {
    assert.notEqual(drift, service);
    assert.equal(patchService(drift, "n"), null);
  }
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "attention-rspack-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const assets = path.join(directory, "webview", "assets", "async");
  fs.mkdirSync(assets, { recursive: true });
  const chunk = (id, body) => `var __webpack_modules__={${id}(e,t,n)${body}};`;
  fs.writeFileSync(path.join(assets, "service.js"), chunk("service", service));
  fs.writeFileSync(path.join(assets, "one.js"), chunk("question", question));
  fs.writeFileSync(path.join(assets, "two.js"), chunk("question", question));
  assert.equal(patchRspackProducerAssets(directory).changed, 3);
  const read = () => ["service.js", "one.js", "two.js"].map(name => fs.readFileSync(path.join(assets, name), "utf8"));
  const patched = read();
  assert.deepEqual(patchRspackProducerAssets(directory), { matched: 1, changed: 0 });
  assert.deepEqual(read(), patched);
  assert.ok(patched.every(source => javascriptSourceParses(source)));
  // A half-applied producer is reported and left as it is.
  for (const [file, from, to, reason] of [
    ["one.js", QUESTION_MARKER, "other", /partial/],
    ["service.js", "codexLinuxAttentionTurnHard", "other", /partial/],
    ["service.js", "codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden", "other:codexLinuxAttentionHidden", /unavailable/],
  ]) {
    const target = path.join(assets, file), complete = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, renamed(complete, [[from, to]]));
    const before = read(), result = patchRspackProducerAssets(directory);
    assert.equal(result.matched, 0, from);
    assert.match(result.reason, reason, from);
    assert.deepEqual(read(), before, from);
    fs.writeFileSync(target, complete);
  }
});

test("current signed notification producers patch once and stay valid", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, (t) => {
  const signed = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, "webview", "assets", "async");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "attention-rspack-signed-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const assets = path.join(directory, "webview", "assets", "async");
  fs.mkdirSync(assets, { recursive: true });
  for (const name of fs.readdirSync(signed).filter(file => file.endsWith(".js"))) {
    const source = fs.readFileSync(path.join(signed, name), "utf8");
    if (source.includes("[desktop-notifications] service starting") || source.includes("notifications.asyncQuestion"))
      fs.writeFileSync(path.join(assets, name), source);
  }
  const first = patchRspackProducerAssets(directory);
  assert.equal(first.matched, 1, first.reason);
  assert.ok(first.changed >= 2);
  assert.deepEqual(patchRspackProducerAssets(directory), { matched: 1, changed: 0 });
  assert.ok(first.assets.every(name => javascriptSourceParses(fs.readFileSync(path.join(directory, "webview", "assets", name), "utf8"))));
});
