#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createPatchReport,
} = require("../../scripts/lib/patch-report.js");
const {
  patchExtractedApp,
} = require("../../scripts/patches/runner.js");
const {
  findWebviewAssetsContaining,
} = require("../../scripts/patches/lib/assets.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const {
  applyApiKeyModelMarkerPatch,
  applyApiKeyServiceTierGatePatch,
  applyApiKeyServiceTierResolverPatch,
  applyFallbackFastTierPatch,
  descriptors,
} = require("./patch.js");

const DESCRIPTOR_IDS = [
  "api-key-service-tier-gate",
  "api-key-service-tier-model",
  "api-key-service-tier-resolver",
  "api-key-service-tier-fallback",
];

function applyPatchTwice(patchFn, source) {
  const once = patchFn(source);
  assert.notEqual(once, source);
  assert.equal(patchFn(once), once);
  return once;
}

// Fixtures below are the current official rspack/SWC shapes (signed 26.1209).
function currentGateFixture() {
  return 'function s(e){return"chatgpt"===e||"personalAccessToken"===e||"amazonBedrock"===e}' +
    'function gate(e){let l,t,f,c,g,m=(0,n.c)(19),p=r.y(i.D),h=e?.hostId??p,v=a.t(h),y=v?.authMethod;' +
    'm[0]!==y?(l=s(y),m[0]=y,m[1]=l):l=m[1];let E=l,M=v?.authMethod??null;' +
    'm[2]!==h||m[3]!==M?(t={authMethod:M,hostId:h},m[2]=h,m[3]=M,m[4]=t):t=m[4];' +
    'let{data:w,isPending:L,isLoadingError:b,error:T,refetch:_}=r._(u.b,t),S=!!v?.isLoading||E&&L;' +
    'm[5]!==w||m[6]!==S||m[7]!==E?(f=E&&!S&&null!=w?o.W(w):null,m[5]=w,m[6]=S,m[7]=E,m[8]=f):f=m[8];' +
    'let k=f;return m[9]!==T||m[10]!==S||m[11]!==b||m[12]!==E||m[13]!==_?' +
    '(c=E&&!S&&b&&d.k(0,T)?_:void 0,m[9]=T,m[10]=S,m[11]=b,m[12]=E,m[13]=_,m[14]=c):c=m[14],' +
    'm[15]!==S||m[16]!==k||m[17]!==c?(g={serviceTierAccess:k,isLoading:S,retry:c},' +
    'm[15]=S,m[16]=k,m[17]=c,m[18]=g):g=m[18],g}';
}

function currentModelFixture() {
  return 'function i({additionalAvailableModels:e,apiKeyDaybreakSupported:t=!1,authMethod:n,autoModesEnabled:i=!1,enabledReasoningEfforts:a,includeUltraReasoningEffort:s,models:o}){let l=[],u=null,d=o.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>"max"===e)),c=s&&o.some(e=>e.supportedReasoningEfforts.some(({reasoningEffort:e})=>"ultra"===e));return o.forEach(o=>{if(function({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,model:r}){let i=r.availableAccessPrograms?.cyber;return("apikey"!==n||!!t||null==i||!(i.length>0)||!!i.includes("standard"))&&(e?.has(r.model)===!0||"codex-auto-review"!==r.model&&!r.hidden)}({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,model:o})){let e=s?o.supportedReasoningEfforts:o.supportedReasoningEfforts.filter(({reasoningEffort:e})=>"ultra"!==e),t=("copilot"===n?[e.find(e=>"medium"===e.reasoningEffort)??{reasoningEffort:"medium",description:"medium effort"}]:e).filter(({reasoningEffort:e})=>(0,r.eE)(e)&&(i&&"auto"===o.model||a.has(e))),d={...o,supportedReasoningEfforts:t};l.push(d),o.isDefault&&(u=d)}}),{models:l,defaultModel:u??l[0]??null,hasModelSupportingMaxReasoningEffort:d,hasModelSupportingUltraReasoningEffort:c}}';
}

