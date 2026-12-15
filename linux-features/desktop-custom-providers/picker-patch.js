"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { lexicalScope } = require("../../scripts/patches/lib/lexical-bindings.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const IDENT = "[A-Za-z_$][\\w$]*";
const MARKER = "codexLinuxConfiguredDefaultV1";
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The configured choice for the composer's Default entry. An unavailable
// configured pair yields no choice rather than another model.
const configuredChoice = (selected, choose) =>
  `${selected}?.__codexConfiguredDefault?${selected}.__codexUnavailable?void 0:` +
  `{model:${selected}.model,reasoningEffort:${selected}.defaultReasoningEffort}:${choose}()`;

// A pick in a local unsent chat applies to that draft. Upstream passes
// persistAsDefault:true explicitly, so the draft override has to come last.
const draftOverride = (context, options) =>
  `/*${MARKER}*/if("local"===${context.host}&&null==${context.conversation})` +
  `${options}={...${options},persistAsDefault:!1};`;

// The default model upstream recommends, or the configured pair for a local
// host. The pair must be one of the enabled models: the raw catalog also lists
// models that the current access mode, plan or sign-in disables.
const configuredDefault = (context, selected, enabled, predicate) =>
  `${selected}=/*${MARKER}*/(()=>{if("local"!==${context.host}||null==${context.config}?.model)` +
  `return ${context.models}?.find(${predicate});` +
  `let __cdpModel=${enabled}?.find(__cdpItem=>__cdpItem.model===${context.config}.model);` +
  `if(null==__cdpModel)return{__codexConfiguredDefault:!0,__codexUnavailable:!0};` +
  `let __cdpEffort=${context.config}.model_reasoning_effort??__cdpModel.defaultReasoningEffort;` +
  `if(!__cdpModel.supportedReasoningEfforts?.some(__cdpItem=>__cdpItem.reasoningEffort===__cdpEffort))` +
  `return{...__cdpModel,__codexConfiguredDefault:!0,__codexUnavailable:!0};` +
  `return{...__cdpModel,defaultReasoningEffort:__cdpEffort,__codexConfiguredDefault:!0}})()`;

// The list of enabled models behind the native power choices, proven from the
// default choice back to the composer's access-aware getModelOptions.
function enabledModels(source, models, visible, use) {
  const factory = rspackModules(source).find(({ start, end }) => start < use && use < end);
  const scope = factory && lexicalScope(source, factory.start, factory.params);
  // The initializer of the declaration that `name` reaches at `offset`.
  const initializer = (name, offset, pattern) => {
    const at = scope?.declaration(name, offset);
    const match = at == null ? null : new RegExp(`^${escape(name)}${pattern}`).exec(source.slice(at, at + 300));
    return match && { groups: match.groups, value: at + name.length + 1 };
  };
  const shown = initializer(visible, use, `=(?<enabled>${IDENT})\\?\\.filter\\(`);
  const enabled = shown && initializer(shown.groups.enabled, shown.value,
    `=(?<options>${IDENT})\\?\\.filter\\(\\(\\{disabledReason:(?<reason>${IDENT})\\}\\)=>null==\\k<reason>\\)` +
    `\\.map\\(\\(\\{model:(?<entry>${IDENT})\\}\\)=>\\k<entry>\\),`);
  const options = enabled && initializer(enabled.groups.options, enabled.value,
    `=(?<resolve>${IDENT})\\(${escape(models)}\\),`);
  const resolver = options && scope.declaration(options.groups.resolve, options.value);
  if (resolver == null || !source.endsWith("getModelOptions:", resolver)) return null;
  const name = shown.groups.enabled;
  return scope.declaration(name, use) === enabled.value - name.length - 1 ? name : null;
}

