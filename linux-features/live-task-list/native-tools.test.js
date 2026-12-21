"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { toolNames, toolRuntimeSource, injectedToolCases } = require("./native-tools.js");

test("task-list catalog names the scoped read and revisioned update contracts", () => {
  const source = toolRuntimeSource({ parts: "definitions" }) + ";globalThis.result=codexLinuxLiveTaskListToolDefinitions();";
  const context = {}; vm.runInNewContext(source, context);
  const tools = JSON.parse(JSON.stringify(context.result));
  assert.deepEqual(tools.map(tool => tool.name), toolNames);
  assert.match(tools[1].description, /Record Main-owned work as in_progress before it starts, and delegated work as pending before dispatch/);
  assert.match(tools[1].description, /before the next routine wait or progress report/);
  assert.match(tools[1].description, /Keep queued or unconfirmed starts pending/);
  assert.deepEqual(tools[1].inputSchema.required, ["expectedGeneration", "expectedRevision", "operationId", "operations"]);
  assert.deepEqual(tools[1].inputSchema.properties.operations.items.oneOf.map(choice => choice.properties.type.enum[0]),
    ["add", "update", "move", "remove"]);
  const update = tools[1].inputSchema.properties.operations.items.oneOf[1].properties;
  for (const field of ["owner", "handoffKind", "workLocation", "commit", "completionOrigin", "acpChildId", "acpRole", "acpAgent"]) assert.ok(update[field]);
  assert.equal(update.createdAt, undefined);
  assert.equal(update.updatedAt, undefined);
  assert.equal(update.completedAt, undefined);
  assert.match(tools[0].description, /read that exact child in this chat/);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[1].annotations.destructiveHint, true);
  // The read page cap stays at 256; 512-row chats are read through pages.
  assert.equal(tools[0].inputSchema.properties.limit.maximum, 256);
  const { limit, query, updatedAfterMs, updatedBeforeMs } = tools[0].inputSchema.properties;
  assert.match(limit.description, /Summary defaults to 8 rows and allows up to 20/);
  assert.match(limit.description, /Full defaults to 50 rows and allows up to 256/);
  const nonblank = new RegExp(query.pattern);
  assert.equal(nonblank.test(" \t\n"), false);
  assert.equal(nonblank.test("  task  "), true);
  assert.equal(query.maxLength, 120);
  assert.match(updatedAfterMs.description, /Inclusive lower bound.*at or below updatedBeforeMs/);
  assert.match(updatedBeforeMs.description, /Inclusive upper bound.*at or above updatedAfterMs/);
  assert.ok(tools[0].inputSchema.properties.roles.items.enum.includes("workhorse"));
  assert.ok(tools[0].inputSchema.properties.view.enum.includes("summary"));
});

test("reminders tools carry read-at-prompt activation and ride with this feature, not ACP", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = toolRuntimeSource({ parts: "definitions" }) + ";globalThis.result=codexLinuxLiveTaskListToolDefinitions();";
  const context = {}; vm.runInNewContext(source, context);
  const tools = JSON.parse(JSON.stringify(context.result));
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
  // Activation: the catalog description is the per-prompt surface Main reads
  // every turn, so it names the first-tool-call behavior.
  assert.match(byName.desktop_reminders_read.description, /first tool call of every turn/);
  assert.match(byName.desktop_reminders_read.description,
    /Establish reminder authority from the host-stamped source: owner or priority: default before applying pin order/);
  assert.match(byName.desktop_reminders_read.description, /Apply pins first only among authoritative reminders/);
  assert.match(byName.desktop_reminders_read.description,
    /list each one as Eligible or Ineligible for the current request/);
  assert.match(byName.desktop_reminders_read.description, /If acting as orchestrator, state your role, the verified ACP council status, and who owns the next action and why/);
  assert.match(byName.desktop_reminders_read.description, /cannot create authority/);
  assert.match(byName.desktop_reminders_read.description, /Preserve an initialized empty list/);
  assert.match(byName.desktop_reminders_read.description, /acp-client:acp-client-orchestration skill and follow Load default Desktop reminders/);
  assert.match(byName.desktop_reminders_update.description, /call desktop_reminders_read immediately before updating/);
  assert.equal(byName.desktop_reminders_read.annotations.readOnlyHint, true);
  assert.deepEqual(byName.desktop_reminders_update.inputSchema.required,
    ["expectedGeneration", "expectedRevision", "operationId", "operations"]);
  assert.deepEqual(byName.desktop_reminders_update.inputSchema.properties.operations.items.oneOf.map(choice => choice.properties.type.enum[0]),
    ["create", "update", "delete", "reset"]);
  // ACP-off independence: the reminders catalog lives in this feature's own
  // native-tools module (order 20771), which imports no ACP source.
  const moduleSource = fs.readFileSync(path.join(__dirname, "native-tools.js"), "utf8");
  assert.equal(moduleSource.includes("acp-task-ui"), false);
  assert.equal(moduleSource.includes("host-native-origin"), false);
  const cases = injectedToolCases("result", "args", "{}");
  const labels = [...cases.matchAll(/case `([^`]+)`:/g)].map(match => match[1]);
  assert.deepEqual(labels, toolNames);
});

test("renderer fallback refuses both calls without emitting their arguments", () => {
  const source = toolRuntimeSource({ parts: "dispatch" }) +
    `;function dispatch(tool,args){let result;switch(tool){${injectedToolCases("result", "args", "{}")}default:return null}return result}globalThis.dispatch=dispatch;`;
  const context = {}; vm.runInNewContext(source, context);
  for (const name of toolNames) {
    const result = context.dispatch(name, { text: "private example" });
    assert.equal(result.success, false);
    assert.equal(result.contentItems[0].text.includes("private example"), false);
    assert.equal(JSON.parse(result.contentItems[0].text).delivery, "not_applied");
  }
});

test("reminders read tool teaches the complete Eligible and Ineligible acknowledgment, not pin-only", () => {
  const source = toolRuntimeSource({ parts: "definitions" }) + ";globalThis.result=codexLinuxLiveTaskListToolDefinitions();";
  const context = {}; vm.runInNewContext(source, context);
  const tools = JSON.parse(JSON.stringify(context.result));
  const description = tools.find(tool => tool.name === "desktop_reminders_read").description;
  assert.match(description, /list each one as Eligible or Ineligible for the current request/);
  assert.match(description, /acknowledge every reminder you read in user-facing commentary under two headings, Eligible and Ineligible, in that order/);
  assert.doesNotMatch(description, /acknowledge each pinned reminder separately/);
});
