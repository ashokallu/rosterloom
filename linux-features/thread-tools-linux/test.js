#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  loadLinuxFeaturePatchDescriptors,
} = require("../../scripts/lib/linux-features.js");
const { patchAssetFiles } = require("../../scripts/patches/lib/assets.js");
const {
  applyThreadToolsLinuxPatch,
  descriptors,
  hasNativeThreadTools,
  hasRspackNativeThreadTools,
} = require("./patch.js");

// Minimal shape of the signed 26.924.50649 native app-tool group.
const currentThreadToolsSource = [
  "dBa=`create_project`,fBa=`list_projects`,pBa=`create_thread`,mBa=`read_thread`,hBa=`send_message_to_thread`;",
  "yBa={name:dBa,description:``},bBa={name:fBa,description:``},xBa={name:pBa,description:``},",
  "SBa={name:hBa,description:``},EBa={name:mBa,description:``};",
  "function VBa(e,{availableHandoffHosts:t,availableModels:n=[],crossHostHandoffEnabled:r=!1,deferLoading:i=!1,",
  "forkThreadEnabled:a=!0,sidebarCustomSectionsEnabled:o=!1}={}){return e?[...a?[CBa]:[],PBa(t,r),FBa(),bBa,",
  "$za(xBa,n),wBa,TBa,EBa,DBa,$za(SBa,n),...o?[]:[kBa],ABa,jBa,MBa].map(e=>i?{...e,deferLoading:!0}:e):[]}",
].join("");
const NATIVE_WARNING =
  "WARN: Could not prove the native thread-tools contract - skipping Linux thread-tools override patch";

test("recognizes the current Rspack thread tools through their module exports", () => {
  const definition = { id: "tools", params: ["e", "t", "n"], body:
    '{let f="list_projects",g="create_thread",r="read_thread",s="send_message_to_thread",' +
    'I={name:g,description:"create"},C={name:s,description:"send"};' +
    'n.d(t,{}, {BF:{name:f,description:"list"},By:{name:r,description:"read"},V2:I,Ll:C})}' };
  // Shape of the signed 26.1201.41126 app-tool group: an IIFE over one destructured
  // options object, returning the array directly and called with the host-services object.
  // The IIFE is the consequent of a spread conditional inside a local array binding
  // `c` of a FunctionExpression. That function passes `c` as the `tools` option of its
  // returned registrar call, after optional `c.push(...)` steps in the return sequence.
  const group = { params: ["e", "t", "n"], body:
    '{let a=n("tools");return function(e){let c=[...q?function({desktop:e,availableHandoffHosts:t,forkThreadEnabled:i=!0,pinThreadEnabled:o=!0}){' +
    'return[a.BF,a.Sj({...a.V2,description:"create"},t),a.By,a.Sj(a.Ll,t)]}' +
    '({availableHandoffHosts:x,availableModels:y}):[]];return c.push(e),r.Nz({tools:c,eagerToolNames:[],deferredToolNames:[],additionalNamespaces:[]})}({desktop:!0})}' };
  assert.equal(hasRspackNativeThreadTools(definition, group), true);
  assert.equal(hasRspackNativeThreadTools(definition, { ...group, body: group.body.replace('a.By,', '') }), false);
  assert.equal(hasRspackNativeThreadTools(definition, { ...group, body: group.body.replace('({availableHandoffHosts:x', '({other:x') }), false);
  // The push steps are optional.
  assert.equal(hasRspackNativeThreadTools(definition, { ...group, body: group.body.replace("return c.push(e),", "return ") }), true);
});

test("rejects a thread-tool group whose array is not the registered tools binding", () => {
  const definition = { id: "tools", params: ["e", "t", "n"], body:
    '{let f="list_projects",g="create_thread",r="read_thread",s="send_message_to_thread",' +
    'I={name:g,description:"create"},C={name:s,description:"send"};' +
    'n.d(t,{}, {BF:{name:f,description:"list"},By:{name:r,description:"read"},V2:I,Ll:C})}' };
  const group = { params: ["e", "t", "n"], body:
    '{let a=n("tools");return function(e){let c=[...q?function({desktop:e,availableHandoffHosts:t,forkThreadEnabled:i=!0,pinThreadEnabled:o=!0}){' +
    'return[a.BF,a.Sj({...a.V2,description:"create"},t),a.By,a.Sj(a.Ll,t)]}' +
    '({availableHandoffHosts:x,availableModels:y}):[]];return c.push(e),r.Nz({tools:c,eagerToolNames:[],deferredToolNames:[],additionalNamespaces:[]})}({desktop:!0})}' };
  assert.equal(hasRspackNativeThreadTools(definition, group), true);
  // Discarded: the group array is an expression statement that no binding ever holds.
  const discarded = { ...group, body: group.body.replace("let c=[", "[") };
  assert.notEqual(discarded.body, group.body);
  assert.equal(hasRspackNativeThreadTools(definition, discarded), false);
  // Registration: the registrar receives an unrelated empty array, not the group array.
  const unregistered = { ...group, body: group.body.replace("tools:c,", "tools:[],") };
  assert.notEqual(unregistered.body, group.body);
  assert.equal(hasRspackNativeThreadTools(definition, unregistered), false);
  // Extra uses outside the registration path are not the optional push steps.
  const extraUse = { ...group, body: group.body.replace("return c.push(e),", "return c.pop(),") };
  assert.equal(hasRspackNativeThreadTools(definition, extraUse), false);
});