function currentResolverFixture() {
  return 'let r="priority",a="fast",o="default";function l(e,t){let n=t?.trim().toLowerCase();return e===r||e===a||"fast"===n?"fast":"ultrafast"===e||"ultrafast"===n?"ultrafast":null}function c(e,t){return null==t?null:t===a?u(e):e?.serviceTiers?.find(e=>e.id===t)??null}function u(e){return e?.serviceTiers?.find(e=>"fast"===l(e.id,e.name)||"priority"===e.name.trim().toLowerCase())??null}';
}

function currentOptionsFixture() {
  return 'let o={description:"Standard",iconKind:null,label:"Standard",speedMultiplier:null,tier:null,value:null};function l(e){return"fast"===(0,r.Pg)(e)}function u(e){return d(e?.model,e?.serviceTiers)}function d(e,t){return[o,...(t??[]).map(t=>p(e,t))]}function p(e,t){let n,i;if(null==t)return o;let a=(0,r.Pg)(t.id,t.name),l=null;switch(a){case"fast":l=1.5,n="Fast",i="fast";break;case"ultrafast":n="Ultrafast",i=t.description||"ultrafast";break;case null:n=t.name??"Standard",i=t.description??"standard"}return{description:i,iconKind:a,label:n,speedMultiplier:l,tier:t,value:t.id}}';
}

function exportedModelFixture() {
  return `n.d(t,{},{a:${currentModelFixture().replace(/^function i\(/, "function(")}});`;
}

function exportedOptionsFixture() {
  const builder = currentOptionsFixture().replace("function u(e){return d(e?.model,e?.serviceTiers)}", "");
  return `${builder}n.d(t,{},{HN:function(e){return d(e?.model,e?.serviceTiers)}});`;
}

// The gate and its predicate only mean anything inside their own factory.
function gateChunk(...neighbours) {
  return asChunk(currentGateFixture(), ...neighbours);
}

function gateHarness(source) {
  const [factory] = rspackModules(source);
  return Function(`
    let host, requirements, pending = false, calls = 0;
    const memo = [];
    const n = {c: () => memo}, i = {D: {}}, u = {b: {}}, d = {k: () => false};
    const r = {y: () => "local", _: () => ({data: requirements, isPending: pending})};
    const a = {t: () => host};
    const o = {W: data => {calls++; return data.access}};
    ${factory.body.slice(1, -1)}
    return {gate, setHost: value => host = value, setRequirements: value => requirements = value,
      setPending: value => pending = value, calls: () => calls};
  `)();
}

function captureWarnings(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    callback();
  } finally {
    console.warn = originalWarn;
  }
  return warnings;
}

function withFeatureConfig(enabled, callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "api-key-service-tier-"));
  const configPath = path.join(tempDir, "features.json");
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;

  try {
    fs.writeFileSync(configPath, `${JSON.stringify({ enabled })}\n`);
    process.env.CODEX_LINUX_FEATURES_CONFIG = configPath;
    return callback(path.resolve(__dirname, ".."));
  } finally {
    if (originalConfig == null) {
      delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    } else {
      process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function asChunk(...factories) {
  return `export const __rspack_esm_id=1;export const __rspack_esm_ids=[1];export const __webpack_modules__={${
    factories.map((body, index) => `m${index}(e,t,n){${body}}`).join(",")
  }};`;
}

function withExtractedApp(chunks, callback) {
  const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "api-key-service-tier-app-"));
  try {
    const asyncDir = path.join(tempApp, "webview", "assets", "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    for (const [name, source] of Object.entries(chunks)) {
      fs.writeFileSync(path.join(asyncDir, name), source);
    }
    return callback(tempApp, asyncDir);
  } finally {
    fs.rmSync(tempApp, { recursive: true, force: true });
  }
}

function reportEntries(report) {
  return Object.fromEntries(DESCRIPTOR_IDS.map((id) => [
    id,
    report.patches.find((entry) => entry.name === `feature:api-key-service-tier:${id}`),
  ]));
}

test("api-key-service-tier stays disabled until listed in features.json", () => {
  withFeatureConfig([], (featuresRoot) => {
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot }), []);
  });

  withFeatureConfig(["api-key-service-tier"], (featuresRoot) => {
    const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot });
    assert.deepEqual(
      loaded.map((descriptor) => [descriptor.id, descriptor.phase, descriptor.ciPolicy]),
      DESCRIPTOR_IDS.map((id) => [`feature:api-key-service-tier:${id}`, "webview-asset", "optional"]),
    );
  });
});

