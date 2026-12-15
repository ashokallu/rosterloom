"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { applyExtractedAppPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { applyUsageLimitSendAttemptAppPatch } = require("./patch.js");

const MARKER = "codexLinuxUsageLimitSendAttempt";
const GATE = '"local"===e&&t(c)&&"usage-limit"';

// The shared selector module: a usage-limit atom and a per-host reason string.
const owner = "owner(e,t,n){" +
  "let c=r.u(a.u,({get:e})=>{let n=e(d.status);return!(null==n||n.rate_limit?.allowed!==!1)})," +
  `p=r.i(a.u,(e,{get:t})=>[t(l.F,e)&&"reserve-limit",${GATE}].filter(Boolean).join(","));` +
  "n.d(t,{},{U:c,o:p})}";
// The composer joins that string with its other reasons through a memoised list.
const composer = 'composer(e,t,n){var x=n("owner");' +
  "function f(h){let tG,tV=[],np=r.L(i.W(x.o,h));" +
  "tV[0]!==other||tV[1]!==np?(tG=[other,!1,np].filter(Boolean),tV[0]=other,tV[1]=np,tV[2]=tG):tG=tV[2];" +
  'let ob=tG.join(",");return{submitDisabledReasons:ob}}' +
  "n.d(t,{},{f:f})}";
const chunk = (...modules) =>
  `(self.chunks=self.chunks||[]).push([[1],{}]);var __webpack_modules__={${modules.join(",")}};`;

function fixture(t, assets) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "usage-limit-send-attempt-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "webview", "assets", "async");
  fs.mkdirSync(root, { recursive: true });
  for (const [name, source] of Object.entries(assets)) fs.writeFileSync(path.join(root, name), source);
  return { directory, read: name => fs.readFileSync(path.join(root, name), "utf8") };
}

// Evaluate the chunk and return the composer's submitDisabledReasons string.
function disabledReasons(source, { host, reserve, allowed, other }) {
  const modules = vm.runInNewContext(`${source};__webpack_modules__`, {
    self: {},
    a: {}, d: { status: "status" }, l: { F: "reserve" },
    r: { u: (_scope, read) => ({ read }), i: (_scope, read) => ({ family: read }), L: value => value },
    i: { W: (selector, key) => selector.family(key, { get }) },
    other,
  });
  function get(token) {
    if (token === "status") return { rate_limit: { allowed } };
    if (token === "reserve") return reserve;
    return token.read({ get });
  }
  const cache = {};
  const load = id => {
    if (cache[id]) return cache[id];
    const exports = cache[id] = {};
    const require = next => load(next);
    require.d = (target, _legacy, values) => Object.assign(target, values);
    modules[id]({}, exports, require);
    return exports;
  };
  return load("composer").f(host).submitDisabledReasons;
}

test("feature is disabled by default and registered when enabled", (t) => {
  const previous = process.env.CODEX_LINUX_FEATURES_CONFIG;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "usage-limit-send-attempt-"));
  const config = path.join(directory, "features.json");
  t.after(() => {
    if (previous == null) delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    else process.env.CODEX_LINUX_FEATURES_CONFIG = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  process.env.CODEX_LINUX_FEATURES_CONFIG = config;
  fs.writeFileSync(config, '{"enabled":[]}\n');
  assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot: path.resolve(__dirname, "..") }), []);
  fs.writeFileSync(config, '{"enabled":["usage-limit-send-attempt"]}\n');
  const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot: path.resolve(__dirname, "..") });
  assert.deepEqual(loaded.map(({ id }) => id), ["feature:usage-limit-send-attempt:usage-limit-send-attempt-ui"]);
  assert.equal(normalizePatchDescriptors(loaded)[0].phase, "extracted-app:post-webview");
});

test("only the local usage limit stops disabling Send", (t) => {
  const app = fixture(t, { "1.js": chunk(owner, composer) });
  const original = app.read("1.js");
  assert.equal(applyUsageLimitSendAttemptAppPatch(app.directory).changed, 1);
  const patched = app.read("1.js");
  const blocked = { host: "local", reserve: false, allowed: false, other: false };
  assert.equal(disabledReasons(original, blocked), "usage-limit");
  assert.equal(disabledReasons(patched, blocked), "");
  for (const state of [
    { ...blocked, reserve: true },
    { ...blocked, other: "policy" },
    { ...blocked, host: "remote", reserve: true },
  ]) {
    assert.equal(disabledReasons(patched, state),
      disabledReasons(original, state).split(",").filter(reason => reason !== "usage-limit").join(","));
  }
  const again = applyUsageLimitSendAttemptAppPatch(app.directory);
  assert.deepEqual([again.matched, again.changed], [1, 0]);
  assert.equal(app.read("1.js"), patched);
});

