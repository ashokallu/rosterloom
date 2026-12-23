"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const test = require("node:test");
const vm = require("node:vm");

const {
  PATCH_MARKER, TOOL_ACTIONS, applyAcpNativeAgentToolsSplitSources,
} = require("./host-agent-tools.js");
const { ROUTES } = require("./host-main-bridge.js");

const INITIAL = "app-initial-f1a2.js";
const SHARED = "app-shared-f1a2.js";
const EXECUTION = "execution-f1a2.js";
const REQUEST = { assetName: SHARED, exportName: "mft" };

// Minimal, syntactically valid 26.924-shaped chunks around the signed anchors.
function chunks({ executionImport = "$d as Ur", claimFunction = true } = {}) {
  const initial = `import{Z as j}from"./${SHARED}";var oHa,sHa;` +
    "function lHa(){return(lHa=t((()=>{wr(),oHa=`read_thread_terminal`,sHa={name:oHa,description:`Read the current app terminal output for this desktop thread. This tool takes no arguments.`,inputSchema:{type:`object`,properties:{},additionalProperties:!1}},cHa=$p({})})))()}" +
    "function uHa(e){return[Lte,sHa,...e?[Bza]:[]]}export{oHa as $d,uHa as $$};";
  const claim = "if(!await c5.dynamicToolCalls.tryClaimExecution({callId:s.callId,hostId:r,threadId:c,turnId:s.turnId}))return!1;";
  const shared = "async function JUr(e){let{hostId:r}=e,s=e.serverRequest.params,c=s.threadId;" +
    claim + (claimFunction ? "" : "return!0}async function Loader(e){") +
    `let v;({executeDynamicToolCallRequest:v}=await ce(()=>import(\`./${EXECUTION}\`),[],import.meta.url));return v(e)}` +
    "function mft(){}export{mft,Z};function Z(e){return e}";
  const execution = `import{RVt as j,Rtt as it}from"./${SHARED}";import{gf as q,${executionImport}}from"./${INITIAL}";var Bf;` +
    "async function If({scope:e,serverRequest:t,hostId:n,queryClient:r,signal:i,transport:a,callerSource:o=`codex`},{appServerManager:s,conversation:c}){" +
    "let{id:p,params:m}=t,{threadId:g,tool:_}=m,y={callId:m.callId},b;switch(_){case q:b=1;break;" +
    "case Ur:{let t=j(g);b=await du(m.arguments,e.get(it,t)??t);break}default:b=null}return b}" +
    "function Vf(){Bf=new Set([q,Ur,...tn])}Vf();export{If as executeDynamicToolCallRequest};";
  return {
    initial: { name: INITIAL, source: initial },
    shared: { name: SHARED, source: shared },
    execution: { name: EXECUTION, source: execution },
  };
}

function assertModule(source) {
  const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "--check"], { input: source, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function splitToolDefinitions() {
  const input = chunks();
  const boundary = input.shared.source.indexOf("function mft()");
  const loader = input.shared.source.slice(0, boundary);
  input.initial.source = loader + input.initial.source;
  input.shared.source = input.shared.source.slice(boundary);
  const result = quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST));
  assert.deepEqual(result.warnings, []);
  assert.ok(result.value);
  assertModule(result.value.initial);
  assertModule(result.value.execution);
  const start = result.value.initial.indexOf("function codexLinuxAcpToolDefinitions()");
  const end = result.value.initial.indexOf("function ", start + "function ".length);
  assert.ok(start >= 0 && end > start);
  const definitions = vm.runInNewContext(result.value.initial.slice(start, end) + ";codexLinuxAcpToolDefinitions()");
  return { definitions, input, loader };
}

test("native ACP send exposes explicit previous-scope replacement", () => {
  const { definitions } = splitToolDefinitions();
  const send = definitions.find(tool => tool.name === "acp_send_child_task");
  assert.equal(send.inputSchema.properties.replace_write_scope.type, "object");
  assert.equal(send.inputSchema.properties.replace_write_scope.required.join(","), "prefixes");
  assert.equal(send.inputSchema.properties.replace_write_scope.additionalProperties, false);
  assert.match(send.description, /replace_write_scope .*exact old scope/);
  const replaceDesc = send.inputSchema.properties.replace_write_scope.description;
  assert.match(replaceDesc, /changed task on an idle live eligible writer/i);
  assert.match(replaceDesc, /disjoint scope in write_scope with a fresh intent_id where supported before requesting Main/i);
  assert.match(replaceDesc, /Not for queued sends, scoped workspaces, resume or reopen/i);
  assert.match(replaceDesc, /never bypass access or self-approve/i);
});

