#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  applyWebviewAssetPatchDescriptors,
  normalizePatchDescriptors,
} = require("../../scripts/patches/engine.js");
const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const {
  applyApiKeyModelVisibilityPatch,
  descriptors,
} = require("./patch.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");

function applyPatchTwice(patchFn, source) {
  const once = patchFn(source);
  assert.notEqual(once, source);
  assert.equal(patchFn(once), once);
  return once;
}

function namedModelVisibilityHelperFixture() {
  return fs.readFileSync(path.join(__dirname, "fixtures/current-model-visibility.js"), "utf8");
}

function modelVisibilityHelperFixture() {
  // Current upstream rspack/SWC shape: an anonymous predicate inlined into the
  // catalog filter.
  return 'function({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,availableModels:r,hasConfiguredModelCatalog:i,isCustomModelProvider:a,model:s,useHiddenModels:o}){let l=s.availableAccessPrograms?.cyber;return("apikey"!==n||!!t||null==l||!(l.length>0)||!!l.includes("standard"))&&(e?.has(s.model)===!0||"codex-auto-review"!==s.model&&(i&&!s.hidden||(o&&!a&&"amazonBedrock"!==n?r.has(s.model)||"apikey"===n&&t&&!s.hidden&&l?.some(e=>"standard"!==e)===!0:!s.hidden)))}';
}

// Official 26.1204 removed the desktop allowlist: the helper no longer takes
// `availableModels`, `hasConfiguredModelCatalog`, `isCustomModelProvider` or
// `useHiddenModels`, and API-key hosts see every non-hidden CLI model.
function nativeModelVisibilityHelperFixture() {
  return 'function({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,model:r}){let i=r.availableAccessPrograms?.cyber;return("apikey"!==n||!!t||null==i||!(i.length>0)||!!i.includes("standard"))&&(e?.has(r.model)===!0||"codex-auto-review"!==r.model&&!r.hidden)}';
}

function nativeModelCatalogFixture(helper = nativeModelVisibilityHelperFixture()) {
  return "function iti({additionalAvailableModels:e,apiKeyDaybreakSupported:t=!1,authMethod:n,defaultModel:s,enabledReasoningEfforts:o,includeUltraReasoningEffort:u,models:c}){let h=[],f=null;return c.forEach(i=>{if(" + helper + "({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,model:i})){h.push(i),i.isDefault&&(f=i)}}),null==f&&(f=h.find(e=>e.model===s)??null),{models:h,defaultModel:f}}";
}

function modelCatalogFixture(helper = modelVisibilityHelperFixture()) {
  return "function iti({additionalAvailableModels:e,apiKeyDaybreakSupported:t=!1,authMethod:n,availableModels:a,defaultModel:s,enabledReasoningEfforts:o,hasConfiguredModelCatalog:l,includeUltraReasoningEffort:u,isCustomModelProvider:d=!1,models:c,useHiddenModels:p}){let h=[],f=null;return c.forEach(i=>{if(" + helper + "({additionalAvailableModels:e,apiKeyDaybreakSupported:t,authMethod:n,availableModels:a,hasConfiguredModelCatalog:l,isCustomModelProvider:d,model:i,useHiddenModels:p})){h.push(i),i.isDefault&&(f=i)}}),null==f&&(f=h.find(e=>e.model===s)??null),{models:h,defaultModel:f}}";
}

function evaluateCatalog(
  source,
  authMethod,
  useHiddenModels = true,
  isCustomModelProvider = false,
) {
  const catalog = Function(`${source};return iti;`)();
  return catalog({
    authMethod,
    availableModels: new Set(["gpt-5.5"]),
    defaultModel: "gpt-5.5",
    enabledReasoningEfforts: new Set(),
    includeUltraReasoningEffort: true,
    isCustomModelProvider,
    models: [
      { model: "gpt-5.6-sol", hidden: false, isDefault: true },
      { model: "gpt-5.6-terra", hidden: false, isDefault: false },
      { model: "gpt-5.6-luna", hidden: false, isDefault: false },
      { model: "gpt-5.5", hidden: false, isDefault: false },
      { model: "codex-auto-review", hidden: true, isDefault: false },
    ],
    useHiddenModels,
  });
}

