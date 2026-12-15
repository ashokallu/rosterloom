"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { applyMenuRefreshKeepsItemsPatch, matchesMenuRefreshAnchors, REFRESH_MARKER,
  applyThreadMenuRefreshOptIn, matchesThreadMenuRefreshOptIn, THREAD_REFRESH_MARKER,
  COPY_HOVER_MARKER, applyCopyHoverPatch, matchesCopyHoverAnchors } = require("./chat-menu.js");

const refreshPass = "j=(e,t)=>{if(e.signal.aborted)return[];let n=J?J():Q??[];if(\"then\"in n&&\"function\"==typeof n.then){if(void 0!==t&&t)return Promise.resolve(n).then(t=>eX(t,e));let i=!eS&&null!=Q&&Q.length>0?Q:void 0;ev(S(i??(null==es?[]:[{id:\"context-menu-loading\",message:es,enabled:!1}]),eI.formatMessage)),null!=i&&eD(\"dropdown\");";
const refreshX = "X=(e,t)=>{let n=void 0!==t&&t;if(!eg){let t=eV(e,n),i=em?.();return null!=i&&Promise.resolve(i).then(()=>eV(e,n)).catch(t=>ej(e,t)),t}let i=em?.();return null!=i&&Promise.resolve(i).then(()=>eV(e,n)).catch(t=>ej(e,t)),eV(e,n)}";
const fixturePrefix = "function menu(){let {onBeforeOpen:em}=props;";
const refreshFixture = `${fixturePrefix}${refreshPass}let eV=j;${refreshX}}`;

// Runs the pass and the open flow in the menu's closure shape. The pass is cut
// after its clear so the harness can observe it without the rest of the menu.
async function runMenuOpen(fixture, optedIn = false) {
  const body = fixture.slice(fixturePrefix.length, -1);
  const [passPart, xPart] = body.split("let eV=j;");
  const cleared = [];
  let getItemsCalls = 0;
  const code = [
    "let j, eV, X;",
    passPart + 'return "after-clear";}};',
    "eV=j;",
    xPart,
    "return { X };",
  ].join("\n");
  const names = ["J", "Q", "S", "ev", "eS", "eD", "eI", "es", "eX", "ej", "eg", "em"];
  const refreshed = Promise.resolve();
  const beforeOpen = () => refreshed;
  if (optedIn) beforeOpen.__codexLinuxKeepMenuItems = true;
  const values = [
    () => { getItemsCalls += 1; return Promise.resolve([{ id: "open-workspace-in" }]); },
    undefined,
    items => items,
    items => { cleared.push(items); },
    true,
    () => {},
    { formatMessage: message => message },
    undefined,
    items => items,
    () => {},
    false,
    beforeOpen,
  ];
  const { X } = new Function(...names, code)(...values);
  X({ signal: { aborted: false } }, undefined);
  await new Promise(resolve => setTimeout(resolve, 0));
  return { cleared, getItemsCalls };
}

test("only the opted-in thread menu keeps visible items during refresh", async () => {
  const baseline = await runMenuOpen(refreshFixture);
  assert.equal(baseline.cleared.length, 2, "upstream clears on open and again on refresh");
  const source = applyMenuRefreshKeepsItemsPatch(refreshFixture);
  const other = await runMenuOpen(source);
  assert.equal(other.cleared.length, 2, "unrelated menus preserve the upstream refresh");
  const patched = await runMenuOpen(source, true);
  assert.equal(patched.cleared.length, 1, "only the open-time pass clears the list");
  assert.deepEqual(patched.cleared[0], []);
  assert.equal(patched.getItemsCalls, 2, "the refresh still requests the items");
});

