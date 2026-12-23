"use strict";

// Focused regressions for the signed 26.1218.51550 drift in the multi-terminal
// app-tools patch. Official 26.1218 exports a tool wrapper whose `definition`
// member the advertised list spreads, so the list anchor is
// `alias.export.definition,...` instead of `alias.export,...`. The cases below
// prove both accepted anchors, refuse an ambiguous or absent anchor, and prove
// the same against the official bundle.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { listWebviewScriptAssets, findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { findRspackTerminalExports } = require("../../scripts/patches/lib/rspack-terminal.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { applyMultiTerminalToolsLinuxAssets, rspackToolListAnchor } = require("./patch.js");

const IDENT = "[A-Za-z_$][\\w$]*";
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NEEDLES = [
  "Read the current app terminal output",
  "executeDynamicToolCallRequest:",
  "appendSnapshotBuffer",
  "App actions are unavailable in this host",
  "getThreadScopeRouteId:()=>",
  "claimPreloadedSessionForConversation(",
];

test("26.1218 accepts exactly one advertised tool-list anchor", () => {
  const body = anchor => ({ body: `let x=[0,${anchor},...t?a:[]` });
  assert.equal(rspackToolListAnchor(body("K.n,..."), "K", "n"), ",K.n,...");
  assert.equal(rspackToolListAnchor(body("K.n.definition,..."), "K", "n"), ",K.n.definition,...");
});

test("26.1218 refuses an ambiguous or absent advertised tool-list anchor", () => {
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.n,...,K.n.definition,...]" }, "K", "n"), null);
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.n]" }, "K", "n"), null);
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.m.definition,...]" }, "K", "n"), null);
});

test("26.1218 refuses a repeated advertised tool-list anchor", () => {
  // A second occurrence of the same form would leave the later list unpatched.
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.n,...];let y=[1,K.n,...]" }, "K", "n"), null);
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.n.definition,...];let y=[1,K.n.definition,...]" }, "K", "n"), null);
  assert.equal(rspackToolListAnchor({ body: "let x=[0,K.n,...,K.n.definition,...,K.n.definition,...]" }, "K", "n"), null);
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;

function importAlias(module, ownerId) {
  const requireName = module.params[2];
  if (!requireName) return null;
  const matches = [...module.body.matchAll(
    new RegExp(`(?<![\\w$])(${IDENT})=${escapeRegExp(requireName)}\\(${escapeRegExp(JSON.stringify(ownerId))}\\)`, "g"),
  )];
  return matches.length === 1 ? matches[0][1] : null;
}

function signedTerminalContext() {
  const root = path.join(signedApp, "webview", "assets");
  const modules = listWebviewScriptAssets(signedApp)
    .map(name => ({ name, source: fs.readFileSync(path.join(root, name), "utf8") }))
    .filter(asset => asset.source.includes(NEEDLES[0]) || asset.source.includes(NEEDLES[1]))
    .flatMap(asset => rspackModules(asset.source).map(module => ({ ...module, asset: asset.name })));
  const terminals = modules.filter(module => module.body.includes('"read_thread_terminal"') &&
    module.body.includes("Read the current app terminal output"));
  assert.equal(terminals.length, 1, "Expected one signed terminal module");
  const terminalExports = findRspackTerminalExports(terminals[0]);
  assert.ok(terminalExports, "Expected the signed terminal exports to resolve");
  return { root, modules, terminal: terminals[0], terminalExports };
}

function copySignedApp(target) {
  const root = path.join(signedApp, "webview", "assets");
  for (const name of listWebviewScriptAssets(signedApp)) {
    const source = fs.readFileSync(path.join(root, name), "utf8");
    if (!NEEDLES.some(needle => source.includes(needle))) continue;
    const file = path.join(target, "webview", "assets", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, "utf8");
  }
  const main = findMainProcessChunks(signedApp);
  assert.ok(main, "Expected the signed main-process chunks");
  const buildDir = path.join(target, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  for (const name of main.chunks) fs.copyFileSync(path.join(main.buildDir, name), path.join(buildDir, name));
}

test("current signed bundle exposes one definition anchor for the terminal tool", { skip: !signedApp }, () => {
  const { modules, terminal, terminalExports } = signedTerminalContext();
  const candidates = modules.flatMap(module => {
    const alias = importAlias(module, terminal.id);
    const listAnchor = alias && rspackToolListAnchor(module, alias, terminalExports.schemaExport);
    return listAnchor ? [{ module, listAnchor }] : [];
  });
  assert.equal(candidates.length, 1, "Expected one signed tool-list builder");
  assert.match(candidates[0].listAnchor, /\.definition,\.\.\.$/);
});

test("current signed bundle patches, stays parseable, and is idempotent", { skip: !signedApp }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "multi-terminal-signed-"));
  try {
    copySignedApp(temp);
    const applied = applyMultiTerminalToolsLinuxAssets(temp);
    assert.ok(!applied.reason, `Expected the signed bundle to patch, got ${applied.reason}`);
    assert.equal(applied.matched, 1);
    assert.equal(applied.layout, "rspack");
    assert.ok(applied.changed > 0, "Expected the signed bundle to be patched");
    for (const name of applied.assetNames.filter(entry => entry.endsWith(".js") && !entry.startsWith("early-bootstrap"))) {
      const file = path.join(temp, "webview", "assets", name);
      assert.ok(javascriptSourceParses(fs.readFileSync(file, "utf8")), `Expected ${name} to stay parseable`);
    }
    const again = applyMultiTerminalToolsLinuxAssets(temp);
    assert.equal(again.matched, 1);
    assert.equal(again.changed, 0);
    assert.equal(again.layout, "rspack");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("current signed bundle refuses an ambiguous advertised tool-list anchor", { skip: !signedApp }, () => {
  const { modules, terminal, terminalExports } = signedTerminalContext();
  const candidate = modules.flatMap(module => {
    const alias = importAlias(module, terminal.id);
    const listAnchor = alias && rspackToolListAnchor(module, alias, terminalExports.schemaExport);
    return listAnchor ? [{ module, listAnchor }] : [];
  })[0];
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "multi-terminal-signed-drift-"));
  try {
    copySignedApp(temp);
    const file = path.join(temp, "webview", "assets", candidate.module.asset);
    const source = fs.readFileSync(file, "utf8");
    const drifted = source.replace(candidate.listAnchor,
      () => `${candidate.listAnchor}${candidate.listAnchor.replace(".definition,...", ",...")}`);
    assert.notEqual(drifted, source, "Expected the signed anchor to be driftable");
    fs.writeFileSync(file, drifted, "utf8");
    const result = applyMultiTerminalToolsLinuxAssets(temp);
    assert.equal(result.matched, 0);
    assert.equal(result.reason, "Rspack terminal imports unavailable");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});