test("native ACP send describes peer Critic edit scope and safe reassignment without stale report-only limits", () => {
  const { definitions } = splitToolDefinitions();
  const send = definitions.find(tool => tool.name === "acp_send_child_task");
  assert.doesNotMatch(send.description, /Critic writes only its own report/i);
  assert.doesNotMatch(send.description, /Critic is report-only/i);
  assert.match(send.description, /Critic has the same edit options as peers within the current grant and assigned paths/);
  assert.match(send.description, /report-only assignment is not a permanent role limit/);
  assert.match(send.description, /runtime permissions, independent review and judge lineage rules, and explicit task-specific restrictions still apply/);
  assert.match(send.description, /For a changed task, check idle writer eligibility and use replace_write_scope \(exact old scope\) with disjoint write_scope and fresh intent_id where supported before requesting Main/);
  assert.match(send.description, /never bypass access or self-approve/);
  assert.match(send.description, /Read-only sessions cannot become writers/);
});

test("native ACP tools bind the unique claimed loader after it moves to app-initial", () => {
  const { definitions, input, loader } = splitToolDefinitions();
  const grant = definitions.find(tool => tool.name === "acp_get_turn_grant");
  assert.match(grant.description, /At task start, inspect this turn's exact ACP agent\/model\/effort grants/);
  assert.match(grant.description, /Refresh on turn or selection changes; the host checks each send/);
  assert.match(grant.description, /An auto-approved selected council expresses owner intent unless directed otherwise/);
  assert.match(grant.description, /Approve dispatches; Decline means Main acts directly; Give feedback revises the plan/);
  assert.match(grant.description, /Silence and dismissal grant nothing/);
  assert.match(grant.description, /Unknown seats are not rejections; recheck grant and readiness for dispatch/);
  const send = definitions.find(tool => tool.name === 'acp_send_child_task');
  assert.equal(send.inputSchema.properties.refresh_workspace.type, 'boolean');
  assert.match(send.inputSchema.properties.refresh_workspace.description, /keeping the same session/);
  // Plan approval covers unassigned agents as well as roles, so the text names no council.
  assert.match(send.description, /If autoApprovePlans:true, proceed within the grant/);
  assert.match(send.description, /Unassigned tuples use the granted access and the same round-plan approval rule as roles/);
  assert.match(send.description, /explicit owner approval via request_user_decision in approval mode/);
  assert.match(send.description, /Decline means Main handles the task directly without ACP dispatch/);
  assert.match(send.description, /Give feedback is Revise; amend the plan and ask again/);
  assert.match(send.description, /Integrate replies before handoff; answer status questions briefly and continue/);
  assert.match(send.description, /Silence or low CPU does not justify a fresh retry/);
  const prepare = definitions.find(tool => tool.name === "acp_prepare_child_transfer");
  const dispatch = definitions.find(tool => tool.name === "acp_dispatch_child_transfer");
  assert.equal(prepare.inputSchema.properties.write_scope.type, "object");
  assert.equal(dispatch.inputSchema.properties.write_scope.type, "object");
  assert.equal(dispatch.inputSchema.properties.intent_id.type, "string");
  assert.equal(definitions.find(tool => tool.name === "acp_settle_child_transfer").inputSchema.properties.intent_id.type, "string");
  input.shared.source = loader + input.shared.source;
  assert.equal(quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST)).value, null);
});

function quietly(callback) {
  const warn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    return { value: callback(), warnings };
  } finally {
    console.warn = warn;
  }
}

