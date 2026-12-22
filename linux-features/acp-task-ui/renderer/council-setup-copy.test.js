"use strict";
// Draft for linux-features/acp-task-ui/renderer/, beside turn-picker.js. It loads the real renderer
// (./turn-picker.js) and the picker suite's fake DOM from ../test.js, so it cannot run from this scratch folder.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { acpTurnPickerFactory } = require("./turn-picker.js");

// The fake's querySelector calls the suite's top-level findNode, so that helper is sliced in beside it.
const suiteSource = fs.readFileSync(path.join(__dirname, "..", "test.js"), "utf8");
const fakeStart = suiteSource.indexOf("function fakePickerDocument(");
const fakeEnd = suiteSource.indexOf("\n}\n", fakeStart);
const findStart = suiteSource.indexOf("function findNode(");
const findEnd = suiteSource.indexOf("\n}\n", findStart);
assert.ok(fakeStart >= 0 && fakeEnd > fakeStart && findStart >= 0 && findEnd > findStart);
const fakePickerDocument = vm.runInNewContext("(function () {\n" + suiteSource.slice(findStart, findEnd + 2) + "\n" +
  suiteSource.slice(fakeStart, fakeEnd + 2) + "\nreturn fakePickerDocument;\n})()");

const ROSTERLOOM = "app_root=/opt/rosterloom", COMMUNITY = "app_root=/opt/codex-desktop";
const noticeSelector = (node) => node.attributes?.["data-acp-council-missing-warning"] !== undefined;
function find(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const found = find(child, predicate);
    if (found) return found;
  }
  return null;
}
function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}
function preorder(root, out = []) {
  for (const child of root.children || []) { out.push(child); preorder(child, out); }
  return out;
}
async function settle() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

// Mounts a project whose .codex-council is missing and returns the notice, with the clipboard stubbed.
async function withSetupNotice(projectRoot, body) {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge, Object.getOwnPropertyDescriptor(globalThis, "navigator")];
  const { document, Element } = fakePickerDocument();
  // writeClipboardText's textarea fallback needs a body, select() and execCommand.
  Element.prototype.select = function () {};
  document.body = new Element("body");
  document.execCommand = () => false;
  globalThis.document = document;
  const writes = [], clipboard = { mode: "ok" };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: {
    writeText: async (text) => { writes.push(text); if (clipboard.mode === "deny") throw new Error("denied"); } } } });
  const revision = "a".repeat(64);
  const agent = { kind: "muse", label: "Muse", eligible: true, status: "ready", catalogRevision: revision,
    runtimeRevision: revision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [{ id: "model-one", label: "Model", effortOptions: [{ id: "high", label: "High" }] }] };
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [agent],
    eligibleAgents: [{ kind: agent.kind, label: agent.label }], refreshEligibleAgents: async () => {},
    readTrustedHostRoutes: async () => ({ routes: [] }),
    projectCouncilPresence: async () => ({ present: false }),
    loadCouncilDefaults: async () => { throw new Error("no project council"); } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  try {
    picker.Entry({ jsx: (_, props) => props, taskId: "council-setup-task", projectRoot, submitKey: () => {} }).ref(mount);
    await settle(); await settle();
    await body({ mount, writes, clipboard, notice: () => find(mount, noticeSelector) });
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
    if (saved[2]) Object.defineProperty(globalThis, "navigator", saved[2]); else delete globalThis.navigator;
  }
}
const steps = (notice) => findAll(notice, (node) => node.attributes?.["data-acp-council-setup-step"] !== undefined);
const rootRows = (notice) => findAll(notice, (node) => node.attributes?.["data-acp-council-setup-root"] !== undefined);
const buttonIn = (node) => find(node, (child) => child.tagName === "button");
const statusIn = (node) => find(node, (child) => child.tagName === "output");

