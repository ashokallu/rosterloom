"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const patch = require("./patch.js").descriptors.find(({ id }) => id === "sidebar-new-chat");

// Reduced model of the current signed sidebar New chat routes: a shared start
// helper module, and the sidebar module with its button, newTask command and
// drop preview.
const helper = 'help:(function(e,t,n){n.d(t,{},{j:function(e,{projectId:t,sidebarMode:n="work"===e.get(s.l)?"chatgpt":"codex",target:o}){' +
  'let c=null==t?void 0:{chatGptProjectId:t,sidebarProjectChat:!0};' +
  'if(null==o&&"chatgpt"===n&&"chat"===e.get(a.u)&&!r.d(e))return void r.i(e,c);' +
  'let d={...c,selectChat:null==o};l.u(e,{sidebarMode:n,target:o,startNewConversation:t=>r.startNewConversation(e,{...t,...d}),' +
  'startNewConversationInProject:t=>i.E(e,t,d)})}})})';
const sidebar = 'side:(function(e,t,n){var eQ=n("help");' +
  'let tn=l.i(R.u,(e,{get:t,scope:n})=>{let r="chat"!==e||e2.d(n)?e8.Z(n.get,{canStartProjectlessChat:t(e9.T),' +
  'currentThreadKey:t(te.o),localProjectActionsEnabled:t(e9.L)}):null;switch(r?.kind){default:return r}});' +
  'function tO(e){let t,y=[],{sidebarMode:x,scope:_}=e,h=!1,O="New chat",p=void 0;' +
  'y[0]!==_||y[1]!==x?(t=()=>eQ.j(_,{sidebarMode:x}),y[0]=_,y[1]=x,y[2]=t):t=y[2];let T=tc.K(t);v.K("newTask",T),p=null;' +
  'return {id:"sidebarElectron.workNewChatNavLink",button:{animatedIcon:"sidebar-new-chat",excludeFromNavigation:!0,' +
  'icon:I.yW,isActive:h,label:O,onClick:T,interactiveTrailing:p}}}n.d(t,{},{O:tO,D:tn})})';
const bundle = (...modules) => `var __webpack_modules__={${modules.join(",")}};`;
const source = bundle(helper, sidebar);

// Load both modules and return the calls each New chat route produces.
function run(code, { sidebarMode, chatMode, localHost = true }) {
  const calls = [];
  const commands = {};
  const scope = { get: token => (token === "chatMode" ? chatMode : token) };
  const context = {
    s: { l: "mode" }, a: { u: "chatMode" }, e2: { d: () => false }, te: { o: null }, e9: { T: localHost }, I: {}, R: {},
    // Upstream offers a projectless chat only while the focused host is local.
    e8: { Z: (_get, { canStartProjectlessChat }) => canStartProjectlessChat
      ? { kind: "projectless", assignment: "current" } : { kind: "selected" } },
    tc: { K: callback => (...args) => callback(...args) },
    v: { K: (name, callback) => { commands[name] = callback; } },
    r: {
      d: () => false,
      i: () => calls.push(["chat-mode"]),
      startNewConversation: (_scope, options) => calls.push(["conversation", options]),
    },
    i: { E: () => calls.push(["group"]) },
    l: {
      i: (_scope, family) => family,
      u: (_scope, { target, startNewConversation }) => startNewConversation(
        target?.kind === "projectless" ? { activeProject: target.assignment } : { currentProject: true }),
    },
  };
  const modules = vm.runInNewContext(`${code};__webpack_modules__`, context);
  const cache = {};
  const load = id => {
    if (cache[id]) return cache[id];
    const exports = cache[id] = {};
    const require = next => load(next);
    require.d = (target, _legacy, values) => Object.assign(target, values);
    modules[id]({}, exports, require);
    return exports;
  };
  const view = load("side").O({ sidebarMode, scope });
  const record = action => {
    calls.length = 0;
    action();
    return JSON.parse(JSON.stringify(calls));
  };
  return {
    button: record(view.button.onClick),
    command: record(commands.newTask),
    preview: load("side").D("chatgpt", { get: token => token, scope }),
    drop: record(() => load("help").j(scope, { sidebarMode, target: { kind: "projectless", assignment: null } })),
  };
}