test("ACP tool bridge forwards exact host codes, uncertainty and diagnostic references", async () => {
  const { value: patched } = quietly(() => applyAcpNativeAgentToolsSplitSources(chunks(), REQUEST));
  const context = vm.createContext({});
  const markerStart = patched.execution.indexOf(`/*${PATCH_MARKER}*/`);
  assert.ok(markerStart >= 0);
  vm.runInContext(patched.execution.slice(markerStart,
    patched.execution.indexOf("async function If(")), context);
  context.hostFailure = { ok: false, error: "The provider operation did not complete.", code: "REQUEST_TIMEOUT",
    childId: "ct_exact", delivery: "uncertain", failure: { cleanupComplete: false, completeness: "INCOMPLETE" },
    nextAction: "Read ct_exact; do not replay dispatch.", errorTextComplete: true, diagnosticTextOmitted: true,
    details: { childId: "ct_exact", sha256: "a".repeat(64), bytes: 123, complete: false },
    report: "ACP send refused (REQUEST_TIMEOUT).", display: { title: "Refused", body: null } };
  vm.runInContext("codexLinuxAcpRequest=async()=>async()=>hostFailure", context);
  const result = await vm.runInContext('codexLinuxAcpToolCall("codexGrant",{},' +
    '{hostId:"local",threadId:"parent",turnId:"turn",callId:"call"})', context);
  const body = JSON.parse(result.contentItems[0].text);
  assert.equal(Object.keys(body)[0], "report");
  assert.equal(body.report, context.hostFailure.report);
  assert.deepEqual(body.display, context.hostFailure.display);
  assert.equal(body.code, "REQUEST_TIMEOUT"); assert.equal(body.childId, "ct_exact");
  assert.equal(body.delivery, "uncertain"); assert.equal(body.failure.cleanupComplete, false);
  assert.deepEqual(body.details, context.hostFailure.details); assert.equal(body.diagnosticTextOmitted, true);
  assert.equal(body.nextAction, context.hostFailure.nextAction);
});

test("ACP observe forwards one grouped wait and rejects ambiguous or duplicate children", async () => {
  const { value: patched } = quietly(() => applyAcpNativeAgentToolsSplitSources(chunks(), REQUEST));
  const context = vm.createContext({});
  const markerStart = patched.execution.indexOf(`/*${PATCH_MARKER}*/`);
  vm.runInContext(patched.execution.slice(markerStart, patched.execution.indexOf("async function If(")), context);
  vm.runInContext('codexLinuxAcpRequest=async()=>async(_route,request)=>{globalThis.captured=request.params;return {ok:true,json:{observations:[],wakeReason:"timeout"}}}', context);
  const source = '{hostId:"local",threadId:"parent",turnId:"turn",callId:"call"}';
  const call = input => vm.runInContext(`codexLinuxAcpToolCall("codexObserve",${JSON.stringify(input)},${source})`, context);
  const result = await call({ child_ids: ["ct_first", "ct_second"], until_ready: true, wait_seconds: 600 });
  assert.equal(result.success, true);
  assert.equal(JSON.parse(result.contentItems[0].text).wakeReason, "timeout");
  assert.deepEqual(Array.from(context.captured.childIds), ["ct_first", "ct_second"]);
  assert.equal(context.captured.mode, "observe");
  assert.equal(context.captured.untilReady, true);
  assert.equal(context.captured.waitSeconds, 600);
  assert.equal((await call({ child_ids: ["ct_first"], until_ready: true })).success, true);
  assert.equal(context.captured.waitSeconds, undefined, "the host chooses the model-specific wait window");
  for (const input of [
    { child_id: "ct_first", child_ids: ["ct_second"], until_ready: true, wait_seconds: 600 },
    { child_ids: ["ct_first", "ct_first"], until_ready: true, wait_seconds: 600 },
    { child_ids: ["ct_first"], until_ready: true, wait_seconds: 600, cursor: "bad" },
  ]) assert.equal((await call(input)).success, false);
});