test("descriptors find their owners by content needles, not chunk names", () => {
  assert.deepEqual(descriptors.map((descriptor) => descriptor.id), DESCRIPTOR_IDS);
  const fixtures = {
    "api-key-service-tier-gate": currentGateFixture(),
    "api-key-service-tier-model": currentModelFixture(),
    "api-key-service-tier-resolver": currentResolverFixture() + "supportsIndependentSpeedModes",
    "api-key-service-tier-fallback": currentOptionsFixture(),
  };
  for (const descriptor of descriptors) {
    assert.equal(descriptor.pattern, undefined);
    assert.equal(descriptor.assetPattern, undefined);
    // The fallback owner lives in an asset that shares its needles with other
    // speed-control chunks, so it is the only descriptor that selects its
    // unique asset with assetMatch.
    if (descriptor.id === "api-key-service-tier-fallback") {
      assert.equal(typeof descriptor.assetMatch, "function", descriptor.id);
    } else {
      assert.equal(descriptor.assetMatch, undefined, descriptor.id);
    }
    assert.ok(descriptor.assetNeedles.length >= 2);
    for (const needle of descriptor.assetNeedles) {
      assert.equal(fixtures[descriptor.id].includes(needle), true, `${descriptor.id}: ${needle}`);
    }
  }
});

test("every patch warns and stays byte-identical when its contract disappears", () => {
  for (const [patchFn, message] of [
    [applyApiKeyServiceTierGatePatch, "Could not find service tier auth gate - skipping API key service tier gate patch"],
    [applyApiKeyModelMarkerPatch, "Could not find model list mapping - skipping API key model service tier marker patch"],
    [applyApiKeyServiceTierResolverPatch, "Could not find service tier resolver - skipping API key service tier resolver patch"],
    [applyFallbackFastTierPatch, "Could not find service tier option helpers - skipping API key fallback fast tier patch"],
  ]) {
    const source = "function drifted(){}";
    assert.deepEqual(captureWarnings(() => assert.equal(patchFn(source), source)), [`WARN: ${message}`]);
  }
});

test("current service-tier access allows API-key Fast without enabling Ultrafast", () => {
  const patched = applyPatchTwice(applyApiKeyServiceTierGatePatch, gateChunk());
  assert.match(patched, /o\.W\(w\):"apikey"===M&&!S\?\{fast:!0,ultrafast:!1\}:null,/);
  assert.match(patched, /m\[7\]!==M\?/);
  assert.match(patched, /,m\[7\]=M,/);
  const driver = gateHarness(patched);
  driver.setHost({ authMethod: "apikey", isLoading: false });
  assert.deepEqual(driver.gate().serviceTierAccess, { fast: true, ultrafast: false });
  assert.equal(driver.calls(), 0);
  driver.setHost({ authMethod: "apikey", isLoading: true });
  assert.deepEqual(driver.gate(), { serviceTierAccess: null, isLoading: true, retry: undefined });
});

test("current gate preserves account requirements and pending state", () => {
  const driver = gateHarness(applyApiKeyServiceTierGatePatch(gateChunk()));
  for (const authMethod of ["chatgpt", "personalAccessToken", "amazonBedrock"]) {
    driver.setHost({ authMethod, isLoading: false });
    const access = { fast: false, ultrafast: true };
    driver.setRequirements({ access });
    assert.equal(driver.gate().serviceTierAccess, access);
    driver.setPending(true);
    assert.deepEqual(driver.gate(), { serviceTierAccess: null, isLoading: true, retry: undefined });
    driver.setPending(false);
    driver.setRequirements(null);
    assert.deepEqual(driver.gate(), { serviceTierAccess: null, isLoading: false, retry: undefined });
  }
  assert.equal(driver.calls(), 3);
});

test("memoized current gate recomputes access when API-key authentication changes", () => {
  const driver = gateHarness(applyApiKeyServiceTierGatePatch(gateChunk()));
  const host = { authMethod: "apikey", isLoading: false };
  driver.setHost(host);
  assert.equal(driver.gate().serviceTierAccess.fast, true);
  for (const authMethod of ["copilot", null, "apikey"]) {
    host.authMethod = authMethod;
    assert.deepEqual(driver.gate().serviceTierAccess,
      authMethod === "apikey" ? { fast: true, ultrafast: false } : null);
  }
});