function captureWarns(fn) {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function withFeatureConfig(enabled, fn) {
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-tools-linux-config-"));
  process.env.CODEX_LINUX_FEATURES_CONFIG = path.join(tempDir, "features.json");
  try {
    fs.writeFileSync(process.env.CODEX_LINUX_FEATURES_CONFIG, JSON.stringify({ enabled }));
    return fn();
  } finally {
    if (originalConfig == null) delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    else process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test("feature is disabled until selected", () => {
  const featuresRoot = path.resolve(__dirname, "..");
  withFeatureConfig([], () => {
    assert.equal(
      loadLinuxFeaturePatchDescriptors({ featuresRoot })
        .some((descriptor) => descriptor.id === "feature:thread-tools-linux:thread-tools-override"),
      false,
    );
  });
  withFeatureConfig(["thread-tools-linux"], () => {
    assert.equal(
      loadLinuxFeaturePatchDescriptors({ featuresRoot })
        .some((descriptor) => descriptor.id === "feature:thread-tools-linux:thread-tools-override"),
      true,
    );
  });
});

test("accepts the native thread-tools group unchanged and idempotently", () => {
  const { value, warnings } = captureWarns(() => applyThreadToolsLinuxPatch(currentThreadToolsSource));
  assert.equal(value, currentThreadToolsSource);
  assert.deepEqual(warnings, []);
  assert.equal(hasNativeThreadTools(currentThreadToolsSource), true);
});

test("tolerates a later feature appending to the native group", () => {
  const extended = currentThreadToolsSource.replace(
    "jBa,MBa].map(",
    "jBa,MBa,codexLinuxNativeCreatedThreadsToolDefinition()].map(",
  );
  assert.equal(hasNativeThreadTools(extended), true);
});

test("native group recognition leaves its input byte-identical", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-tools-linux-assets-"));
  try {
    const assetsDir = path.join(tempDir, "webview", "assets");
    const assetPath = path.join(assetsDir, "app-initial-current.js");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(assetPath, currentThreadToolsSource);
    const { value: result, warnings } = captureWarns(() => patchAssetFiles(
      tempDir,
      /^app-initial-[^.]+\.js$/,
      applyThreadToolsLinuxPatch,
      "missing",
    ));
    assert.deepEqual(result, { matched: 1, changed: 0, changedAssets: [] });
    assert.deepEqual(warnings, []);
    assert.equal(fs.readFileSync(assetPath, "utf8"), currentThreadToolsSource);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

for (const [name, mutate] of [
  ["missing read_thread member", (s) => s.replace(",EBa,DBa,", ",DBa,")],
  ["create_thread outside the model wrapper", (s) => s.replace("$za(xBa,n)", "xBa")],
  ["missing send_message_to_thread constant", (s) => s.replace("hBa=`send_message_to_thread`", "hBa=`changed`")],
  ["duplicated read_thread definition", (s) => `${s}var zz={name:mBa,description:\`\`};`],
  ["duplicated tool group", (s) => `${s}${s.slice(s.indexOf("function VBa"))}`],
  ["legacy rollout gate", (s) => `${s}var nC=\`thread_tools\`,Tsn=[{gateName:\`2395575782\`,featureKey:nC}];`],
]) {
  test(`fails closed on ${name}`, () => {
    const source = mutate(currentThreadToolsSource);
    assert.notEqual(source, currentThreadToolsSource);
    const { value, warnings } = captureWarns(() => applyThreadToolsLinuxPatch(source));
    assert.equal(value, source);
    assert.deepEqual(warnings, [NATIVE_WARNING]);
  });
}