test("ACP read keeps the complete-read export host-chosen through the real schema and route", async () => {
  const { value: patched } = quietly(() => applyAcpNativeAgentToolsSplitSources(chunks(), REQUEST));
  const start = patched.initial.indexOf("function codexLinuxAcpToolDefinitions()");
  const end = patched.initial.indexOf("function ", start + "function ".length);
  assert.ok(start >= 0 && end > start);
  const definitions = vm.runInNewContext(patched.initial.slice(start, end) + ";codexLinuxAcpToolDefinitions()");
  const readChild = definitions.find(tool => tool.name === "acp_read_child_task");
  const observeChild = definitions.find(tool => tool.name === "acp_observe_child_task");
  assert.equal(readChild.inputSchema.additionalProperties, false);
  for (const key of ["complete", "prompt_message_id", "max_reply_bytes",
    "artifact_sha256", "artifact_bytes", "artifact_offset"]) {
    assert.ok(Object.hasOwn(readChild.inputSchema.properties, key), key);
  }
  for (const key of ["path", "output_path", "outputPath", "export"]) {
    assert.equal(Object.hasOwn(readChild.inputSchema.properties, key), false,
      `${key} must not accept a caller-selected artifact destination`);
  }
  assert.match(readChild.description, /export\.artifact\.path/);
  assert.match(readChild.description, /history_view messages reads journal/);
  assert.match(observeChild.description, /final UTF-8 size/);

  const context = vm.createContext({});
  const markerStart = patched.execution.indexOf(`/*${PATCH_MARKER}*/`);
  vm.runInContext(patched.execution.slice(markerStart, patched.execution.indexOf("async function If(")), context);
  vm.runInContext('codexLinuxAcpRequest=async()=>async(route,request)=>{globalThis.captured={route,params:request.params};' +
    'return {ok:true,json:{ok:true,observation:{childId:"ct_child",finalSize:{bytes:3,sha256:"' +
    "a".repeat(64) + '"} ,verdict:{applicable:true,status:"stable"}}}}}', context);
  const source = '{hostId:"local",threadId:"parent",turnId:"turn",callId:"call"}';
  const input = { child_id: "ct_child", complete: true, prompt_message_id: "m_prompt",
    max_reply_bytes: 48000, export: true, path: "/tmp/caller.md",
    output_path: "/tmp/caller-2.md", outputPath: "/tmp/caller-3.md" };
  const result = await vm.runInContext('codexLinuxAcpToolCall("codexRead",' +
    JSON.stringify(input) + "," + source + ")", context);
  assert.equal(result.success, true);
  const body = JSON.parse(result.contentItems[0].text);
  assert.equal(body.observation.finalSize.bytes, 3);
  assert.equal(body.observation.verdict.status, "stable");
  assert.equal(context.captured.route, ROUTES.codexRead);
  assert.equal(context.captured.params.complete, true);
  assert.equal(context.captured.params.promptMessageId, "m_prompt");
  assert.equal(context.captured.params.maxReplyBytes, 48000);
  for (const key of ["path", "outputPath", "export", "output_path"]) {
    assert.equal(Object.hasOwn(context.captured.params, key), false,
      `${key} must not reach the host read route`);
  }
});

test("ACP model refresh forwards only an exact agent kind through the native bridge", async () => {
  const { value: patched } = quietly(() => applyAcpNativeAgentToolsSplitSources(chunks(), REQUEST));
  const context = vm.createContext({});
  const markerStart = patched.execution.indexOf(`/*${PATCH_MARKER}*/`);
  vm.runInContext(patched.execution.slice(markerStart, patched.execution.indexOf("async function If(")), context);
  vm.runInContext('codexLinuxAcpRequest=async()=>async(_route,request)=>{globalThis.captured=request.params;return {ok:true,json:{grantMatches:false}}}', context);
  const source = '{hostId:"local",threadId:"parent",turnId:"turn",callId:"call"}';
  const ok = await vm.runInContext(`codexLinuxAcpToolCall("codexRefreshAgentModels",{agent_kind:"claude-code"},${source})`, context);
  assert.equal(ok.success, true);
  assert.equal(context.captured.kind, 'claude-code');
  assert.equal(context.captured.sourceTurnId, 'turn');
  const missing = await vm.runInContext(`codexLinuxAcpToolCall("codexRefreshAgentModels",{},${source})`, context);
  assert.equal(missing.success, false);
});

