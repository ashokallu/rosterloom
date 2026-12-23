"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const manifest = require("./feature.json");
const descriptors = require("./patch.js");
const {
  AUTOMATION_SCHEDULE_ASSET_NEEDLES,
  applyAutomationScheduleMultiTimePatch,
  matchesAutomationScheduleContract,
} = require("../../scripts/patches/impl/automation-schedule.js");
const {
  applyAutomationUpdateEagerToolPatch,
  matchesAutomationUpdateEagerToolContract,
} = require("./eager-update.js");
const {
  AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES,
  CREATE_MAPPER_MARKER,
  PAUSED_CREATE_MARKER,
  applyAutomationPausedCreatePatch,
  findAutomationPausedCreateBundle,
  matchesAutomationCreateMapperStatusContract,
  patchAutomationCreateMapperStatus,
  patchAutomationPausedCreateSource,
} = require("./paused-create.js");
const {
  AUTOMATION_READ_PROJECTION_ASSET_NEEDLES,
  AUTOMATION_READ_PROJECTION_MARKER,
  AUTOMATION_READ_VIEW_MARKER,
  applyAutomationReadProjectionPatch,
  applyAutomationReadViewPatch,
  matchesAutomationReadProjectionContract,
  matchesAutomationReadViewContract,
} = require("./read-projection.js");

function automationCreateMapperFixture(functionName = "fWn") {
  return `function ${functionName}(e,t){return e.kind===\`heartbeat\`?{kind:\`heartbeat\`,name:e.name??\`\`,prompt:e.prompt??\`\`,targetThreadId:e.targetThreadId??t,model:null,reasoningEffort:null,rrule:e.rrule??\`\`}:{kind:\`cron\`,name:e.name??\`\`,prompt:e.prompt??\`\`,projectId:e.projectId??null,executionEnvironment:\`local\`,localEnvironmentConfigPath:null,model:e.model??null,reasoningEffort:e.reasoningEffort??null,rrule:e.rrule??\`\`}}`;
}

function automationCreateFixture(functionName = "vP") {
  return `function ${functionName}(e,t=[]){if(!RN())return null;let n=e.kind===\`cron\`&&e.pluginTemplateId?.trim()||null;if(e.kind===\`heartbeat\`&&_P({threadId:e.targetThreadId})!=null)throw Error(th);let r=Date.now(),i=gh(e.rrule),a=e.model?.trim()||null,o=e.reasoningEffort,s=WN(e.name),c=oP({automation:{id:s,kind:e.kind,rrule:i},now:r});if(c==null)throw Error(nh);let l=e.kind===\`cron\`&&\`cwds\`in e?e.cwds:null,u=e.kind===\`cron\`&&\`projectId\`in e?e.projectId:null,d=e.kind===\`heartbeat\`?{id:s,kind:\`heartbeat\`,name:e.name,prompt:e.prompt,status:\`ACTIVE\`,targetThreadId:e.targetThreadId,model:a,reasoningEffort:o,rrule:i,nextRunAt:c,lastRunAt:null,createdAt:r,updatedAt:r}:{id:s,kind:\`cron\`,pluginTemplateId:n,name:e.name,prompt:e.prompt,status:\`ACTIVE\`,target:l==null?u==null?{type:\`projectless\`}:{type:\`project\`,projectId:u}:null,cwds:l??t,executionEnvironment:_h(e.executionEnvironment),model:a,reasoningEffort:o,rrule:i,nextRunAt:c,lastRunAt:null,createdAt:r,updatedAt:r};return QN(d),IN({automation:d,nextRunAt:c,lastRunAt:null}),d}`;
}

function nativePausedAutomationCreateFixture(functionName = "IF") {
  return `function ${functionName}(e,t=[],n){if(!QP())return null;let r=e.kind===\`cron\`&&e.pluginTemplateId?.trim()||null;if(e.kind===\`heartbeat\`&&e.status!==\`PAUSED\`&&FF({threadId:e.targetThreadId})!=null)throw Error(M_);let i=Date.now(),a=B_(e.rrule),o=e.model?.trim()||null,s=e.reasoningEffort,c=iF(e.name),l=wF({automation:{id:c,kind:e.kind,rrule:a},now:i});if(l==null)throw Error(N_);let u=e.status===\`PAUSED\`?null:l,d=e.kind===\`cron\`&&\`cwds\`in e?e.cwds:null,f=e.kind===\`cron\`&&\`projectId\`in e?e.projectId:null,p=e.kind===\`heartbeat\`?{id:c,kind:\`heartbeat\`,name:e.name,prompt:e.prompt,status:e.status??\`ACTIVE\`,targetThreadId:e.targetThreadId,model:o,reasoningEffort:s,rrule:a,nextRunAt:u,lastRunAt:null,createdAt:i,updatedAt:i}:{id:c,kind:\`cron\`,pluginTemplateId:r,name:e.name,prompt:e.prompt,status:e.status??\`ACTIVE\`,target:d==null?f==null?{type:\`projectless\`}:{type:\`project\`,projectId:f}:null,cwds:d??t,executionEnvironment:V_(e.executionEnvironment),model:o,reasoningEffort:s,rrule:a,nextRunAt:u,lastRunAt:null,createdAt:i,updatedAt:i};return n?.persist!==!1&&(gF(p),XP({automation:p,nextRunAt:u,lastRunAt:null})),p}`;
}

function nativeStatusMapperFixture(functionName = "Pbn") {
  return `function ${functionName}(e,t){return e.kind===\`heartbeat\`?{kind:\`heartbeat\`,name:e.name??\`\`,prompt:e.prompt??\`\`,status:e.status,targetThreadId:e.targetThreadId??t,model:null,reasoningEffort:null,rrule:e.rrule??\`\`}:{kind:\`cron\`,name:e.name??\`\`,prompt:e.prompt??\`\`,status:e.status,projectId:e.projectId??null,executionEnvironment:\`local\`,localEnvironmentConfigPath:null,model:e.model??null,reasoningEffort:e.reasoningEffort??null,rrule:e.rrule??\`\`}}`;
}

const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");

// Rspack/SWC chunk shape: module factories inside `__webpack_modules__`.
const chunk = (...modules) =>
  "export const __rspack_esm_id=24191;export const __rspack_esm_ids=[24191];" +
  `export const __webpack_modules__={${modules.join(",")}};`;

