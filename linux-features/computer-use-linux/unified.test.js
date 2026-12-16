"use strict";
const assert = require("node:assert/strict");
const vm = require("node:vm");
const path = require("node:path");
const test = require("node:test");
const descriptors = require("./patch.js");

// These propagation fixtures isolate the root flow from filesystem pinning.
// The real pin/cache-replacement and unsafe-source tests below use the full body.
function runFixture(source, globals) {
  const marker = "\n;function codexLinuxPinNativeRuntime(";
  const end = source.indexOf(marker);
  assert.ok(end > 0);
  return vm.runInNewContext(source.slice(0, end) + ";({initialize,threadConfig})", {
    codexLinuxPinNativeRuntime: root => root, ...globals,
  });
}

// The signed 26.1120.41243 topology, in module order: the surface selector,
// the app-server host helper that owns the shared configuration builder call
// and the plugin cache path, the shared builder, the inline plugin
// synchronization owner that derives the verified plugin root, and the
// per-thread configuration that resumes the cached selection.
const selector = [
  'function select(s,a,l,t,o,n,u,c,d){let h=u&&t.computerUse&&c.computerUseEnabled&&("win32"===o.platform||"darwin"===o.platform&&null!=c.paths.serviceAppPath),p=t.computerUse&&(!t.browserUseTinysky||"darwin"!==o.platform||c.computerUseEnabled),m=[];return u&&d.length>0&&m.push("browser"),h&&m.push("computer"),{codexHome:s,marketplaceName:a,browserServicePluginVersion:l?.plugin.installed?l.plugin.localVersion:null,desktopFeatureAvailability:t,runtimePaths:o,shouldUseWslPaths:n,browserBackends:d,computerUse:p,computerUsePaths:c.paths,cuaReplSurfaces:m}}',
  'async function host(e,t){let r=ei().join(e,".mcp.json"),i={mcpServers:{cua_repl:{}}};Object.assign(i.mcpServers.cua_repl,build({...t,sharedPlugin:!0}));return i}',
  'function build({browserBackends:b,deferTools:d,confirmationPolicyConfig:c="{}",omitCuaConfirmationPolicyBySku:o,surfaces:s,nodeRepl:n,sharedPlugin:p=!1}){let l={};s.includes("browser")&&(l.browser="@oai/browser-desktop/service"),s.includes("computer")&&(l.sky="@oai/sky/service");let k="CUA_REPL_OMIT_CONFIRMATION_POLICY",g="NODE_REPL_UNTRUSTED_ENV_ALLOWLIST",m={...n?.env,CUA_REPL_CONFIRMATION_POLICY_CONFIG:c,[k]:JSON.stringify(o),[g]:[n?.env[g],k,"CUA_REPL_CONFIRMATION_POLICY_CONFIG"].filter(Boolean).join(","),CUA_REPL_ENABLED_SURFACES:s.join(","),...n?.env.SKY_ENABLE_AUDIO==="1"?{SKY_ENABLE_AUDIO:s.includes("computer")?"1":"0",NODE_REPL_ENABLE_AUDIO:s.includes("computer")?n.env.NODE_REPL_ENABLE_AUDIO:"0"}:{},[constants.Il]:JSON.stringify(l)};return{env:function({env:e}){let t={};return t.sky="@oai/sky/service",{...e,NODE_REPL_TRUSTED_SERVICES:e.NODE_REPL_TRUSTED_SERVICES??JSON.stringify(t),NODE_REPL_JS_BANNER:e.NODE_REPL_JS_BANNER??"await import(\\"@oai/cua/tinyskyAlt\\");"}}({env:m})}}',
  'async function initialize(e){let selection=e.selection,features=selection.desktopFeatureAvailability,config={browserBackends:selection.browserBackends,deferTools:features.deferCuaTools,surfaces:selection.cuaReplSurfaces,nodeRepl:selection.nodeRepl},home=selection.codexHome,marketplace=selection.marketplaceName,marketplaces=e.marketplaces,enabled=!1,synced=null;synced=(enabled=await async function(e){let t=lookup();if(!t?.plugin.installed)return!1;let r=constants.vgM({codexHome:e.codexHome,localVersion:t.plugin.localVersion,marketplaceName:t.marketplace.name,pluginName:t.plugin.name});return await host(r,e),null!=e.nodeRepl&&e.surfaces.length>0}({...config,codexHome:home,marketplaceName:marketplace,marketplaces:marketplaces}))?config:null;return{selection:selection,cuaReplEnabled:enabled,synced:synced,nodeRepl:selection.nodeRepl}}',
  'async function threadConfig(e){let connection=e.connection??{getAuthenticatedPrincipal:async()=>null},local=null!=connection,cached=e.cached,features=e.features,reconcile=async()=>cached,posture=local&&features.browserUseTinysky?await reconcile(connection):null,principal=local?await connection.getAuthenticatedPrincipal().catch(()=>null):null,selection=posture?.selection??await selectForThread(e);selection={...selection,browserServicePluginVersion:null};let node=e.nodeRepl??selection.nodeRepl;return posture?.cuaReplEnabled?build({browserBackends:selection.browserBackends,deferTools:selection.desktopFeatureAvailability.deferCuaTools,confirmationPolicyConfig:posture.confirmationPolicyConfig,omitCuaConfirmationPolicyBySku:selection.desktopFeatureAvailability.omitCuaConfirmationPolicyBySku,surfaces:selection.cuaReplSurfaces,nodeRepl:node}):{enabled:!1}}',
].join("");
const SERVICES = "NODE_REPL_TRUSTED_SERVICES";
const unified = descriptors.find(d => d.id === "unified-runtime").apply;
function patch(source) {
  return descriptors.filter(d => ["ui-feature", "unified-runtime"].includes(d.id))
    .reduce((s, d) => d.apply(s), source);
}
function context(extra = {}) {
  return {
    lookup: () => ({ plugin: { installed: true, localVersion: "verified-version", name: "cua" }, marketplace: { name: "bundled" } }),
    ei: () => path,
    require: name => {
      assert.equal(name, "node:path");
      return path;
    },
    constants: { Il: SERVICES, vgM: () => "/trusted-plugin" },
    process: { env: {} },
    ...extra,
  };
}
function surfaces(source, platform, { ready = true, enabled = true, legacy = false, nativeEnabled = true } = {}) {
  const select = vm.runInNewContext(`(${source.slice(0, source.indexOf("async function host"))})`);
  return Array.from(select("/home", "bundled", null, { computerUse: enabled, browserUseTinysky: true },
    { platform }, false, ready, { computerUseEnabled: platform === "linux" ? nativeEnabled : legacy,
      paths: { serviceAppPath: legacy ? "/service" : null } }, ["iab"]).cuaReplSurfaces);
}
test("unified Linux native selection uses the native setting and retains browser control", () => {
  assert.deepEqual(surfaces(selector, "linux"), ["browser"]);
  assert.deepEqual(surfaces(patch(selector), "linux"), ["browser", "computer"]);
  assert.match(patch(selector), /build\(\{\.\.\.t,sharedPlugin:!0\},codexLinuxNativeRuntimeRoot\)/);
  assert.match(patch(selector), /function build\(\{browserBackends:b,deferTools:d,confirmationPolicyConfig:c="\{\}",omitCuaConfirmationPolicyBySku:o,surfaces:s,nodeRepl:n,sharedPlugin:p=!1\},codexLinuxCuaPluginRoot\)/);
  assert.match(patch(selector), /\.sky=require\("node:path"\)\.join\(codexLinuxCuaPluginRoot,"scripts","native-service\.mjs"\)/);
  assert.match(patch(selector), /NODE_REPL_JS_BANNER:.*native-client\.mjs/);
  assert.match(patch(selector), /CODEX_LINUX_CUA_HOST_SOCKET:process\.env\.CODEX_LINUX_CUA_HOST_SOCKET/);
});
test("unified prerequisites, native feature flag, and other platforms retain their gates", () => {
  const result = patch(selector);
  assert.deepEqual(surfaces(result, "linux", { ready: false }), []);
  assert.deepEqual(surfaces(result, "linux", { enabled: false }), ["browser"]);
  assert.deepEqual(surfaces(result, "linux", { nativeEnabled: false }), ["browser"]);
  assert.deepEqual(surfaces(result, "darwin"), ["browser"]);
  assert.deepEqual(surfaces(result, "darwin", { legacy: true }), ["browser", "computer"]);
  assert.deepEqual(surfaces(result, "win32", { legacy: true }), ["browser", "computer"]);
  assert.equal(patch(result), result);
});
test("unified selector drift and ambiguous owners fail the build", () => {
  for (const changed of [
    selector.replace("null!=c.paths.serviceAppPath", "c.paths.serviceAppPath"),
    selector + selector,
    selector.replace('(l.sky="@oai/sky/service")', '(l.sky="@oai/sky/changed")'),
    selector.replace("CUA_REPL_ENABLED_SURFACES:s", "CUA_REPL_ENABLED_SURFACES:other"),
  ]) {
    assert.notEqual(changed, selector);
    assert.throws(() => patch(changed), /unified.*contract/i);
  }
});