test("26.924 ACP tools advertise from app-initial and dispatch from the execution chunk", () => {
  const input = chunks();
  for (const chunk of Object.values(input)) assertModule(chunk.source);
  const { value: patched, warnings } = quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST));
  assert.deepEqual(warnings, []);
  assertModule(patched.initial);
  assertModule(patched.execution);
  for (const source of [patched.initial, patched.execution]) assert.equal(source.split(PATCH_MARKER).length - 1, 1);
  assert.match(patched.initial, /,sHa,\.\.\.codexLinuxAcpToolDefinitions\(\),\.\.\./u);
  assert.equal(patched.initial.includes("codexLinuxAcpToolCall"), false);
  assert.equal(patched.execution.includes("function codexLinuxAcpToolDefinitions"), false);
  assert.match(patched.execution, /Bf=new Set\(\[q,Ur,\.\.\.tn,\.\.\.codexLinuxAcpToolNames\(\)\]\)/u);
  // The runtime lands at top level ahead of the exported dispatcher.
  assert.ok(patched.execution.indexOf(PATCH_MARKER) < patched.execution.indexOf("async function If("));
  const context = "{threadId:g,turnId:m.turnId,hostId:n,callId:m.callId,signal:i}";
  for (const action of TOOL_ACTIONS) {
    assert.ok(patched.execution.includes(`b=await codexLinuxAcpToolCallWithAbort(${JSON.stringify(action)},m.arguments,${context});`), action);
  }
  assert.ok(patched.execution.includes(`import(${JSON.stringify(`./${SHARED}`)})`));
  const again = quietly(() => applyAcpNativeAgentToolsSplitSources({
    ...input,
    initial: { ...input.initial, source: patched.initial },
    execution: { ...input.execution, source: patched.execution },
  }, REQUEST));
  assert.equal(again.value, null);
  assert.deepEqual(again.warnings, []);
});

test("ACP claim binds its own execution import when legacy service imports the same chunk", () => {
  const input = chunks();
  input.shared.source = input.shared.source.replace(
    "function mft()",
    `async function legacy(){return import(\`./${EXECUTION}\`)}function mft()`,
  );
  input.execution.source = input.execution.source.replace(
    "export{If as executeDynamicToolCallRequest}",
    "function legacyBridge(){}export{If as executeDynamicToolCallRequest,legacyBridge}",
  );
  const { value: patched, warnings } = quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST));
  assert.ok(patched);
  assert.deepEqual(warnings, []);
  assertModule(patched.initial);
  assertModule(patched.execution);
});

test("26.924 ACP split patch fails closed when the cross-chunk identity chain breaks", () => {
  for (const [label, input] of [
    ["execution imports a different app-initial export", chunks({ executionImport: "$$ as Ur" })],
    ["claim and lazy import are in different functions", chunks({ claimFunction: false })],
  ]) {
    const { value, warnings } = quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST));
    assert.equal(value, null, label);
    assert.match(warnings.join("\n"), /do not share one claimed dispatcher/u, label);
  }
  const partial = chunks();
  partial.initial.source = `/*${PATCH_MARKER}*/${partial.initial.source}`;
  const { value, warnings } = quietly(() => applyAcpNativeAgentToolsSplitSources(partial, REQUEST));
  assert.equal(value, null);
  assert.match(warnings.join("\n"), /incomplete/u);
});

test("an applied ACP split patch requires each case label bound to its own action", () => {
  const input = chunks();
  const patched = quietly(() => applyAcpNativeAgentToolsSplitSources(input, REQUEST)).value;
  const rerun = (execution) => quietly(() => applyAcpNativeAgentToolsSplitSources({
    ...input,
    initial: { ...input.initial, source: patched.initial },
    execution: { ...input.execution, source: execution },
  }, REQUEST));
  assert.deepEqual(rerun(patched.execution).warnings, []);
  const renamed = patched.execution.replace("case `acp_send_child_task`:", "case `acp_send_child_task_v2`:");
  const swapped = patched.execution
    .replace("case `acp_send_child_task`:", "case `codexLinuxSwap`:")
    .replace("case `acp_cancel_child_task`:", "case `acp_send_child_task`:")
    .replace("case `codexLinuxSwap`:", "case `acp_cancel_child_task`:");
  for (const [label, execution] of [["renamed", renamed], ["swapped", swapped]]) {
    assert.notEqual(execution, patched.execution, label);
    const { value, warnings } = rerun(execution);
    assert.equal(value, null, label);
    assert.match(warnings.join("\n"), /Existing ACP native tool patch is incomplete/u, label);
  }
});

