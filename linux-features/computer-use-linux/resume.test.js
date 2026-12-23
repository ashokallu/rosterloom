"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { applyUnifiedComputerUsePatch } = require("./unified.js");

const ID = "[A-Za-z_$][\\w$]*";

test("official current split Computer Use publishes and propagates the verified plugin root", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const main = findMainProcessChunks(process.env.CODEX_SIGNED_EXTRACTED_APP);
  assert(main);
  const owners = main.chunks.map(name =>
    fs.readFileSync(path.join(main.buildDir, name), "utf8")
  ).filter(source => source.includes("cuaReplSurfaces:"));
  assert.equal(owners.length, 1);

  const source = owners[0];
  const patched = applyUnifiedComputerUsePatch(source);
  assert.notEqual(patched, source);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(applyUnifiedComputerUsePatch(patched), patched);

  assert.match(patched,
    /\/\*codex-linux-current-unified-cua\*\/let codexLinuxCuaPlugin=[\w$]+\.T\(\{marketplaceName:[\w$]+,marketplaces:[\w$]+,pluginName:[\w$]+\.jr\}\),codexLinuxCuaPluginRoot=codexLinuxCuaPlugin\?\.plugin\.installed\?/u);
  assert.match(patched,
    /computerUsePaths:[\w$]+\.paths,cuaReplSurfaces:[\w$]+,codexLinuxCuaPluginRoot:codexLinuxCuaPluginRoot\}/u);
  assert.match(patched,
    /function [\w$]+\(\{browserBackends:[\w$]+,deferTools:[\w$]+,confirmationPolicyConfig:[\w$]+="\{\}",omitCuaConfirmationPolicyBySku:[\w$]+,surfaces:[\w$]+,nodeRepl:[\w$]+,sharedPlugin:[\w$]+=!1,codexLinuxCuaPluginRoot\}\)\{/u);
  assert.match(patched,
    /\.sky="linux"===process\.platform\?require\("node:path"\)\.join\(codexLinuxCuaPluginRoot,"scripts","native-service\.mjs"\):"@oai\/sky\/service"/u);
  assert.match(patched,
    /NODE_REPL_JS_BANNER:'await import\("@oai\/cua\/tinyskyAlt"\);await\(await import\('\+JSON\.stringify\(require\("node:path"\)\.join\(codexLinuxCuaPluginRoot,"scripts","native-client\.mjs"\)\)\+"\)\)\.installLinuxComputerUse\(cua\);"/u);

  // The shared configuration builder fails closed when Linux needs the trusted
  // runtime root and no caller supplied one.
  const guard = /if\("linux"===process\.platform&&[\w$]+\.includes\("computer"\)\)\{if\(typeof codexLinuxCuaPluginRoot!==`string`\||codexLinuxCuaPluginRoot\.length===0\)throw Error\(`Linux Computer Use trusted plugin root is unavailable`\);\}/u;
  assert.match(patched, guard);

  // Direct sync and Work both spread the launch options, so the pinned root
  // has to ride on those options before the executor launch is cloned.
  const launch = patched.match(/surfaces:[\w$]+,nodeRepl:[\w$]+\?void 0:[\w$]+,codexLinuxCuaPluginRoot:([\w$]+)\.codexLinuxCuaPluginRoot\};/u);
  assert.ok(launch, "the Work launch options must carry the pinned plugin root");
  assert.match(patched,
    /nodeRepl:[\w$]+,codexLinuxCuaPluginRoot:[\w$]+\.codexLinuxCuaPluginRoot\}\)/u);
  assert.doesNotMatch(patched, /codexLinuxCuaContext/u);

  // Work prepares the executor plugin by copying it into a `.staging-<uuid>`
  // directory and synchronizing that temporary root.
  assert.match(patched,
    /\(0,[\w$]+\.cp\)\([\w$]+\.path,[\w$]+,\{recursive:!0\}\),await [\w$]+\([\w$]+,[\w$]+\),await \(0,[\w$]+\.rename\)\([\w$]+,[\w$]+\)/u);

  // The shared plugin builder call must forward the launch options unchanged.
  // Deriving a pinned root from the synchronizer argument would abort every
  // Work startup, because that argument is the staging directory.
  const sharedCalls = [...patched.matchAll(new RegExp(
    `(?<callee>${ID})\\(\\{\\.\\.\\.(?<options>${ID}),sharedPlugin:!0\\}\\)`, "gu"))];
  assert.equal(sharedCalls.length, 1);
  const call = sharedCalls[0];
  const ownersBefore = [...patched.slice(0, call.index).matchAll(new RegExp(
    `async function (?<sync>${ID})\\((?<pluginRoot>${ID}),${call.groups.options}\\)\\{`, "gu"))];
  const owner = ownersBefore[ownersBefore.length - 1];
  assert.ok(owner, "the shared plugin builder call must live in the plugin synchronizer");
  assert.notEqual(owner.groups.pluginRoot, call.groups.options);
  const ownerSource = patched.slice(owner.index,
    findMatchingBrace(patched, owner.index + owner[0].length - 1) + 1);
  assert.doesNotMatch(ownerSource, /codexLinuxPinNativeRuntime/u,
    "the plugin synchronizer must not pin its own argument");

  const forwarded = vm.runInNewContext(
    `(function(${call.groups.options}){return ${call[0]};})`,
    { [call.groups.callee]: (options) => options });
  const pinned = "/home/u/.community-cua-runtimes/abc";
  const staging = "/home/u/executor-plugins/unified-computer-use/.staging-1";
  const options = { surfaces: ["computer"], codexLinuxCuaPluginRoot: pinned };
  const result = forwarded(options);
  assert.equal(result.sharedPlugin, true);
  assert.equal(result.codexLinuxCuaPluginRoot, pinned);
  assert.notEqual(result.codexLinuxCuaPluginRoot, staging);

  for (const drifted of [
    patched.replace('"scripts","native-service.mjs"', '"scripts","changed-service.mjs"'),
    patched.replace(/,codexLinuxCuaPluginRoot:[\w$]+\.codexLinuxCuaPluginRoot\};/u, "};"),
    patched.replace(guard, ""),
    patched.replace(call[0], () => call[0].replace(/\}\)$/, () =>
      `,codexLinuxCuaPluginRoot:${owner.groups.pluginRoot}})`)),
  ]) {
    assert.notEqual(drifted, patched);
    assert.throws(() => applyUnifiedComputerUsePatch(drifted), /contract drift/u);
  }
});
