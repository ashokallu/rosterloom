"use strict";

// Focused coverage for the Settings context binding in the signed renderer's
// `navigate-to-route` handler.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const {
  RENDERER_MARKER,
  applySettingsContextBindingPatch,
  applySettingsContextRendererPatch,
  settingsContextContract,
  settingsContextRendererContract,
} = require("./settings-context-binding.js");

// The signed 26.1209.21633 handler shape, wrapped so it can run against stubs.
const SOURCE = '"use strict";function mount(bus,navigate,cloud,scope,location,trace,react,accept,handled){let v,g=async function(e){let t,n=0;t=e;let i=t.path;if(!accept(i))return;let d=()=>{if(handled(i))return;let a={replace:t.replace,state:t.state};if("/cloud-environments/new"===i?(a.state=(0,cloud.make)(scope,location),null!=a.state&&(a.replace=!1)):n&&(a.state={returnPath:i}),n)return;navigate(i,a)};(0,trace.run)("navigation.hostFlushSync",()=>(0,react.flushSync)(d))};let J=g;return v=e=>{J(e)},(0,bus.listen)("navigate-to-route",v)}';

function mount(source) {
  let dispatch;
  const navigations = [];
  const context = vm.createContext({});
  vm.runInContext(`${source};globalThis.mount=mount;`, context);
  context.mount({ listen: (_type, callback) => { dispatch = callback; } },
    (path, options) => navigations.push({ path, options }), { make: () => ({ cloud: true }) }, {}, {},
    { run: (_label, callback) => callback() }, { flushSync: callback => callback() },
    path => path !== "/rejected", path => path === "/settings/handled");
  return { context, navigations, dispatch: message => dispatch(message) };
}

test("navigation binds Settings context only when the route is actually entered", () => {
  assert.equal(settingsContextRendererContract(SOURCE), "current");
  const patched = applySettingsContextRendererPatch(SOURCE);
  assert.notEqual(patched, SOURCE);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.equal(applySettingsContextRendererPatch(patched), patched);
  assert.ok(patched.startsWith(`"use strict";/*${RENDERER_MARKER}*/`));
  assert.equal(patched.split(RENDERER_MARKER).length - 1, 1);
  assert.ok(patched.includes("codexLinuxSettingsContextNavigation({path:i,state:t.state});let a={"));

  const runtime = mount(patched);
  const binding = { hostId: "local", threadId: "thread-1" };
  const current = () => runtime.context.__codexLinuxPendingSettingsBindingV1;
  runtime.dispatch({ path: "/settings/computer-use", state: { codexLinuxSettingsBinding: binding } });
  assert.deepEqual({ ...current() }, binding);
  assert.equal(runtime.navigations[0].path, "/settings/computer-use");
  // A rejected or already handled navigation never enters the route.
  runtime.dispatch({ path: "/rejected", state: null });
  runtime.dispatch({ path: "/settings/handled", state: null });
  assert.deepEqual({ ...current() }, binding);
  assert.equal(runtime.navigations.length, 1);
  runtime.dispatch({ path: "/cloud-environments/new", replace: true, state: null });
  assert.equal("__codexLinuxPendingSettingsBindingV1" in runtime.context, false);
  assert.equal(runtime.navigations[1].options.replace, false);
  assert.deepEqual({ ...runtime.navigations[1].options.state }, { cloud: true });
});

test("renderer navigation fails closed on partial, duplicated or drifted state", () => {
  const patched = applySettingsContextRendererPatch(SOURCE);
  for (const [name, changed] of Object.entries({
    duplicate: SOURCE + SOURCE,
    noFlush: SOURCE.replace('"navigation.hostFlushSync"', '"navigation.other"'),
    noRoute: SOURCE.replace('"navigate-to-route"', '"navigate-other"'),
    otherMessage: SOURCE.replace("let t,n=0;", "let u,n=0;"),
    otherOptions: SOURCE.replace("state:t.state};", "state:t.other};"),
    otherPath: patched.replace("{path:i,state:t.state}", "{path:other,state:t.state}"),
    missingMarker: patched.replace(`/*${RENDERER_MARKER}*/`, ""),
    mixed: SOURCE + patched,
  })) {
    assert.equal(settingsContextRendererContract(changed), "drifted", name);
    assert.equal(applySettingsContextRendererPatch(changed), changed, name);
  }
});

// Opt-in: CODEX_SETTINGS_SIGNED_APP_INITIAL=<signed chunk that owns navigate-to-route>.
const signedAppInitial = process.env.CODEX_SETTINGS_SIGNED_APP_INITIAL;
test("signed navigation chunk binds Settings context once", { skip: signedAppInitial == null }, () => {
  const source = fs.readFileSync(signedAppInitial, "utf8");
  assert.equal(settingsContextRendererContract(source), "current");
  const patched = applySettingsContextRendererPatch(source);
  assert.equal(settingsContextRendererContract(patched), "patched");
  assert.equal(applySettingsContextRendererPatch(patched), patched);
});

test("signed main process takes the Settings context binding exactly once",
  { skip: !process.env.CODEX_SIGNED_EXTRACTED_APP }, () => {
    const build = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
    const changed = fs.readdirSync(build)
      .filter(name => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name))
      .filter(name => {
        const source = fs.readFileSync(path.join(build, name), "utf8");
        const patched = applySettingsContextBindingPatch(source);
        if (patched === source) return false;
        assert.equal(settingsContextContract(patched), "patched", name);
        assert.equal(applySettingsContextBindingPatch(patched), patched, name);
        return true;
      });
    assert.equal(changed.length, 1, changed.join(","));
  });