test("unified patch rejects a packaged environment that would drop the native bridge", () => {
  for (const changed of [
    selector.replace("NODE_REPL_JS_BANNER:e.NODE_REPL_JS_BANNER??", "NODE_REPL_JS_BANNER:"),
    selector.replace("NODE_REPL_TRUSTED_SERVICES:e.NODE_REPL_TRUSTED_SERVICES??", "NODE_REPL_TRUSTED_SERVICES:"),
    selector.replace("NODE_REPL_JS_BANNER:e.", "NODE_REPL_JS_BANNER:`x`,NODE_REPL_JS_BANNER:e."),
  ]) {
    assert.notEqual(changed, selector);
    assert.throws(() => patch(changed), /unified.*contract/i);
  }
});

test("chunks without the CUA selector are left unchanged with a diagnostic", (t) => {
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  const chunk = 'exports.ids=[87],exports.modules={1(e,t,r){"use strict";e.exports=1}};';
  assert.equal(unified(chunk), chunk);
  assert.match(warnings.join("\n"), /unified Computer Use surface selector/);
});

test("unified relationships are scoped to the rspack module owning the selector", () => {
  // Another module may reuse the same minified names, including private members.
  const other = 'let build=Symbol("jobs");class Q{#build;run(){this[build]+=1,this.#build=build}}';
  const chunk = `exports.ids=[916],exports.modules={61071(e,t,r){"use strict";${selector}},82751(e,t,r){"use strict";${other}}};`;
  const patched = unified(chunk);
  assert.notEqual(patched, chunk);
  assert.ok(patched.endsWith(`},82751(e,t,r){"use strict";${other}}};`));
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(unified(patched), patched);
  assert.throws(() => unified(chunk.replace(`"use strict";${selector}`, `"use strict";${selector}build(extra);`)),
    /unified.*contract/i);
});

