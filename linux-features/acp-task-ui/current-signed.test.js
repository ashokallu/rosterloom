"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createHash } = require("node:crypto");
const test = require("node:test"), vm = require("node:vm");
const { listWebviewScriptAssets, findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");
const { rspackModules } = require("./rspack-utils.js");
const signed = process.env.CODEX_SIGNED_EXTRACTED_APP;
const feature = name => require("../" + name);
const acp = require("./patch.js"), agents = require("./host-agent-tools.js");
const { nativeChunkSupport: support } = feature("computer-use-linux/native-parent-child-relationships.js");
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "current-app-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets"); fs.mkdirSync(assets, { recursive: true });
  const names = listWebviewScriptAssets(signed);
  assert.ok(names.some(name => name.startsWith("async/")), "signed Rspack chunks must be included");
  for (const name of names) {
    const destination = path.join(assets, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(signed, "webview", "assets", name), destination, fs.constants.COPYFILE_FICLONE);
  }
  assert.deepEqual(listWebviewScriptAssets(root), names);
  // The terminal patch also edits the main-process terminal host.
  const main = findMainProcessChunks(signed);
  assert.ok(main, "signed main-process chunks are required");
  const buildDir = path.join(root, ".vite", "build"); fs.mkdirSync(buildDir, { recursive: true });
  for (const name of main.chunks)
    fs.copyFileSync(path.join(main.buildDir, name), path.join(buildDir, name), fs.constants.COPYFILE_FICLONE);
  const files = [...names.map(name => path.join("webview", "assets", name)),
    ...main.chunks.map(name => path.join(".vite", "build", name))];
  return { root, names, files };
}
function snapshot({ root, files }) {
  return new Map(files.map(name => {
    const source = fs.readFileSync(path.join(root, name), "utf8");
    return [name, { hash: createHash("sha256").update(source).digest("hex"),
      claims: source.split("tryClaimExecution(").length - 1 }];
  }));
}
const patchers = [
  ["native relationships", root => feature("computer-use-linux/native-parent-child-relationships.js").patchNativeParentChildRelationshipsAssets(root)],
  ["completion retention", root => feature("computer-use-linux/native-completion-result-readback.js").patchNativeCompletionResultReadbackAssets(root)],
  ["archive convergence", root => feature("computer-use-linux/native-archive-convergence.js").patchNativeArchiveConvergenceAssets(root)],
  ["composer", root => require("./composer-split.js").patchComposerAssets(root, acp.applyAcpComposerPatch)],
  ["terminals", root => feature("multi-terminal-tools-linux/patch.js").applyMultiTerminalToolsLinuxAssets(root)],
  ["ACP tools", agents.applyAcpNativeAgentToolsPatch],
  ["activity optics", agents.applyAcpNativeToolOpticsPatch],
  ["activity context", agents.applyAcpNativeToolContextPatch],
  ["notification producers", root => feature("attention-alerts/patch.js").descriptors.find(x => x.id === "task-outcome-status").apply(root)],
];
test("signed conversation keeps one ACP activity row outside both virtualized lists", { skip: !signed }, () => {
  const descriptor = acp.descriptors.find(item => item.id === "acp-task-inline-activity");
  const owners = listWebviewScriptAssets(signed).flatMap(name => {
    const source = fs.readFileSync(path.join(signed, "webview", "assets", name), "utf8");
    return descriptor.assetMatch(source) ? [{ name, source }] : [];
  });
  assert.equal(owners.length, 1);
  const { source } = owners[0], patched = descriptor.apply(source);
  assert.notEqual(patched, source);
  assert.equal(descriptor.apply(patched), patched);
  assert.equal(patched.split("__codexLinuxAcpTaskInline.Entry").length - 1, 1);
  assert.ok(patched.includes("globalThis.__codexLinuxAcpWorkbenchServices="));
  support.validateModuleSyntax(patched, owners[0].name, "ACP inline activity");
});
test("current signed owners compose, preserve native claims, and reject partial installed patches", { skip: !signed }, t => {
  const app = scratch(t), originals = snapshot(app);
  assert.equal(feature("thread-tools-linux/patch.js").inspectThreadToolsAssets(app.root).reason, null);
  for (const [name, patch] of patchers) {
    const result = patch(app.root); assert.ok(result.changed > 0, name + ": " + result.reason);
  }
  const after = snapshot(app);
  for (const [name, patch] of patchers) { const result = patch(app.root); assert.equal(result.changed, 0, name); assert.equal(result.reason ?? null, null, name); }
  assert.deepEqual(listWebviewScriptAssets(app.root), app.names);
  assert.deepEqual(snapshot(app), after);
  const changed = [];
  let claims = 0;
  for (const [name, state] of after) {
    const original = originals.get(name);
    assert.equal(state.claims, original.claims, name + " native claim count");
    claims += original.claims;
    if (state.hash !== original.hash) {
      const source = fs.readFileSync(path.join(app.root, name), "utf8");
      if (name.startsWith(".vite")) assert.doesNotThrow(() => new vm.Script(source), name);
      else support.validateModuleSyntax(source, name, "current composed fixture");
      changed.push({ name, source });
    }
  }
  assert.ok(claims > 0, "native claim check must inspect an actual claim");
  assert.equal(changed.filter(({ name, source }) => name.startsWith(".vite") &&
    source.includes("codexLinuxTerminalBindings")).length, 1, "one main-process chunk must own the terminal host");
  const executions = changed.filter(({ source }) => source.includes("executeDynamicToolCallRequest:()=>") &&
    source.includes("case `stage_thread_terminal_input`:") && source.includes("case `acp_send_child_task`:"));
  assert.equal(executions.length, 1, "one Rspack execution owner must contain both tool families");
  const execution = executions[0], modules = rspackModules(execution.source)
    .filter(module => module.body.includes("executeDynamicToolCallRequest:()=>"));
  assert.equal(modules.length, 1);
  assert.match(modules[0].body, /case `acp_send_child_task`:[\w$]+=await codexLinuxAcpToolCallWithAbort\("codexSend",(?<params>[\w$]+)\.arguments,\{threadId:[\w$]+,turnId:\k<params>\.turnId,hostId:[\w$]+,callId:\k<params>\.callId,signal:[\w$]+\}\)/);
  for (const [needle, patcher] of [
    ["case `stage_thread_terminal_input`:", feature("multi-terminal-tools-linux/patch.js").applyMultiTerminalToolsLinuxAssets],
    ["case `acp_send_child_task`:", agents.applyAcpNativeAgentToolsPatch],
  ]) {
    const file = path.join(app.root, execution.name);
    assert.equal(execution.source.split(needle).length, 2);
    const damaged = execution.source.replace(needle, "case `missing_case`:"); fs.writeFileSync(file, damaged);
    const result = patcher(app.root); assert.ok(result.reason); assert.equal(fs.readFileSync(file, "utf8"), damaged);
    fs.writeFileSync(file, execution.source);
    assert.deepEqual(snapshot(app), after, "partial rejection must not change any asset");
  }
});