function modelNames(catalog) {
  return catalog.models.map((model) => model.model);
}

function withTempDir(callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "api-key-model-visibility-"));
  try {
    return callback(tempDir);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function withFeatureConfig(enabled, callback) {
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;
  return withTempDir((tempDir) => {
    const configPath = path.join(tempDir, "features.json");
    fs.writeFileSync(configPath, `${JSON.stringify({ enabled })}\n`);
    process.env.CODEX_LINUX_FEATURES_CONFIG = configPath;
    try {
      return callback(path.resolve(__dirname, ".."));
    } finally {
      if (originalConfig == null) {
        delete process.env.CODEX_LINUX_FEATURES_CONFIG;
      } else {
        process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
      }
    }
  });
}

test("api-key-model-visibility stays disabled until listed in features.json", () => {
  withFeatureConfig([], (featuresRoot) => {
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot }), []);
  });

  withFeatureConfig(["api-key-model-visibility"], (featuresRoot) => {
    const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot });
    assert.deepEqual(
      loaded.map((descriptor) => [descriptor.id, descriptor.phase, descriptor.ciPolicy]),
      [["feature:api-key-model-visibility:api-key-model-visibility-ui", "webview-asset", "optional"]],
    );
  });
});

test("descriptor is optional and finds the model allowlist chunk by content", () => {
  assert.deepEqual(
    descriptors.map((descriptor) => [descriptor.id, descriptor.phase, descriptor.ciPolicy]),
    [["api-key-model-visibility-ui", "webview-asset", "optional"]],
  );
  assert.equal(descriptors[0].pattern, undefined);
  assert.equal(descriptors[0].assetPattern, undefined);
  assert.deepEqual(descriptors[0].assetNeedles, [
    "additionalAvailableModels:",
    "codex-auto-review",
    "availableAccessPrograms",
  ]);
  for (const fixture of [modelCatalogFixture(), nativeModelCatalogFixture()]) {
    for (const needle of descriptors[0].assetNeedles) {
      assert.equal(fixture.includes(needle), true, needle);
    }
    assert.equal(descriptors[0].assetMatch(fixture), true);
  }
  // A chunk that only mentions the helper's inputs does not own the helper.
  assert.equal(descriptors[0].assetMatch(
    'function(e){return{additionalAvailableModels:e.extra,availableAccessPrograms:e.programs,model:"codex-auto-review"}}',
  ), false);
  assert.equal(descriptors[0].allowMultipleAssets, true);
});

test("the 26.1204 helper without the allowlist is proved upstream-native and left byte-identical", () => {
  const source = nativeModelCatalogFixture();
  drainStrategies();
  assert.equal(applyApiKeyModelVisibilityPatch(source), source);
  assert.deepEqual(drainStrategies(), [{ group: "api-key-model-visibility-ui", strategy: "upstream-native" }]);
  const catalog = Function(`${source};return iti;`)()({
    additionalAvailableModels: new Set(),
    apiKeyDaybreakSupported: false,
    authMethod: "apikey",
    defaultModel: "gpt-5.5",
    enabledReasoningEfforts: new Set(),
    includeUltraReasoningEffort: true,
    models: [
      { model: "gpt-5.6-sol", hidden: false, isDefault: true },
      { model: "gpt-5.5", hidden: false, isDefault: false },
      { model: "codex-auto-review", hidden: true, isDefault: false },
    ],
  });
  assert.deepEqual(modelNames(catalog), ["gpt-5.6-sol", "gpt-5.5"]);
  for (const drifted of [
    source.replace("&&!r.hidden)", "&&!r.hidden&&featureGate)"),
    source.replace('"codex-auto-review"!==r.model&&', ""),
    source + source.replace("function iti(", "function itj("),
    source + "/*codexLinuxApiKeyModelVisibility*/",
  ]) {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      assert.equal(applyApiKeyModelVisibilityPatch(drifted), drifted);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.deepEqual(drainStrategies(), [{ group: "api-key-model-visibility-ui", strategy: "none" }]);
  }
});