test("disabled native access does not leave a second native Node REPL service enabled", () => {
  const patched = patch(selector);
  const select = vm.runInNewContext(`(${patched.slice(0, patched.indexOf("async function host"))})`);
  assert.equal(select("/home", "bundled", null, { computerUse: true, browserUseTinysky: true },
    { platform: "linux" }, false, true, { computerUseEnabled: false, paths: {} }, ["iab"]).computerUse, false);
});

test("unified mode rejects appended gates and changed companion selectors", () => {
  for (const source of [selector, patch(selector)]) {
    const changed = source.replace(",m=[]", "&&t.newRequiredGate,m=[]");
    assert.throws(() => patch(changed), /unified.*contract/i);
    assert.throws(() => patch(selector + changed), /unified.*contract/i);
  }
});

test("unified service patch scopes the plugin root and current env-key alias to its owner", () => {
  const current =
    'function unrelated(){let other=ei().join(otherRoot,".mcp.json");return other}' +
    selector.replace("[constants.Il]", "[constants.Gl]");
  const patched = patch(current);

  assert.match(patched, /require\("node:path"\)\.join\(codexLinuxCuaPluginRoot,"scripts","native-service\.mjs"\)/u);
  assert.match(patched, /\[constants\.Gl\]:JSON\.stringify\(l\)/u);
  assert.doesNotMatch(patched, /join\(otherRoot,"scripts","native-service\.mjs"\)/u);
  assert.equal(patch(patched), patched);
});