function loadChunkModules(source, globals) {
  const start = source.indexOf("__webpack_modules__=") + "__webpack_modules__=".length;
  const names = Object.keys(globals);
  return new Function(...names, `return ${source.slice(start, source.lastIndexOf(";"))}`)(
    ...names.map((name) => globals[name]),
  );
}

test("automation-extensions is disabled by default and owns all optional content-located patches", () => {
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(
    descriptors.map(({ id }) => id),
    [
      "multi-time-rrule",
      "paused-create-status",
      "paused-create-tool-mapper",
      "automation-read-view-handler",
      "automation-read-projection",
      "eager-automation-update",
    ],
  );
  assert.ok(descriptors.every(({ ciPolicy }) => ciPolicy === "optional"));
  assert.ok(descriptors.some(({ phase }) => phase === "webview-asset"));
  assert.ok(descriptors.filter(({ phase }) => phase === "webview-asset")
    .every(({ assetNeedles, pattern, assetPattern }) =>
      (Array.isArray(assetNeedles) && assetNeedles.length > 0)
      || pattern != null
      || assetPattern != null));
});

test("automation creation preserves only the closed PAUSED request and clears next-run state", () => {
  const source = automationCreateFixture();
  const result = patchAutomationPausedCreateSource(source);
  assert.equal(result.matched, 1);
  assert.equal(result.changed, 1);
  assert.equal(result.source.split(PAUSED_CREATE_MARKER).length - 1, 1);
  assert.doesNotMatch(result.source, /status:`ACTIVE`/u);
  assert.doesNotMatch(result.source, /nextRunAt:c/u);
  assert.deepEqual(patchAutomationPausedCreateSource(result.source), {
    source: result.source,
    matched: 1,
    changed: 0,
    reason: null,
  });

  const run = (status) => vm.runInNewContext(
    `let persisted=null;function RN(){return true}function _P(){return null}` +
    `function gh(v){return v}function WN(){return \`id\`}function oP(){return 123}` +
    `function _h(v){return v}function QN(){}function IN(v){persisted=v}` +
    `const th=\`duplicate\`,nh=\`no-future\`;${result.source};` +
    `({item:vP({kind:\`cron\`,name:\`name\`,prompt:\`prompt\`,status:${JSON.stringify(status)},rrule:\`FREQ=YEARLY;COUNT=1\`,executionEnvironment:\`local\`},[]),persisted})`,
  );
  const paused = run("PAUSED");
  assert.equal(paused.item.status, "PAUSED");
  assert.equal(paused.item.nextRunAt, null);
  assert.equal(paused.persisted.nextRunAt, null);
  const active = run("ACTIVE");
  assert.equal(active.item.status, "ACTIVE");
  assert.equal(active.item.nextRunAt, 123);
  const invalid = run("DELETED");
  assert.equal(invalid.item.status, "ACTIVE");
});

test("automation create tool mapper preserves requested status for both kinds", () => {
  const source = automationCreateMapperFixture();
  const patched = patchAutomationCreateMapperStatus(source);
  assert.notEqual(patched, source);
  assert.equal(patched.split(CREATE_MAPPER_MARKER).length - 1, 1);
  assert.equal(patchAutomationCreateMapperStatus(patched), patched);
  const map = vm.runInNewContext(`${patched};fWn`);
  assert.equal(map({ kind: "cron", status: "PAUSED" }).status, "PAUSED");
  assert.equal(map({ kind: "heartbeat", status: "PAUSED" }, "thread").status, "PAUSED");
  assert.equal(map({ kind: "cron" }).status, "ACTIVE");
});

test("automation paused creation and status mapping accept the signed upstream native contract", () => {
  const createSource = nativePausedAutomationCreateFixture();
  assert.deepEqual(patchAutomationPausedCreateSource(createSource), {
    source: createSource,
    matched: 1,
    changed: 0,
    reason: null,
  });
  const mapperSource = nativeStatusMapperFixture();
  assert.equal(patchAutomationCreateMapperStatus(mapperSource), mapperSource);
});

test("automation status mapper accepts signed Linux 26.908.40834 native status argument", () => {
  const source = "function l2i(e,t){return We(e)?{id:e.id,kind:`heartbeat`,status:t,targetThreadId:e.targetThreadId,executionEnvironment:`local`,reasoningEffort:null}:{id:e.id,kind:`cron`,status:t,targetThreadId:null,executionEnvironment:`local`,reasoningEffort:e.reasoningEffort}}";
  const patched = patchAutomationCreateMapperStatus(source);
  assert.equal(patched.split(CREATE_MAPPER_MARKER).length - 1, 1);
  assert.equal(patchAutomationCreateMapperStatus(patched), patched);
  assert.equal(matchesAutomationCreateMapperStatusContract(patched), true);
  assert.equal(matchesAutomationCreateMapperStatusContract(
    patched.replace("status:t", "status:null")), false);
});

// Official 26.915 shapes. The automation tool handler and its response helper
// live in the main bundle; the structured result schema and the conversation
// projection live in the app-initial webview asset.
function officialAutomationAssetFixture(overrides = {}) {
  const {
    schema = "RAn",
    object = "J",
    string = "Z",
    enumerated = "Br",
    snapshot = "LAn",
    boolean = "Yr",
    result = "r",
  } = overrides;
  return (
    `annotations:${object}({title:${string}().optional(),readOnlyHint:${boolean}(),` +
    `destructiveHint:${boolean}(),idempotentHint:${boolean}(),openWorldHint:${boolean}()}).strip(),` +
    `${snapshot}=${object}({kind:${enumerated}([\`cron\`,\`heartbeat\`]),` +
    `name:${string}().trim().min(1),rrule:${string}().trim().min(1)}).strip(),` +
    `${schema}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}([\`create\`,\`update\`,\`delete\`]).optional(),` +
    `deleteStatus:${enumerated}([\`deleted\`,\`not_found\`]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip(),` +
    "w.push({type:`automation-update`,callId:n.id,arguments:o," +
    `result:${result}==null?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}});break`
  );
}

