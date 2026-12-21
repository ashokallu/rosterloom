import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { readCouncilProductionMode, setCouncilProductionMode } from "./host-council-settings.mjs";

const require = createRequire(import.meta.url);
const { applyAcpHostMainBridgePatch } = require("./host-main-bridge.js");

const FEATURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join("council-production", "config.json");

// A private state root owned by this test. Nothing outside it is touched.
async function privateRoot(t, prefix = "council-settings-") {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  await chmod(rootDir, 0o700);
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  return rootDir;
}

async function writeConfig(rootDir, body, mode = 0o600) {
  const folder = path.join(rootDir, "council-production");
  await mkdir(folder, { mode: 0o700 });
  // The modes are set explicitly, so the fixture never depends on the
  // process umask. A umask masks the group and other bits away, which would
  // turn a deliberately shared file into an owner-private one and hide the
  // very case the test is about.
  await chmod(folder, 0o700);
  const file = path.join(rootDir, CONFIG);
  await writeFile(file, body, { mode });
  await chmod(file, mode);
}

// A minimal main bundle with the host bridge patched into it.
const bundleSource = [
  'exports.ids=[45],exports.modules={35575(e,t,r){"use strict";r.d(t,{V:()=>ViewMessageHandler});',
  "class ViewMessageHandler{hostId;windowManager;chunkedMessageSender;globalState;",
  "constructor(e,t,r){this.globalState=e,this.chunkedMessageSender=r}",
  'async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}',
  "}};\n//# sourceMappingURL=early-bootstrap-45.js.map",
].join("");

// The host route, booted against one state root. The feature directory is the
// real one, so the settings module is the real module.
function bootRoute(stateRoot) {
  const sandbox = {
    exports: {},
    process: { env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: stateRoot,
      CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: FEATURE_DIR } },
    Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  sandbox.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(bundleSource),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(sandbox);
  return sandbox.__codexLinuxAcpHostRouteV1;
}

const plain = value => JSON.parse(JSON.stringify(value));

test("the mode is off until the owner sets one, and the host reads it back", async t => {
  const rootDir = await privateRoot(t);
  const initial = readCouncilProductionMode({ rootDir });
  assert.equal(initial.mode, "off");
  assert.equal(initial.status, "off");
  assert.deepEqual([...initial.modes], ["off", "observe", "enforce"]);

  const written = setCouncilProductionMode({ rootDir, mode: "observe" });
  assert.equal(written.mode, "observe");
  assert.equal(written.previous, "off");
  assert.equal(written.changed, true);
  assert.equal(readCouncilProductionMode({ rootDir }).mode, "observe");
  assert.deepEqual(JSON.parse(await readFile(path.join(rootDir, CONFIG), "utf8")), { version: 1, mode: "observe" });
  // The owner file stays closed to group and others.
  const ownerFile = await stat(path.join(rootDir, CONFIG));
  assert.equal(ownerFile.mode & 0o077, 0);
  const folder = await stat(path.join(rootDir, "council-production"));
  assert.equal(folder.mode & 0o077, 0);
});

test("enforce needs an explicit confirmation and a fallback takes effect at once", async t => {
  const rootDir = await privateRoot(t);
  assert.throws(() => setCouncilProductionMode({ rootDir, mode: "enforce" }), /explicit confirmation/);
  // A refused enforce never reaches the file.
  assert.equal(readCouncilProductionMode({ rootDir }).mode, "off");

  const enforced = setCouncilProductionMode({ rootDir, mode: "enforce", confirmEnforce: true });
  assert.equal(enforced.mode, "enforce");
  assert.equal(enforced.changed, true);
  assert.equal(readCouncilProductionMode({ rootDir }).mode, "enforce");

  // An immediate change back is read back from the same private file.
  const back = setCouncilProductionMode({ rootDir, mode: "off" });
  assert.equal(back.mode, "off");
  assert.equal(back.previous, "enforce");
  assert.equal(back.changed, true);
  assert.equal(readCouncilProductionMode({ rootDir }).mode, "off");
  assert.deepEqual(JSON.parse(await readFile(path.join(rootDir, CONFIG), "utf8")), { version: 1, mode: "off" });
});

test("an unknown mode or a root that is not the host own is refused", async t => {
  const rootDir = await privateRoot(t);
  assert.throws(() => setCouncilProductionMode({ rootDir, mode: "strict" }), /off, observe or enforce/);
  assert.throws(() => setCouncilProductionMode({ rootDir, mode: "" }), /off, observe or enforce/);
  assert.throws(() => readCouncilProductionMode({ rootDir: "relative/state" }), /state root is required/);
  assert.throws(() => readCouncilProductionMode({}), /state root is required/);
  assert.throws(() => setCouncilProductionMode({ rootDir: "", mode: "off" }), /state root is required/);
  assert.equal(readCouncilProductionMode({ rootDir }).mode, "off");
});

