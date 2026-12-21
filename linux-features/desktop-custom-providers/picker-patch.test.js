"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { applyPickerPatch, pickerState } = require("./picker-patch.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { applyWebviewAssetPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

// The callback and configuration anchors follow the signed Desktop composer.
// The preset intentionally omits the configured model, as in the reported bug.
// Upstream's getModelOptions pairs each catalog entry with the reason the
// current access mode, plan or sign-in disables it.
const source = `
var __webpack_modules__={Pick:(function(e,t,n){function picker({host,config,models,powers,conversation=null,blocked=null,disabled=[]}) {
  let lv=host,lP=config,nn=models,lq=conversation,lp={cwd:'/fixture'},nl='current',n1='medium',calls=[],modes=[];
  const eG={Q:()=>powers,P:(values,id)=>values.find(x=>x.id===id)??values[0]},ei=(value)=>modes.push(value),nD=blocked;
  const {getModelOptions:nd}={getModelOptions:list=>list?.map(model=>({model,disabledReason:disabled.includes(model.model)?"daybreak":null}))};
  let nv=({hidden:e})=>!e,ny=nd(nn),n5=ny?.filter(({disabledReason:e})=>null==e).map(({model:e})=>e),n2=n5?.filter(nv);
  let tt=nn?.find(e=>e.isDefault),to=eG.Q(n2,{}),lX=[{id:"gpt-5.6-sol:light",model:"gpt-5.6-sol",reasoningEffort:"light"},{id:"gpt-6.1-terra:max",model:"gpt-6.1-terra",reasoningEffort:"max"}];
  function tC(e=to){return eG.P(e,null==tt?void 0:\x60\${tt.model}:\${tt.defaultReasoningEffort}\x60)}
  function tI(){return!0}
  function tL(e,n,l,o){if("auto"===e&&!0!==true)return!1;calls.push({model:e,effort:n,options:o});return!0}
  let lD=()=>{};
  const context={hostId:lv,cwd:lp.cwd,config:lP,models:nn,currentModel:{model:nl,reasoningEffort:n1},conversationId:lq,selectModel:(e,t,r)=>tL(e,t,"manual_daybreak_toggle",r),setDefaultModel:lD};
  const props={onSelectModel:(e,r)=>{tL(e,r,"manual_model_picker",e!==nl?{persistAsDefault:!0}:void 0)},canSelectDefault:()=>{let e=tC();return null!=e&&e.model!==nD},onSelectDefault:0===to.length?void 0:()=>{let e=tC();if((null==e||tI(e.model))&&(ei("default"),null!=e))return tL(e.model,e.reasoningEffort,"manual_model_picker_default",{persistAsDefault:!0}),e.model},fallback:tC(lX)};
  return {...props,calls,modes,context};
}
globalThis.picker=picker;})};__webpack_modules__.Pick();
`;

function setup() {
  const patched = applyPickerPatch(source);
  assert.notEqual(patched, source);
  assert.equal(pickerState(patched).kind, "patched");
  assert.equal(applyPickerPatch(patched), patched);
  const context = {}; vm.runInNewContext(patched, context);
  return context.picker;
}

const models = [
  { model: "gpt-5.6-sol", isDefault: true, defaultReasoningEffort: "light", supportedReasoningEfforts: [{ reasoningEffort: "light" }] },
  { model: "gpt-6.1-terra", isDefault: false, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "max" }] },
  { model: "MiniMax-M3.1-Flash", isDefault: false, defaultReasoningEffort: "max", supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
];
const powers = [{ id: "gpt-5.6-sol:light", model: "gpt-5.6-sol", reasoningEffort: "light" }];
const config = { model: "gpt-6.1-terra", model_reasoning_effort: "max" };

test("Default selects the configured model and effort even when the power presets omit it", () => {
  const picker = setup()({ host: "local", config, models, powers });
  assert.equal(picker.canSelectDefault(), true);
  picker.onSelectDefault();
  assert.equal(picker.calls[0].model, "gpt-6.1-terra");
  assert.equal(picker.calls[0].effort, "max");
  assert.equal(picker.calls[0].options.persistAsDefault, false);
  assert.equal(picker.modes[0], "default");
  // Eligibility judges the configured choice, not the upstream recommendation.
  assert.equal(setup()({ host: "local", config, models, powers, blocked: "gpt-6.1-terra" }).canSelectDefault(), false);
});