test("enabled descriptor accepts the upstream-native helper without failing the build", () => {
  withFeatureConfig(["api-key-model-visibility"], featuresRoot => withTempDir(extractedDir => {
    const assets = path.join(extractedDir, "webview/assets");
    fs.mkdirSync(path.join(assets, "async"), { recursive: true });
    fs.writeFileSync(path.join(assets, "async/952782.0000000000.js"), nativeModelCatalogFixture());
    fs.writeFileSync(path.join(assets, "async/503655.0000000000.js"),
      'export const consumer={additionalAvailableModels:null,programs:"availableAccessPrograms",review:"codex-auto-review"};');
    const selected = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({ featuresRoot }));
    const report = createPatchReport();
    report.enabledFeatures = ["api-key-model-visibility"];
    applyWebviewAssetPatchDescriptors(extractedDir, selected, {}, report);
    assert.equal(enabledFeatureFailuresFromReport(report).length, 0);
    assert.equal(report.patches[0].status, "already-applied");
    assert.equal(report.patches[0].strategies[0].strategy, "upstream-native");
    assert.equal(fs.readFileSync(path.join(assets, "async/952782.0000000000.js"), "utf8"), nativeModelCatalogFixture());
  }));
});

test("API-key hosts use visible CLI models instead of the desktop allowlist", () => {
  const patched = applyPatchTwice(applyApiKeyModelVisibilityPatch, modelCatalogFixture());
  const catalog = evaluateCatalog(patched, "apikey");

  assert.match(patched, /"amazonBedrock"!==n&&"apikey"!==n\/\*codexLinuxApiKeyModelVisibility\*\//);
  assert.deepEqual(modelNames(catalog), [
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ]);
  assert.equal(catalog.defaultModel.model, "gpt-5.6-sol");
});

test("API-key hosts still exclude models marked hidden by the CLI", () => {
  const patched = applyApiKeyModelVisibilityPatch(modelCatalogFixture());

  assert.equal(modelNames(evaluateCatalog(patched, "apikey")).includes("codex-auto-review"), false);
});

test("visible custom-provider models preserve upstream visibility", () => {
  const source = modelCatalogFixture();
  const patched = applyApiKeyModelVisibilityPatch(source);
  const expected = modelNames(evaluateCatalog(source, "chatgpt", true, true));

  assert.deepEqual(modelNames(evaluateCatalog(patched, "chatgpt", true, true)), expected);
  assert.deepEqual(expected, [
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ]);
});

test("ChatGPT and existing no-allowlist paths keep their upstream behavior", () => {
  const patched = applyApiKeyModelVisibilityPatch(modelCatalogFixture());

  assert.deepEqual(modelNames(evaluateCatalog(patched, "chatgpt")), ["gpt-5.5"]);
  assert.deepEqual(modelNames(evaluateCatalog(patched, "copilot")), ["gpt-5.5"]);
  assert.deepEqual(modelNames(evaluateCatalog(patched, "chatgpt", false)), [
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ]);
  assert.deepEqual(modelNames(evaluateCatalog(patched, "amazonBedrock")), [
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
  ]);
});

test("drifted model visibility helpers fail soft and stay byte-identical", () => {
  const namedHelper = namedModelVisibilityHelperFixture();
  const helper = modelVisibilityHelperFixture();
  const driftedHelpers = [
    "function ati({additionalAvailableModels:e,authMethod:t,availableModels:n,isCustomModelProvider:r,model:i,useHiddenModels:a}){return a&&t!==`amazonBedrock`;}",
    "function ati({additionalAvailableModels:e,authMethod:t,availableModels:n,isCustomModelProvider:r,model:i,useHiddenModels:a}){return a&&t!==`amazonBedrock`,n.has(i.model)}",
    namedHelper.replace(
      "?r.has(o.model)",
      "?featureGate&&r.has(o.model)",
    ),
    namedHelper.replace(
      ":!o.hidden))",
      ":featureGate&&!o.hidden))",
    ),
    helper.replace('"amazonBedrock"!==n?', '"amazonBedrock"!==n&&featureGate?'),
    helper.replace("?r.has(s.model)", "?featureGate&&r.has(s.model)"),
    helper.replace(":!s.hidden)))}", ":featureGate&&!s.hidden)))}"),
    helper.replace("i&&!s.hidden||", ""),
    helper.replace("useHiddenModels:o}", "useHiddenModels:o,extra:x}"),
  ];

  for (const drifted of driftedHelpers) {
    const source = modelCatalogFixture(drifted);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      assert.equal(applyApiKeyModelVisibilityPatch(source), source);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1, drifted);
    assert.match(warnings[0], /Could not find desktop model allowlist gate/);
  }
});

