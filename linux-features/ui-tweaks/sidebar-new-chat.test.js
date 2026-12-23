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
  'if(null==o&&"chatgpt"===n&&"chat"===e.get(a.u)&&!r.d(e)){let t=window.__reactRouterRouteModules?.["home.route"]&&e.get(h.C,e.get(u.H));return h.$(e,()=>r.i(e,c),null!=t&&!e.get(d.o,t))}' +
  '!function(e,t,n,a){"use owl ic1:1234";let i={...a,selectChat:null==n};' +
  'if(l.l(e,"new_thread"),"codex"===t&&null==n)return i.onNavigate=()=>c.L(e,a?.sidebarProjectChat?null:void 0),l.startNewConversation(e,i);' +
  'null!=n||x.n(e.get("route")?.pathname)||(i.freshDraft="unless-recording");' +
  'let s=n??u.Z(e.get,{canStartProjectlessChat:e.get(p.T),currentThreadKey:e.get(f.o),localProjectActionsEnabled:e.get(p.L)});' +
  'if("group"===s.kind)return d.E(e,s.group,i);"projectless"===s.kind&&(i.activeProject=s.assignment),l.startNewConversation(e,i)' +
  '}(e,n,o,c)}})})';
const sidebar = 'side:(function(e,t,n){var eQ=n("help");' +
  'let tn=l.i(R.u,(e,{get:t,scope:n})=>{let r="chat"!==e||e2.d(n)?e8.Z(n.get,{canStartProjectlessChat:t(e9.T),' +
  'currentThreadKey:t(te.o),localProjectActionsEnabled:t(e9.L)}):null;switch(r?.kind){default:return r}});' +
  'function tO(e){let t,y=[],{sidebarMode:x,scope:_}=e,h=!1,O="New chat",p=void 0;' +
  'y[0]!==_||y[1]!==x?(t=()=>eQ.j(_,{sidebarMode:x}),y[0]=_,y[1]=x,y[2]=t):t=y[2];let T=tc.K(t);if(v.K("newTask",T),!1)return null;p=null;' +
  'return {id:"sidebarElectron.workNewChatNavLink",button:{animatedIcon:"sidebar-new-chat",excludeFromNavigation:!0,' +
  'icon:I.yW,isActive:h,label:O,onClick:T,interactiveTrailing:p}}}n.d(t,{},{O:tO,D:tn})})';
const bundle = (...modules) => `var __webpack_modules__={${modules.join(",")}};`;
const source = bundle(helper, sidebar);

// Load both modules and return the calls each New chat route produces.
function run(code, { sidebarMode, chatMode, localHost = true, pathname = "/threads" }) {
  const calls = [];
  const commands = {};
  const scope = { get: token => (token === "chatMode" ? chatMode : token === "T" ? localHost
    : token === "route" ? { pathname } : token) };
  const context = {
    window: {},
    s: { l: "mode" }, a: { u: "chatMode" }, e2: { d: () => false }, te: { o: null }, e9: { T: localHost }, I: {}, R: {},
    // Signed EF57 exports n: (pathname) => "/" === pathname, so the reset runs
    // away from home.
    x: { n: (value) => value === "/" },
    h: { C: "C", H: "H", $: (_scope, callback) => callback() },
    d: { o: "o", E: () => calls.push(["group"]) },
    u: { H: "H", Z: () => ({ kind: "selected" }) },
    p: { T: "T", L: "L" }, f: { o: "o" }, m: { o: "o" },
    c: { L: () => {} },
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
    l: {
      i: (_scope, family) => family,
      l: () => {},
      startNewConversation: (_scope, options) => calls.push(["conversation", options]),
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

test("top-level sidebar New chat and drop use the projectless route", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const patched = patch.apply(source);
  assert.notEqual(patched, source);
  // Re-applying must recognize the patched bundle instead of falling through
  // to the skip path.
  assert.equal(patch.apply(patched), patched);
  assert.deepEqual(warnings, []);

  const projectless = ["conversation", { activeProject: null, selectChat: true, freshDraft: "unless-recording" }];
  for (const sidebarMode of ["codex", "chatgpt"]) {
    const before = run(source, { sidebarMode, chatMode: "work" });
    const after = run(patched, { sidebarMode, chatMode: "work" });
    // Upstream reaches its draft reset only without a target: codex mode
    // returns early first, chatgpt mode resets away from home.
    assert.deepEqual(before.button, [["conversation", sidebarMode === "codex"
      ? { selectChat: true }
      : { selectChat: true, freshDraft: "unless-recording" }]]);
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

  // The projectless target this patch supplies must not suppress upstream's
  // draft reset: away from home it resets, on home it does not.
  const home = run(patched, { sidebarMode: "codex", chatMode: "work", pathname: "/" });
  assert.deepEqual(home.button, [["conversation", { activeProject: null, selectChat: true }]]);
  const away = run(patched, { sidebarMode: "codex", chatMode: "work", pathname: "/threads" });
  assert.deepEqual(away.button, [projectless]);
  // A target without the select flag, such as the drop preview, still suppresses it.
  const dropped = run(patched, { sidebarMode: "codex", chatMode: "work", pathname: "/threads" });
  assert.deepEqual(dropped.drop, [["conversation", { activeProject: null, selectChat: false }]]);
  // Without the guard rewrite the supplied target would suppress that reset.
  const unguarded = patched.replace("(null!=n&&!0!==n?.codexLinuxSelectChat)", "null!=n");
  assert.notEqual(unguarded, patched);
  assert.deepEqual(
    run(unguarded, { sidebarMode: "codex", chatMode: "work", pathname: "/threads" }).button,
    [["conversation", { activeProject: null, selectChat: true }]],
  );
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
    source.replace('if(v.K("newTask",T),!1)return null;p=null;', 'if(v.K("newTask",T),!1)return null;T=other;p=null;'),
    source.replace("eQ.j(_,{sidebarMode:x})", "eQ.k(_,{sidebarMode:x})"),
    source.replace('if(v.K("newTask",T),!1)', 'v.K("newTask",T),'),
    source.replace('"use owl ic1:1234";', 'doThing();'),
    source.replace('let i={...a,selectChat:null==n};', 'let i={...a,selectOther:null==n};'),
    source.replace('"codex"===t&&null==n)', '"codex"===t&&null!=n)'),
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
}, (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  const assets = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, "webview", "assets", "async");
  const owners = fs.readdirSync(assets).filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(assets, name), "utf8"))
    .filter(code => patch.assetMatch(code));
  assert.equal(owners.length, 1);
  const patched = patch.apply(owners[0]);
  assert.equal(patched !== owners[0], true);
  // The signed bundle must be recognized as already patched, not skipped.
  assert.equal(patch.apply(patched) === patched, true);
  assert.deepEqual(warnings, []);
  assert.equal(javascriptSourceParses(patched), true);
});