test("new-draft selection does not replace the default; remote and existing chats retain native options", () => {
  const picker = setup();
  const draft = picker({ host: "local", config, models, powers });
  draft.onSelectModel("MiniMax-M3.1-Flash", "max");
  assert.equal(draft.calls[0].options.persistAsDefault, false);
  assert.equal(config.model, "gpt-6.1-terra");
  for (const scope of [{ host: "local", conversation: "existing" }, { host: "remote-ssh-fixture" }]) {
    const native = picker({ config, models, powers, ...scope });
    native.onSelectModel("MiniMax-M3.1-Flash", "max");
    assert.equal(native.calls[0].options.persistAsDefault, true);
  }
  // A remote host keeps the upstream recommendation, not this machine's default.
  const remote = picker({ host: "remote-ssh-fixture", config, models, powers });
  remote.onSelectDefault();
  assert.equal(remote.calls[0].model, "gpt-5.6-sol");
});

test("the configured default reads the config whatever the minifier names it", () => {
  const renamed = source.replace(/(?<![\w$.])lP(?![\w$])/g, "e");
  assert.notEqual(renamed, source);
  const context = {};
  vm.runInNewContext(applyPickerPatch(renamed), context);
  const picker = context.picker({ host: "local", config, models, powers });
  picker.onSelectDefault();
  assert.equal(picker.calls[0].model, "gpt-6.1-terra");
});

test("Default never selects a configured model the current access mode disables", () => {
  const options = { host: "local", config, models, powers };
  for (const [name, scope, selected] of [
    ["enabled", {}, true],
    ["another model disabled", { disabled: ["MiniMax-M3.1-Flash"] }, true],
    ["disabled", { disabled: ["gpt-6.1-terra"] }, false],
    ["every model disabled", { disabled: models.map(({ model }) => model) }, false],
    ["disabled with its default effort", { disabled: ["gpt-6.1-terra"], config: { model: "gpt-6.1-terra" } }, false],
    ["enabled with an unsupported effort", { config: { ...config, model_reasoning_effort: "light" } }, false],
    ["missing from the catalog", { models: models.slice(0, 1) }, false],
  ]) {
    const picker = setup()({ ...options, ...scope });
    assert.equal(picker.canSelectDefault(), selected, name);
    assert.equal(picker.onSelectDefault(), selected ? "gpt-6.1-terra" : undefined, name);
    assert.deepEqual([picker.calls.length, picker.modes.length], selected ? [1, 1] : [0, 0], name);
  }
});

test("unavailable configured models or effort do not silently choose another default", () => {
  for (const unavailable of [
    { model: "missing-model" },
    { model: "gpt-6.1-terra", model_reasoning_effort: "light" },
  ]) {
    const picker = setup()({ host: "local", config: unavailable, models, powers });
    assert.equal(picker.canSelectDefault(), false);
    assert.equal(picker.onSelectDefault(), undefined);
    assert.deepEqual([picker.calls.length, picker.modes.length], [0, 0]);
  }
  const unconfigured = setup()({ host: "local", config: {}, models, powers });
  unconfigured.onSelectDefault();
  assert.equal(unconfigured.calls[0].model, "gpt-5.6-sol");
});

test("picker patch rejects missing or ambiguous contracts", () => {
  for (const candidate of [
    source + source,
    source.replace("canSelectDefault:", "canSelectOther:"),
    source.replace("onSelectDefault:0===to.length", "onSelectDefault:1===to.length"),
    source.replace('if("auto"===e', 'if("other"===e'),
    source.replace("e=>e.isDefault", "e=>e.hidden"),
    // The configured pair may only come from the access-aware native options.
    source.replace("({disabledReason:e})=>null==e)", "({disabledReason:e})=>!0)"),
    source.replace("ny=nd(nn)", "ny=other(nn)"),
    source.replace("ny=nd(nn)", "ny=nd(other)"),
    source.replace("{getModelOptions:nd}", "{getModels:nd}"),
    source.replace("to=eG.Q(n2,", "to=eG.Q(nn,"),
    source.replace("n2=n5?.filter(nv);", "n2=n5?.filter(nv);n5=nn;"),
  ]) {
    assert.notEqual(candidate, source);
    assert.equal(pickerState(candidate), null);
    assert.equal(applyPickerPatch(candidate), candidate);
  }
  const patched = applyPickerPatch(source);
  const partial = patched.replace("persistAsDefault:!1};", "persistAsDefault:!0};");
  assert.notEqual(partial, patched);
  assert.equal(pickerState(partial), null);
  // The superseded patch resolved the configured model from the raw catalog.
  const raw = patched.replace("__cdpModel=n5?.find(", "__cdpModel=nn?.find(");
  assert.notEqual(raw, patched);
  assert.equal(pickerState(raw), null);
  assert.equal(applyPickerPatch(raw), raw);
});