test("service-tier gate rejects ambiguous, partial and drifted access contracts", () => {
  const source = gateChunk();
  const patched = applyApiKeyServiceTierGatePatch(source);
  assert.notEqual(patched, source);
  const partial = patched.replace(",m[7]=M,", ",m[7]=E,");
  const drifted = source.replace("o.W(w)", "o.W(w,other)");
  // API keys joining upstream's account predicate would change the contract.
  const widened = source.replace('"amazonBedrock"===e}', '"amazonBedrock"===e||"apikey"===e}');
  const gate = currentGateFixture().slice(currentGateFixture().indexOf("function gate("));
  const twoGates = code => code.replace("function gate(", () => `${gate}function gate(`);
  for (const candidate of [twoGates(source), twoGates(patched), partial, drifted, widened]) {
    assert.notEqual(candidate, source);
    const warnings = captureWarnings(() => {
      assert.equal(applyApiKeyServiceTierGatePatch(candidate), candidate);
    });
    assert.equal(warnings.length, 1);
  }
});

test("service-tier gate accepts only the account predicate its own call reaches", () => {
  const predicate = currentGateFixture().slice(0, currentGateFixture().indexOf("function gate("));
  const source = gateChunk(predicate);
  const widen = code => code.replace('"amazonBedrock"===e}', '"amazonBedrock"===e||"apikey"===e}');
  const edit = (from, to) => source.replace(from, () => to);
  // A same-named predicate in a neighbouring factory is irrelevant.
  assert.notEqual(applyApiKeyServiceTierGatePatch(source), source);
  for (const [name, candidate] of Object.entries({
    "changed here, expected next door": widen(source),
    "missing here, expected next door": edit(predicate, ""),
    "declared twice": edit(predicate, predicate + widen(predicate)),
    "reassigned": edit(predicate, `${predicate}s=e=>!0;`),
    "shadowed by a parameter": edit("function gate(e){", "function gate(e,s){"),
    "shadowed by a local": edit("function gate(e){let l,", "function gate(e){let s=e.check,l,"),
    "expected only in a nested function": edit(predicate, `let s=q.s;function nested(){${predicate}}`),
  })) {
    assert.notEqual(candidate, source, name);
    const warnings = captureWarnings(() => {
      assert.equal(applyApiKeyServiceTierGatePatch(candidate) === candidate, true, name);
    });
    assert.equal(warnings.length, 1, name);
  }
});

test("model list entries are marked only when loaded for API-key hosts", () => {
  const patched = applyPatchTwice(applyApiKeyModelMarkerPatch, currentModelFixture());
  assert.match(
    patched,
    /d=\{\.\.\.o,supportedReasoningEfforts:t,codexLinuxApiKeyServiceTierModel:"apikey"===n\}/,
  );
  const catalog = Function("r", `${patched};return i;`)({ eE: () => true });
  const run = (authMethod, apiKeyDaybreakSupported = false) => catalog({
    authMethod,
    apiKeyDaybreakSupported,
    enabledReasoningEfforts: new Set(["medium"]),
    includeUltraReasoningEffort: false,
    models: [
      { model: "gpt-5", hidden: false, isDefault: true, supportedReasoningEfforts: [] },
      { model: "hidden", hidden: true, supportedReasoningEfforts: [] },
      { model: "codex-auto-review", supportedReasoningEfforts: [] },
      { model: "restricted", availableAccessPrograms: { cyber: ["enterprise"] }, supportedReasoningEfforts: [] },
      { model: "ordinary", availableAccessPrograms: { cyber: ["standard"] }, supportedReasoningEfforts: [] },
    ],
  });
  assert.equal(run("apikey").models[0].codexLinuxApiKeyServiceTierModel, true);
  assert.equal(run("chatgpt").models[0].codexLinuxApiKeyServiceTierModel, false);
  assert.deepEqual(run("apikey").models.map(({ model }) => model), ["gpt-5", "ordinary"]);
  assert.deepEqual(run("apikey", true).models.map(({ model }) => model), ["gpt-5", "restricted", "ordinary"]);
});