function pickerState(source) {
  // Bind the current composer, its effective configuration, model list and
  // selection callbacks as one contract. An ambiguous upstream change fails the
  // enabled feature rather than patching an unrelated picker.
  const all = pattern => [...source.matchAll(new RegExp(pattern, "g"))];
  const contexts = all(
    `hostId:(?<host>${IDENT}),cwd:${IDENT}\\.cwd,config:(?<config>${IDENT}),models:(?<models>${IDENT}),` +
    `currentModel:\\{model:${IDENT},reasoningEffort:${IDENT}\\},conversationId:(?<conversation>${IDENT}),` +
    `selectModel:(?<select>${IDENT}),setDefaultModel:${IDENT}`);
  if (contexts.length !== 1) return null;
  const c = contexts[0].groups;

  // The default-choice helper ties the power list to the default model.
  const helpers = all(
    `function (?<choose>${IDENT})\\((?<list>${IDENT})=(?<powers>${IDENT})\\)\\{return ${IDENT}\\.P\\(\\k<list>,` +
    `null==(?<selected>${IDENT})\\?void 0:` +
    "`\\$\\{\\k<selected>\\.model\\}:\\$\\{\\k<selected>\\.defaultReasoningEffort\\}`\\)\\}");
  if (helpers.length !== 1) return null;
  const { choose, powers, selected } = helpers[0].groups;

  const patched = source.includes(MARKER);
  const choice = patched ? escape(configuredChoice(selected, choose)) : `${escape(choose)}\\(\\)`;
  // Default needs both callbacks: the click and whether it is offered.
  const handlers = all(
    (patched
      ? `onSelectDefault:0===${escape(powers)}\\.length&&!${escape(selected)}\\?\\.__codexConfiguredDefault` +
        `\\?void 0:\\(\\)=>\\{if\\(${escape(selected)}\\?\\.__codexUnavailable\\)return;`
      : `onSelectDefault:0===${escape(powers)}\\.length\\?void 0:\\(\\)=>\\{`) +
    `let ${IDENT}=${choice};`);
  const eligibility = all(`canSelectDefault:\\(\\)=>\\{let ${IDENT}=${choice};`);
  const selectHead = `function ${escape(c.select)}\\((?<model>${IDENT}),(?<effort>${IDENT}),(?<options>${IDENT})\\)\\{`;
  const selections = all(patched
    ? `${selectHead}/\\*${MARKER}\\*/if\\("local"===${escape(c.host)}&&null==${escape(c.conversation)}\\)` +
      `\\k<options>=\\{\\.\\.\\.\\k<options>,persistAsDefault:!1\\};if\\("auto"===\\k<model>`
    : `${selectHead}if\\("auto"===\\k<model>`);
  if (handlers.length !== 1 || eligibility.length !== 1 || selections.length !== 1) return null;

  if (patched) {
    const wrapped = all(
      `${escape(selected)}=/\\*${MARKER}\\*/\\(\\(\\)=>\\{[^;]*?\\.find\\((?<predicate>(?<item>${IDENT})=>\\k<item>\\.isDefault)\\);` +
      `[\\s\\S]{0,700}?\\}\\)\\(\\),${escape(powers)}=${IDENT}\\.Q\\((?<visible>${IDENT}),`);
    if (source.split(MARKER).length !== 3 || wrapped.length !== 1) return null;
    const { index, groups } = wrapped[0];
    const enabled = enabledModels(source, c.models, groups.visible, index);
    return enabled != null && wrapped[0][0].startsWith(
      `${configuredDefault(c, selected, enabled, groups.predicate)},${powers}=`) ? { kind: "patched" } : null;
  }
  const defaults = all(
    `(?<![\\w$])${escape(selected)}=${escape(c.models)}\\?\\.find\\(` +
    `(?<predicate>(?<item>${IDENT})=>\\k<item>\\.isDefault)\\),` +
    `(?<powers>${escape(powers)})=${IDENT}\\.Q\\((?<visible>${IDENT}),`);
  if (defaults.length !== 1) return null;
  const enabled = enabledModels(source, c.models, defaults[0].groups.visible, defaults[0].index);
  if (enabled == null) return null;
  return {
    kind: "current", context: c, choose, selected, enabled,
    defaults: defaults[0], handler: handlers[0], eligibility: eligibility[0], select: selections[0],
  };
}

function applyPickerPatch(source) {
  const state = pickerState(source);
  recordStrategy("desktop-provider-picker-default", state?.kind === "current" ? "upstream" : state?.kind === "patched" ? "already-applied" : "none");
  if (!state || state.kind !== "current") return source;
  const { context: c, choose, selected, enabled } = state;
  const list = state.defaults[0].slice(state.defaults[0].indexOf(`),${state.defaults.groups.powers}=`) + 1);
  const configured = configuredDefault(c, selected, enabled, state.defaults.groups.predicate) + list;
  const useChoice = text => text.replace(`=${choose}();`, () => `=${configuredChoice(selected, choose)};`);
  const handler = useChoice(state.handler[0]
    .replace(`.length?void 0:()=>{`, () =>
      `.length&&!${selected}?.__codexConfiguredDefault?void 0:()=>{if(${selected}?.__codexUnavailable)return;`));
  const eligibility = useChoice(state.eligibility[0]);
  const select = state.select[0].replace(`{if(`, () => `{${draftOverride(c, state.select.groups.options)}if(`);
  return source.replace(state.defaults[0], () => configured).replace(state.handler[0], () => handler)
    .replace(state.eligibility[0], () => eligibility).replace(state.select[0], () => select);
}

module.exports = { applyPickerPatch, pickerState };
