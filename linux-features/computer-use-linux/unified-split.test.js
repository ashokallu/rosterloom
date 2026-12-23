"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { applyUnifiedComputerUsePatch } = require("./unified.js");
const {
  applyNativeSettingsVisibilityPatch,
  matchesNativeSettingsVisibilityContract,
} = require("./settings.js");
const {
  applyLinuxComputerUseAvatarCursorBridgePatch,
} = require("../../scripts/patches/impl/computer-use.js");
const {
  drainStrategies,
} = require("../../scripts/patches/strategy-telemetry.js");

function collectStrategies(fn) {
  drainStrategies();
  const value = fn();
  return { value, strategies: drainStrategies() };
}

function splitArchitectureFixture() {
  return (
    `exports.modules={10(e,t,r){function codexTestCacheRootProbe(a){return cn.Li({codexHome:a.h,localVersion:a.v,marketplaceName:a.m,pluginName:a.p});}e.select=async function({appServerConnection:a,desktopFeatureAvailability:f,marketplaces:m,shouldUseWslPaths:w,...rest}){` +
    `let p=lu.T({marketplaceName:mk,marketplaces:m,pluginName:cn.jr});` +
    `let n=rd&&f.computerUse&&lg.computerUseEnabled&&("win32"===rt.platform||"darwin"===rt.platform&&null!=lg.paths.serviceAppPath),` +
    `md=f.computerUse&&(!f.browserUseTinysky||"darwin"!==rt.platform||lg.computerUseEnabled),z=1;` +
    `return n&&sf.push("computer"),{codexHome:ch,marketplaceName:mk,browserServicePluginVersion:bv.browserServicePluginVersion,` +
    `desktopFeatureAvailability:f,runtimePaths:rt,shouldUseWslPaths:w,browserBackends:bb,computerUse:cu,` +
    `computerUsePaths:lg.paths,cuaReplSurfaces:sf}};},` +
    `20(e,t,r){function bld({browserBackends:bb,deferTools:df,confirmationPolicyConfig:cp="{}",` +
    `omitCuaConfirmationPolicyBySku:om,surfaces:sf,nodeRepl:nr,sharedPlugin:sp=!1}){` +
    `const sv={};sf.includes("computer")&&(sv.sky="@oai/sky/service");` +
    `return{sv,env:{CUA_REPL_ENABLED_SURFACES:sf.join(","),X:1}}}` +
    `async function sync(pr,opts){let f=pt().join(pr,".mcp.json");return bld({...opts,sharedPlugin:!0})}` +
    `function daemon(sel,cfg,nr){return dm.fn({browserBackends:sel.browserBackends,` +
    `deferTools:sel.desktopFeatureAvailability.deferCuaTools,confirmationPolicyConfig:cfg.confirmationPolicyConfig,` +
    `omitCuaConfirmationPolicyBySku:sel.desktopFeatureAvailability.omitCuaConfirmationPolicyBySku,` +
    `surfaces:sel.cuaReplSurfaces,nodeRepl:nr})}e.bld=bld;e.sync=sync;e.daemon=daemon;},30(e,t,r){return(async()=>{const S0=e;({codexHome:ch,marketplaceName:mk,runtimePaths:rt,browserBackends:bb,cuaReplSurfaces:sf}=S0,th=await hs.v({appServerConnection:e,appVersion:t,selection:S0,hostServicesPipePath:null,includePrivateProcessEnv:!1}),cc=await hq.get(e),en=!1,ex=null);if("local"===e.hostConfig.kind){let rp=th?.["mcp_servers.node_repl"],cfg={browserBackends:bb,deferTools:f.deferCuaTools,confirmationPolicyConfig:cc,omitCuaConfirmationPolicyBySku:f.omitCuaConfirmationPolicyBySku,surfaces:sf,nodeRepl:nr0?void 0:rp};ex=(en=await ds.b({...cfg,codexHome:ch,marketplaceName:mk,marketplaces:mk2}))?structuredClone(cfg):null}})()}};`
  );
}