test("ACP read forwards a bounded recent-message request", async () => {
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  let captured;
  const context = vm.createContext({ requestFixture: { post: async (_route, value) => {
    captured = value.params;
    return { ok: true, json: { ok: true, report: "ok" } };
  } } });
  const source = toolRuntimeSource({ requestBinding: "requestFixture", requestExportName: "post", routes: { codexRead: "read" } });
  const call = vm.runInContext(source + ";codexLinuxAcpToolCall", context);
  const definitions = vm.runInContext(source + ";codexLinuxAcpToolDefinitions()", vm.createContext({ requestFixture: {} }));
  const readSchema = definitions.find((item) => item.name === "acp_read_child_task").inputSchema.properties;
  assert.ok(readSchema.history_view.enum.includes("messages"));
  assert.equal(readSchema.max_reply_bytes.maximum, 65536);
  const result = await call("codexRead", { child_id: "example", history_view: "messages", history_limit: 3,
    message_actor: "agent", max_reply_bytes: 48000 },
    { hostId: "local", threadId: "example", turnId: "example", callId: "example" });
  assert.equal(result.success, true, JSON.parse(result.contentItems[0].text).code ?? "read bridge refused");
  assert.equal(captured.historyView, "messages");
  assert.equal(captured.historyLimit, 3);
  assert.equal(captured.messageActor, "agent");
  assert.equal(captured.maxReplyBytes, 48000);
  const invalid = await call("codexRead", { child_id: "example", max_reply_bytes: 65537 },
    { hostId: "local", threadId: "example", turnId: "example", callId: "example" });
  assert.equal(invalid.success, false);
  assert.equal(JSON.parse(invalid.contentItems[0].text).code, "invalid_max_reply_bytes");
});

test("ACP native list and read tools expose exact role filters and transcript-free preflight", async () => {
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  const captured = [];
  const requestFixture = { post: async (_route, value) => {
    captured.push(value.params);
    return { ok: true, json: { ok: true, report: "ok" } };
  } };
  const source = toolRuntimeSource({ requestBinding: "requestFixture", requestExportName: "post",
    routes: { codexRead: "read", codexList: "list", codexCheckFailedTurns: "check-failed-turns" } });
  const call = vm.runInContext(source + ";codexLinuxAcpToolCall", vm.createContext({ requestFixture }));
  const origin = { hostId: "local", threadId: "example", turnId: "example", callId: "example" };
  const definitions = vm.runInContext(source + ";codexLinuxAcpToolDefinitions()", vm.createContext({ requestFixture: {} }));
  const list = definitions.find(item => item.name === "acp_list_child_tasks").inputSchema.properties;
  assert.ok(list.roles.items.enum.includes("workhorse"));
  assert.ok(list.view.enum.includes("summary"));
  const filtered = await call("codexList", { view: "summary", roles: ["workhorse"], statuses: ["idle"],
    agent_kinds: ["codex-acp"], activity_before_ms: 100, sort: "activity" }, origin);
  assert.equal(filtered.success, true);
  assert.equal(captured[0].roles[0], "workhorse");
  assert.equal(captured[0].agentKinds[0], "codex-acp");
  assert.equal(captured[0].statuses[0], "idle");
  assert.equal(captured[0].activityBeforeMs, 100);
  const preflight = await call("codexRead", { child_id: "example", session_preflight: true }, origin);
  assert.equal(preflight.success, true);
  assert.equal(captured[1].sessionPreflight, true);
  const failures = definitions.find(item => item.name === "acp_check_failed_turns");
  assert.equal(failures.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(failures.inputSchema.properties), ["limit", "offset"]);
  const check = await call("codexCheckFailedTurns", { limit: 4, offset: 2, turn_scope: "all" }, origin);
  assert.equal(check.success, true);
  assert.equal(captured[2].limit, 4);
  assert.equal(captured[2].offset, 2);
  assert.equal(captured[2].turnScope, undefined);
});