test("an unsafe or unknown file reads as off and a deliberate write repairs it", async t => {
  const rootDir = await privateRoot(t);
  await writeConfig(rootDir, '{"version":1,"mode":"enforce","extra":true}');
  const invalid = readCouncilProductionMode({ rootDir });
  assert.equal(invalid.mode, "off");
  assert.equal(invalid.status, "invalid");

  const shared = await privateRoot(t, "council-settings-shared-");
  await writeConfig(shared, '{"version":1,"mode":"observe"}', 0o644);
  // The fixture really is a file the group and others can read, whatever the
  // umask of the run was.
  const sharedFile = await stat(path.join(shared, CONFIG));
  assert.equal(sharedFile.mode & 0o077, 0o044, "the shared fixture file is not owner-private");
  assert.equal(readCouncilProductionMode({ rootDir: shared }).status, "invalid");

  const repaired = setCouncilProductionMode({ rootDir, mode: "observe" });
  assert.equal(repaired.mode, "observe");
  assert.equal(readCouncilProductionMode({ rootDir }).status, "observe");
});

test("a version 2 protocol pin survives a mode change", async t => {
  const rootDir = await privateRoot(t);
  const digest = "a".repeat(64);
  await writeConfig(rootDir, JSON.stringify({ version: 2, mode: "observe", protocolDigest: digest }));
  const before = readCouncilProductionMode({ rootDir });
  assert.equal(before.protocolPinned, true);
  assert.equal(before.version, 2);

  setCouncilProductionMode({ rootDir, mode: "enforce", confirmEnforce: true });
  const onDisk = JSON.parse(await readFile(path.join(rootDir, CONFIG), "utf8"));
  assert.deepEqual(onDisk, { version: 2, mode: "enforce", protocolDigest: digest });
  assert.equal(readCouncilProductionMode({ rootDir }).protocolPinned, true);
});

test("the host route uses its own state root and never a requested one", async t => {
  const stateRoot = await privateRoot(t, "council-route-");
  const elsewhere = await privateRoot(t, "council-route-other-");
  const route = bootRoute(stateRoot);

  const read = plain(await route("readCouncilProductionMode", {}));
  assert.equal(read.ok, true);
  assert.equal(read.json.mode, "off");

  // A request can not point the mode at another folder.
  const elsewhereRoot = plain(await route("setCouncilProductionMode", { mode: "observe", rootDir: elsewhere }));
  assert.equal(elsewhereRoot.ok, false);
  assert.match(elsewhereRoot.error, /root is owned by the host/);
  assert.equal(readCouncilProductionMode({ rootDir: elsewhere }).mode, "off");

  // The mode is application-wide, so a chat scope is refused.
  const scoped = plain(await route("setCouncilProductionMode", { mode: "observe", conversationId: "chat-1" }));
  assert.equal(scoped.ok, false);
  assert.match(scoped.error, /application-wide/);

  // Enforce is never reached without the explicit confirmation.
  const unconfirmed = plain(await route("setCouncilProductionMode", { mode: "enforce" }));
  assert.equal(unconfirmed.ok, false);
  assert.match(unconfirmed.error, /explicit confirmation/);
  assert.equal(readCouncilProductionMode({ rootDir: stateRoot }).mode, "off");

  const written = plain(await route("setCouncilProductionMode", { mode: "observe" }));
  assert.equal(written.ok, true);
  assert.equal(written.json.mode, "observe");
  assert.equal(readCouncilProductionMode({ rootDir: stateRoot }).mode, "observe");
  assert.equal(readCouncilProductionMode({ rootDir: elsewhere }).mode, "off");

  const back = plain(await route("setCouncilProductionMode", { mode: "off" }));
  assert.equal(back.ok, true);
  assert.equal(back.json.mode, "off");
  assert.equal(back.json.previous, "observe");
  assert.equal(readCouncilProductionMode({ rootDir: stateRoot }).mode, "off");
});

test("the host route answers while ACP is off and refuses a mode it does not know", async t => {
  const stateRoot = await privateRoot(t, "council-route-off-");
  const route = bootRoute(stateRoot);
  const unknown = plain(await route("setCouncilProductionMode", { mode: "strict" }));
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /off, observe or enforce/);
  const enforced = plain(await route("setCouncilProductionMode", { mode: "enforce", confirmEnforce: true }));
  assert.equal(enforced.ok, true);
  assert.equal(enforced.json.mode, "enforce");
  assert.equal(readCouncilProductionMode({ rootDir: stateRoot }).mode, "enforce");
});