test("model list marker rejects the superseded pre-Daybreak signature byte-identically", () => {
  const source = currentModelFixture().replace("apiKeyDaybreakSupported:t=!1,", "");
  assert.deepEqual(captureWarnings(() => {
    assert.equal(applyApiKeyModelMarkerPatch(source), source);
  }), ["WARN: Could not find model list mapping - skipping API key model service tier marker patch"]);
});

test("model list marker refuses the superseded 26.1201 and 26.1204 signatures byte-identically", () => {
  const current = "authMethod:n,autoModesEnabled:i=!1,enabledReasoningEfforts:a,includeUltraReasoningEffort:s,models:o}";
  const superseded = {
    "26.1204": "authMethod:n,enabledReasoningEfforts:a,includeUltraReasoningEffort:s,models:o}",
    "26.1201": "authMethod:n,availableModels:v,defaultModel:w,enabledReasoningEfforts:a,hasConfiguredModelCatalog:x," +
      "includeUltraReasoningEffort:s,isCustomModelProvider:y=!1,models:o,useHiddenModels:z}",
    "26.1209 with a 26.1201 field": "authMethod:n,autoModesEnabled:i=!1,availableModels:v,defaultModel:w," +
      "enabledReasoningEfforts:a,includeUltraReasoningEffort:s,models:o}",
  };
  assert.ok(currentModelFixture().includes(current));
  for (const [label, header] of Object.entries(superseded)) {
    const source = currentModelFixture().replace(current, header);
    assert.notEqual(source, currentModelFixture(), label);
    assert.deepEqual(captureWarnings(() => {
      assert.equal(applyApiKeyModelMarkerPatch(source), source, label);
    }), ["WARN: Could not find model list mapping - skipping API key model service tier marker patch"], label);
  }
});

test("anonymous model export marks API-key models and rejects ambiguous or partial markers", () => {
  const source = exportedModelFixture();
  const patched = applyPatchTwice(applyApiKeyModelMarkerPatch, source);
  const catalog = Function("r", `let t={},n={d:(target,unused,values)=>Object.assign(target,values)};${patched};return t.a;`)({ eE: () => true });
  const run = (authMethod) => catalog({
    authMethod, autoModesEnabled: false,
    enabledReasoningEfforts: new Set(), includeUltraReasoningEffort: false,
    models: [{ model: "gpt-5", hidden: false, isDefault: true, supportedReasoningEfforts: [] }],
  });
  assert.equal(run("apikey").models[0].codexLinuxApiKeyServiceTierModel, true);
  assert.equal(run("chatgpt").models[0].codexLinuxApiKeyServiceTierModel, false);

  const partial = patched.replace('codexLinuxApiKeyServiceTierModel:"apikey"===n', 'codexLinuxApiKeyServiceTierModel:!0');
  for (const candidate of [source + source, source + patched, partial]) {
    assert.equal(captureWarnings(() => assert.equal(applyApiKeyModelMarkerPatch(candidate), candidate)).length, 1);
  }
});

test("drifted gate and model descriptors warn without throwing", () => {
  for (const id of ["api-key-service-tier-gate", "api-key-service-tier-model"]) {
    const descriptor = descriptors.find((entry) => entry.id === id);
    const source = "function drifted(){}";
    const warnings = captureWarnings(() => assert.equal(descriptor.apply(source), source));
    assert.equal(warnings.length, 1, id);
    assert.match(warnings[0], /Could not find/, id);
  }
});