// Mirrors the current signed main chunk: a webpack module exports the argument
// schema and response builder, and the guarded class method calls both through
// one module import.
function automationMainFixture() {
  return (
    "var __store=new Map(),__reads=0,__broken={value:!1};" +
    "var __modules={" +
    // The shared tool-result library: items, failures and parse failures.
    '24919(e,t,r){let o={items:(e,t=!0)=>({contentItems:"string"==typeof e?[{type:"inputText",text:e}]:e,success:t}),failure:e=>o.items(e,!1),text:e=>o.items(e),invalidArguments:(e,t)=>o.items("Invalid arguments.",!1)};r.d(t,{},{u:function(e){let{name:t,parameters:r}=e,i=e.responses(o,t);return{name:t,parameters:r,definition:{},responses:i}}})},' +
    // The automation tool module: schema, keyed refusals and rendered response builders.
    "76027(e,t,r){var l=r(24919);" +
    'let L="automation_update",j={unsupportedHost:"Automations are only supported for local threads.",syncComplete:"Sync complete",syncPending:"Sync pending"},F={host_error:"failed"},o={e:"syncPending",I:"syncComplete",p:"worktreeReview"},D={safeParse:e=>({success:!0,data:e})},$=Error,N=l.u({name:L,parameters:D,definition:()=>0,responses:(e,t)=>{function r(t,r){return e.items([{type:"inputText",text:t},{type:"inputText",text:JSON.stringify(r)}])}return{invalidArguments:r=>e.invalidArguments(t,r),failed:t=>e.failure(j[t]),mutationFailed:(t,r)=>r instanceof $||r instanceof Error&&(r.message===o.e||r.message===o.I||r.message===o.p)?e.failure(r.message):e.failure(`Failed to ${t} automation.`),persistentMode:()=>e.failure("Persistent mode is unavailable."),rendered:()=>e.text("Rendered automation card in the app."),deleted(t,n){let{item:i,status:s,success:a}=n;return a?r("not_found"===s?"Automation already does not exist in the app.":"Deleted automation in the app.",{automationId:t,mode:"delete",deleteStatus:"not_found"===s?"not_found":"deleted",snapshot:null==i?null:{kind:i.kind,name:i.name,rrule:i.rrule}}):e.failure(F[s])},saved(e,t){let n="Updated automation in the app.";return"create"===e&&(n=t.isRetainedLegacy?"Created a device-only automation. This ID cannot be attached to a Page or Dashboard. Do not call attach_automation_to_page. Find it in Scheduled on this device.":"Created automation in the app. For a Page or Dashboard refresh, pass automationId as automation_id to attach_automation_to_page and verify with list_page_automations. If attachment fails, keep the task and point the user to Scheduled."),r(n,{automationId:t.id,mode:e,status:t.status})}}}});' +
    "r.d(t,{},{T:N});}" +
    "};" +
    "var r=id=>{let t={};return __modules[id]({},t,r),t};r.d=(t,e,o)=>Object.assign(t,o);" +
    "var erw=r(76027);" +
    "var i3={_:{automations:{getAutomation:async e=>{__reads++;if(__broken.value)throw Error('private path');return __store.get(e)??null},deleteAutomation:async()=>'deleted'}}};" +
    "class Handler extends Object{" +
    'async create(){return{item:{id:"created",status:"ACTIVE"}}}' +
    "async delete({id:e}){return this.#n(e,null)}" +
    "async #n(e,t){t?.assertCurrent();let{item:r,status:n}=this.habitatAutomationsService?" +
    "await this.habitatAutomationsService.delete(e):{item:await i3._.automations.getAutomation(e),status:await i3._.automations.deleteAutomation(e)}," +
    'i="deleted"===n||"not_found"===n;return{item:r,success:i,status:n}}' +
    "executeUpdateTool(e){return this.#nq(e,this)}" +
    '#nq(e,t){return"local"!==e.hostId?Promise.resolve({response:erw.T.responses.failed("unsupportedHost")}):' +
    'this.habitatAutomationsService?.isLocalMigrationActive()?Promise.resolve({response:erw.T.responses.failed(null!=this.habitatAutomationsService.getMigrationOwner()?"syncComplete":"syncPending")}):' +
    "async function(e,{threadId:t,argumentsValue:r}){let{parameters:n,responses:i}=erw.T,s=n.safeParse(r);if(!s.success)return{response:i.invalidArguments(s.error)};let a=s.data;" +
    'if("create"===a.mode){let{item:t}=await e.create(a);return{response:i.saved(a.mode,t)}}' +
    'if("delete"===a.mode){let t=a.id??"";try{let r=await e.delete({id:t});return{response:i.deleted(t,r)}}catch(e){return{response:i.mutationFailed(a.mode,e)}}}' +
    "return{response:i.rendered()}}(t,e)}}" +
    "module.exports={service:new Handler(),store:__store,broken:__broken,readCount:()=>__reads};"
  );
}

function loadFixtureModule(source) {
  const loaded = { exports: {} };
  vm.runInNewContext(source, { module: loaded, exports: loaded.exports });
  return loaded.exports;
}