test("ACP queued-follow-up management forwards exact child, message, action, text and edit revision", async () => {
  const { toolRuntimeSource } = require("./host-agent-tools.js");
  let captured;
  const context = vm.createContext({ requestFixture: { post: async (route, value) => {
    captured = { route, params: value.params };
    if (value.params.action === "read") {
      return { ok: true, json: { ok: true, childId: "example", messageId: "m_1", text: "full queued words",
        textBytes: 17, textComplete: true, revision: "rev-exact-read" } };
    }
    if (value.params.action === "delete") {
      return { ok: true, json: { ok: true, deleted: true, childId: "example", messageId: "m_1" } };
    }
    return { ok: true, json: { ok: true, edited: true, childId: "example", messageId: "m_1",
      revision: "rev-exact-edit" } };
  } } });
  const source = toolRuntimeSource({ requestBinding: "requestFixture", requestExportName: "post", routes: { codexManageQueued: "manage" } });
  const call = vm.runInContext(source + ";codexLinuxAcpToolCall", context);
  const definitions = vm.runInContext(source + ";codexLinuxAcpToolDefinitions()", vm.createContext({ requestFixture: {} }));
  const manage = definitions.find((item) => item.name === "acp_manage_queued_followup");
  assert.ok(manage, "the queued management tool is registered");
  assert.match(manage.description, /Edit, delete or read one exact queued follow-up/);
  assert.match(manage.description, /Read returns full text/);
  assert.match(manage.description, /Sending or uncertain messages refuse/);
  // The exact-revision edit boundary is exposed in the tool schema.
  const expectedRevisionSchema = manage.inputSchema.properties.expected_revision;
  assert.equal(expectedRevisionSchema?.type, "string");
  assert.equal(expectedRevisionSchema.minLength, 1);
  assert.equal(expectedRevisionSchema.maxLength, 128);
  assert.match(expectedRevisionSchema.description, /Required for edit/);
  assert.match(expectedRevisionSchema.description, /exact revision returned by a full-text queued-message read/);
  assert.match(expectedRevisionSchema.description, /read and delete ignore this field/);

  const source_ = () => ({ hostId: "local", threadId: "example", turnId: "example", callId: "example" });
  const edited = await call("codexManageQueued", { child_id: "example", message_id: "m_1",
    action: "edit", message: "edited words", expected_revision: "rev-exact-read" }, source_());
  assert.equal(edited.success, true, JSON.parse(edited.contentItems[0].text).code ?? "manage bridge refused");
  assert.equal(captured.route, "manage");
  assert.deepEqual(captured.params.childId, "example");
  assert.deepEqual(captured.params.messageId, "m_1");
  assert.deepEqual(captured.params.action, "edit");
  assert.deepEqual(captured.params.message, "edited words");
  assert.equal(captured.params.expectedRevision, "rev-exact-read",
    "the edit carries the exact revision returned by the full-text read");
  assert.equal(Object.hasOwn(captured.params, "expected_revision"), false,
    "only the camelCase host parameter crosses the bridge");

  const readResult = await call("codexManageQueued", { child_id: "example", message_id: "m_1",
    action: "read" }, source_());
  assert.equal(readResult.success, true, JSON.parse(readResult.contentItems[0].text).code ?? "read bridge refused");
  assert.equal(captured.params.action, "read");
  assert.equal(captured.params.message, undefined);
  assert.equal(captured.params.expectedRevision, undefined, "read stays unchanged and ignores the field");
  const readBody = JSON.parse(readResult.contentItems[0].text);
  assert.equal(readBody.text, "full queued words");
  assert.equal(readBody.revision, "rev-exact-read", "the full-text read revision reaches the caller");

  const deleted = await call("codexManageQueued", { child_id: "example", message_id: "m_1",
    action: "delete", expected_revision: "rev-exact-read" }, source_());
  assert.equal(deleted.success, true, JSON.parse(deleted.contentItems[0].text).code ?? "delete bridge refused");
  assert.equal(captured.params.action, "delete");
  assert.equal(captured.params.expectedRevision, undefined, "delete stays unchanged and ignores the field");
  const unchangedDelete = await call("codexManageQueued", { child_id: "example", message_id: "m_1",
    action: "delete" }, source_());
  assert.equal(unchangedDelete.success, true, "delete still works without a revision");

  for (const [args, code] of [
    [{ child_id: "example", message_id: "m_1", action: "move", message: "x" }, "invalid_queued_action"],
    [{ child_id: "example", message_id: "m_1", action: "edit", message: "  ",
      expected_revision: "rev-exact-read" }, "invalid_queued_edit"],
    [{ child_id: "example", message_id: "m_1", action: "edit", message: "edited words" },
      "expected_revision_required"],
    [{ child_id: "example", message_id: "m_1", action: "edit", message: "edited words",
      expected_revision: "" }, "invalid_expected_revision"],
    [{ child_id: "example", message_id: "m_1", action: "edit", message: "edited words",
      expected_revision: "x".repeat(129) }, "invalid_expected_revision"],
    [{ child_id: "example", action: "delete" }, "message_id_required"],
  ]) {
    const refused = await call("codexManageQueued", args, source_());
    assert.equal(refused.success, false);
    assert.equal(JSON.parse(refused.contentItems[0].text).code, code);
  }
});