test("speed options and resolver round-trip synthetic fast for an API-key model without tiers", () => {
  const patchedOptions = applyPatchTwice(applyFallbackFastTierPatch, currentOptionsFixture());
  const patchedResolver = applyPatchTwice(applyApiKeyServiceTierResolverPatch, currentResolverFixture());
  assert.match(patchedOptions, /function u\(e\)\{return d\(e\?\.model,e\?\.serviceTiers\?\.length\?e\.serviceTiers:\[codexLinuxApiKeyFastTier\(e\)\]\.filter\(Boolean\)\)\}/);
  assert.match(patchedResolver, /function codexLinuxApiKeyFastTier\(e\)\{[^}]*\}\}function c\(e,t\)\{return null==t\?null:t===a\?u\(e\)\?\?codexLinuxApiKeyFastTier\(e\):/);

  const pg = (id, name) => (id === "fast" || id === "priority" || name?.trim().toLowerCase() === "fast" ? "fast" : null);
  const optionsFor = Function("r", `${patchedOptions};return u`)({ Pg: pg });
  const resolveTier = Function(`${patchedResolver};return c`)();
  const apiKeyModel = { model: "gpt-5", codexLinuxApiKeyServiceTierModel: true };
  const syntheticOption = optionsFor(apiKeyModel).find(({ value }) => value === "fast");

  assert.equal(syntheticOption?.tier?.id, "fast");
  assert.equal(syntheticOption?.speedMultiplier, 1.5);
  assert.equal(resolveTier(apiKeyModel, syntheticOption.value)?.id, "fast");
  assert.equal(resolveTier(apiKeyModel, syntheticOption.value)?.name, "Fast");

  const upstreamFast = { id: "priority", name: "Priority", description: "Upstream fast" };
  const chatGptModel = { model: "gpt-5", codexLinuxApiKeyServiceTierModel: false, serviceTiers: [upstreamFast] };
  assert.equal(resolveTier(chatGptModel, "fast"), upstreamFast);
  assert.deepEqual(optionsFor(chatGptModel).map(({ value }) => value), [null, "priority"]);
  assert.equal(resolveTier({ model: "gpt-5" }, "fast"), null);
  assert.deepEqual(optionsFor({ model: "gpt-5" }).map(({ value }) => value), [null]);
});

test("resolver and option patches reject ambiguous, partial and near-miss owners", () => {
  const resolver = currentResolverFixture();
  const patchedResolver = applyApiKeyServiceTierResolverPatch(resolver);
  const partialResolver = patchedResolver.replace(/function codexLinuxApiKeyFastTier\(e\)\{[^}]*\}\}/, "");
  const foreignConstant = resolver.replace('a="fast"', 'a="priority"');
  for (const source of [resolver + resolver, patchedResolver + resolver, partialResolver, foreignConstant]) {
    assert.equal(captureWarnings(() => {
      assert.equal(applyApiKeyServiceTierResolverPatch(source), source);
    }).length, 1);
  }

  const options = currentOptionsFixture();
  const patchedOptions = applyFallbackFastTierPatch(options);
  const partialOptions = patchedOptions.replace(/function codexLinuxApiKeyFastTier\(e\)\{[^}]*\}\}/, "");
  const nearMiss = options.replace("tier:t,value:t.id", "value:t.id");
  for (const source of [options + options, partialOptions, nearMiss]) {
    assert.equal(captureWarnings(() => {
      assert.equal(applyFallbackFastTierPatch(source), source);
    }).length, 1);
  }
});

test("anonymous speed option export keeps its fallback in scope and uses only API-key metadata", () => {
  const source = exportedOptionsFixture();
  const patched = applyPatchTwice(applyFallbackFastTierPatch, source);
  assert.match(patched, /HN:function\(e\)\{function codexLinuxApiKeyFastTier\(e\)/);
  const pg = (id, name) => id === "fast" || name?.trim().toLowerCase() === "fast" ? "fast" : null;
  const optionsFor = Function("r", `let t={},n={d:(target,unused,values)=>Object.assign(target,values)};${patched};return t.HN;`)({ Pg: pg });
  const apiKey = { model: "gpt-5", codexLinuxApiKeyServiceTierModel: true };
  assert.deepEqual(optionsFor(apiKey).map(({ value }) => value), [null, "fast"]);
  assert.deepEqual(optionsFor({ model: "gpt-5" }).map(({ value }) => value), [null]);
  assert.deepEqual(optionsFor({ ...apiKey, serviceTiers: [{ id: "priority", name: "Priority" }] }).map(({ value }) => value), [null, "priority"]);

  const partial = patched.replace(/function codexLinuxApiKeyFastTier\(e\)\{[^}]*\}\}/, "");
  const builder = currentOptionsFixture().replace("function u(e){return d(e?.model,e?.serviceTiers)}", "");
  const foreignModule = asChunk(builder, 'n.d(t,{},{HN:function(e){return d(e?.model,e?.serviceTiers)}});');
  for (const candidate of [source + source, partial, foreignModule]) {
    assert.equal(captureWarnings(() => assert.equal(applyFallbackFastTierPatch(candidate), candidate)).length, 1);
  }
});

