"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { descriptors } = require("./apps-ui-patch.js");

const chunk = (id, body) => `export const __rspack_esm_id=${id};export const __webpack_modules__={${body}};`;
const setup = chunk(1, 'S(e,t,n){var J=n("jsx"),R=n("react");function Setup(e){let x,{selection:s,registerOpenCommand:rc,presentation:p,onLocalSelected:on,disabled:d,hideExecutionSelector:h}=e;' +
  '(0,R.useState)(0);let label={id:"composer.newTask.thisComputer"},value=(0,J.jsxs)("div",{children:[label]});return x=0,value}n.d(t,{setup:()=>Setup})}');
// Mirrors the signed task menu: a lazy `read` closure builds and decorates the
// list, while another module's pending-worktree menu also has an archive item.
const menu = chunk(2, 'J(e,t,n){var a=n("jsx");function f(){return(0,a.jsx)("span",{})}},' +
  'W(e,t,n){function Pending({onArchive:h}){return[{id:"archive-thread",onSelect:h}]}},' +
  'M(e,t,n){"use strict";var j=n("jsx");function Menu(e){let{scope:s,target:t,surface:o}=e,{conversationId:w,hostId:N,cwd:V}=t,mark=item=>item;' +
  'return{read:()=>(function(e,t,n){let r,{scope:i,target:o,surface:d,onShare:u}=e,{conversationId:P,hostId:E}=o,{extra:X}=t;' +
  'r=[{id:"archive-thread",onSelect:e.onArchive},...X];let eL=r.map(mark);return X.length&&eL.forEach(item=>{item.seen=!0;}),eL})(e,{extra:s.extra??[]},o)}}' +
  'n.d(t,{menu:()=>Menu,strict:()=>()=>function(){return this}()===undefined})}');

test("rspack Apps controls attach to the local selector and task menu", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-apps-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.abc.js"), setup);
  fs.writeFileSync(path.join(assets, "2.abc.js"), menu);
  for (const descriptor of descriptors) {
    assert.equal(descriptor.apply(root).changed, 1);
    assert.equal(descriptor.apply(root).changed, 0);
  }
  const calls = [], window = { codexLinuxDesktopAppsUIV2: {
    setupElement: (element, options) => { calls.push(["setup", options]); return element; },
    menuItems: (items, options) => { calls.push(["menu", options]); return items; },
  } };
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
  const requireModule = id => id === "jsx" ? jsx : { useState: () => [0, () => {}] };
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  const load = (name, id) => {
    const context = { window };
    const source = fs.readFileSync(path.join(assets, name), "utf8").replaceAll("export const", "const");
    vm.runInNewContext(source + ';globalThis.modules=__webpack_modules__;', context);
    const exports = {}; context.modules[id]({}, exports, requireModule); return exports;
  };
  const { setup: render } = load("1.abc.js", "S"), { menu: getMenu, strict } = load("2.abc.js", "M");
  assert.equal(strict(), true, "the inserted loader preserves a module's strict-mode directive");
  render({ selection: { kind: "local" }, presentation: "inline", disabled: false, hideExecutionSelector: false });
  assert.equal(calls[0][1].selection.kind, "local");
  const target = { conversationId: "task", hostId: "local", cwd: "/repo" };
  const built = getMenu({ scope: {}, target, surface: "header", onArchive() {} });
  assert.equal(calls.length, 1, "the control is added when the list is read, not when the menu is declared");
  assert.deepEqual([...built.read()].map(item => item.id), ["archive-thread"]);
  assert.equal(calls[1][1].id, "task");
  assert.equal(calls[1][1].hostId, "local");
  assert.equal(calls[1][1].surface, "header");
});

test("rspack Apps menu preserves dollar-bearing return identifiers", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-apps-dollar-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "1.abc.js"), setup);
  fs.writeFileSync(path.join(assets, "2.abc.js"), menu.replace("let eL=r.map(mark);", () => "let $$=r.map(mark);")
    .replace("eL.forEach(", () => "$$.forEach(").replace(",eL})(", () => ",$$})("));
  for (const descriptor of descriptors) {
    assert.equal(descriptor.apply(root).changed, 1);
    assert.equal(descriptor.apply(root).changed, 0);
  }
  const source = fs.readFileSync(path.join(assets, "2.abc.js"), "utf8").replaceAll("export const", "const");
  assert.ok(source.includes("menuItems($$,"));
  const calls = [], context = { window: { codexLinuxDesktopAppsUIV2: {
    menuItems: (items, options) => { calls.push(options); return items; },
  } } };
  vm.runInNewContext(source + ';globalThis.modules=__webpack_modules__;', context);
  const exports = {}, requireModule = () => ({ jsx() {} });
  requireModule.d = (target, entries) => Object.entries(entries).forEach(([key, get]) => Object.defineProperty(target, key, { get }));
  context.modules.M({}, exports, requireModule);
  const items = exports.menu({ scope: { extra: [{ id: "other" }] },
    target: { conversationId: "task", hostId: "local" }, surface: "header", onArchive() {} }).read();
  assert.equal(items.length, 2);
  assert.equal(calls[0].id, "task");
});

test("rspack Apps menu fails closed when the lazy list contract changes", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-apps-drift-")), assets = path.join(root, "webview", "assets", "async");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(assets, { recursive: true });
  const task = descriptors.find(entry => entry.id === "desktop-apps-task-menu"), file = path.join(assets, "2.abc.js");
  for (const drifted of [
    menu.replace("onSelect:e.onArchive", "onSelect:e.onRemove"),
    menu.replace(",eL})(", ",r})("),
    menu.replace("let eL=r.map(mark);", "let eL=r.slice();"),
  ]) {
    assert.notEqual(drifted, menu);
    fs.writeFileSync(file, drifted);
    assert.equal(task.apply(root).changed, 0);
    assert.equal(fs.readFileSync(file, "utf8"), drifted);
  }
});