test("26.1215 split unified Computer Use patch pins native runtime generation across cache replacement", async () => {
  const source = splitArchitectureFixture();
  const firstRun = collectStrategies(() => applyUnifiedComputerUsePatch(source));
  const patched = firstRun.value;
  assert.notEqual(patched, source);
  assert.ok(patched.includes("/*codex-linux-current-unified-cua*/"));
  assert.ok(patched.includes("codexLinuxPinNativeRuntime("));
  assert.ok(firstRun.strategies.some((s) => s.group === "unified-runtime" && s.strategy === "upstream"));

  const secondRun = collectStrategies(() => applyUnifiedComputerUsePatch(patched));
  assert.equal(secondRun.value, patched);
  assert.ok(secondRun.strategies.some((s) => s.group === "unified-runtime" && s.strategy === "already-applied"));

  assert.throws(
    () => applyUnifiedComputerUsePatch(patched.replace(/function codexLinuxPinNativeRuntime[\s\S]*$/, "")),
    /partial current split/,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cua-split-pin-"));
  try {
    const codexHome = path.join(tmp, "codex-home");
    const pluginRoot = path.join(codexHome, "plugins", "cache", "openai-bundled", "unified-computer-use", "0.7.72");
    const scriptsDir = path.join(pluginRoot, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
    for (const dir of [
      tmp,
      codexHome,
      path.join(codexHome, "plugins"),
      path.join(codexHome, "plugins", "cache"),
      path.join(codexHome, "plugins", "cache", "openai-bundled"),
      path.join(codexHome, "plugins", "cache", "openai-bundled", "unified-computer-use"),
      pluginRoot,
    ]) {
      fs.chmodSync(dir, 0o700);
    }
    for (const name of ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"]) {
      fs.writeFileSync(path.join(scriptsDir, name), `export const name=${JSON.stringify(name)};\n`, { mode: 0o600 });
    }

    const exportsObj = {};
    const ctx = {
      exports: exportsObj,
      require,
      process,
      lu: {
        T: () => ({
          plugin: { installed: true, localVersion: "0.7.72", name: "unified-computer-use" },
          marketplace: { name: "openai-bundled" },
        }),
      },
      cn: { jr: "unified-computer-use", Li: () => pluginRoot },
      mk: "openai-bundled",
      ch: codexHome,
      bv: { browserServicePluginVersion: "1" },
      rt: { platform: "linux" },
      rd: true,
      lg: { computerUseEnabled: true, paths: {} },
      bb: [],
      cu: true,
      sf: ["computer"],
      pt: () => path,
      dm: { fn: (args) => exportsObj.m20.bld(args) },
    };
    vm.runInNewContext(patched, ctx);
    const m10 = {};
    const m20 = {};
    exportsObj.modules[10](m10);
    exportsObj.modules[20](m20);
    exportsObj.m20 = m20;

    const sel = await m10.select({
      appServerConnection: {},
      desktopFeatureAvailability: { computerUse: true, deferCuaTools: false, omitCuaConfirmationPolicyBySku: false },
      marketplaces: [],
      shouldUseWslPaths: false,
    });
    assert.ok(sel.codexLinuxCuaPluginRoot.includes(".community-cua-runtimes"));
    assert.notEqual(sel.codexLinuxCuaPluginRoot, pluginRoot);

    // The pinned root rides on the launch options, not on the synchronizer
    // argument: Work synchronizes a `.staging-*` copy of the plugin.
    const synced = await m20.sync(pluginRoot, {
      browserBackends: [],
      deferTools: false,
      omitCuaConfirmationPolicyBySku: false,
      surfaces: ["computer"],
      nodeRepl: {},
      codexLinuxCuaPluginRoot: sel.codexLinuxCuaPluginRoot,
    });
    assert.ok(synced.sv.sky.includes(".community-cua-runtimes"));
    assert.ok(synced.env.NODE_REPL_JS_BANNER.includes(".community-cua-runtimes"));

    // Simulate plugin cache deletion; retained pinned runtime files must survive.
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    assert.ok(fs.existsSync(synced.sv.sky));
    const daemonRes = m20.daemon(sel, { confirmationPolicyConfig: "{}" }, {});
    assert.equal(daemonRes.sv.sky, synced.sv.sky);

    // Browser-only surfaces must not invoke native runtime pinning on deleted cache.
    const browserOnly = await m20.sync(pluginRoot, {
      browserBackends: [],
      deferTools: false,
      omitCuaConfirmationPolicyBySku: false,
      surfaces: ["browser"],
      nodeRepl: {},
    });
    assert.equal(browserOnly.sv.sky, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("26.1215 native settings visibility patch preserves isSystem filter and records strategy telemetry", () => {
  const source =
    `function filterPlugins(p,h,r){let s=new Set(h);` +
    `return p.filter(e=>!("isSystem"in e&&e.isSystem)&&(!r||!a.b(e.plugin.id))&&!s.has(e.plugin.id))}`;
  assert.equal(matchesNativeSettingsVisibilityContract(source), true);

  const first = collectStrategies(() => applyNativeSettingsVisibilityPatch(source));
  assert.ok(first.value.includes('!("isSystem"in e&&e.isSystem)&&!("openai-bundled"===e.marketplaceName&&"computer-use"===e.plugin.name)'));
  assert.ok(first.strategies.some((s) => s.group === "native-settings-visibility" && s.strategy === "upstream"));

  const second = collectStrategies(() => applyNativeSettingsVisibilityPatch(first.value));
  assert.equal(second.value, first.value);
  assert.ok(second.strategies.some((s) => s.group === "native-settings-visibility" && s.strategy === "already-applied"));
});

test("26.1215 callback-style avatar cursor bridge patches idempotently and records strategy telemetry", () => {
  const source =
    `function h(cb,{addon:a,electronAppPath:p,platform:pl=process.platform,resourcesPath:r=process.resourcesPath}={}){` +
    `if("darwin"!==pl)return!1;try{return cb(a)}catch{return!1}}` +
    `function reg(fn){return h(ad=>ad.setRemoteHostedPIPContentComputerUseCursorLocationHandler(fn))}`;
  const first = collectStrategies(() => applyLinuxComputerUseAvatarCursorBridgePatch(source));
  assert.notEqual(first.value, source);
  assert.ok(first.value.includes("codexLinuxRegisterComputerUseCursorHandler(fn)"));
  assert.ok(first.strategies.some((s) => s.group === "avatar-cursor" && s.strategy === "upstream"));

  const second = collectStrategies(() => applyLinuxComputerUseAvatarCursorBridgePatch(first.value));
  assert.equal(second.value, first.value);
  assert.ok(second.strategies.some((s) => s.group === "avatar-cursor" && s.strategy === "already-applied"));
});

function renamedSplitArchitectureFixture({
  lookupFn = "resolvePlugin",
  pluginConst = "CUA_PLUGIN_NAME",
  cacheRootFn = "pluginCacheRoot",
  pushGuardVar = "k",
  includeCallerModule = true,
  extraAmbiguousCacheFn = null,
  includeDefinitionModule = false,
} = {}) {
  const callerMod = includeCallerModule
    ? `,202(e,t,r){const p=r(900);e.exports={probe:(a)=>p.${cacheRootFn}({codexHome:a.h,localVersion:a.v,marketplaceName:a.m,pluginName:a.p})${
      extraAmbiguousCacheFn
        ? `,alt:(a)=>p.${extraAmbiguousCacheFn}({codexHome:a.h,localVersion:a.v,marketplaceName:a.m,pluginName:a.p})`
        : ""
    }};}`
    : "";
  const defMod = includeDefinitionModule
    ? `,900(e,t,r){r.d(t,{${cacheRootFn}:()=>buildRoot});function buildRoot({marketplaceName:m,pluginName:p,codexHome:h,localVersion:v}){return [h,m,p,v].join("/");}}`
    : "";
  return `exports.modules={101(e,t,r){const lk=r(901),ns=r(900);const select=async function({appServerConnection:a,desktopFeatureAvailability:d,marketplaces:m,shouldUseWslPaths:w,...rest}){const home=rest.codexHome,mkt=rest.marketplaceName,rt=rest.runtimePaths,cu=rest.computerUse,br=rest.browserBackends;let ready=!1;{let pl=lk.${lookupFn}({marketplaceName:mkt,marketplaces:m,pluginName:ns.${pluginConst}});ready=Boolean(pl?.plugin.installed);}let k=ready&&d.computerUse&&cu.computerUseEnabled&&("win32"===rt.platform||"darwin"===rt.platform&&null!=cu.paths.serviceAppPath),mode=d.computerUse&&(!d.browserUseTinysky||"darwin"!==rt.platform||cu.computerUseEnabled),C=[];return ready&&br.length>0&&C.push("browser"),${pushGuardVar}&&C.push("computer"),{codexHome:home,marketplaceName:mkt,browserServicePluginVersion:rest.browserServicePluginVersion,desktopFeatureAvailability:d,runtimePaths:rt,shouldUseWslPaths:w,browserBackends:br,computerUse:cu,computerUsePaths:cu.paths,cuaReplSurfaces:C}};e.exports={select};}${callerMod}${defMod},303(e,t,r){function buildConfig({browserBackends:b,deferTools:df,confirmationPolicyConfig:cf="{}",omitCuaConfirmationPolicyBySku:om,surfaces:s,nodeRepl:nr,sharedPlugin:sh=!1}){const sv={};s.includes("computer")&&(sv.sky="@oai/sky/service");const env={CUA_REPL_ENABLED_SURFACES:s.join(","),KEEP:"1"};return{sv,env,sh};}async function syncShared(pluginRoot,options){const p=pathMod.join(pluginRoot,".mcp.json");return{p,cfg:buildConfig({...options,sharedPlugin:!0})};}function daemon(sel,extra,nr){return api.run({browserBackends:sel.browserBackends,deferTools:sel.desktopFeatureAvailability.deferCuaTools,confirmationPolicyConfig:extra.confirmationPolicyConfig,omitCuaConfirmationPolicyBySku:sel.desktopFeatureAvailability.omitCuaConfirmationPolicyBySku,surfaces:sel.cuaReplSurfaces,nodeRepl:nr});}e.exports={buildConfig,syncShared,daemon};},404(e,t,r){return(async()=>{const S0=e;({codexHome:home,marketplaceName:mkt,runtimePaths:rt,browserBackends:br,cuaReplSurfaces:C}=S0,th=await hs.v({appServerConnection:e,appVersion:t,selection:S0,hostServicesPipePath:null,includePrivateProcessEnv:!1}),cc=await hq.get(e),en=!1,ex=null);if("local"===e.hostConfig.kind){let rp=th?.["mcp_servers.node_repl"],cfg={browserBackends:br,deferTools:d.deferCuaTools,confirmationPolicyConfig:cc,omitCuaConfirmationPolicyBySku:d.omitCuaConfirmationPolicyBySku,surfaces:C,nodeRepl:nr0?void 0:rp};ex=(en=await ds.b({...cfg,codexHome:home,marketplaceName:mkt,marketplaces:mk2}))?structuredClone(cfg):null}})()}};`;
}

test("26.1215 split unified Computer Use pins native runtime from comma-return selector with renamed exports", async () => {
  const source = renamedSplitArchitectureFixture();
  assert.equal(source.includes(".T("), false);
  assert.equal(source.includes(".jr"), false);
  assert.equal(source.includes(".Li("), false);

  const first = collectStrategies(() => applyUnifiedComputerUsePatch(source));
  assert.equal(first.strategies.some(entry => entry.group === "unified-runtime" && entry.strategy === "upstream"), true);
  assert.notEqual(first.value, source);
  assert.equal(first.value.includes("C.includes(\"computer\")"), false);

  const second = collectStrategies(() => applyUnifiedComputerUsePatch(first.value));
  assert.equal(second.strategies.some(entry => entry.group === "unified-runtime" && entry.strategy === "already-applied"), true);
  assert.equal(second.value, first.value);

  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-cua-renamed-")));
  try {
    fs.chmodSync(rootDir, 0o700);
    const runtimeDir = path.join(rootDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeDir, 0o700);
    const cacheRoot = path.join(rootDir, "plugins", "cache", "openai-bundled", "unified-computer-use", "1.0.0");
    const scriptsDir = path.join(cacheRoot, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(cacheRoot, 0o700);
    fs.chmodSync(scriptsDir, 0o700);
    for (const name of ["native-client.mjs", "native-service.mjs", "native-protocol.mjs"]) {
      fs.writeFileSync(path.join(scriptsDir, name), `export const file = "${name}";\n`, { mode: 0o600 });
    }

    const runSelect = async (platform, computerUseEnabled) => {
      const exportsObj = {};
      const sandbox = {
        exports: exportsObj,
        require,
        process: { ...process, platform, getuid: () => process.getuid(), env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } },
        pathMod: path,
        api: { run: (cfg) => cfg },
      };
      vm.runInNewContext(first.value, sandbox);
      const req = (id) => {
        if (id === 901) {
          return {
            resolvePlugin: ({ marketplaceName, pluginName }) => ({
              marketplace: { name: marketplaceName },
              plugin: { name: pluginName, localVersion: "1.0.0", installed: true },
            }),
          };
        }
        if (id === 900) {
          return {
            CUA_PLUGIN_NAME: "unified-computer-use",
            pluginCacheRoot: () => cacheRoot,
          };
        }
        throw new Error(`unexpected module id ${id}`);
      };
      const mod101 = { exports: {} };
      exportsObj.modules[101](mod101, mod101.exports, req);
      return mod101.exports.select({
        appServerConnection: {},
        desktopFeatureAvailability: { computerUse: true, browserUseTinysky: false, deferCuaTools: false, omitCuaConfirmationPolicyBySku: false },
        marketplaces: [],
        shouldUseWslPaths: false,
        codexHome: rootDir,
        marketplaceName: "openai-bundled",
        runtimePaths: { platform },
        computerUse: { computerUseEnabled, paths: { serviceAppPath: null } },
        browserBackends: ["chrome"],
        browserServicePluginVersion: "1.0.0",
      });
    };

    const linuxActive = await runSelect("linux", true);
    assert.deepEqual(Array.from(linuxActive.cuaReplSurfaces), ["browser", "computer"]);
    assert.equal(typeof linuxActive.codexLinuxCuaPluginRoot, "string");
    assert.notEqual(linuxActive.codexLinuxCuaPluginRoot, cacheRoot);
    assert.equal(fs.existsSync(path.join(linuxActive.codexLinuxCuaPluginRoot, "scripts", "native-service.mjs")), true);

    const linuxDisabled = await runSelect("linux", false);
    assert.deepEqual(Array.from(linuxDisabled.cuaReplSurfaces), ["browser"]);
    assert.equal(linuxDisabled.codexLinuxCuaPluginRoot, cacheRoot);

    const darwinDisabled = await runSelect("darwin", true);
    assert.deepEqual(Array.from(darwinDisabled.cuaReplSurfaces), ["browser"]);
    assert.equal(darwinDisabled.codexLinuxCuaPluginRoot, cacheRoot);

    fs.rmSync(cacheRoot, { recursive: true, force: true });
    assert.equal(fs.existsSync(path.join(linuxActive.codexLinuxCuaPluginRoot, "scripts", "native-service.mjs")), true);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("26.1215 split unified Computer Use resolves same-chunk cache-root export definition", () => {
  const source = renamedSplitArchitectureFixture({
    cacheRootFn: "resolveCacheFromDef",
    includeCallerModule: false,
    includeDefinitionModule: true,
  });
  const first = collectStrategies(() => applyUnifiedComputerUsePatch(source));
  assert.equal(first.strategies.some(entry => entry.group === "unified-runtime" && entry.strategy === "upstream"), true);
  assert.equal(first.value.includes(".resolveCacheFromDef({codexHome:"), true);
  const second = collectStrategies(() => applyUnifiedComputerUsePatch(first.value));
  assert.equal(second.strategies.some(entry => entry.group === "unified-runtime" && entry.strategy === "already-applied"), true);
  assert.equal(second.value, first.value);
});

test("26.1215 split unified Computer Use fails closed on missing/ambiguous cache-root helper, drifted push, or stale patch", () => {
  assert.throws(
    () => applyUnifiedComputerUsePatch(renamedSplitArchitectureFixture({ includeCallerModule: false, includeDefinitionModule: false })),
    /current unified plugin cache root helper/,
  );

  assert.throws(
    () => applyUnifiedComputerUsePatch(renamedSplitArchitectureFixture({ extraAmbiguousCacheFn: "otherCacheRoot" })),
    /current unified plugin cache root helper/,
  );

  assert.throws(
    () => applyUnifiedComputerUsePatch(renamedSplitArchitectureFixture({ pushGuardVar: "mode" })),
    /current split native computer surface push/,
  );

  const patched = applyUnifiedComputerUsePatch(renamedSplitArchitectureFixture());
  const staleBroken = patched.replace(
    /"linux"===process\.platform&&k\?codexLinuxPinNativeRuntime\(/,
    '"linux"===process.platform&&C.includes("computer")?codexLinuxPinNativeRuntime(',
  );
  assert.notEqual(staleBroken, patched);
  assert.throws(
    () => applyUnifiedComputerUsePatch(staleBroken),
    /partial current split unified Computer Use patch/,
  );
});
