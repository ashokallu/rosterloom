"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { settingsContract } = require("./general-settings.js");

// A minimal General settings module. Only the platform, preference and intl
// hook call sites vary between cases.
function fixture({ platform = "plat.V", preference = "settings.i", intl = "intlMod.A" } = {}) {
  const imports = ["j", "msg", "Rows", "Entries", "Sec", "Stk", "React", "Btn", "pageMod", "plat", "intlMod", "settings", "keys", "usePlatform", "usePreference", "useIntl"]
    .map((name) => `${name}=a("${name}")`).join(",");
  const module = `var ${imports};` +
    `function menu(e){let{appName:d}=e,i=${intl}(),{platform:p}=${platform}(),v=${preference}(keys.U.macMenuBarEnabled);if("macOS"!==p)return null;let description=(0,j.jsx)(msg.A,{id:"settings.general.macMenuBar.description",values:{appName:d}}),label=i.formatMessage({id:"settings.general.macMenuBar.ariaLabel"});return(0,j.jsx)(Rows.G,{entry:Entries.menuBar,description:description,control:label})}` +
    "function state(){(0,React.useState)(!1)}" +
    'function general(){let header=(0,j.jsx)(Sec.X.Header,{title:(0,j.jsx)(msg.A,{id:"settings.general.groupTitle"})});return(0,j.jsxs)(Sec.X,{children:[header,(0,j.jsx)(Sec.X.Content,{children:(0,j.jsxs)(Stk.t,{children:[(0,j.jsx)(menu,{appName:"ChatGPT"})]})})]})}' +
    'function page(){let n=(0,j.jsx)(general,{}),title=(0,j.jsx)(pageMod.s,{slug:"general-settings"});return(0,j.jsxs)(pageMod.P,{title:title,children:[n]})}' +
    'function licenses(){let label=(0,j.jsx)(msg.A,{id:"settings.openSourceLicenses.view"});return(0,j.jsx)(Btn.$,{color:"secondary",size:"toolbar",onClick:show,children:label})}';
  return `export const __webpack_modules__={G3wX(e,t,a){${module}}};`;
}

const hooks = (source) => {
  const contract = settingsContract(source);
  return contract && [contract.platformHook, contract.intlHook];
};

test("General settings selector accepts direct imported member hooks", () => {
  assert.deepEqual(hooks(fixture()), ["plat.V", "intlMod.A"]);
});

test("General settings selector keeps indirect calls and plain bindings", () => {
  const indirect = { platform: "(0,plat.V)", preference: "(0,settings.i)", intl: "(0,intlMod.A)" };
  assert.deepEqual(hooks(fixture(indirect)), ["(0,plat.V)", "(0,intlMod.A)"]);
  const plain = { platform: "usePlatform", preference: "usePreference", intl: "useIntl" };
  assert.deepEqual(hooks(fixture(plain)), ["usePlatform", "useIntl"]);
});

test("General settings selector rejects hooks the module did not import", () => {
  for (const override of [{ platform: "local.V" }, { intl: "local.A" }]) {
    assert.equal(settingsContract(fixture(override)), null);
  }
});

test("General settings selector rejects deeper member chains", () => {
  for (const override of [{ platform: "plat.inner.V" }, { preference: "settings.inner.i" }, { intl: "intlMod.inner.A" }]) {
    assert.equal(settingsContract(fixture(override)), null);
  }
});

test("General settings selector rejects a repeated preference owner", () => {
  const source = fixture();
  const start = source.indexOf("function menu");
  const owner = source.slice(start, source.indexOf("function state"));
  assert.equal(settingsContract(source.slice(0, start) + owner + source.slice(start)), null);
});

test("General settings selector accepts a React-compiler lifted General header", () => {
  const base = fixture();
  const headerCall = base.match(/\(0,[A-Za-z_$][\w$]*\.jsx\)\([A-Za-z_$][\w$.]*\.Header,\{title:\(0,[A-Za-z_$][\w$]*\.jsx\)\([A-Za-z_$][\w$.]*,\{id:"settings\.general\.groupTitle"\}\)\}\)/);
  assert.ok(headerCall, "fixture should contain a General header call");
  const lifted = base
    .replace(headerCall[0], "(0,jsx.jsx)(LiftedGeneralHeader,{})")
    .replace("function general(){", `function LiftedGeneralHeader(){return ${headerCall[0]}}function general(){`);
  assert.notEqual(lifted, base);
  const baseContract = settingsContract(base);
  const liftedContract = settingsContract(lifted);
  assert.ok(baseContract && liftedContract);
  assert.equal(liftedContract.section, baseContract.section);

  const duplicateLifted = lifted.replace(
    "function LiftedGeneralHeader(){",
    `function DuplicateGeneralHeader(){return ${headerCall[0]}}function LiftedGeneralHeader(){`,
  );
  assert.equal(settingsContract(duplicateLifted), null);
});
