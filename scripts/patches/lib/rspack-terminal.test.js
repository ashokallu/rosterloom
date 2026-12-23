"use strict";

// The terminal module publishes its tool name and its tool definition. The
// definition is either written inline in the export object, or built once in a
// local binding that the export object re-exports by name. Both shapes must
// resolve to exactly one definition export and exactly one name export.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { listWebviewScriptAssets } = require("./assets.js");
const { rspackModules } = require("./rspack-modules.js");
const { findRspackTerminalExports } = require("./rspack-terminal.js");

const inline = '{var r=n("ASxG");let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z,other:{name:"other_tool"}})}';
const bound = '{var r=n("ASxG"),i=n("qvbl");let a="read_thread_terminal",o=i.u({name:a,description:"Read the current app terminal output for this desktop thread.",parameters:r.strictObject({}),inputSchema:{type:"object",properties:{},additionalProperties:!1}});n.d(t,{},{m:a,n:o})}';
const plain = '{let a="read_thread_terminal",o={name:a,description:"Read the current app terminal output",inputSchema:{}};n.d(t,{},{m:a,n:o})}';

const resolve = (body, params = ["e", "t", "n"]) => findRspackTerminalExports({ params, body });
const mutate = (body, from, to) => {
  const next = body.replace(from, () => to);
  assert.notEqual(next, body, "the drift fixture must change the module");
  return next;
};

test("resolves a definition written inline in the export object", () => {
  assert.deepEqual(resolve(inline), { schemaExport: "def", nameExport: "id" });
});

test("resolves a definition built in a local binding", () => {
  assert.deepEqual(resolve(bound), { schemaExport: "n", nameExport: "m" });
});

test("resolves a definition built in a plain local object", () => {
  assert.deepEqual(resolve(plain), { schemaExport: "n", nameExport: "m" });
});

for (const [label, body, params] of [
  ["a module without an export call", mutate(inline, 'n.d(t,{},{', 'n.x(t,{},{'), ["e", "t", "n"]],
  ["a module with two export calls", mutate(inline, 'n.d(t,{},{handler', 'n.d(t,{},{other:1});n.d(t,{},{handler'), ["e", "t", "n"]],
  ["a module with two terminal name bindings", mutate(inline, 'let z="read_thread_terminal";', 'let z="read_thread_terminal",y="read_thread_terminal";'), ["e", "t", "n"]],
  ["a definition built twice for the exported local", mutate(bound, 'o=i.u({name:a,', 'o=i.u({name:a,description:"Read the current app terminal output"});o=i.u({name:a,'), ["e", "t", "n"]],
  ["a definition published under two keys", mutate(bound, '{m:a,n:o}', '{m:a,n:o,n2:o}'), ["e", "t", "n"]],
  ["a definition written inline and bound", mutate(bound, '{m:a,n:o}', '{m:a,n:o,inline:{name:a,description:"Read the current app terminal output"}}'), ["e", "t", "n"]],
  ["a name published under two keys", mutate(bound, '{m:a,n:o}', '{m:a,m2:a,n:o}'), ["e", "t", "n"]],
  ["a definition that is only nested", mutate(bound, '{m:a,n:o}', '{m:a,nested:{inner:o}}'), ["e", "t", "n"]],
  ["a definition published through a getter", mutate(bound, '{m:a,n:o}', '{m:a,n:()=>o}'), ["e", "t", "n"]],
  ["a definition whose name binding drifted", mutate(bound, 'o=i.u({name:a,', 'o=i.u({name:other,'), ["e", "t", "n"]],
  ["an export call through another require binding", mutate(inline, 'n.d(t,{},{', 'r.d(t,{},{'), ["e", "t", "n"]],
  ["a module without an exports parameter", inline, ["e", "", "n"]],
  ["a module without a require parameter", inline, ["e", "t", ""]],
]) {
  test(`refuses ${label}`, () => {
    assert.equal(resolve(body, params), null);
  });
}

// --- current signed bundle ---------------------------------------------------

const signed = process.env.CODEX_SIGNED_EXTRACTED_APP;

function signedTerminalModules() {
  const modules = [];
  for (const name of listWebviewScriptAssets(signed)) {
    const source = fs.readFileSync(path.join(signed, "webview", "assets", name), "utf8");
    if (!source.includes("Read the current app terminal output")) continue;
    for (const module of rspackModules(source)) {
      if (module.body.includes('"read_thread_terminal"') &&
          module.body.includes("Read the current app terminal output")) modules.push(module);
    }
  }
  return modules;
}

test("current signed terminal module resolves its definition and name exports", { skip: !signed }, () => {
  const modules = signedTerminalModules();
  assert.equal(modules.length, 1, "the signed terminal module must be unique");
  const [module] = modules;
  const resolved = findRspackTerminalExports(module);
  assert.ok(resolved, "the signed terminal exports must resolve");
  const { schemaExport, nameExport } = resolved;
  assert.notEqual(schemaExport, nameExport);
  const name = /let ([A-Za-z_$][\w$]*)="read_thread_terminal"/.exec(module.body);
  assert.ok(name, "the signed module must bind the terminal name");
  assert.ok(module.body.includes(`${nameExport}:${name[1]}`), "the name export must publish the name binding");
  const published = new RegExp(`(?:\\{|,)${schemaExport}:([A-Za-z_$][\\w$]*)(?=[,}])`).exec(module.body);
  assert.ok(published, "the definition export must publish a local binding");
  const initializer = new RegExp(`(?<![\\w$.])${published[1]}=(?:[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\()?` +
    `\\{name:${name[1]},description:"Read the current app terminal output`).test(module.body);
  assert.ok(initializer, "the exported local must hold the terminal definition");
});

test("current signed terminal module refuses drift", { skip: !signed }, () => {
  const [module] = signedTerminalModules();
  const resolved = findRspackTerminalExports(module);
  assert.ok(resolved);
  const name = /let ([A-Za-z_$][\w$]*)="read_thread_terminal"/.exec(module.body)[1];
  const published = new RegExp(`(?:\\{|,)${resolved.schemaExport}:([A-Za-z_$][\\w$]*)(?=[,}])`).exec(module.body)[1];
  const initializer = new RegExp(`(?<![\\w$.])${published}=(?:[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\()?` +
    `\\{name:${name},description:"Read the current app terminal output`).exec(module.body);
  const nameEntry = new RegExp(`(?:\\{|,)${resolved.nameExport}:${name}(?=[,}])`).exec(module.body);
  const drifts = [
    ["a renamed description", module.body.replaceAll('description:"Read the current app terminal output',
      'description:"Read the drifted app terminal output')],
    ["a renamed terminal name", module.body.replaceAll('"read_thread_terminal"', '"read_thread_terminal_drift"')],
    ["a definition built twice", module.body.slice(0, initializer.index) + initializer[0] + ";" + module.body.slice(initializer.index)],
    ["a name published under two keys", module.body.slice(0, nameEntry.index) + nameEntry[0] + "," + nameEntry[0] +
      module.body.slice(nameEntry.index + nameEntry[0].length)],
  ];
  for (const [label, body] of drifts) {
    assert.notEqual(body, module.body, label + " must change the module");
    assert.equal(findRspackTerminalExports({ params: module.params, body }), null, label);
  }
});