test("duplicate allowlist gates are rejected as ambiguous", () => {
  const source = modelCatalogFixture() + modelCatalogFixture().replace("function iti(", "function itj(");
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    assert.equal(applyApiKeyModelVisibilityPatch(source), source);
  } finally {
    console.warn = originalWarn;
  }
  assert.match(warnings.join("\n"), /ambiguous/);
});

test("enabled descriptor patches a matching extracted webview asset", () => {
  withFeatureConfig(["api-key-model-visibility"], (featuresRoot) => {
    withTempDir((extractedDir) => {
      const assetsDir = path.join(extractedDir, "webview", "assets");
      const assetPath = path.join(assetsDir, "async", "24191.7b05d5cf83.js");
      fs.mkdirSync(path.dirname(assetPath), { recursive: true });
      fs.writeFileSync(assetPath, `export const __webpack_modules__={a(e,t,r){${modelCatalogFixture()}}};`);

      const normalized = normalizePatchDescriptors(
        loadLinuxFeaturePatchDescriptors({ featuresRoot }),
      );
      applyWebviewAssetPatchDescriptors(extractedDir, normalized, {}, null);

      assert.match(fs.readFileSync(assetPath, "utf8"), /codexLinuxApiKeyModelVisibility/);
    });
  });
});

test("current native cyber-access and configured-catalog gates survive the API-key bypass", () => {
  const source = applyApiKeyModelVisibilityPatch(namedModelVisibilityHelperFixture());
  const visible = Function(`${source};return ogo;`)();
  const base = { additionalAvailableModels: new Set(), authMethod: "apikey", availableModels: new Set(),
    apiKeyDaybreakSupported: false, hasConfiguredModelCatalog: false, isCustomModelProvider: false,
    useHiddenModels: true, model: { model: "fixture", hidden: false } };
  assert.equal(visible(base), true);
  assert.equal(visible({ ...base, model: { ...base.model, hidden: true } }), false);
  const restricted = { ...base.model, availableAccessPrograms: { cyber: ["blue"] } };
  assert.equal(visible({ ...base, model: restricted }), false);
  assert.equal(visible({ ...base, model: restricted, hasConfiguredModelCatalog: true }), false);
  assert.equal(visible({ ...base, model: restricted, apiKeyDaybreakSupported: true }), true);
  assert.equal(visible({ ...base, model: { ...restricted, availableAccessPrograms: { cyber: ["standard"] } } }), true);
  assert.equal(visible({ ...base, authMethod: "chatgpt" }), false);
  assert.equal(visible({ ...base, authMethod: "chatgpt", hasConfiguredModelCatalog: true }), true);
});