test("the current composer contract is patched and the superseded shapes are refused", () => {
  // The signed composer reaches the select callback through a forwarder that
  // adds the pick source, and the select callback itself takes the options last.
  assert.equal(pickerState(source).kind, "current");
  const patched = applyPickerPatch(source);
  assert.match(patched, /function tL\(e,n,l,o\)\{\/\*codexLinuxConfiguredDefaultV1\*\//);
  assert.equal(pickerState(patched).kind, "patched");
  assert.equal(applyPickerPatch(patched), patched);

  // The superseded contract named the select callback directly. It is refused
  // instead of patched, so the feature cannot reach an unrelated picker.
  const superseded = source.replace(
    'selectModel:(e,t,r)=>tL(e,t,"manual_daybreak_toggle",r)', "selectModel:tL");
  assert.notEqual(superseded, source);
  assert.equal(pickerState(superseded), null);
  assert.equal(applyPickerPatch(superseded), superseded);

  // A select callback that shadows the conversation identifier would compare
  // the draft against its own parameter, so that shape is refused as well.
  const shadowed = source.replace("function tL(e,n,l,o)", "function tL(e,n,lq,o)");
  assert.notEqual(shadowed, source);
  assert.equal(pickerState(shadowed), null);
  assert.equal(applyPickerPatch(shadowed), shadowed);
});

test("the configured pair leaves upstream's own default binding in place", () => {
  // Upstream's default binding also feeds the picker's fallback entry, so the
  // configured pair is bound separately and that entry keeps the upstream
  // value instead of following the configured model.
  const patched = applyPickerPatch(source);
  assert.ok(patched.includes("tt=nn?.find(e=>e.isDefault),"), "upstream's default binding must stay in place");
  assert.ok(patched.includes("__cdpConfigured="), "the configured pair must use its own binding");
  const picker = setup()({ host: "local", config, models, powers });
  picker.onSelectDefault();
  assert.equal(picker.calls[0].model, "gpt-6.1-terra");
  assert.equal(picker.fallback.id, "gpt-5.6-sol:light");
});

test("the picker refuses select callbacks that break the contract", () => {
  // The options are the last parameter of the select callback.
  const third = source.replace("function tL(e,n,l,o)", "function tL(e,n,o)");
  assert.notEqual(third, source);
  assert.equal(pickerState(third), null);
  assert.equal(applyPickerPatch(third), third);

  // A select callback that shadows the host identifier is refused too.
  const hostShadow = source.replace("function tL(e,n,l,o)", "function tL(e,n,l,lv)");
  assert.notEqual(hostShadow, source);
  assert.equal(pickerState(hostShadow), null);
  assert.equal(applyPickerPatch(hostShadow), hostShadow);

  // A nested scope that rebinds the conversation identifier would give the
  // draft override another value, so that shape is refused.
  const rebound = source
    .replace("  function tL(e,n,l,o){", "  {let lq=\"rebound\";function tL(e,n,l,o){")
    .replace("calls.push({model:e,effort:n,options:o});return!0}", "calls.push({model:e,effort:n,options:o});return!0}}");
  assert.notEqual(rebound, source);
  assert.equal(pickerState(rebound), null);
  assert.equal(applyPickerPatch(rebound), rebound);
});

test("picker patch reports its matched and refused strategies", () => {
  drainStrategies();
  const patched = applyPickerPatch(source);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "upstream" }]);
  applyPickerPatch(patched);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "already-applied" }]);
  applyPickerPatch(source + source);
  assert.deepEqual(drainStrategies(), [{ group: "desktop-provider-picker-default", strategy: "none" }]);
});

