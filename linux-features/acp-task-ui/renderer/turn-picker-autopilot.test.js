"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
const start = source.indexOf("function autopilotLaunchDraft(");
const end = source.indexOf("function loadTaskAutopilot(", start);
assert.ok(start >= 0 && end > start);
const draft = vm.runInNewContext("(" + source.slice(start, end).trim() + ")");
const access = {mode:"sandboxed", target:"read-only"};
const selected = {modelId:"small", effortId:"high", access};
const last = {root:"project", configs:[["agent", {modelId:"large", effortId:"low", access,
  alternatives:[selected]}]], settings:{preferences:{}}};
const row = {kind:"agent", modelId:"small", effortId:"high", accessMode:"ordinary", targetMode:"read-only",
  liveSessionCount:0, selected:true};
const control = {enabled:true, choices:[row]};
test("Autopilot stages just the selected unstarted choice without changing the last grant", () => {
  const next = draft(control, last, "project");
  assert.equal(next.configs[0][1].modelId, "small");
  assert.equal(next.configs[0][1].alternatives.length, 0);
  next.configs[0][1].access.target = "current-branch";
  assert.equal(selected.access.target, "read-only");
});
test("Autopilot never substitutes a project, missing choice or different access", () => {
  assert.equal(draft(control, last, "another"), null);
  assert.equal(draft(control, null, "project"), null);
  for (const change of [{pending:true},{error:"stale"},{enabled:false},{allowAllLapsed:true}])
    assert.equal(draft({...control,...change},last,"project"),null);
  for (const change of [{accessMode:"trusted-full-host"},{accessMode:"unknown"},{effortId:"low"},
    {selected:false},{toolNetworkDisabled:true},{deepSeekTeamwork:true},{targetMode:"current-branch"}])
    assert.equal(draft({...control,choices:[{...row,...change}]}, last,"project"),null);
});

test("a late Autopilot Send cannot label a draft with another project", () => {
  const begin = source.indexOf("function rememberAutopilotSend(");
  assert.ok(begin >= 0 && begin < start);
  const remember = vm.runInNewContext("(" + source.slice(begin, start).trim() + ")");
  const state = { projectRoot: "first" }, target = { projectRoot: "first" };
  const configs = [{ enabled: true }];
  remember(state, target, "first", configs, {});
  configs[0].enabled = false;
  assert.equal(target.autopilotLastSend.configs[0].enabled, true);
  state.projectRoot = "second";
  remember(state, target, "first", configs, {});
  assert.equal(target.autopilotLastSend.configs[0].enabled, true);
  remember(target, state, "first", configs, {});
  assert.equal(state.autopilotLastSend, undefined);
});