test("rspack chunks patch every gate copy and report a drifted owner separately", () => {
  withFeatureConfig(["api-key-service-tier"], () => {
    const chunks = {
      "11.aaaa.js": asChunk(currentGateFixture()),
      "12.bbbb.js": asChunk(currentGateFixture()),
      "13.cccc.js": asChunk(currentModelFixture(), currentOptionsFixture() + 'let q="Description for the Ultrafast service tier";'),
      "14.dddd.js": asChunk(currentResolverFixture().replace("t===a?u(e)", "t===a?drift(e)") + "let z=\"supportsIndependentSpeedModes\";"),
    };
    withExtractedApp(chunks, (tempApp, asyncDir) => {
      const report = createPatchReport();
      const warnings = captureWarnings(() => patchExtractedApp(tempApp, { report }));
      const entries = reportEntries(report);
      assert.equal(entries["api-key-service-tier-gate"]?.status, "applied");
      assert.equal(entries["api-key-service-tier-model"]?.status, "applied");
      assert.equal(entries["api-key-service-tier-fallback"]?.status, "applied");
      assert.equal(entries["api-key-service-tier-resolver"]?.status, "skipped-optional");
      assert.ok(warnings.some((warning) => warning.includes("Could not find service tier resolver")));
      for (const name of ["11.aaaa.js", "12.bbbb.js"]) {
        assert.match(fs.readFileSync(path.join(asyncDir, name), "utf8"), /"apikey"===M&&!S\?/);
      }
      assert.equal(fs.readFileSync(path.join(asyncDir, "14.dddd.js"), "utf8"), chunks["14.dddd.js"]);
    });
  });
});

test("a missing owner gets its own skipped report entry", () => {
  withFeatureConfig(["api-key-service-tier"], () => {
    withExtractedApp({}, (tempApp) => {
      const report = createPatchReport();
      const warnings = captureWarnings(() => patchExtractedApp(tempApp, { report }));
      const entries = reportEntries(report);
      for (const [id, description] of [
        ["api-key-service-tier-gate", "current API key service tier gate bundle"],
        ["api-key-service-tier-model", "current API key service tier model bundle"],
        ["api-key-service-tier-resolver", "current API key service tier resolver bundle"],
        ["api-key-service-tier-fallback", "current API key service tier fallback bundle"],
      ]) {
        assert.ok(warnings.some((warning) => warning.includes(description)), description);
        assert.equal(entries[id]?.status, "skipped-optional");
      }
    });
  });
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
test("official signed webview owners patch once, idempotently, and still parse", { skip: !signedApp }, () => {
  const assetsDir = path.join(signedApp, "webview", "assets");
  const counts = {};
  for (const descriptor of descriptors) {
    const assets = findWebviewAssetsContaining(signedApp, descriptor.assetNeedles);
    assert.ok(assets.length > 0, descriptor.id);
    let matched = 0;
    for (const asset of assets) {
      const source = fs.readFileSync(path.join(assetsDir, asset), "utf8");
      const input = descriptor.id === "api-key-service-tier-fallback"
        ? applyApiKeyServiceTierResolverPatch(source)
        : source;
      let patched;
      const warnings = captureWarnings(() => { patched = descriptor.apply(input); });
      if (warnings.length > 0 || patched === input) continue;
      matched += 1;
      assert.equal(descriptor.apply(patched), patched, `${descriptor.id} ${asset}`);
      const check = spawnSync(process.execPath, ["--input-type=module", "--check"], {
        input: patched,
        maxBuffer: 64 * 1024 * 1024,
      });
      assert.equal(check.status, 0, `${descriptor.id} ${asset}: ${check.stderr}`);
    }
    counts[descriptor.id] = matched;
  }
  assert.equal(counts["api-key-service-tier-model"], 1);
  assert.equal(counts["api-key-service-tier-resolver"], 1);
  assert.equal(counts["api-key-service-tier-fallback"], 1);
  assert.ok(counts["api-key-service-tier-gate"] >= 1);
});