test("unified banner patch edits only the validated service owner", () => {
  const unrelatedBanner =
    'function unrelated(e){let constants={},l={};return{env:{...e?.env,CUA_REPL_ENABLED_SURFACES:e.surfaces.join(","),[constants.Il]:JSON.stringify(l)}}}';
  const current = unrelatedBanner + selector;
  const patched = patch(current);

  assert.equal(patched.slice(0, unrelatedBanner.length), unrelatedBanner);
  assert.equal((patched.match(/NODE_REPL_JS_BANNER:'/gu) ?? []).length, 1);
});

test("unified banner patch rejects duplicate banners inside the service owner", () => {
  const environment = '{...n?.env,CUA_REPL_CONFIRMATION_POLICY_CONFIG:c,[k]:JSON.stringify(o),[g]:[n?.env[g],k,"CUA_REPL_CONFIRMATION_POLICY_CONFIG"].filter(Boolean).join(","),CUA_REPL_ENABLED_SURFACES:s.join(","),...n?.env.SKY_ENABLE_AUDIO==="1"?{SKY_ENABLE_AUDIO:s.includes("computer")?"1":"0",NODE_REPL_ENABLE_AUDIO:s.includes("computer")?n.env.NODE_REPL_ENABLE_AUDIO:"0"}:{},[constants.Il]:JSON.stringify(l)}';
  const duplicate = selector.replace(`m=${environment}`, `m=${environment},duplicate=${environment}`);
  assert.notEqual(duplicate, selector);
  assert.throws(() => patch(duplicate), /unified.*contract/i);
});

test("unified helper uses a fresh binding across minified parameter and local collisions", async () => {
  // The caller and the host helper have independent minified scopes. A caller
  // alias can be an existing local in the helper scope, so the verified root
  // must survive every renumbered upstream binding.
  for (const root of ["q", "z", "root"]) {
    const current = selector.replace("let r=constants.vgM", `let ${root}=constants.vgM`)
      .replaceAll("host(r,", `host(${root},`);
    assert.doesNotThrow(() => new vm.Script(current));
    const patched = patch(current);
    assert.doesNotThrow(() => new vm.Script(patched));
    assert.equal(patch(patched), patched);
    const { initialize, threadConfig } = runFixture(patched, context({
      lookup: () => ({ plugin: { installed: true, localVersion: "latest", name: "cua" }, marketplace: { name: "bundled" } }),
      constants: { Il: SERVICES, vgM: () => "/trusted-plugin" },
      process: { env: { CODEX_LINUX_CUA_HOST_SOCKET: "/runtime/cua.sock" } },
    }));
    const selection = {
      browserBackends: ["native"], cuaReplSurfaces: ["computer"], nodeRepl: { env: {} },
      desktopFeatureAvailability: { deferCuaTools: true },
    };
    const cached = await initialize({ selection });
    assert.equal(cached.cuaReplEnabled, true);
    assert.equal(cached.selection, selection);
    assert.equal(selection.codexLinuxCuaPluginRoot, "/trusted-plugin");
    const result = await threadConfig({ cached, features: { browserUseTinysky: true } });
    assert.equal(result.env.CUA_REPL_ENABLED_SURFACES, "computer");
    assert.equal(JSON.parse(result.env[SERVICES]).sky, "/trusted-plugin/scripts/native-service.mjs");
    assert.equal(result.env.CODEX_LINUX_CUA_HOST_SOCKET, "/runtime/cua.sock");
    assert.equal(result.env.NODE_REPL_JS_BANNER,
      'await import("@oai/cua/tinyskyAlt");await(await import("/trusted-plugin/scripts/native-client.mjs")).installLinuxComputerUse(cua);');
  }
});

test("unified helper avoids existing generated names in locals and nested scopes", () => {
  const current = selector.replace("let l={};s.includes",
    "let codexLinuxCuaPluginRoot=1;function nested(codexLinuxCuaPluginRoot1){return codexLinuxCuaPluginRoot1}let l={};s.includes");
  assert.notEqual(current, selector);
  const patched = patch(current);
  assert.match(patched, /sharedPlugin:p=!1\},codexLinuxCuaPluginRoot2\)/);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(patch(patched), patched);
});

test("unified helper validates caller and helper root relationships separately", () => {
  const patched = patch(selector);
  for (const [from, to] of [
    ["build({...t,sharedPlugin:!0},codexLinuxNativeRuntimeRoot)", "build({...t,sharedPlugin:!0},other)"],
    ['join(codexLinuxCuaPluginRoot,"scripts","native-service.mjs")', 'join(other,"scripts","native-service.mjs")'],
    ['join(codexLinuxCuaPluginRoot,"scripts","native-client.mjs")', 'join(other,"scripts","native-client.mjs")'],
  ]) {
    assert.ok(patched.includes(from));
    assert.throws(() => patch(patched.replace(from, to)), /unified.*contract/i);
  }
});

test("unified thread configuration retains the trusted root per cached connection", async () => {
  const resolutions = [];
  const { initialize, threadConfig } = runFixture(patch(selector), context({
    lookup: () => ({ plugin: { installed: true, localVersion: "verified-version", name: "cua" }, marketplace: { name: "bundled" } }),
    constants: { Il: SERVICES, vgM: metadata => {
      resolutions.push(metadata);
      return path.join(metadata.codexHome, "trusted-plugin");
    } },
    process: { env: { CODEX_LINUX_CUA_HOST_SOCKET: "/runtime/cua.sock" } },
  }));
  const cache = [];
  for (const home of ["/first", "/second"]) {
    const selection = {
      codexHome: home, marketplaceName: "bundled", browserBackends: ["native"],
      cuaReplSurfaces: ["browser", "computer"], nodeRepl: { env: { existing: "kept" } },
      desktopFeatureAvailability: { deferCuaTools: true },
    };
    cache.push(await initialize({ selection }));
  }
  assert.equal(resolutions.length, 2);
  assert.equal(resolutions[0].localVersion, "verified-version");
  assert.equal(resolutions[0].pluginName, "cua");
  for (const cached of cache.reverse()) {
    const config = await threadConfig({ cached, features: { browserUseTinysky: true }, nodeRepl: { env: { perThread: "private-env" } } });
    const expectedRoot = path.join(cached.selection.codexHome, "trusted-plugin");
    assert.equal(JSON.parse(config.env[SERVICES]).sky, path.join(expectedRoot, "scripts/native-service.mjs"));
    assert.equal(JSON.parse(config.env[SERVICES]).browser, "@oai/browser-desktop/service");
    assert.equal(config.env.perThread, "private-env");
    assert.equal(config.env.CODEX_LINUX_CUA_HOST_SOCKET, "/runtime/cua.sock");
    assert.ok(config.env.NODE_REPL_JS_BANNER.includes(path.join(expectedRoot, "scripts/native-client.mjs")));
  }
  assert.equal(resolutions.length, 2, "thread resumes reuse verified metadata without another lookup");
  delete cache[0].selection.codexLinuxCuaPluginRoot;
  await assert.rejects(threadConfig({ cached: cache[0], features: { browserUseTinysky: true } }),
    /Linux Computer Use trusted plugin root is unavailable/);
});

test("inline plugin synchronization retains the verified root in the cached selection", async () => {
  const patched = patch(selector);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(patch(patched), patched);
  const { initialize, threadConfig } = runFixture(patched, context());
  const selection = {
    codexHome: "/home/test", marketplaceName: "bundled", browserBackends: ["native"],
    cuaReplSurfaces: ["computer"], nodeRepl: { env: {} },
    desktopFeatureAvailability: { deferCuaTools: true },
  };
  const cached = await initialize({ selection });
  assert.equal(cached.selection.codexLinuxCuaPluginRoot, "/trusted-plugin");
  const config = await threadConfig({ cached, features: { browserUseTinysky: true } });
  assert.equal(JSON.parse(config.env[SERVICES]).sky, "/trusted-plugin/scripts/native-service.mjs");
  // A detached synchronization owner never runs, so it must fail closed.
  assert.throws(() => patch(selector.replace("enabled=await async function", "enabled=async function")),
    /unified.*contract/i);
  assert.throws(() => patch(patched.replace("selection.codexLinuxCuaPluginRoot=codexLinuxNativeRuntimeRoot;", "other.codexLinuxCuaPluginRoot=codexLinuxNativeRuntimeRoot;")),
    /unified.*contract/i);
});

test("unified browser-only thread configuration receives its banner root", async () => {
  const { initialize, threadConfig } = runFixture(patch(selector), context({
    lookup: () => ({ plugin: { installed: true, localVersion: "verified-version", name: "cua" }, marketplace: { name: "bundled" } }),
    constants: { Il: SERVICES, vgM: () => "/trusted-plugin" }, process: { env: {} },
  }));
  const selection = {
    browserBackends: ["native"], cuaReplSurfaces: ["browser"], nodeRepl: { env: {} },
    desktopFeatureAvailability: { deferCuaTools: true },
  };
  const cached = await initialize({ selection });
  const config = await threadConfig({ cached, features: { browserUseTinysky: true } });
  assert.equal(JSON.parse(config.env[SERVICES]).sky, undefined);
  assert.ok(config.env.NODE_REPL_JS_BANNER.includes("/trusted-plugin/scripts/native-client.mjs"));
  cached.cuaReplEnabled = false;
  delete selection.codexLinuxCuaPluginRoot;
  assert.equal((await threadConfig({ cached, features: { browserUseTinysky: true } })).enabled, false);
});

test("unified propagation rejects missing, ambiguous, or changed builder consumers", () => {
  for (const changed of [
    selector + "build(extra)",
    selector + "const alias=build;",
    selector.replace("return{selection:selection", "return{selection:other"),
    selector.replace("selection=posture?.selection", "selection=other?.selection"),
    // A thread configuration that replaces the cached selection loses its root.
    selector.replace("selection={...selection,", "selection={"),
    // The retired pre-26.1021 thread configuration without the principal lookup.
    selector.replace("principal=local?await connection.getAuthenticatedPrincipal().catch(()=>null):null,", ""),
  ]) {
    assert.notEqual(changed, selector);
    assert.throws(() => patch(changed), /unified.*contract/i);
  }
  assert.doesNotThrow(() => patch(selector + "function unrelated(){return constants.build(extra)}"));
  assert.doesNotThrow(() => patch(selector +
    'const serialized="build ap";const entities={ap:"approximately"};'));
  for (const extra of [
    'const text=`prefix ${build(extra)}`;',
    'const text=`outer ${`inner ${build(extra)}`}`;',
    'const conditional=flag?build:other;',
    'const text=`${flag?build:other}`;',
  ]) assert.throws(() => patch(selector + extra), /unified.*contract/i);
  const patched = patch(selector);
  for (const changed of [
    patched.replace("selection.codexLinuxCuaPluginRoot=codexLinuxNativeRuntimeRoot;", "other.codexLinuxCuaPluginRoot=codexLinuxNativeRuntimeRoot;"),
    patched.replace(",selection.codexLinuxCuaPluginRoot)", ")"),
    patched.replace("codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(r)", "codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(other)"),
  ]) {
    assert.notEqual(changed, patched);
    assert.throws(() => patch(changed), /unified.*contract/i);
  }
});

test("unified builder patch fails closed when its bindings shadow require", () => {
  for (const binding of ["b", "d", "c", "o", "s", "n", "p"]) {
    const start = selector.indexOf("function build(");
    const end = selector.indexOf("async function initialize(");
    const builder = selector.slice(start, end).replace(new RegExp(`\\b${binding}\\b`, "g"), "require");
    const shadowed = selector.slice(0, start) + builder + selector.slice(end);
    assert.throws(() => patch(shadowed), /native config builder shadows require/);
  }
});

test("unified host owner drift fails closed", () => {
  // The builder call must have exactly one owner.
  const builderText = selector.slice(selector.indexOf("function build("), selector.indexOf("async function initialize("));
  const duplicated = selector.replace(builderText, builderText + builderText);
  assert.notEqual(duplicated, selector);
  assert.throws(() => patch(duplicated), /expected one native config builder/i);
  // The app-server host owner takes the verified root and the shared config.
  assert.throws(() => patch(selector.replace("async function host(e,t){", "async function host(e){")),
    /expected one app-server host owner/i);
  assert.throws(() => patch(selector.replace("Object.assign(i.mcpServers.cua_repl,build({...t,sharedPlugin:!0}))", "Object.assign(i.mcpServers.cua_repl,{})")),
    /expected one app-server host owner/i);
  // The plugin root must come from the verified installed plugin metadata.
  assert.throws(() => patch(selector.replace("localVersion:t.plugin.localVersion", "localVersion:\"1.0.0\"")),
    /verified installed plugin metadata/i);
  assert.throws(() => patch(selector.replace("codexHome:e.codexHome", "codexHome:e.home")),
    /verified installed plugin metadata/i);
  // The cached selection must exist and belong to the synchronization owner.
  assert.throws(() => patch(selector.replace("return{selection:selection,cuaReplEnabled:enabled,", "return{cuaReplEnabled:enabled,")),
    /expected one cached selection/i);
});

test("task service and banner remain loadable after the plugin cache generation is replaced", async () => {
  const fs = require("node:fs"), os = require("node:os");
  const { pathToFileURL } = require("node:url");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cua-runtime-generation-"));
  const plugin = path.join(home, "plugins/cache/openai-bundled/unified-computer-use");
  const prepare = version => {
    const root = path.join(plugin, version);
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    for (const name of ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"])
      fs.copyFileSync(path.join(__dirname, name), path.join(root, "scripts", name));
    return root;
  };
  let current = prepare("generation-N");
  const context = { require, process, ei: () => path,
    lookup: () => ({ plugin: { installed: true, localVersion: "verified", name: "cua" }, marketplace: { name: "bundled" } }),
    constants: { Il: "services", vgM: () => current } };
  const host = options => context.host(current, {
    browserBackends: ["iab"], deferTools: true, surfaces: ["computer"], nodeRepl: { env: {} },
    ...options,
  });
  try {
    vm.runInNewContext(patch(selector), context);
    const before = (await host()).mcpServers.cua_repl.env;
    const service = JSON.parse(before.services).sky;
    assert.ok(service.startsWith(path.join(home, ".community-cua-runtimes")));
    assert.ok(before.NODE_REPL_JS_BANNER.includes(path.dirname(service)));
    current = prepare("generation-N-plus-1");
    fs.appendFileSync(path.join(current, "scripts/native-client.mjs"), "\n// next generation\n");
    const after = (await host()).mcpServers.cua_repl.env;
    assert.notEqual(JSON.parse(after.services).sky, service);
    fs.rmSync(path.join(plugin, "generation-N"), { recursive: true });
    assert.equal(typeof (await import(pathToFileURL(service))).handleRpc, "function");
    assert.equal(typeof (await import(pathToFileURL(path.join(path.dirname(service), "native-client.mjs")))).installLinuxComputerUse, "function");
    assert.equal((await host()).mcpServers.cua_repl.env.services, after.services);
    const cached = await context.initialize({ selection: { browserBackends: ["iab"],
      cuaReplSurfaces: ["computer"], nodeRepl: { env: {} }, desktopFeatureAvailability: { deferCuaTools: true } } });
    const request = { cached, features: { browserUseTinysky: true } };
    const thread = await context.threadConfig(request);
    assert.equal(thread.env.services, after.services);
    assert.equal(thread.env.NODE_REPL_JS_BANNER, after.NODE_REPL_JS_BANNER);
    fs.rmSync(current, { recursive: true });
    assert.equal((await context.threadConfig(request)).env.services, thread.env.services);
    await assert.rejects(context.threadConfig({ ...request, cached: { ...cached,
      selection: { ...cached.selection, codexLinuxCuaPluginRoot: undefined } } }), /trusted plugin root is unavailable/);
    const nextService = JSON.parse(after.services).sky;
    current = prepare("generation-N-plus-1");
    fs.appendFileSync(path.join(current, "scripts/native-client.mjs"), "\n// next generation\n");
    fs.appendFileSync(nextService, "\n// tamper\n");
    await assert.rejects(host(), /integrity mismatch/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("runtime generation pin and embedded helper cannot be detached from the cached root", () => {
  const patched = patch(selector);
  for (const changed of [
    patched.replace("codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(r)", "codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(other)"),
    patched.replace("codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(e)", "codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(other)"),
    patched.replace("function codexLinuxPinNativeRuntime(", "function renamedRuntimePin("),
  ]) {
    assert.notEqual(changed, patched);
    assert.throws(() => patch(changed), /unified.*contract/i);
  }
});

test("runtime pin rejects symlinked and writable cache sources", () => {
  const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
  const { pinNativeRuntimeGeneration } = require("./runtime-generation.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cua-runtime-unsafe-"));
  const root = path.join(home, "plugins/cache/openai-bundled/unified-computer-use/N");
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  try {
    for (const name of ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"])
      fs.writeFileSync(path.join(root, "scripts", name), "export default {};", { mode: 0o600 });
    const client = path.join(root, "scripts/native-client.mjs");
    fs.chmodSync(client, 0o666);
    assert.throws(() => pinNativeRuntimeGeneration(root), /Unsafe/);
    fs.chmodSync(client, 0o600);
    fs.renameSync(client, client + ".saved");
    fs.symlinkSync(client + ".saved", client);
    assert.throws(() => pinNativeRuntimeGeneration(root), /ELOOP/);
    assert.throws(() => pinNativeRuntimeGeneration(path.join(home, "unrelated")), /relationship/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("unified Work executor clones the verified runtime root", () => {
  const source = selector
    .replace(/\?config:[\w$]+;/, "?structuredClone(config):null;")
    .replace(/(cuaReplEnabled:[\w$]+,)/, "$1executorLaunch:config,");
  assert.notEqual(source, selector);
  const patched = patch(source);
  const clone = /structuredClone\(\{\.\.\.config,codexLinuxCuaPluginRoot:selection\.codexLinuxCuaPluginRoot\}\)/;
  assert.match(patched, clone);
  assert.equal(patch(patched), patched);
  assert.throws(() => patch(patched.replace(clone, "structuredClone(config)")), /trusted root propagation/);
  assert.throws(() => patch(source.replace("structuredClone(config)", "structuredClone(other)")), /Work executor clone/);
});