test("signed AppShots capture service preserves abort guards and rejects duplicate ownership", { skip: !signed }, () => {
  const main = findMainProcessChunks(signed);
  assert.ok(main, "signed main-process chunks are required");
  const owners = main.chunks.map(name => ({ name, source: fs.readFileSync(path.join(main.buildDir, name), "utf8") }))
    .filter(({ source }) => source.includes("async getFrontmostWindow(){return this.abortController.signal.aborted") &&
      source.includes(".sendInlineMessageForView("));
  assert.equal(owners.length, 1, "AppShots capture service owner must be unique");
  const source = owners[0].source;
  const patch = feature("appshots/patch.js").applyLinuxAppshotMainProcessPatch;
  const result = patch(source); assert.notEqual(result, source); assert.equal(patch(result), result);
  assert.match(result, /async getFrontmostWindow\(\)\{return this\.abortController\.signal\.aborted\|\|this\.options\.origin\.isDestroyed\(\)\|\|this\.options\.windowManager\.accountWindows\.isCovered\(this\.options\.origin\)\?null:"linux"===process\.platform\?codexLinuxAppshotFrontmostWindow\(\):/);
  assert.match(result, /if\(this\.abortController\.signal\.aborted\|\|(?<origin>[\w$]+)\.isDestroyed\(\)\|\|[\w$]+\.accountWindows\.isCovered\(\k<origin>\)\)return null;if\("linux"===process\.platform\)return codexLinuxAppshotStartCapture/);
  assert.doesNotThrow(() => new vm.Script(result));
  const missing = source.replace("async getFrontmostWindow(){return this.abortController.signal.aborted", "async differentWindow(){return this.abortController.signal.aborted");
  assert.notEqual(missing, source); assert.equal(patch(missing), missing);
  assert.equal(patch(source + source), source + source);
});