test("the enabled feature refuses missing or partial picker owners", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-picker-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview/assets"); fs.mkdirSync(assets, { recursive: true });
  const file = path.join(assets, "12345.fixture.js"); fs.writeFileSync(file, source);
  const descriptors = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({ enabledFeatureIds: ["desktop-custom-providers"] })
    .filter(descriptor => descriptor.id.endsWith(":desktop-provider-picker-default")));
  const run = () => {
    const report = createPatchReport(); report.enabledFeatures = ["desktop-custom-providers"];
    applyWebviewAssetPatchDescriptors(root, descriptors, {}, report);
    return enabledFeatureFailuresFromReport(report);
  };
  assert.equal(descriptors.length, 1); assert.equal(run().length, 0); assert.equal(run().length, 0);
  const partial = fs.readFileSync(file, "utf8").replace("if(__cdpConfigured?.__codexUnavailable)return;", "");
  fs.writeFileSync(file, partial);
  const originalWarn = console.warn; console.warn = () => {};
  try { assert.equal(run().length, 1); } finally { console.warn = originalWarn; }
  assert.equal(fs.readFileSync(file, "utf8"), partial);
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
test("the signed composer callbacks select the configured default and keep the draft choice local", { skip: !signedApp }, () => {
  const assets = path.join(signedApp, "webview", "assets", "async");
  const matches = fs.readdirSync(assets).filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(assets, name), "utf8"))
    .filter(original => original.includes("setDefaultModel:"))
    .map(original => ({ original, state: pickerState(original) }))
    .filter(({ state }) => state?.kind === "current");
  assert.equal(matches.length, 1, "the current bundle must expose one unambiguous picker contract");
  const { original, state } = matches[0], patched = applyPickerPatch(original);
  assert.equal(pickerState(patched).kind, "patched");
  assert.equal(applyPickerPatch(patched) === patched, true);
  const syntax = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: patched, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(syntax.status, 0, "patched composer asset must parse as an ES module");

  // Run the signed default assignment and both rewritten callbacks.
  const { context: c, selected, choose, enabled } = state;
  const block = (start, open) => patched.slice(start, findMatchingBrace(patched, open) + 1);
  const assignStart = patched.indexOf("__cdpConfigured=/*codexLinuxConfiguredDefaultV1*/");
  assert.ok(patched.includes(`${selected}=${c.models}?.find(`), "the upstream default binding must stay in place");
  const assignment = patched.slice(assignStart, patched.indexOf("})(),", assignStart) + 4);
  const callback = name => {
    const start = patched.indexOf(`${name}:`);
    const open = patched.indexOf("()=>{", start) + 4;
    return block(patched.indexOf("()=>{", start), open);
  };
  const click = callback("onSelectDefault"), eligible = callback("canSelectDefault");
  const names = click.match(/\(null==[\w$]+\|\|([\w$]+)\([\w$]+\.model\)\)&&\(([\w$]+)\("default"\)/);
  const selectName = click.match(/return ([\w$]+)\([\w$]+\.model,/)[1];
  const blockedName = eligible.match(/\.model!==([\w$]+)\}/)[1];
  assert.ok(names, "the signed default handler must record the picked mode");
  const [, available, store] = names;
  const run = (config, host = "local", enabledEntries = models) => {
    const calls = [], modes = [];
    const env = {
      [c.host]: host, [c.config]: config, [c.models]: models, [enabled]: enabledEntries,
      [available]: () => true, [store]: (value) => modes.push(value),
      [selectName]: (model, effort) => calls.push({ model, effort }),
      [choose]: () => ({ model: "gpt-5.6-sol", reasoningEffort: "light" }),
      [blockedName]: "gpt-5.6-sol",
    };
    const result = Function(...Object.keys(env),
      `let ${assignment};const click=${click},eligible=${eligible};return{offered:eligible(),click};`)(...Object.values(env));
    result.click();
    return { offered: result.offered, calls, modes };
  };
  assert.deepEqual(run(config), {
    offered: true, calls: [{ model: "gpt-6.1-terra", effort: "max" }], modes: ["default"],
  });
  assert.deepEqual(run({ model: "missing-model" }), { offered: false, calls: [], modes: [] });
  assert.deepEqual(run(config, "local", models.filter(({ model }) => model !== config.model)),
    { offered: false, calls: [], modes: [] });
  assert.equal(run({}).calls[0].model, "gpt-5.6-sol");

  const select = patched.match(new RegExp(
    `function ${c.select.replace(/\$/g, "\\$")}\\([^)]*\\)\\{/\\*codexLinuxConfiguredDefaultV1\\*/(if\\([^)]*\\)([\\w$]+)=\\{[^}]*\\};)`));
  const [, guard, options] = select;
  const persisted = (host, conversation) => Function(c.host, c.conversation, options,
    `${guard}return ${options}?.persistAsDefault;`)(host, conversation, { persistAsDefault: true });
  assert.deepEqual([persisted("local", null), persisted("local", "existing"), persisted("remote-ssh-fixture", null)],
    [false, true, true]);
});
