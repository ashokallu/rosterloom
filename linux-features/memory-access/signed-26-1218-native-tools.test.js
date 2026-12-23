"use strict";

// Focused regression for the signed 26.1218.51550 drift that left
// `memory-access-native-tools` unprovable. The descriptor is proved against the
// official bundle here, and a drifted terminal export is refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { descriptors, toolNames } = require("./native-tools.js");

const signedApp = process.env.CODEX_SIGNED_EXTRACTED_APP;
const applyNativeToolsPatch = descriptors.find(descriptor =>
  descriptor.id === "memory-access-native-tools").apply;

function copyNeedleAssets(target) {
  const root = path.join(signedApp, "webview", "assets");
  const copied = [];
  for (const name of listWebviewScriptAssets(signedApp)) {
    const source = fs.readFileSync(path.join(root, name), "utf8");
    if (!source.includes("Read the current app terminal output") &&
        !source.includes("executeDynamicToolCallRequest:")) continue;
    const file = path.join(target, "webview", "assets", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, "utf8");
    copied.push(name);
  }
  assert.ok(copied.length > 0, "Expected signed assets carrying the native terminal tool");
  return copied;
}

test("current signed bundle patches the memory-access native tools and is idempotent", { skip: !signedApp }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "memory-access-signed-"));
  try {
    const copied = copyNeedleAssets(temp);
    const applied = applyNativeToolsPatch(temp);
    assert.ok(!applied.reason, `Expected the signed bundle to patch, got ${applied.reason}`);
    assert.equal(applied.matched, 2);
    assert.equal(applied.changed, copied.length);
    const sources = copied.map(name =>
      fs.readFileSync(path.join(temp, "webview", "assets", name), "utf8"));
    for (const [index, name] of copied.entries()) {
      assert.ok(javascriptSourceParses(sources[index]), `Expected ${name} to stay parseable`);
    }
    const source = sources.join("\n");
    for (const name of toolNames) {
      assert.equal(source.split(`case \`${name}\`:`).length - 1, 1, `Expected one dispatch case for ${name}`);
    }
    const again = applyNativeToolsPatch(temp);
    assert.equal(again.matched, 2);
    assert.equal(again.changed, 0);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("current signed bundle refuses a drifted terminal export", { skip: !signedApp }, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "memory-access-signed-drift-"));
  try {
    const copied = copyNeedleAssets(temp);
    let mutated = 0;
    for (const name of copied) {
      const file = path.join(temp, "webview", "assets", name);
      const source = fs.readFileSync(file, "utf8");
      const drifted = source.replace(/let ([A-Za-z_$][\w$]*)="read_thread_terminal"/,
        'let $1="read_thread_terminal",codexLinuxDrift="read_thread_terminal"');
      if (drifted === source) continue;
      fs.writeFileSync(file, drifted, "utf8");
      mutated += 1;
    }
    assert.ok(mutated > 0, "Expected the signed terminal module to be driftable");
    const result = applyNativeToolsPatch(temp);
    assert.equal(result.matched, 0);
    assert.equal(result.changed, 0);
    assert.equal(result.reason, "native terminal exports unavailable");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});