test("visibility strategy proves both current contracts and rejects forged or ambiguous markers", () => {
  for (const native of [namedModelVisibilityHelperFixture(), modelVisibilityHelperFixture()]) {
    drainStrategies();
    const patched = applyApiKeyModelVisibilityPatch(native);
    assert.deepEqual(drainStrategies(), [{ group: "api-key-model-visibility-ui", strategy: "upstream" }]);
    assert.equal(applyApiKeyModelVisibilityPatch(patched), patched);
    assert.deepEqual(drainStrategies(), [{ group: "api-key-model-visibility-ui", strategy: "already-applied" }]);
    for (const invalid of [native + native, native + "/*codexLinuxApiKeyModelVisibility*/",
      patched.replace("codexLinuxApiKeyModelVisibility", "changedVisibilityMarker")]) {
      assert.equal(applyApiKeyModelVisibilityPatch(invalid), invalid);
      assert.deepEqual(drainStrategies(), [{ group: "api-key-model-visibility-ui", strategy: "none" }]);
    }
  }
  const named = namedModelVisibilityHelperFixture();
  assert.notEqual(
    applyApiKeyModelVisibilityPatch(named.replace(/\b([e-t])\b/g, value => "alias_" + value)),
    named.replace(/\b([e-t])\b/g, value => "alias_" + value),
  );
});

test("enabled visibility descriptor patches duplicate chunks, rejects drift, and reports idempotence", () => {
  withFeatureConfig(["api-key-model-visibility"], featuresRoot => withTempDir(extractedDir => {
    const assets = path.join(extractedDir, "webview/assets"), file = path.join(assets, "app-initial-current.js");
    fs.mkdirSync(assets, { recursive: true });
    const selected = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({ featuresRoot }));
    const run = () => {
      const report = createPatchReport();
      report.enabledFeatures = ["api-key-model-visibility"];
      applyWebviewAssetPatchDescriptors(extractedDir, selected, {}, report);
      return report;
    };
    fs.writeFileSync(file, modelCatalogFixture());
    assert.equal(run().patches[0].status, "applied");
    const repeated = run();
    assert.equal(repeated.patches[0].status, "already-applied");
    assert.equal(repeated.patches[0].strategies[0].strategy, "already-applied");
    fs.writeFileSync(file, modelCatalogFixture().replace("?r.has(s.model)", "?unexpected&&r.has(s.model)"));
    const drifted = run();
    assert.equal(enabledFeatureFailuresFromReport(drifted).length, 1);
    fs.writeFileSync(file, modelCatalogFixture());
    const duplicate = path.join(assets, "app-initial-duplicate.js");
    fs.writeFileSync(duplicate, modelCatalogFixture());
    const duplicated = run();
    assert.equal(enabledFeatureFailuresFromReport(duplicated).length, 0);
    assert.match(fs.readFileSync(file, "utf8"), /codexLinuxApiKeyModelVisibility/);
    assert.match(fs.readFileSync(duplicate, "utf8"), /codexLinuxApiKeyModelVisibility/);
  }));
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
test("official signed webview patches exactly one chunk", { skip: !signedApp }, () => {
  const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
  const { spawnSync } = require("node:child_process");
  const assets = findWebviewAssetsContaining(signedApp, descriptors[0].assetNeedles)
    .filter(name => descriptors[0].assetMatch(fs.readFileSync(path.join(signedApp, "webview", "assets", name), "utf8")));
  assert.equal(assets.length, 1);
  const source = fs.readFileSync(path.join(signedApp, "webview", "assets", assets[0]), "utf8");
  drainStrategies();
  const patched = applyApiKeyModelVisibilityPatch(source);
  const [{ strategy }] = drainStrategies();
  assert.equal(["upstream", "upstream-native"].includes(strategy), true, strategy);
  if (strategy === "upstream-native") {
    // The signed helper already shows API-key hosts every non-hidden model.
    assert.equal(patched, source);
    return;
  }
  assert.notEqual(patched, source);
  assert.equal(patched.split("codexLinuxApiKeyModelVisibility").length, 2);
  assert.equal(applyApiKeyModelVisibilityPatch(patched), patched);
  const check = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: patched,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(check.status, 0, String(check.stderr));
});
