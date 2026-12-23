"use strict";

// Focused regressions for the signed 26.1218.51550 drift in the thread-tools
// proof. Official 26.1218 keeps the tool-name constants in one module and builds
// every app tool in its own module, so the registered group spreads
// `alias.export.definition` instead of the name module's own exports. The cases
// below prove the current shape is accepted, that each drift is refused, and
// that the same holds against the official bundle.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { hasRspackNativeThreadTools, inspectThreadToolsAssets } = require("./patch.js");

const names = {
  id: "names",
  params: ["e", "t", "n"],
  body: '{var r=n("helpers"),i=n("readNames");let a=r.c;' +
    'n.d(t,{$:()=>"list_archived_threads",D:()=>"create_thread",W:()=>i.D},' +
    '{b:"list_projects",q:a,v:"send_message_to_thread"})}',
};
const readNames = { id: "readNames", params: ["e", "t", "n"], body: '{n.d(t,{},{D:"read_thread"})}' };
const tools = {
  id: "tools",
  params: ["e", "t", "n"],
  body: '{var a=n("names"),i=n("factory");' +
    'let tCreate=i.u({name:a.D,definition:e=>(t=[])=>({name:e,description:"create"})}),' +
    'tSend=i.u({name:a.v,definition:e=>(t=[])=>({name:e,description:"send"})}),' +
    'tList=i.u({name:a.b,description:"list",inputSchema:{}}),' +
    'tRead=i.u({name:a.W,description:"read",inputSchema:{}});' +
    'n.d(t,{},{N:tCreate,d:tSend,h:tList,n:tRead})}',
};
const group = {
  id: "group",
  params: ["e", "t", "n"],
  body: '{let K=n("tools");return function(e){let c=[...q?function({availableHandoffHosts:t,' +
    'forkThreadEnabled:i=!0,pinThreadEnabled:a=!0}){return[K.N.definition(t),K.d.definition(t),' +
    'K.h.definition,K.n.definition]}({availableHandoffHosts:x}):[]];' +
    'return c.push(e),r.Nz({tools:c,eagerToolNames:[],deferredToolNames:[],additionalNamespaces:[]})}' +
    '({desktop:!0})}',
};
const modules = [names, readNames, tools, group];

test("26.1218 proves the native group through each member's published tool name", () => {
  assert.equal(hasRspackNativeThreadTools(names, group, modules), true);
});

test("26.1218 refuses a group that no longer registers the thread tools", () => {
  for (const [name, mutate] of [
    ["a member is dropped", body => body.replace("K.N.definition(t),", "")],
    ["the group array is not the registered binding", body => body.replace("tools:c,", "tools:[],")],
    ["the group is no longer unique", body => `${body}...q?function({availableHandoffHosts:t,forkThreadEnabled:i=!0,` +
      `pinThreadEnabled:a=!0}){return[K.N.definition(t),K.d.definition(t),K.h.definition,K.n.definition]}` +
      `({availableHandoffHosts:x}):[]`],
  ]) {
    const drifted = { ...group, body: mutate(group.body) };
    assert.notEqual(drifted.body, group.body, name);
    assert.equal(hasRspackNativeThreadTools(names, drifted, modules), false, name);
  }
});

test("26.1218 refuses a tool whose definition no longer publishes its own name", () => {
  for (const [name, mutate] of [
    ["the definition factory publishes a foreign name",
      body => body.replace("definition:e=>(t=[])=>({name:e,description:\"create\"})",
        "definition:e=>(t=[])=>({name:\"other\",description:\"create\"})")],
    ["the definition factory parameter is renamed",
      body => body.replace("definition:e=>(t=[])=>({name:e,description:\"create\"})",
        "definition:z=>(t=[])=>({name:e,description:\"create\"})")],
    ["the wrapper declares its name twice",
      body => body.replace("i.u({name:a.D,", "i.u({name:a.D,name:a.v,")],
    ["the export key is ambiguous",
      body => body.replace("n.d(t,{},{N:tCreate,d:tSend,h:tList,n:tRead})",
        "n.d(t,{N:tCreate},{N:tSend,d:tSend,h:tList,n:tRead})")],
  ]) {
    const drifted = { ...tools, body: mutate(tools.body) };
    assert.notEqual(drifted.body, tools.body, name);
    assert.equal(hasRspackNativeThreadTools(names, group, [names, readNames, drifted, group]), false, name);
  }
});

test("26.1218 refuses the proof when the module graph is unavailable", () => {
  assert.equal(hasRspackNativeThreadTools(names, group), false);
  assert.equal(hasRspackNativeThreadTools(names, group, []), false);
});

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;

function copyNeedleAssets(target) {
  const root = path.join(signedApp, "webview", "assets");
  const names = listWebviewScriptAssets(signedApp).filter(name => {
    const source = fs.readFileSync(path.join(root, name), "utf8");
    return source.includes('"create_thread"') || source.includes("availableHandoffHosts:");
  });
  assert.ok(names.length > 0, "Expected signed assets carrying the thread-tool names");
  for (const name of names) {
    const file = path.join(target, "webview", "assets", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(root, name), file);
  }
  return names;
}

test("current signed bundle proves the native thread-tools group", { skip: !signedApp }, () => {
  const result = inspectThreadToolsAssets(signedApp);
  assert.equal(result.matched, 1);
  assert.equal(result.reason, null);
});

test("current signed bundle refuses a definition that stops publishing its tool name", { skip: !signedApp }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "thread-tools-signed-drift-"));
  try {
    copyNeedleAssets(temp);
    assert.equal(inspectThreadToolsAssets(temp).matched, 1, "Expected the unmodified copy to stay provable");
    const assets = path.join(temp, "webview", "assets");
    let mutated = 0;
    for (const name of fs.readdirSync(assets).concat(
      fs.readdirSync(path.join(assets, "async")).map(entry => `async/${entry}`),
    )) {
      const file = path.join(assets, name);
      if (!fs.statSync(file).isFile()) continue;
      const source = fs.readFileSync(file, "utf8");
      const drifted = source.replace(
        /(definition:[A-Za-z_$][\w$]*=>\([A-Za-z_$][\w$]*=\[\]\)=>\(\{name:)[A-Za-z_$][\w$]*,/g,
        '$1"codex_linux_drifted",',
      );
      if (drifted !== source) {
        fs.writeFileSync(file, drifted, "utf8");
        mutated += 1;
      }
    }
    assert.ok(mutated > 0, "Expected the signed bundle to carry definition factories to drift");
    const result = inspectThreadToolsAssets(temp);
    assert.equal(result.matched, 0);
    assert.equal(result.reason, "native thread-tool imports and group not proved");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});