test("the missing-council notice puts Set app_root first, with both apps labeled and the guarded init second", async () => {
  await withSetupNotice("/work/project", async ({ notice }) => {
    assert.ok(notice(), "the notice is drawn for a project without .codex-council");
    assert.equal(notice().attributes.role, "note");
    assert.match(notice().textContent, /Set up project roles/);
    const [first, second, ...rest] = steps(notice());
    assert.equal(rest.length, 0);
    assert.deepEqual([first.attributes["data-acp-council-setup-step"], second.attributes["data-acp-council-setup-step"]], ["app-root", "init"]);
    assert.equal(first.attributes["aria-label"], "Step 1: Set app_root");
    assert.equal(second.attributes["aria-label"], "Step 2: Create the project council");
    assert.equal(first.attributes.role, "group");
    assert.equal(second.attributes.role, "group");
    assert.match(first.textContent, /^1\. Set app_root/);
    assert.match(second.textContent, /^2\. Create the project council/);
    assert.match(first.textContent, /Choose the app you are using\. Copy and run its assignment once in each new terminal\./);
    // The long shared note is not repeated here: the two rows already name both products.
    assert.doesNotMatch(notice().textContent, /Both can be installed|Set app_root once in each new terminal/);
    // Both products, in a fixed order, each labeled with its own name and its own exact assignment.
    const rows = rootRows(notice());
    assert.deepEqual(rows.map((row) => row.attributes["data-acp-council-setup-root"]), ["rosterloom", "community"]);
    assert.match(rows[0].textContent, /^Rosterloom/);
    assert.match(rows[1].textContent, /^ChatGPT Community/);
    assert.equal(find(rows[0], (n) => n.tagName === "code").textContent, ROSTERLOOM);
    assert.equal(find(rows[1], (n) => n.tagName === "code").textContent, COMMUNITY);
    // The assignments come before the init command in document order, and the init stays guarded.
    const order = preorder(notice());
    const initCode = find(second, (n) => n.tagName === "code");
    assert.ok(order.indexOf(find(rows[1], (n) => n.tagName === "code")) < order.indexOf(initCode));
    assert.match(initCode.textContent, /\$\{app_root:\?\}/);
    assert.match(initCode.textContent, /council-config\.mjs" --init "\$PWD"$/);
    assert.equal(findAll(notice(), (n) => n.tagName === "code" && /--init/.test(n.textContent)).length, 1);
  });
});

test("each app_root assignment and the init command have a named copy button with their own feedback", async () => {
  await withSetupNotice("/work/project", async ({ notice, writes }) => {
    const rows = rootRows(notice());
    const copies = rows.map(buttonIn);
    assert.deepEqual(copies.map((button) => button.attributes["aria-label"]),
      ["Copy app_root command for Rosterloom", "Copy app_root command for ChatGPT Community"]);
    assert.deepEqual(copies.map((button) => button.attributes["data-acp-focus"]),
      ["council-setup-copy-root-rosterloom", "council-setup-copy-root-community"]);
    const init = buttonIn(find(steps(notice())[1], (n) => n.attributes?.["data-acp-council-setup-command"] !== undefined));
    assert.equal(init.textContent, "Copy command");
    assert.equal(init.attributes["aria-label"], "Copy project council setup command");
    const names = [...copies, init].map((button) => button.attributes["aria-label"]);
    assert.equal(new Set(names).size, 3, "three distinct accessible names");
    for (const row of rows) assert.equal(statusIn(row).textContent, "", "no feedback before a copy");

    copies[0].fire("click"); await settle();
    assert.deepEqual(writes, [ROSTERLOOM]);
    assert.equal(statusIn(rows[0]).textContent, "Copied to clipboard.");
    assert.equal(statusIn(rows[1]).textContent, "", "the other app's feedback is untouched");
    copies[1].fire("click"); await settle();
    assert.deepEqual(writes, [ROSTERLOOM, COMMUNITY]);
    assert.equal(statusIn(rows[1]).textContent, "Copied to clipboard.");
    init.fire("click"); await settle();
    assert.equal(writes.length, 3);
    assert.match(writes[2], /\$\{app_root:\?\}.*council-config\.mjs" --init "\$PWD"$/);
    assert.equal(statusIn(steps(notice())[1]).textContent, "Command copied.");
  });
});

test("a refused copy says so and leaves every command selectable text", async () => {
  await withSetupNotice("/work/project", async ({ notice, clipboard, writes }) => {
    clipboard.mode = "deny";
    const rows = rootRows(notice());
    buttonIn(rows[0]).fire("click"); await settle();
    assert.equal(statusIn(rows[0]).textContent, "Copy failed. Select the text to copy it.");
    buttonIn(find(steps(notice())[1], (n) => n.attributes?.["data-acp-council-setup-command"] !== undefined)).fire("click"); await settle();
    assert.equal(statusIn(steps(notice())[1]).textContent, "Could not copy. Select the command to copy it.");
    assert.equal(writes.length, 2);
    // The commands remain ordinary code elements, not replaced by feedback or hidden.
    assert.equal(find(rows[0], (n) => n.tagName === "code").textContent, ROSTERLOOM);
    assert.equal(find(rows[1], (n) => n.tagName === "code").textContent, COMMUNITY);
    assert.equal(findAll(notice(), (n) => n.tagName === "code").length, 3);
  });
});

test("the notice never infers the app from the project folder and marks neither app as the default", async () => {
  const shapes = [];
  for (const projectRoot of ["/opt/rosterloom-work/project", "/opt/codex-desktop-work/project", "/home/someone/other"]) {
    await withSetupNotice(projectRoot, async ({ notice }) => {
      shapes.push(notice().textContent);
      for (const row of rootRows(notice())) {
        for (const node of [row, ...preorder(row)]) {
          for (const name of ["aria-current", "aria-selected", "aria-pressed", "data-acp-default", "checked"])
            assert.equal(node.attributes?.[name], undefined, name + " would imply a chosen app");
        }
      }
    });
  }
  assert.equal(shapes.length, 3);
  assert.equal(new Set(shapes).size, 1, "identical for every project path");
});

test("the notice reuses the shared app_root assignments and copy button instead of re-typing them", () => {
  const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
  const start = source.indexOf('el("strong", "Set up project roles")');
  const end = source.indexOf("function hideCouncilTooltip(", start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /APP_ROOT_ASSIGNMENTS\.forEach/);
  assert.match(block, /createHelpCopyButton\(/);
  assert.equal(/\/opt\//.test(block), false, "no app path is typed in the notice itself");
});