function currentAutomationAssetFixture(overrides = {}) {
  const {
    schema = "et",
    object = "I.object",
    string = "I.string",
    enumerated = "I.enum",
    snapshot = "ee",
    result = "r",
    library = "I",
    moduleId = "ASxG",
  } = overrides;
  return chunk(
    `BDAQ(e,t,n){var r=n("${moduleId}");` +
    "let l=r.lazy(()=>r.union([r.string(),r.number(),r.boolean(),r.null()]));}",
    `ZEM8(e,t,n){var ${library}=n("${moduleId}");` +
      `${snapshot}=${object}({kind:${enumerated}(["cron","heartbeat"]),` +
      `name:${string}().trim().min(1),rrule:${string}().trim().min(1)}).strip(),` +
      `${schema}=${object}({automationId:${string}().trim().min(1),` +
      `mode:${enumerated}(["create","update","delete"]).optional(),` +
      `deleteStatus:${enumerated}(["deleted","not_found"]).optional(),` +
      `snapshot:${snapshot}.nullable().optional()}).strip(),` +
      'w.push({type:"automation-update",callId:n.id,arguments:o,' +
      `result:null==${result}?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
      `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}});break}}`,
  );
}

// The current bundle resolves the requested create status itself, so the
// create path is left untouched and only verified.
function currentNativeAutomationCreateFixture(functionName = "e_") {
  return `function ${functionName}(e,t=[],n){if(!P())return null;` +
    'let i="cron"===e.kind&&e.pluginTemplateId?.trim()||null,a=Date.now(),' +
    "o=(0,s.YNA)(e.rrule),l=e.model?.trim()||null,c=e.reasoningEffort," +
    "d=eu({automation:{id:e.name,kind:e.kind,rrule:o},now:a});if(null==d)throw Error(s.p5P);" +
    'let h="PAUSED"===e.status?null:d.nextRunAt,p="PAUSED"===e.status?null:d.nextRunNominalAt,' +
    'g="heartbeat"===e.kind?{id:e.name,kind:"heartbeat",name:e.name,prompt:e.prompt,' +
    'status:e.status??"ACTIVE",targetThreadId:e.targetThreadId,model:l,reasoningEffort:c,' +
    "rrule:o,nextRunAt:h,nextRunNominalAt:p,lastRunAt:null,createdAt:a,updatedAt:a}:" +
    '{id:e.name,kind:"cron",name:e.name,prompt:e.prompt,status:e.status??"ACTIVE",' +
    'executionEnvironment:(0,s.LS9)(e.executionEnvironment),model:l,reasoningEffort:c,' +
    "rrule:o,nextRunAt:h,nextRunNominalAt:p,lastRunAt:null,createdAt:a,updatedAt:a};" +
    "return n?.persist!==!1&&(en(g),O({automation:g,nextRunAt:h,lastRunAt:null})),g}";
}

function currentStatusMapperFixture(functionName = "U") {
  return `function ${functionName}(e,t){return s.Qj8(e)?{id:e.id,kind:"heartbeat",` +
    "name:e.name,prompt:e.prompt,status:t,targetThreadId:e.targetThreadId,model:null," +
    "reasoningEffort:null,notificationPolicy:e.notificationPolicy??null,rrule:e.rrule}:" +
    '{id:e.id,kind:"cron",autoArchive:e.autoArchive??!1,name:e.name,prompt:e.prompt,status:t,' +
    "projectId:e.target?.type===\"project\"?e.target.projectId:null," +
    "executionEnvironment:e.executionEnvironment,localEnvironmentConfigPath:e.localEnvironmentConfigPath," +
    "model:e.model,reasoningEffort:e.reasoningEffort,notificationPolicy:e.notificationPolicy??null,rrule:e.rrule}}";
}

test("automation read view returns secret-safe state through the upstream response builder", async () => {
  const fixture = automationMainFixture();
  assert.equal(matchesAutomationReadViewContract(fixture), true);
  const patched = applyAutomationReadViewPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(patched.split(AUTOMATION_READ_VIEW_MARKER).length - 1, 1);
  assert.equal(matchesAutomationReadViewContract(patched), true);
  assert.equal(applyAutomationReadViewPatch(patched), patched);
  assert.ok(patched.includes("attach_automation_to_page"), "upstream create prose changed");

  const call = (loaded, argumentsValue, hostId = "local") =>
    loaded.service.executeUpdateTool({ hostId, threadId: null, argumentsValue });
  const ignored = await call(loadFixtureModule(fixture), { mode: "view", id: "a1" });
  assert.equal(ignored.response.contentItems[0].text, "Rendered automation card in the app.");

  const linux = loadFixtureModule(patched);
  linux.store.set("a1", {
    id: "a1", kind: "cron", name: "Nightly digest", status: "PAUSED",
    rrule: "FREQ=DAILY", nextRunAt: null, prompt: "private prompt",
    cwds: ["/private"], targetThreadId: "private-thread",
    localEnvironmentConfigPath: "/private/.codex/env.toml",
  });
  const read = await call(linux, { mode: "view", id: "a1" });
  assert.equal(read.response.contentItems[0].text, "Read automation state from the app.");
  const payload = read.response.contentItems[1].text;
  assert.deepEqual(JSON.parse(payload), {
    automationId: "a1", mode: "view", exists: true, kind: "cron", name: "Nightly digest",
    status: "PAUSED", rrule: "FREQ=DAILY", hasNextRun: false,
    snapshot: { kind: "cron", name: "Nightly digest", rrule: "FREQ=DAILY" },
  });
  // The read stays secret-safe: no prompt, no paths, no thread identity.
  for (const secret of ["private prompt", "/private", "private-thread", "env.toml"]) {
    assert.equal(payload.includes(secret), false, "read leaked a private field");
  }

  const missing = await call(linux, { mode: "view", id: "gone" });
  assert.equal(missing.response.contentItems[0].text, "Automation does not exist in the app.");
  assert.deepEqual(JSON.parse(missing.response.contentItems[1].text), {
    automationId: "gone", mode: "view", exists: false, snapshot: null,
  });

  const created = await call(linux, { mode: "create" });
  assert.match(created.response.contentItems[0].text, /^Created automation in the app\./);
  assert.equal(JSON.parse(created.response.contentItems[1].text).automationId, "created");
  const deleted = await call(linux, { mode: "delete", id: "a1" });
  assert.equal(deleted.response.contentItems[0].text, "Deleted automation in the app.");

  linux.broken.value = true;
  const failed = await call(linux, { mode: "view", id: "a1" });
  assert.equal(failed.response.success, false);
  assert.doesNotMatch(failed.response.contentItems[0].text, /private/);
});

test("automation read view stays inside the upstream host and migration guards", async () => {
  const linux = loadFixtureModule(applyAutomationReadViewPatch(automationMainFixture()));
  const call = (hostId) =>
    linux.service.executeUpdateTool({ hostId, threadId: null, argumentsValue: { mode: "view", id: "a1" } });
  assert.equal((await call("remote")).response.success, false);
  linux.service.habitatAutomationsService = { isLocalMigrationActive: () => true, getMigrationOwner: () => null };
  assert.equal((await call("local")).response.success, false);
  assert.equal(linux.readCount(), 0);
});

test("automation read view handler fails closed for changed guards, scope, and partial patches", () => {
  const fixture = automationMainFixture();
  const patched = applyAutomationReadViewPatch(fixture);
  const fixtureDrifts = [
    fixture.replace("isLocalMigrationActive", "migrationGuardChanged"),
    fixture.replace('return"local"!==e.hostId?', "return e.hostId!==zz.n?"),
    fixture.replace("async #n(e,t){t?.assertCurrent();", "async #n(e,t){"),
    fixture.replace("let a=s.data;", "let i3={},a=s.data;"),
    fixture.replace("executeUpdateTool(e){", "}class OtherHandler{executeUpdateTool(e){"),
    fixture.replace('if("delete"===a.mode)', 'if("delete"===other.mode)'),
    fixture.replace('erw.T.responses.failed("unsupportedHost")', 'erw.T.responses.failure("unsupportedHost")'),
    fixture.replace("erw=r(76027);", "erw=r(1);"),
    fixture.replace("r.d(t,{},{T:N});", "r.d(t,{},{T:Z});"),
    fixture.replace("N=l.u({name:L,parameters:D,definition:()=>0,", "N=l.u({name:L,parameters:D,other:()=>0,"),
    fixture.replace('function r(t,r){return e.items([{type:"inputText",text:t},{type:"inputText",text:JSON.stringify(r)}])}', "function r(t,r){return e.items([])}"),
    fixture.replace('"Rendered automation card in the app."', '"Rendered the automation card."'),
    fixture.replace("failed:t=>e.failure(j[t])", "failed:t=>e.failure(O[t])"),
    fixture.replace("mutationFailed:(t,r)=>r instanceof $||", "mutationFailed:(t,r)=>r instanceof $&&"),
    fixture.replace('unsupportedHost:"Automations are only supported for local threads.",', 'unsupportedHost:"Automations unsupported.",'),
    fixture.replace("return{response:i.rendered()}", "return{response:i.saved()}"),
    fixture.replace("let{parameters:n,responses:i}=erw.T", "let{parameters:n,responses:z}=erw.T"),
    fixture + fixture,
    `${fixture}/*${AUTOMATION_READ_VIEW_MARKER}*/`,
  ];
  const patchedDrifts = [
    patched.replace("Read automation state from the app.", "Changed response."),
    patched.replace("kind:codexLinuxAutomationItem.kind", "kind:null"),
    patched.replace('mutationFailed("view")', 'mutationFailed("delete")'),
    patched.replace("codexLinuxAutomationReadViewResponse:value=>", "codexLinuxAutomationReadViewResponse:other=>"),
    patched.replace("return/*" + AUTOMATION_READ_VIEW_MARKER + "*/{response:i.rendered()}", "return{response:i.rendered()}"),
  ];
  const drifted = [...fixtureDrifts, ...patchedDrifts];
  for (const [index, source] of drifted.entries()) {
    assert.notEqual(source, index < fixtureDrifts.length ? fixture : patched, `drift ${index} did not change the fixture`);
    assert.equal(matchesAutomationReadViewContract(source), false, `drift ${index} matched`);
    assert.equal(applyAutomationReadViewPatch(source), source, `drift ${index} was patched`);
  }
});

test("automation read projection widens the result schema on official Linux 26.915", () => {
  const fixture = officialAutomationAssetFixture();
  assert.equal(matchesAutomationReadProjectionContract(fixture), true);
  const patched = applyAutomationReadProjectionPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(patched.split(AUTOMATION_READ_PROJECTION_MARKER).length - 1, 1);
  assert.equal(matchesAutomationReadProjectionContract(patched), true);
  assert.equal(applyAutomationReadProjectionPatch(patched), patched);
  assert.match(patched, /mode:Br\(\[`view`,`create`,`update`,`delete`\]\)\.optional\(\)/u);
  assert.match(patched, /exists:Yr\(\)\.optional\(\)/u);
  assert.match(patched, /status:Br\(\[`ACTIVE`,`PAUSED`\]\)\.optional\(\)/u);
  assert.match(patched, /hasNextRun:Yr\(\)\.optional\(\)/u);
  assert.match(patched, /exists:r\.exists,status:r\.status,hasNextRun:r\.hasNextRun/u);
});

test("automation read projection tolerates upstream identifier churn", () => {
  const renamed = officialAutomationAssetFixture({
    schema: "tMn",
    object: "F",
    string: "H",
    enumerated: "fe",
    snapshot: "eMn",
    boolean: "q",
    result: "d",
  });
  assert.equal(matchesAutomationReadProjectionContract(renamed), true);
  const patched = applyAutomationReadProjectionPatch(renamed);
  assert.match(patched, /exists:q\(\)\.optional\(\)/u);
  assert.match(patched, /exists:d\.exists,status:d\.status,hasNextRun:d\.hasNextRun/u);
});

test("automation read projection fails closed without a provable boolean schema factory", () => {
  const fixture = officialAutomationAssetFixture();
  // No MCP annotation booleans to read the factory off.
  const noAnnotations = fixture.slice(fixture.indexOf("LAn="));
  // Annotation booleans disagree, so no single factory is provable.
  const mixedAnnotations = fixture.replace("openWorldHint:Yr()", "openWorldHint:Xq()");
  for (const drifted of [noAnnotations, mixedAnnotations]) {
    assert.equal(matchesAutomationReadProjectionContract(drifted), false);
    assert.equal(applyAutomationReadProjectionPatch(drifted), drifted);
  }
});

test("automation read projection fails closed on missing, duplicate, and partial contracts", () => {
  const fixture = officialAutomationAssetFixture();
  const noSchema = fixture.replace("automationId:Z().trim().min(1)", "automationId:Z().trim()");
  const noProjection = fixture.replace("deleteStatus:r.deleteStatus,snapshot:r.snapshot}", "}");
  const duplicateSchema = fixture + fixture.slice(fixture.indexOf("RAn="));
  const partial = `${fixture}/*${AUTOMATION_READ_PROJECTION_MARKER}*/`;
  for (const drifted of [noSchema, noProjection, duplicateSchema, partial]) {
    assert.equal(matchesAutomationReadProjectionContract(drifted), false);
    assert.equal(applyAutomationReadProjectionPatch(drifted), drifted);
  }
});

test("paused-create patch discovers one bundle by contract and fails closed on ambiguity", (t) => {
  const extractedDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-paused-create-"));
  t.after(() => fs.rmSync(extractedDir, { recursive: true, force: true }));
  const buildDir = path.join(extractedDir, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  const target = path.join(buildDir, "bootstrap-current.js");
  fs.writeFileSync(target, automationCreateFixture(), "utf8");
  fs.writeFileSync(path.join(buildDir, "src-other.js"), "const unrelated=true;", "utf8");
  assert.deepEqual(applyAutomationPausedCreatePatch(extractedDir), {
    matched: 1,
    changed: 1,
    reason: null,
    target: path.join(".vite", "build", "bootstrap-current.js"),
  });
  assert.match(fs.readFileSync(target, "utf8"), new RegExp(PAUSED_CREATE_MARKER, "u"));
  assert.equal(applyAutomationPausedCreatePatch(extractedDir).changed, 0);

  fs.writeFileSync(path.join(buildDir, "src-duplicate.js"), automationCreateFixture("zP"), "utf8");
  const ambiguous = applyAutomationPausedCreatePatch(extractedDir);
  assert.equal(ambiguous.matched, 0);
  assert.match(ambiguous.reason, /Found 2 automation paused-create bundles/u);
});

test("paused-create patch accepts the signed native contract in a bootstrap chunk", (t) => {
  const extractedDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-paused-native-"));
  t.after(() => fs.rmSync(extractedDir, { recursive: true, force: true }));
  const buildDir = path.join(extractedDir, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  const target = path.join(buildDir, "bootstrap-signed.js");
  const source = nativePausedAutomationCreateFixture();
  fs.writeFileSync(target, source, "utf8");
  fs.writeFileSync(path.join(buildDir, "src-other.js"), "const unrelated=true;", "utf8");
  assert.deepEqual(applyAutomationPausedCreatePatch(extractedDir), {
    matched: 1,
    changed: 0,
    reason: null,
    target: path.join(".vite", "build", "bootstrap-signed.js"),
  });
  assert.equal(fs.readFileSync(target, "utf8"), source);
});

test("automation read projection widens the result schema on the current bundle shape", () => {
  const fixture = currentAutomationAssetFixture();
  assert.equal(matchesAutomationReadProjectionContract(fixture), true);
  const patched = applyAutomationReadProjectionPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(patched.split(AUTOMATION_READ_PROJECTION_MARKER).length - 1, 1);
  assert.equal(matchesAutomationReadProjectionContract(patched), true);
  assert.equal(applyAutomationReadProjectionPatch(patched), patched);
  assert.match(patched, /mode:I\.enum\(\["view","create","update","delete"\]\)\.optional\(\)/u);
  assert.match(patched, /exists:I\.boolean\(\)\.optional\(\)/u);
  assert.match(patched, /status:I\.enum\(\["ACTIVE","PAUSED"\]\)\.optional\(\)/u);
  assert.match(patched, /hasNextRun:I\.boolean\(\)\.optional\(\)/u);
  assert.match(patched, /exists:r\.exists,status:r\.status,hasNextRun:r\.hasNextRun/u);
});

test("automation read projection fails closed without a provable boolean library", () => {
  const fixture = currentAutomationAssetFixture();
  // No other binding of the schema module builds a boolean schema.
  const withoutBoolean = fixture.replace("r.boolean()", "r.number()");
  const drifted = [
    withoutBoolean,
    fixture.replace("automationId:I.string().trim().min(1)", "automationId:I.string().trim()"),
    fixture.replace("deleteStatus:r.deleteStatus,snapshot:r.snapshot}", "}"),
    `${fixture}/*${AUTOMATION_READ_PROJECTION_MARKER}*/`,
  ];
  for (const source of drifted) {
    assert.equal(matchesAutomationReadProjectionContract(source), false);
    assert.equal(applyAutomationReadProjectionPatch(source), source);
  }
});

test("current upstream create path keeps the requested status and needs no patch", () => {
  const source = currentNativeAutomationCreateFixture();
  assert.deepEqual(patchAutomationPausedCreateSource(source), {
    source,
    matched: 1,
    changed: 0,
    reason: null,
  });
});

test("current upstream status mapper keeps the caller status and needs no patch", () => {
  const source = currentStatusMapperFixture();
  assert.equal(matchesAutomationCreateMapperStatusContract(source), true);
  assert.equal(patchAutomationCreateMapperStatus(source), source);
  assert.equal(source.split(CREATE_MAPPER_MARKER).length - 1, 0);
});

test("automation descriptors locate the current Rspack chunk names by content", () => {
  const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  for (const id of ["paused-create-tool-mapper", "automation-read-projection"]) {
    const descriptor = byId.get(id);
    assert.equal(descriptor.pattern.test("24191.7b05d5cf83.js"), true, `${id} misses numeric chunks`);
    assert.equal(descriptor.pattern.test("app-initial-abc123.js"), true, `${id} misses legacy chunks`);
    assert.equal(descriptor.pattern.test("index.js"), false, `${id} matches unrelated assets`);
    assert.ok(descriptor.assetNeedles.length > 0, `${id} needs content needles`);
  }
  assert.deepEqual(AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES, [
    "executionEnvironment:",
    "targetThreadId:",
    "reasoningEffort:",
  ]);
  assert.deepEqual(AUTOMATION_READ_PROJECTION_ASSET_NEEDLES, ["automationId:", "deleteStatus:"]);
});

test("signed upstream bundle keeps one automation owner for every patched contract", {
  skip: process.env.CODEX_SIGNED_EXTRACTED_APP ? false : "CODEX_SIGNED_EXTRACTED_APP is not set",
}, () => {
  const appDir = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const buildDir = path.join(appDir, ".vite", "build");
  const namedChunks = fs.readdirSync(buildDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => ({ name, source: fs.readFileSync(path.join(buildDir, name), "utf8") }));
  const buildChunks = namedChunks.map(({ source }) => source);

  const viewOwners = buildChunks.filter((source) => matchesAutomationReadViewContract(source));
  assert.equal(viewOwners.length, 1);
  const patchedView = applyAutomationReadViewPatch(viewOwners[0]);
  assert.notEqual(patchedView, viewOwners[0]);
  assert.equal(applyAutomationReadViewPatch(patchedView), patchedView);

  // Upstream already creates paused automations correctly in every copy of the
  // create function, so each owner must be found and none may be rewritten.
  const createOwners = namedChunks
    .map(({ name, source }) => ({ name, source, result: patchAutomationPausedCreateSource(source) }))
    .filter(({ result }) => result.matched === 1);
  assert.ok(createOwners.length > 1);
  for (const { name, source, result } of createOwners) {
    assert.equal(result.changed, 0, name);
    assert.equal(result.source, source, name);
  }
  const discovery = findAutomationPausedCreateBundle(appDir);
  assert.deepEqual(
    discovery.nativeTargets.map((target) => path.basename(target)),
    createOwners.map(({ name }) => name).sort(),
  );

  const read = (assetName) => fs.readFileSync(path.join(appDir, "webview", "assets", assetName), "utf8");
  const mapperOwners = findWebviewAssetsContaining(appDir, AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES)
    .filter((assetName) => matchesAutomationCreateMapperStatusContract(read(assetName)));
  assert.equal(mapperOwners.length, 1);
  assert.equal(patchAutomationCreateMapperStatus(read(mapperOwners[0])), read(mapperOwners[0]));

  const projectionOwners = findWebviewAssetsContaining(appDir, AUTOMATION_READ_PROJECTION_ASSET_NEEDLES)
    .filter((assetName) => matchesAutomationReadProjectionContract(read(assetName)));
  assert.equal(projectionOwners.length, 1);
  const patchedProjection = applyAutomationReadProjectionPatch(read(projectionOwners[0]));
  assert.notEqual(patchedProjection, read(projectionOwners[0]));
  assert.equal(applyAutomationReadProjectionPatch(patchedProjection), patchedProjection);
});
const DYNAMIC_TOOLS =
  'mjAH(e,t,n){var r=n("x1"),i="codex_app";function a({tools:e,eagerToolNames:t,deferredToolNames:n,additionalNamespaces:o}){let l=e.map(e=>({type:"function",...e,...!t.has(e.name)||n.includes(e.name)?{deferLoading:!0}:{}}));return[{type:"namespace",name:i,description:r.l2,tools:l},...o]}n.d(t,{Nz:()=>a})}';

test("automation_update remains eager in the current dynamic tool catalog", () => {
  const source = chunk(
    'mjAH(e,t,n){var r=n("x1"),i="codex_app";function a({tools:e,eagerToolNames:t,deferredToolNames:n,additionalNamespaces:o}){let l=e.map(e=>({type:"function",...e,...!t.has(e.name)||n.includes(e.name)?{deferLoading:!0}:{}}));return[{type:"namespace",name:i,description:r.l2,tools:l},...o]}n.d(t,{Nz:()=>a})}',
  );
  assert.equal(matchesAutomationUpdateEagerToolContract(source), true);
  const patched = applyAutomationUpdateEagerToolPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /e\.name!=="automation_update"&&\(!t\.has\(e\.name\)\|\|n\.includes\(e\.name\)\)/);
  assert.equal(matchesAutomationUpdateEagerToolContract(patched), true);
  assert.equal(applyAutomationUpdateEagerToolPatch(patched), patched);

  const exports = {};
  loadChunkModules(patched, {}).mjAH({}, exports, Object.assign(() => ({ l2: "tools" }), {
    d: (target, getters) => Object.entries(getters).forEach(([key, get]) => Object.defineProperty(target, key, { get })),
  }));
  const tools = exports.Nz({
    tools: [{ name: "automation_update" }, { name: "other" }],
    eagerToolNames: new Set(),
    deferredToolNames: [],
    additionalNamespaces: [],
  })[0].tools;
  assert.deepEqual(tools.map((tool) => [tool.name, tool.deferLoading ?? false]), [
    ["automation_update", false],
    ["other", true],
  ]);
});

test("retired flagged dynamic tool catalog is rejected byte-identically", () => {
  // Older builds deferred tools only behind a namespace-support flag.
  const flagged = DYNAMIC_TOOLS
    .replace("deferredToolNames:n,", "deferredToolNames:n,supportsDynamicToolNamespaces:s,")
    .replace("...!t.has(e.name)||n.includes(e.name)?", "...s&&(!t.has(e.name)||n.includes(e.name))?");
  assert.equal(flagged.split("s&&(").length, 2);
  const source = chunk(flagged);
  assert.equal(matchesAutomationUpdateEagerToolContract(source), false);
  assert.equal(applyAutomationUpdateEagerToolPatch(source), source);
});

test("duplicate or changed dynamic tool catalogs are left unchanged", () => {
  for (const source of [
    chunk(DYNAMIC_TOOLS, DYNAMIC_TOOLS.replace("mjAH", "mjAI")),
    chunk(DYNAMIC_TOOLS.replace('type:"function"', "type:`function`")),
  ]) {
    assert.equal(matchesAutomationUpdateEagerToolContract(source), false);
    assert.equal(applyAutomationUpdateEagerToolPatch(source), source);
  }
});

const UTC_FAST_PATH = "let Z={G:Array.from({length:7})},p=e.interval,q=e.weekdays,c=e.utcStart,m=e.utcStart;if(1===p&&q.length===Z.G.length&&null!=c){let s=Math.round(((m??c)-c)/864e5);return u.mm(t.formatTime(c+864e5*s),q,t)}";

function scheduleModule({ id = "qKlE", parser = "W", summary = "Q", combine = "es", number = "ee", utcFastPath = "" } = {}) {
  return `${id}(e,t,n){var o=n("rr"),u=n("ut");` +
    `function ${number}(e){return Array.isArray(e)?"number"==typeof e[0]?e[0]:null:"number"==typeof e?e:null}` +
    `function ${combine}(e,t){return String(e).padStart(2,"0")+":"+String(t).padStart(2,"0")}` +
    `function ${parser}(e){if(!e)return null;try{let l=(0,o.YI)(e),n=l.rrules(),c=n[0];if(!c)return null;let{freq:i,dtstart:a,byhour:p,byminute:b,byweekday:s,interval:v}=c.options,d=p?.[0],m=b?.[0]??null,g=null!=d&&null!=m,f=days(s,e);` +
    `return{freq:i,isSingleRecurrence:1===n.length,hasMultipleTimeValues:count.F(p)>1||count.F(b)>1,interval:Math.max(1,Math.round(v??1)),minute:m,origOptions:c.origOptions,rruleText:e,utcStart:g?new Date(a):null,time:g?${combine}(d,m):${combine}(a.getHours(),a.getMinutes()),weekdays:f}}catch{return null}}` +
    `function ${summary}(e,t,n){if(!e||e.hasMultipleTimeValues)return null;let h=L(e.weekdays),r=7===h.length;if(e.freq!==o.p3.DAILY&&e.freq!==o.p3.WEEKLY)return null;${utcFastPath}let i=(0,u.mm)(e.time,t);return i?function({intl:e,timeLabel:n}){return e.formatMessage({id:"settings.automations.scheduleSummary.daily",defaultMessage:"Daily at {time}"},{time:n})}({intl:t,isEveryDay:r,timeLabel:i,weekdays:h}):null}` +
    `function render(e,t){return ${summary}(${parser}(N(e)),t)??null}n.d(t,{render:()=>render})` +
    "}";
}

function renderSchedule(source, options, { days = () => [], formatTime = (value) => String(value) } = {}) {
  const modules = loadChunkModules(source, { count: { F: (value) => value?.length ?? 0 }, days, L: (value) => value, N: (value) => value });
  const exports = {};
  const rrule = { p3: { DAILY: 3, WEEKLY: 2 }, YI: () => ({ rrules: () => [{ options, origOptions: options }] }) };
  const labels = { mm: (time) => `[${time}]` };
  const require = Object.assign((id) => (id === "rr" ? rrule : labels), {
    d: (target, getters) => Object.entries(getters).forEach(([key, get]) => Object.defineProperty(target, key, { get })),
  });
  modules.qKlE({}, exports, require);
  const intl = {
    formatMessage: (_message, { time }) => `Daily at ${time}`,
    formatList: (items) => items.join(" and "),
    formatTime,
  };
  return exports.render("RRULE:FREQ=DAILY", intl);
}

test("current schedule owner gains multi-time parsing and summary labels inside its module", () => {
  // Another module reuses the same minified names; only the owner changes.
  const unrelated = "odKs(e,t,n){function W(e){return e}function Q(e,t){return t}}";
  const source = chunk(unrelated, scheduleModule());
  assert.equal(matchesAutomationScheduleContract(source), true);
  const patched = applyAutomationScheduleMultiTimePatch(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes(unrelated));
  assert.match(patched, /hasMultipleTimeValues:codexLinuxRruleTimes\(p,b,\{dtstart:a\},es\)\.length>1,/u);
  assert.match(patched, /timeValues:codexLinuxRruleTimes\(p,b,\{dtstart:a\},es\),weekdays:f\}/u);
  assert.match(patched, /function Q\(e,t,n\)\{if\(!e\)return null;/u);
  assert.match(patched, /let i=codexLinuxAutomationTimeLabel\(e,t,\(e,t\)=>\(0,u\.mm\)\(e,t\)\);return i\?/u);
  assert.equal(matchesAutomationScheduleContract(patched), true);
  assert.equal(applyAutomationScheduleMultiTimePatch(patched), patched);

  const multi = { freq: 3, dtstart: new Date(2020, 0, 1, 9, 0), byhour: [17, 9], byminute: [0] };
  assert.equal(renderSchedule(source, multi), null);
  assert.equal(renderSchedule(patched, multi), "Daily at [09:00] and [17:00]");
  assert.equal(renderSchedule(patched, { freq: 3, dtstart: new Date(2020, 0, 1, 8, 30), byhour: [8], byminute: [30] }), "Daily at [08:30]");
});
test("a daily multi-time rule with a UTC start keeps every scheduled time", () => {
  const source = chunk(scheduleModule({ utcFastPath: UTC_FAST_PATH }));
  assert.equal(matchesAutomationScheduleContract(source), true);
  const patched = applyAutomationScheduleMultiTimePatch(source);
  assert.ok(patched.includes("null!=c&&!e.hasMultipleTimeValues){let s=Math.round"));
  assert.equal(matchesAutomationScheduleContract(patched), true);
  assert.equal(applyAutomationScheduleMultiTimePatch(patched), patched);

  const start = new Date(Date.UTC(2020, 0, 1, 9, 0));
  const multi = { freq: 3, dtstart: start, byhour: [9, 17], byminute: [0] };
  const seven = () => Array.from({ length: 7 }, (_, index) => index);
  const render = (value) => renderSchedule(value, multi, { days: seven, formatTime: (at) => `T${at}` });
  // Without the guard the UTC fast path returns before the multi-time label.
  const unguarded = patched.replace("&&!e.hasMultipleTimeValues){let s=Math.round", "){let s=Math.round");
  const fastPath = render(unguarded);
  assert.ok(fastPath.startsWith("[T"), fastPath);
  assert.notEqual(fastPath, "Daily at [09:00] and [17:00]");
  assert.equal(render(patched), "Daily at [09:00] and [17:00]");
});

// Pinned behaviour: a rule that supplies only one dimension keeps the
// DTSTART component for the other, so BYHOUR=9 on an 08:30 start reads 09:30.
test("a single partial dimension keeps the start's other component", () => {
  const patched = applyAutomationScheduleMultiTimePatch(chunk(scheduleModule()));
  const start = new Date(2020, 0, 1, 8, 30);
  assert.equal(renderSchedule(patched, { freq: 3, dtstart: start, byhour: [9] }), "Daily at [09:30]");
  assert.equal(renderSchedule(patched, { freq: 3, dtstart: start, byminute: [45] }), "Daily at [08:45]");
});


test("schedule matcher rejects duplicate, partial, and incoherent owners", () => {
  const owner = scheduleModule();
  const cases = [
    chunk(owner, scheduleModule({ id: "aaaa", parser: "P", summary: "S" })),
    chunk(owner.replace("time:g?es(d,m)", "time:g?changed(d,m)")),
    chunk(owner.replace("function render(e,t){return Q(W(N(e)),t)??null}", "")),
    chunk(owner.replace("function Q(e,t,n){", "function Q(e,t){")),
    chunk(owner.replace("function Q(e,t,n){", "function Q(e,t,n=!0){")),
    chunk(owner.replace("if(!e||e.hasMultipleTimeValues)return null;", "if(!e)return null;")),
    chunk(owner.replace("let i=(0,u.mm)(e.time,t);", "let i=(0,u.mm)(e.dtstart,t);")),
    chunk(owner.replace("function render(", "function Q(e,t,n){if(!e||e.hasMultipleTimeValues)return null;return t}function render(")),
  ];
  for (const source of cases) {
    assert.equal(matchesAutomationScheduleContract(source), false);
    assert.equal(applyAutomationScheduleMultiTimePatch(source), source);
  }
  const patched = applyAutomationScheduleMultiTimePatch(chunk(owner));
  const partial = patched.replace("timeValues:codexLinuxRruleTimes(", "timeValues:changed(");
  assert.equal(applyAutomationScheduleMultiTimePatch(partial), partial);
});

test("signed official webview has one schedule owner and one dynamic tool catalog", {
  skip: process.env.CODEX_SIGNED_EXTRACTED_APP ? false : "CODEX_SIGNED_EXTRACTED_APP is not set",
}, () => {
  const appDir = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const read = (assetName) => fs.readFileSync(path.join(appDir, "webview", "assets", assetName), "utf8");
  const schedule = descriptors.find((descriptor) => descriptor.id === "multi-time-rrule");
  const eager = descriptors.find((descriptor) => descriptor.id === "eager-automation-update");
  const scheduleOwners = findWebviewAssetsContaining(appDir, AUTOMATION_SCHEDULE_ASSET_NEEDLES)
    .filter((assetName) => schedule.assetMatch(read(assetName)));
  assert.equal(scheduleOwners.length, 1);
  const source = read(scheduleOwners[0]);
  const patched = schedule.apply(source);
  assert.notEqual(patched, source);
  assert.equal(schedule.apply(patched), patched);

  const catalogs = findWebviewAssetsContaining(appDir, eager.assetNeedles)
    .filter((assetName) => eager.assetMatch(read(assetName)));
  assert.equal(catalogs.length, 1);
  assert.match(eager.apply(read(catalogs[0])), /\.name!=="automation_update"&&/u);
});
