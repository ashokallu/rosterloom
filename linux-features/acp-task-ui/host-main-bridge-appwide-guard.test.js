"use strict";

// Proposed handoff test for the narrow app-wide ACP host guard.
// Run after applying integration/host-main-bridge-appwide-guard.diff:
//   node --test linux-features/acp-task-ui/host-main-bridge-appwide-guard.test.js
// While the guard is still only proposed, the preview runner loads the same
// module through checks/host-guard-preload.cjs so the source is transformed in
// memory without editing product files.

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const HERE = __dirname;
const ROOT = execFileSync("git", ["-C", HERE, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const FEATURE_DIR = path.join(ROOT, "linux-features", "acp-task-ui");
const { applyAcpHostMainBridgePatch } = require(path.join(FEATURE_DIR, "host-main-bridge.js"));

const bootstrap = [
  'exports.ids=[45],exports.modules={35575(e,t,r){"use strict";r.d(t,{V:()=>ViewMessageHandler});',
  "class ViewMessageHandler{hostId;windowManager;chunkedMessageSender;globalState;",
  "constructor(e,t,r){this.globalState=e,this.chunkedMessageSender=r}",
  'async handleMessage(e,t){switch(t.type){case"log-message":break;case"other":break}}}',
  "}};\n//# sourceMappingURL=early-bootstrap-45.js.map",
].join("");

test("app-wide ACP enable preserves startup priority and project context when fields are omitted", async (t) => {
  const feature = await fs.mkdtemp(path.join(os.tmpdir(), "acp-appwide-guard-"));
  t.after(() => fs.rm(feature, { recursive: true, force: true }));
  await fs.writeFile(path.join(feature, "host-runtime.mjs"), [
    "export function createStoredAcpActivityReader() { return {}; }",
    "export async function createAcpChildTaskRouter(options) {",
    "  return { async route(action) {",
    '    if (action === "eligibleAgents") return { ok: true, json: {',
    "      agents: [], startupPriorityKinds: options.startupPriorityKinds, projectRoot: options.projectRoot,",
    "    } };",
    '    return { ok: false, error: "unavailable" };',
    "  } };",
    "}",
  ].join("\n"));

  const main = {
    exports: {},
    process: { env: {
      CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR: feature,
      CODEX_LINUX_ACP_CHILD_TASK_ROOT: feature,
    } },
    Buffer,
    require(name) {
      if (name === "electron") return { app: { on() {}, quit() {} } };
      if (name === "node:module") return {};
      return require(name);
    },
  };
  main.require.cache = {};
  new vm.Script(applyAcpHostMainBridgePatch(bootstrap),
    { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).runInNewContext(main);
  const route = main.__codexLinuxAcpHostRouteV1;
  assert.equal(typeof route, "function");

  assert.equal((await route("setAcpStartupEnabled", {
    enabled: true, priorityKinds: ["codex", "claude"], projectRoot: "/work/project",
  })).ok, true);
  assert.equal((await route("setAcpStartupEnabled", { enabled: false })).ok, true);
  assert.equal((await route("setAcpStartupEnabled", { enabled: true })).ok, true);
  assert.equal((await route("setAcpStartupEnabled", {
    enabled: true, priorityKinds: ["gemini"], projectRoot: "/work/updated",
  })).ok, true);
  assert.equal((await route("setAcpStartupEnabled", { enabled: true })).ok, true);

  const loaded = await route("eligibleAgents", {});
  assert.equal(loaded.ok, true);
  assert.deepEqual(Array.from(loaded.json.startupPriorityKinds), ["gemini"]);
  assert.equal(loaded.json.projectRoot, "/work/updated");
});