test("top-level sidebar New chat and drop use the projectless route", () => {
  const patched = patch.apply(source);
  assert.notEqual(patched, source);
  assert.equal(patch.apply(patched), patched);

  const projectless = ["conversation", { activeProject: null, selectChat: true }];
  for (const sidebarMode of ["codex", "chatgpt"]) {
    const before = run(source, { sidebarMode, chatMode: "work" });
    const after = run(patched, { sidebarMode, chatMode: "work" });
    assert.deepEqual(before.button, [["conversation", { currentProject: true, selectChat: true }]]);
    assert.deepEqual(after.button, [projectless]);
    assert.deepEqual(after.command, before.command);
    assert.deepEqual(after.drop, [["conversation", { activeProject: null, selectChat: false }]]);
    assert.equal(JSON.stringify(after.preview), '{"kind":"projectless","assignment":null}');
    // The button and the drop preview agree while a remote host is focused too.
    const remote = run(patched, { sidebarMode, chatMode: "work", localHost: false });
    assert.equal(JSON.stringify([remote.button, remote.preview]), JSON.stringify([after.button, after.preview]));
  }
  // ChatGPT chat mode keeps its own new-chat route for the button and command.
  const chat = run(patched, { sidebarMode: "chatgpt", chatMode: "chat" });
  assert.deepEqual(chat.button, [["chat-mode"]]);
  assert.deepEqual(chat.command, [["chat-mode"]]);
});

test("sidebar New chat patch skips ambiguous or missing routes", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const drifted of [
    source + source,
    source.replace("e8.Z(n.get,", "e8.Z(n.other,"),
    source.replace('"chat"===e.get(a.u)', '"work"===e.get(a.u)'),
    bundle(sidebar),
  ]) assert.equal(patch.apply(drifted), drifted);
});

test("sidebar New chat patch rejects a button that cannot be tied to the patched helper", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const drifted of [
    source.replace('n("help")', 'n("other")'),
    source.replace("onClick:T,", "onClick:U,"),
    source.replace('v.K("newTask",T),p=null;', 'v.K("newTask",T),T=other,p=null;'),
    source.replace("eQ.j(_,{sidebarMode:x})", "eQ.k(_,{sidebarMode:x})"),
  ]) {
    assert.notEqual(drifted, source);
    assert.equal(patch.apply(drifted), drifted);
  }
});

test("sidebar New chat patch resolves the helper import from the click handler's own scope", (t) => {
  t.mock.method(console, "warn", () => {});
  const edit = (from, to) => source.replace(from, () => to);
  const component = "function tO(e){let t,y=[],";
  for (const [name, drifted] of Object.entries({
    "shadowed by a component parameter": edit(component, "function tO(e,eQ){let t,y=[],"),
    "shadowed by a component local": edit(component, "function tO(e){let t,eQ=e.helper,y=[],"),
    "shadowed by a destructured local": edit("{sidebarMode:x,scope:_}=e", "{sidebarMode:x,scope:_,helper:eQ}=e"),
    "other import, expected one nested": edit('var eQ=n("help");',
      'var eQ=n("other");function nested(){var eQ=n("help");return eQ}'),
    "expected import in a neighbouring factory": bundle(helper,
      'near:(function(e,t,n){var eQ=n("help")})', sidebar.replace('n("help")', 'n("other")')),
    "reassigned after import": edit('var eQ=n("help");', 'var eQ=n("help");eQ=n("other");'),
    "shadowed require": edit('var eQ=n("help");', 'var n=q,eQ=n("help");'),
    "button callback shadowed in a nested block": edit("return {id:", "{let T=other;return {id:")
      .replace("interactiveTrailing:p}}}", "interactiveTrailing:p}}}}"),
  })) {
    assert.notEqual(drifted, source, name);
    assert.equal(javascriptSourceParses(drifted), true, name);
    assert.equal(patch.apply(drifted), drifted, name);
  }
  // Reusing the minified name where it cannot reach the handler is harmless.
  const reused = edit('var eQ=n("help");', 'var eQ=n("help");function other(eQ){let T=eQ;return T}');
  assert.notEqual(patch.apply(reused), reused);
});

test("current signed sidebar asset is patched once", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const assets = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, "webview", "assets", "async");
  const owners = fs.readdirSync(assets).filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(assets, name), "utf8"))
    .filter(code => patch.assetMatch(code));
  assert.equal(owners.length, 1);
  const patched = patch.apply(owners[0]);
  assert.equal(patched !== owners[0], true);
  assert.equal(patch.apply(patched) === patched, true);
  assert.equal(javascriptSourceParses(patched), true);
});