test("the thread menu alone opts into stable refresh", () => {
  const thread = 'function view(c,a,b){let m;c[0]!==a?(m={"archive-thread":a,"copy-working-directory":b},c[0]=a,c[1]=m):m=c[1];let s$=m;C.t({onBeforeOpen:()=>{let e=ready();return Promise.allSettled([e]).then(done)},shortcuts:s$,trigger:"click"})}';
  const patched = applyThreadMenuRefreshOptIn(thread);
  assert.notEqual(patched, thread);
  assert.equal(patched.split(THREAD_REFRESH_MARKER).length - 1, 1);
  assert.match(patched, /__codexLinuxKeepMenuItems:!0/);
  assert.equal(applyThreadMenuRefreshOptIn(patched), patched);
  assert.equal(matchesThreadMenuRefreshOptIn(thread), true);
  assert.equal(applyThreadMenuRefreshOptIn(thread + thread), thread + thread, "ambiguous callers are left alone");
  assert.equal(matchesThreadMenuRefreshOptIn(thread.replace(',"copy-working-directory":b', "")), false);
  for (const [from, to] of [
    ["let s$=m;", "let s$=m;}function other(){"],
    ["let s$=m;", "let s$=m;s$=other;"],
    ["let s$=m;", "let s$=m;{let s$=other}"],
    ["let s$=m;", "let s$=m;{let{s$}=other}"],
    ["let s$=m;C.t(", "let s$=m;run(s$=>0);C.t("],
    ["let s$=m;C.t(", "let s$=m;function inner(x,s$){}C.t("],
    ["let s$=m;", "m=other;let s$=m;"],
  ]) {
    const drifted = thread.replace(from, () => to);
    assert.notEqual(drifted, thread, to);
    assert.equal(applyThreadMenuRefreshOptIn(drifted), drifted, to);
  }
});

test("refresh patch is idempotent and records a single marker", () => {
  const once = applyMenuRefreshKeepsItemsPatch(refreshFixture);
  assert.notEqual(once, refreshFixture);
  assert.equal(once.split(REFRESH_MARKER).length - 1, 1);
  assert.equal(applyMenuRefreshKeepsItemsPatch(once), once);
  assert.equal(matchesMenuRefreshAnchors(once), true);
});

test("the retainable refresh keeps minified names that end in a dollar sign", () => {
  const pass = "j=(e,t)=>{if(e.signal.aborted)return[];let r=J?J():Q$??[];if(u.y(r)){if(void 0!==t&&t)return Promise.resolve(r).then(a=>ev(a,e));" +
    "let n=!eg$&&null!=Q$&&Q$.length>0?Q$:void 0;" + refreshPass.slice(refreshPass.indexOf("ev(S("));
  const source = `${fixturePrefix}${pass}let eV=j;${refreshX}}`;
  const patched = applyMenuRefreshKeepsItemsPatch(source);
  assert.equal(patched.split("eV(e,n||(!eg$&&null!=Q$&&Q$.length>0&&em?.__codexLinuxKeepMenuItems===!0))").length - 1, 2);
  assert.equal(applyMenuRefreshKeepsItemsPatch(patched), patched);
});

test("refresh patch declines missing, duplicated, or single-call anchors", () => {
  assert.equal(applyMenuRefreshKeepsItemsPatch(refreshPass), refreshPass, "no refresh call");
  const duplicatedHead = refreshFixture + refreshPass;
  assert.equal(applyMenuRefreshKeepsItemsPatch(duplicatedHead), duplicatedHead, "second pass head");
  const singleCall = refreshFixture.replace(
    "Promise.resolve(i).then(()=>eV(e,n)).catch(t=>ej(e,t))",
    "Promise.resolve(i).catch(t=>ej(e,t))",
  );
  assert.equal(applyMenuRefreshKeepsItemsPatch(singleCall), singleCall, "one refresh call missing");
  assert.equal(matchesMenuRefreshAnchors("function unrelated(){return 1}"), false);
});

const asarPath = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
const asarAvailable = Boolean(asarPath && fs.existsSync(asarPath));

test("the Copy-submenu hover guard matches official ASAR webview assets when available", {
  skip: !asarAvailable && "set CODEX_TASK_LIST_INSTALLED_ASAR to an extracted signed app.asar path to run installed acceptance",
}, () => {
  const { readInstalledAsarSubset } = require("../live-task-list/installed-asar.js");
  const files = readInstalledAsarSubset(asarPath, (rel, entry, readContent) => {
    if (!rel.startsWith("webview/assets/async/") || !rel.endsWith(".js")) return false;
    const content = readContent();
    return matchesCopyHoverAnchors(content);
  });
  assert.ok(files.size >= 1, "matchesCopyHoverAnchors matches at least one installed webview asset");
  for (const [rel, content] of files) {
    const patched = applyCopyHoverPatch(content);
    assert.notEqual(patched, content, `hover patch applies cleanly to ${rel}`);
    assert.ok(patched.includes(COPY_HOVER_MARKER), "marker is present in patched output");
  }
});
