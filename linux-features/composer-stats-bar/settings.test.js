"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { patchComposerStatsSettings, renderComposerStatsSettings } = require("./settings.js");

// General settings with the direct imported member hooks of the signed app.
const DIRECT_MEMBER_SETTINGS = 'export const __webpack_modules__={G3wX(e,t,a){var j=a("j"),msg=a("msg"),Rows=a("rows"),Entries=a("entries"),Sec=a("sec"),Stk=a("stk"),React=a("react"),Btn=a("btn"),pageMod=a("page"),Switch=a("switch"),plat=a("plat"),intlMod=a("intl"),settings=a("settings"),keys=a("keys");' +
  'function menu(e){let{appName:d}=e,i=intlMod.A(),{platform:p}=plat.V(),v=settings.i(keys.U.macMenuBarEnabled);if("macOS"!==p)return null;let description=(0,j.jsx)(msg.A,{id:"settings.general.macMenuBar.description",values:{appName:d}}),label=i.formatMessage({id:"settings.general.macMenuBar.ariaLabel"});return(0,j.jsx)(Rows.G,{entry:Entries.menuBar,description:description,control:label})}' +
  'function state(){(0,React.useState)(!1)}' +
  'function general(){let header=(0,j.jsx)(Sec.X.Header,{title:(0,j.jsx)(msg.A,{id:"settings.general.groupTitle"})}),tips=(0,j.jsx)(Rows.G,{entry:Entries.composerTips,control:(0,j.jsx)(Switch.l,{checked:!0})});return(0,j.jsxs)(Sec.X,{children:[header,(0,j.jsx)(Sec.X.Content,{children:(0,j.jsxs)(Stk.t,{children:[tips,(0,j.jsx)(menu,{appName:"ChatGPT"})]})})]})}' +
  'function page(){let n=(0,j.jsx)(general,{}),title=(0,j.jsx)(pageMod.s,{slug:"general-settings"});return(0,j.jsxs)(pageMod.P,{title:title,children:[n]})}' +
  'function licenses(){let label=(0,j.jsx)(msg.A,{id:"settings.openSourceLicenses.view"});return(0,j.jsx)(Btn.$,{color:"secondary",size:"toolbar",onClick:show,children:label})}}};';

test("Composer stats settings patch applies once with direct member hooks", () => {
  const patched = patchComposerStatsSettings(DIRECT_MEMBER_SETTINGS);
  assert.ok(patched.includes("children:[(0,j.jsx)(codexLinuxComposerStatsSettings,{}),n]"));
  assert.ok(patched.includes("(React,Sec.X,Stk.t,Rows.G,Switch.l)}"));
  assert.equal(patchComposerStatsSettings(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched.replace("export const", "const")));
  assert.throws(
    () => patchComposerStatsSettings(DIRECT_MEMBER_SETTINGS.replace("plat.V()", "local.V()")),
    /native General settings contract missing/,
  );
});

test("Composer stats switches use native row entries and persist separately", () => {
  const events = [];
  const saved = new Map();
  const render = vm.runInNewContext(`(${renderComposerStatsSettings})`, {
    Event,
    window: {
      localStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
      dispatchEvent: (event) => events.push(event.type),
    },
  });
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useState: (read) => [read(), () => {}],
    useEffect: () => {},
  };
  const section = Object.assign(() => {}, { Header: "header", Content: "content" });
  function inputs() {
    const tree = render(react, section, "stack", "row", "toggle");
    return tree.children[1].children[0].children.map(row => {
      assert.equal(row.type, "row");
      assert.ok(row.props.entry.id);
      assert.equal(row.props.entry.title.localizedText, row.props.control.props.ariaLabel);
      assert.equal(row.props.control.type, "toggle");
      return row.props.control.props;
    });
  }

  assert.deepEqual(Array.from(inputs(), input => input.checked), [false, false]);
  inputs()[0].onChange(true);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [true, false]);
  inputs()[1].onChange(true);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [true, true]);
  inputs()[0].onChange(false);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [false, true]);
  assert.deepEqual(events, Array(3).fill("codex-linux-composer-stats-change"));
});
