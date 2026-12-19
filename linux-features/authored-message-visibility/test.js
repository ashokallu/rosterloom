"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const {
  applyAuthoredMessageVisibilityPatch: apply,
  descriptors,
  matchesAuthoredMessageVisibilityContract: matchesContract,
} = require("./patch.js");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { applyWebviewAssetPatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport, captureWarnings, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

// Earlier signed rspack/SWC partition that still calls a classifier function
// expression, anchored by semantics rather than the chunk filename or minified
// aliases. The current signed package uses inlineFixture below instead; this
// shape stays covered because the patch keeps both anchors fail-closed.
const fixture = 'function xO(e,{hasFollowingFinalAnswer:t=!1,isTurnInProgress:turn=!1,keepMcpAppEntriesPersistent:s=!1,mcpServerStatuses:a,renderMcpApps:render=!0}={}){let r=[],o=[],l=[],c=[],d=null;for(let m of e){l.push(m),function({unit:e,hasFollowingFinalAnswer:t,keepMcpAppEntriesPersistent:n,mcpServerStatuses:s,renderMcpApps:r}){if("standalone"!==e.kind)return!1;let i=e.item.item;return"user-input-response"===i.type?!i.completed:!!("mcp-tool-call"===i.type&&g.o(i))||("assistant-message"===i.type?p.Yr(i):!!("dynamic-tool-call"===i.type&&h.Q1(i)||n&&r&&"mcp-tool-call"===i.type&&function({item:e,mcpServerStatuses:t}){return e.interactive}({item:i,mcpServerStatuses:s}))||"user-message"===i.type&&("pending"===i.steeringStatus||!0===i.followsInterruptedFinalAnswer||"accepted"===i.steeringStatus&&null==i.questionReplies&&null==i.codexDelegation&&!i.isToolOutput&&!i.isHistoricalSteering||!0===i.wasInHistoryPreview||"not-sent"===i.deliveryStatus||!0===i.hookFeedback||!t))}({unit:m,hasFollowingFinalAnswer:t,keepMcpAppEntriesPersistent:s,mcpServerStatuses:a,renderMcpApps:render})?r.push(m):o.push(m)}return{collapsibleUnits:o,expandedUnits:l,persistentUnits:r,preToggleUnits:c,workedForItem:d}}';
const upstreamOwnedFixture = 'function m(e){return!e.isToolOutput&&null==e.questionReplies}function f(e,t,n=!1){return s.E(e)?{kind:"subagents"}:"keep"===t&&"user-message"===e.type&&m(e)?{kind:"input"}:"work"===t&&n?{kind:"pending-answer"}:"commentary"===t&&"assistant-message"===e.type?{kind:"commentary",streaming:!e.completed}:{kind:t}}function g(e,t=!1){return"not-sent"===e.deliveryStatus||"pending"===e.steeringStatus||!t&&(e.isToolOutput||null!=e.codexDelegation)||null!=e.questionReplies?"keep":"bubble"}function b(e){return s.E(e)?"keep":"assistant-message"===e.type?r.v(e):"user-message"===e.type?g(e):void 0}';
function partition(source, units, options) {
  return vm.runInNewContext(source + ";xO", { g: { o: item => item.persist }, p: { Yr: item => item.final }, h: { Q1: item => item.interactive } })(units, options);
}
const unit = (type, id, extra = {}) => ({kind:"standalone",item:{item:{type,id,...extra}}});
const ids = units => Array.from(units, unit => unit.item.item.id);

// Current signed package: the classification is inlined into the partition
// loop and no classifier function exists. This is the real partition function
// from the signed webview chunk, with only the function name added.
const inlineFixture = "function xP(e,{hasFollowingFinalAnswer:t=!1,isTurnInProgress:n=!1,keepMcpAppEntriesPersistent:l=!1,mcpServerStatuses:a,renderMcpApps:i=!1}={}){let s=[],r=[],o=[],c=[],d=null,u={keepMcpAppEntriesPersistent:l,mcpServerStatuses:a,renderMcpApps:i,isPersistentDynamicTool:x.Q1},m=t?e.length:e.findLastIndex(h.HC);for(let[t,l]of e.entries()){var p,f;if(\"standalone\"===l.kind&&\"worked-for\"===l.item.item.type){d=l.item.item;continue}if(\"standalone\"===l.kind&&\"realtime-transcript\"===l.item.item.type){0===r.length?c.push(l):(r.push(l),o.push(l));continue}r.push(l),n&&m>=0&&t>m||\"standalone\"===l.kind&&(h.Gx(l.item.item,u)||(p=l.item.item,f=t<m,\"assistant-message\"===p.type?g.Yr(p):\"user-message\"===p.type&&(\"pending\"===p.steeringStatus||!0===p.followsInterruptedFinalAnswer||\"accepted\"===p.steeringStatus&&null==p.questionReplies&&null==p.codexDelegation&&!p.isToolOutput||!0===p.wasInHistoryPreview||\"not-sent\"===p.deliveryStatus||!0===p.hookFeedback||!f)))?o.push(l):s.push(l)}return{collapsibleUnits:s,expandedUnits:r,persistentUnits:o,preToggleUnits:c,workedForItem:d}}";
const inlineContext = {
  h: { Gx: (item, options) => options.isPersistentDynamicTool(item), HC: () => false },
  g: { Yr: item => item.final === true },
  x: { Q1: item => item.type === "dynamic-tool-call" && item.interactive === true },
};
function inlinePartition(source, units, options) {
  return vm.runInNewContext(source + ";xP", inlineContext)(units, options);
}
const authored = ["assistant-message", "user-message"];

test("commentary stays visible in order while tools collapse; expansion contains each item once", () => {
  const units = [unit("assistant-message","c1"),unit("exec","tool"),unit("user-message","steering",{steeringStatus:"accepted"}),unit("assistant-message","c2"),unit("user-message","ordinary"),unit("user-message","interrupted",{followsInterruptedFinalAnswer:true}),unit("user-message","hook",{hookFeedback:true})];
  assert.deepEqual(ids(partition(fixture,units,{hasFollowingFinalAnswer:true}).persistentUnits), ["steering","interrupted","hook"]);
  const patched = apply(fixture);
  assert.notEqual(patched, fixture);
  for (let toggle = 0; toggle < 3; toggle++) {
    const result = partition(patched, units);
    assert.deepEqual(ids(result.persistentUnits), ["c1","steering","c2","ordinary","interrupted","hook"]);
    assert.deepEqual(ids(result.collapsibleUnits), ["tool"]);
    assert.deepEqual(ids(result.expandedUnits), ids(units));
  }
  assert.equal(apply(patched), patched);
});

test("tool exceptions, grouped activity and worked-for handling remain upstream-owned", () => {
  const tools = [unit("exec","exec"),unit("dynamic-tool-call","dynamic",{interactive:true}),unit("mcp-tool-call","mcp",{interactive:true}),unit("worked-for","duration")];
  const options = {hasFollowingFinalAnswer:true,keepMcpAppEntriesPersistent:true};
  assert.equal(JSON.stringify(partition(apply(fixture),tools,options)),JSON.stringify(partition(fixture,tools,options)));
  const group = {kind:"group",items:[]};
  assert.equal(partition(apply(fixture),[group]).collapsibleUnits[0],group);
});

test("missing, duplicate, mixed and changed classifiers remain byte-identical with actionable warnings", () => {
  const patched = apply(fixture);
  for (const source of ["",fixture+fixture,patched+patched,fixture+patched,fixture.replace('"not-sent"===i.deliveryStatus','"queued"===i.deliveryStatus'),fixture.replace("i=e.item.item","i=e.item.other")]) {
    drainStrategies();
    const result = captureWarnings(() => apply(source));
    assert.equal(result.value,source);
    assert.equal(result.warnings.length,1);
    assert.match(result.warnings[0],/Disable authored-message-visibility and rebuild/);
    assert.deepEqual(drainStrategies(), [{group:"persistent-messages",strategy:"none"}]);
  }
});

test("composes with reasoning-visibility at the shared partition loop in either order", () => {
  const reasoning = require("../reasoning-visibility/patch.js").descriptors.find(({ id }) => id === "persistent");
  const results = [source => reasoning.apply(apply(source)), source => apply(reasoning.apply(source))]
    .map(compose => captureWarnings(() => compose(inlineFixture)));
  const units = [unit("assistant-message","c"),unit("reasoning","r"),unit("exec","tool"),unit("user-message","u")];
  for (const { value, warnings } of results) {
    assert.deepEqual(warnings, []);
    assert.equal(value, results[0].value);
    for (const [on, visible] of [[true, ["c","r","u"]], [false, ["c","u"]]]) {
      const context = { ...inlineContext, codexLinuxReasoningVisibilityEnabled: () => on };
      const body = value.slice(value.indexOf("function xP("));
      const result = vm.runInNewContext(body + ";xP", context)(units, {hasFollowingFinalAnswer:true});
      assert.deepEqual(ids(result.persistentUnits), visible);
    }
    assert.equal(apply(value), value);
    assert.equal(reasoning.apply(value), value);
  }
});

test("classifier aliases can change without changing behavior", () => {
  const source = fixture.replace(/\bi\b/g,"itemAlias");
  assert.deepEqual(ids(partition(apply(source),[unit("assistant-message","c")] ).persistentUnits),["c"]);
});

test("current classifier keeps authored messages while preserving tool handling", () => {
  const newer = fixture;
  const patched = apply(newer);
  assert.notEqual(patched, newer);
  assert.equal(apply(patched), patched);
  const units = [unit("assistant-message", "message"), unit("user-message", "request"), unit("exec", "tool")];
  assert.deepEqual(ids(partition(patched, units, { hasFollowingFinalAnswer: true }).persistentUnits), ["message", "request"]);
  assert.deepEqual(ids(partition(patched, units).collapsibleUnits), ["tool"]);
});

test("object-shaped classifier keeps messages and upstream MCP rendering decisions", () => {
  const objectFixture = fixture;
  const patched = apply(objectFixture);
  assert.notEqual(patched, objectFixture);
  assert.equal(apply(patched), patched);
  const messages = [unit("assistant-message", "reply"), unit("user-message", "prompt")];
  assert.deepEqual(ids(partition(patched, messages, { hasFollowingFinalAnswer: true }).persistentUnits), ["reply", "prompt"]);
  const tools = [unit("exec", "exec"), unit("dynamic-tool-call", "dynamic", { interactive: true }),
    unit("mcp-tool-call", "mcp", { interactive: true })];
  for (const renderMcpApps of [false, true]) {
    const options = { keepMcpAppEntriesPersistent: true, renderMcpApps };
    assert.equal(JSON.stringify(partition(patched, tools, options)), JSON.stringify(partition(objectFixture, tools, options)));
  }
  assert.equal(apply(objectFixture.replace('n&&r&&"mcp-tool-call"', 'n&&"mcp-tool-call"')), objectFixture.replace('n&&r&&"mcp-tool-call"', 'n&&"mcp-tool-call"'));
});

test("current inline partition keeps every authored message and leaves tool handling upstream-owned", () => {
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const patched = apply(inlineFixture);
  assert.notEqual(patched, inlineFixture);
  assert.equal(apply(patched), patched);
  assert.equal(patchBreaksJavaScriptSyntax(inlineFixture, patched), false);

  const units = [
    unit("assistant-message", "final", { final: true }),
    unit("assistant-message", "commentary"),
    unit("user-message", "request"),
    unit("user-message", "steering", { steeringStatus: "accepted" }),
    unit("user-message", "not-sent", { deliveryStatus: "not-sent" }),
    unit("exec", "exec-tool"),
    unit("dynamic-tool-call", "dynamic-interactive", { interactive: true }),
    unit("dynamic-tool-call", "dynamic-plain"),
    unit("mcp-tool-call", "mcp-tool"),
    unit("worked-for", "duration"),
    { kind: "group", item: { item: { type: "group", id: "group" } } },
  ];
  for (const options of [{}, { hasFollowingFinalAnswer: true },
    { keepMcpAppEntriesPersistent: true, mcpServerStatuses: {}, renderMcpApps: true }]) {
    const before = inlinePartition(inlineFixture, units, options);
    const after = inlinePartition(patched, units, options);
    for (const entry of units.filter(candidate => authored.includes(candidate.item.item.type))) {
      assert.ok(ids(after.persistentUnits).includes(entry.item.item.id), entry.item.item.id);
    }
    for (const entry of units.filter(candidate => !authored.includes(candidate.item.item.type))) {
      const id = entry.item.item.id;
      assert.equal(ids(after.persistentUnits).includes(id), ids(before.persistentUnits).includes(id), id);
      assert.equal(ids(after.collapsibleUnits).includes(id), ids(before.collapsibleUnits).includes(id), id);
    }
    assert.deepEqual(ids(after.expandedUnits), ids(before.expandedUnits));
    assert.deepEqual(after.workedForItem, before.workedForItem);
  }
});

test("inline partition drift, duplication and mixed states stay byte-identical with an actionable warning", () => {
  for (const source of [
    inlineFixture.replace('||"not-sent"===p.deliveryStatus', ""),
    inlineFixture.replace("isPersistentDynamicTool:", "isPersistentTool:"),
    inlineFixture + inlineFixture,
    apply(inlineFixture) + inlineFixture,
  ]) {
    drainStrategies();
    const result = captureWarnings(() => apply(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /Disable authored-message-visibility and rebuild/);
    assert.deepEqual(drainStrategies(), [{ group: "persistent-messages", strategy: "none" }]);
  }
});

test("current activity roles already keep authored rows outside collapsible work", () => {
  assert.equal(matchesContract(upstreamOwnedFixture), true);
  assert.equal(apply(upstreamOwnedFixture), upstreamOwnedFixture);
  for (const drifted of [
    upstreamOwnedFixture.replace('?"keep":"bubble"', '?"keep":"work"'),
    upstreamOwnedFixture.replace('{kind:"commentary",streaming:!e.completed}', '{kind:"work"}'),
    upstreamOwnedFixture + upstreamOwnedFixture,
  ]) {
    assert.equal(matchesContract(drifted), false);
    const result = captureWarnings(() => apply(drifted));
    assert.equal(result.value, drifted);
    assert.equal(result.warnings.length, 1);
  }
});

test("feature registration, duplicate chunk copies and enabled drift enforcement", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),"authored-visibility-"));
  try {
    const config = path.join(temp,"features.json");
    const assets = path.join(temp,"webview","assets");
    fs.mkdirSync(assets,{recursive:true});
    const options = {featuresRoot:path.join(__dirname,".."),featuresConfigPath:config};
    fs.writeFileSync(config,JSON.stringify({enabled:[]}));
    assert.deepEqual(loadLinuxFeaturePatchDescriptors(options),[]);
    fs.writeFileSync(config,JSON.stringify({enabled:["authored-message-visibility"]}));
    const loaded = loadLinuxFeaturePatchDescriptors(options);
    assert.equal(loaded.length,1);
    const file = path.join(assets,"async","366297.f0d89078fe.js");
    const routedFixture = upstreamOwnedFixture;
    for (const scenario of ["valid","already","missing","drift","duplicated","noise"]) {
      fs.rmSync(assets,{recursive:true,force:true}); fs.mkdirSync(assets,{recursive:true});
      const source = scenario === "drift" ? routedFixture.replace('?"keep":"bubble"', '?"keep":"work"') : routedFixture;
      fs.mkdirSync(path.dirname(file),{recursive:true});
      if (scenario !== "missing") fs.writeFileSync(file,source);
      // Rspack can duplicate the current role module, so every semantic owner
      // is accepted while needle-only noise fails enabled-feature enforcement.
      const other = path.join(assets,"async","918273.0a1b2c3d4e.js");
      if (["duplicated","noise"].includes(scenario)) {
        fs.mkdirSync(path.dirname(other),{recursive:true});
        fs.writeFileSync(other,scenario === "noise" ? descriptors[0].assetNeedles.join(";") : source);
      }
      const report = createPatchReport(); report.enabledFeatures=["authored-message-visibility"];
      captureWarnings(() => applyWebviewAssetPatchDescriptors(temp,loaded,{},report));
      if (["valid","already","duplicated"].includes(scenario)) {
        assert.equal(enabledFeatureFailuresFromReport(report).length,0);
      assert.ok(report.patches.length > 0);
      assert.ok(report.patches.every((entry) => entry.strategies.some((s) => s.group === "persistent-messages" && s.strategy === "already-applied")));
        assert.equal(fs.readFileSync(file,"utf8"),apply(routedFixture));
        if (scenario === "duplicated") assert.equal(fs.readFileSync(other,"utf8"),routedFixture);
      } else {
        assert.equal(enabledFeatureFailuresFromReport(report).length,1);
        if (scenario !== "missing") assert.equal(fs.readFileSync(file,"utf8"),source);
      }
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
test("official signed webview has one complete classifier that patches to valid JavaScript", { skip: !signedApp }, () => {
  const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const names = findWebviewAssetsContaining(signedApp, descriptors[0].assetNeedles);
  assert.ok(names.length >= 1);
  for (const name of names) {
    const source = fs.readFileSync(path.join(signedApp, "webview", "assets", name), "utf8");
    const result = captureWarnings(() => apply(source));
    assert.deepEqual(result.warnings, [], name);
    assert.equal(result.value, source, name);
    assert.equal(apply(result.value), result.value, name);
    assert.equal(patchBreaksJavaScriptSyntax(source, result.value), false, name);
  }
});