test("drifted or unproven selector contracts stay byte-identical and fail enforcement", (t) => {
  const enabled = normalizePatchDescriptors(require("./patch.js").descriptors.map(descriptor => ({
    ...descriptor, sourceKind: "feature", featureId: "usage-limit-send-attempt",
  })));
  const disconnect = (from, to) => {
    assert.ok(composer.includes(from), from);
    return { "1.js": chunk(owner, composer.replace(from, () => to)) };
  };
  const twoOwners = chunk(owner.replace("owner(", "second("), owner.replace("owner(", "third("));
  for (const [name, assets] of Object.entries({
    "selector left out of the list": disconnect("[other,!1,np]", "[other,!1]"),
    "selector listed under a shadowing name": { "1.js": chunk(owner, composer
      .replace("tV[0]!==other||", "{let np=!1;tV[0]!==other||").replace("{submitDisabledReasons:ob}}", "{submitDisabledReasons:ob}}}")) },
    "submitted from another list": disconnect("submitDisabledReasons:ob", "submitDisabledReasons:oc"),
    "submitted under a shadowing name": disconnect("return{submitDisabledReasons:ob}", 'return(ob=>({submitDisabledReasons:ob}))("")'),
    "joined string replaced": disconnect('let ob=tG.join(",");', 'let ob=tG.join(",");ob="";'),
    "list replaced before joining": disconnect("tV[2]=tG):tG=tV[2];", "tV[2]=tG):tG=tV[2];tG=[];"),
    "list cached from another slot": disconnect(":tG=tV[2]", ":tG=tV[3]"),
    "selector value replaced": disconnect("np=r.L(i.W(x.o,h));", "np=r.L(i.W(x.o,h));np=!1;"),
    "shadowed selector import": disconnect("function f(h){", "function f(h,x){"),
    "one of two composers disconnected": {
      "1.js": chunk(owner, composer), "2.js": chunk(composer.replace("[other,!1,np]", "[other,!1]")),
    },
    "two owners in one asset": { "1.js": chunk(owner, composer), "2.js": twoOwners },
    "two owners beside the composer": { "1.js": chunk(owner, owner.replace("owner(", "second("), composer) },
    "renamed reason": { "1.js": chunk(owner.replace('"usage-limit"', '"quota-limit"'), composer) },
    "unconsumed selector": { "1.js": chunk(owner, composer.replace("x.o,h", "x.U,h")) },
    "unrelated import": { "1.js": chunk(owner, composer.replace('n("owner")', 'n("elsewhere")')) },
    "no composer": { "1.js": chunk(owner) },
    "duplicate selector": { "1.js": chunk(owner, composer), "2.js": chunk(owner) },
    "no rate limit proof": { "1.js": chunk(owner.replace("rate_limit?.allowed!==!1", "rate_limit"), composer) },
  })) {
    const app = fixture(t, assets);
    const report = createPatchReport();
    report.enabledFeatures = ["usage-limit-send-attempt"];
    applyExtractedAppPatchDescriptors(app.directory, enabled, {}, report, "extracted-app:post-webview");
    assert.equal(enabledFeatureFailuresFromReport(report).length, 1, name);
    for (const [asset, source] of Object.entries(assets)) assert.equal(app.read(asset), source, name);
  }
});

test("current signed composer assets match uniquely and remain valid JavaScript", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, (t) => {
  const signed = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, "webview", "assets", "async");
  const assets = {};
  for (const name of fs.readdirSync(signed).filter(file => file.endsWith(".js"))) {
    const source = fs.readFileSync(path.join(signed, name), "utf8");
    if (source.includes('&&"reserve-limit"') || source.includes("submitDisabledReasons:")) assets[name] = source;
  }
  const app = fixture(t, assets);
  const result = applyUsageLimitSendAttemptAppPatch(app.directory);
  assert.equal(result.changed, 1, result.reason);
  const changed = Object.keys(assets).filter(name => app.read(name) !== assets[name]);
  assert.equal(changed.length, 1);
  assert.equal(app.read(changed[0]).split(MARKER).length, 2);
  assert.equal(javascriptSourceParses(app.read(changed[0])), true);
});
