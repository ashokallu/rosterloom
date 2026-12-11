"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");

const patch = require("./patch.js").descriptors.find(({ id }) => id === "sidebar-new-chat");

// Reduced model of the current signed sidebar New chat routes. Official 26.1209
// hands the target resolver the sidebar mode and the start callbacks instead of
// the projectless-chat capability query, so the resolver call opens with
// `sidebarMode`.
const sidebar = [
  'const label = {id:"sidebarElectron.workNewChatNavLink"};',
  'function component(c){let send,handle;',
  'c[0]!==store?(send=target=>{let select=null==target;(0,dispatch.run)(store,{sidebarMode:mode,selectChat:select,target})},c[0]=store,c[1]=send):send=c[1];let open=(0,hooks.stable)(send);' +
    'c[2]!==open?(handle=()=>{"chat"!==mode||(0,support.available)(store)?open():(0,support.openChat)(store,preview)},c[2]=open,c[3]=handle):handle=c[3];let press=(0,hooks.stable)(handle);',
  'const item = {animatedIcon:"sidebar-new-chat",excludeFromNavigation:!0,icon:icons.chat,isActive:active,label:title,onClick:press,interactiveTrailing:trailing};',
  'return {click:event=>item.onClick(event),shortcut:()=>press(),project:()=>send(project)}}',
  'const drop=(get,scope)=>{let route=mode==="work"?(0,resolve.target)(scope.get,{canStartProjectlessChat:get(flags.available),currentThreadKey:get(state.thread),localProjectActionsEnabled:get(flags.local)}):null;switch(route?.kind){case"group":return route.group;case"projectless":return route.assignment}};',
].join("\n");

test("top-level sidebar New chat and drop use the projectless route", () => {
  assert.ok(patch.assetMatch(sidebar));
  const patched = patch.apply(sidebar);
  const project = { kind: "group" };
  const opened = [];
  const routes = vm.runInNewContext(patched + "\n({ ...component([]), drop })", {
    mode: "work",
    project,
    store: {},
    preview: {},
    active: false,
    title: "",
    trailing: null,
    icons: {},
    hooks: { stable: handler => (...args) => handler(...args) },
    support: { available: () => true },
    dispatch: { run: (_store, options) => opened.push(options) },
    resolve: {
      target: (_get, { projectless }) => projectless
        ? { kind: "projectless", assignment: null }
        : { kind: "group", group: project },
    },
    flags: {},
    state: {},
  });
  routes.click({ type: "click" });
  assert.equal(opened.at(-1).target.kind, "projectless");
  assert.equal(opened.at(-1).target.assignment, null);
  assert.equal(opened.at(-1).selectChat, true);
  assert.equal(routes.drop(() => false, {}), null);
  routes.shortcut();
  assert.equal(opened.at(-1).target, undefined);
  assert.equal(opened.at(-1).selectChat, true);
  routes.project();
  assert.equal(opened.at(-1).target, project);
  assert.equal(opened.at(-1).selectChat, false);
  assert.equal(patch.apply(patched), patched);
});

test("sidebar New chat patch skips ambiguous or missing routes", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const missing = sidebar.replace('case"group"', 'case"project"');
  const ambiguous = sidebar + sidebar;
  assert.equal(patch.apply(missing), missing);
  assert.equal(patch.apply(ambiguous), ambiguous);
  assert.equal(warn.mock.callCount(), 2);
});

test("sidebar New chat patch rejects a button that cannot be tied to the patched helper", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [from, to] of [
    ["(0,hooks.stable)(send)", "(0,hooks.stable)(unrelated)"],
    ["?open():", "?unrelated():"],
    ["(0,hooks.stable)(handle)", "(0,hooks.stable)(unrelated)"],
    ["let open=", "send=unrelated;let open="],
    ["const item = {", "press=unrelated;const item = {"],
    ["const item = {", "const view = press => ({}); const item = {"],
    ["const item = {", "{let press=unrelated;} const item = {"],
  ]) {
    const drifted = sidebar.replace(from, to);
    assert.notEqual(drifted, sidebar, to);
    assert.equal(patch.apply(drifted), drifted, to);
  }
});
