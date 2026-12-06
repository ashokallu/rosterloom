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
function officialAutomationMainFixture(overrides = {}) {
  const {
    response = "xP",
    failure = "wP",
    args = "a",
    namespace = "n",
    readById = "xr",
  } = overrides;
  return (
    "var __store=new Map();" +
    `var ${namespace}={Ef:class{},${readById}:e=>__store.get(e)??null,br:()=>\`deleted\`,Gr:()=>{}};` +
    "var bP={safeParse:e=>({success:!0,data:e})};" +
    "var uMe=e=>`failed:${e}`;" +
    `function ${response}(e){return{contentItems:[{type:\`inputText\`,text:e==null?` +
    "`Rendered automation card in the app.`:e.mode===`create`?`Created automation in the app.`:" +
    "e.mode===`update`?`Updated automation in the app.`:e.deleteStatus===`not_found`?" +
    "`Automation already does not exist in the app.`:`Deleted automation in the app.`}," +
    "...e==null?[]:[{type:`inputText`,text:JSON.stringify(e)}]],success:!0}}" +
    `async function lMe(e,{threadId:t,argumentsValue:n},r){let i=bP.safeParse(n);` +
    `if(!i.success)return ${failure}(\`invalid\`);let ${args}=i.data;` +
    `if(${args}.mode===\`create\`){let{item:n}=await e.create(${args});` +
    `return{response:${response}({automationId:n.id,mode:\`create\`,status:n.status}),` +
    "mutation:{mode:`create`,item:n}}}" +
    `if(${args}.mode===\`delete\`){let t=${args}.id??\`\`;` +
    "let{item:n,status:r,success:i}=await e.delete({id:t});" +
    `return{response:i?${response}({automationId:t,mode:\`delete\`,` +
    "deleteStatus:r===`not_found`?`not_found`:`deleted`," +
    `snapshot:n==null?null:{kind:n.kind,name:n.name,rrule:n.rrule}}):${failure}(uMe(r)).response,` +
    "mutation:{mode:`delete`,id:t,item:n,status:r}}}" +
    `return{response:${response}()}}` +
    `function ${failure}(e){return{response:{contentItems:[{type:\`inputText\`,text:e}],success:!1}}}` +
    `var dMe=class extends ${namespace}.Ef{async delete({id:e}){return this.#n(e,null)}` +
    `async#n(e,t){t?.assertCurrent();let r=${namespace}.${readById}(e),i=${namespace}.br(e),` +
    "a=i===`deleted`||i===`not_found`;return{item:r,success:a,status:i}}};" +
    `module.exports={lMe,response:${response},store:__store};`
  );
}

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

function loadFixtureModule(source) {
  const loaded = { exports: {} };
  vm.runInNewContext(source, { module: loaded, exports: loaded.exports });
  return loaded.exports;
}

// The current upstream bundle writes double-quoted strings, compares the
// constant first, inverts null checks and reaches its store through a
// namespace member call. These fixtures mirror that shape.
function currentAutomationMainFixture(overrides = {}) {
  const {
    response = "LZ",
    failure = "L2",
    args = "s",
    namespace = "em",
    readById = "OeD",
  } = overrides;
  return (
    "var __store=new Map();" +
    `var ${namespace}={Ef:class{},${readById}:e=>__store.get(e)??null,lgR:()=>\`deleted\`,vT4:()=>{}};` +
    "var bP={safeParse:e=>({success:!0,data:e})};" +
    "var uMe=e=>`failed:${e}`;" +
    `function ${response}(e){return{contentItems:[{type:"inputText",` +
    'text:null==e?"Rendered automation card in the app.":"create"===e.mode?' +
    '"Created automation in the app.":"update"===e.mode?"Updated automation in the app.":' +
    '"not_found"!==e.deleteStatus?"Deleted automation in the app.":' +
    '"Automation already does not exist in the app."},' +
    "...null==e?[]:[{type:\"inputText\",text:JSON.stringify(e)}]],success:!0}}" +
    `async function lMe(e,{threadId:t,argumentsValue:n},r){let i=bP.safeParse(n);` +
    `if(!i.success)return ${failure}("invalid");let ${args}=i.data;` +
    `if("create"===${args}.mode){let{item:n}=await e.create(${args});` +
    `return{response:${response}({automationId:n.id,mode:"create",status:n.status}),` +
    'mutation:{mode:"create",item:n}}}' +
    `if("delete"===${args}.mode){let t=${args}.id??"";` +
    "let{item:n,status:r,success:i}=await e.delete({id:t});" +
    `return{response:i?${response}({automationId:t,mode:"delete",` +
    'deleteStatus:"not_found"===r?"not_found":"deleted",' +
    "snapshot:null==n?null:{kind:n.kind,name:n.name,rrule:n.rrule}}):" +
    `${failure}(uMe(r)).response,mutation:{mode:"delete",id:t,item:n,status:r}}}` +
    `return{response:${response}()}}` +
    `function ${failure}(e){return{response:{contentItems:[{type:"inputText",text:e}],success:!1}}}` +
    `var dMe=class extends ${namespace}.Ef{async delete({id:e}){return this.#n(e,null)}` +
    `async #n(e,t){t?.assertCurrent();let{item:r,status:n}=this.habitatAutomationsService?` +
    `await this.habitatAutomationsService.delete(e):{item:(0,${namespace}.${readById})(e),` +
    `status:(0,${namespace}.lgR)(e)},i="deleted"===n||"not_found"===n;` +
    "return{item:r,success:i,status:n}}};" +
    `module.exports={lMe,response:${response},store:__store};`
  );
}

// 26.1103 executes the validated tool handler as an IIFE inside a local-only,
// migration-guarded method; the failure helper precedes the class.
function inlineAutomationMainFixture() {
  return (
    "var __store=new Map(),__reads=0;" +
    'var em={Ef:class{},OeD:e=>(__reads++,__store.get(e)??null),lgR:()=>"deleted"};' +
    "var bP={safeParse:e=>({success:!0,data:e})};class Zv extends Error{}" +
    'function LZ(e){return{contentItems:[{type:"inputText",' +
    'text:null==e?"Rendered automation card in the app.":"create"===e.mode?' +
    '"Created automation in the app.":"update"===e.mode?"Updated automation in the app.":' +
    '"not_found"!==e.deleteStatus?"Deleted automation in the app.":' +
    '"Automation already does not exist in the app."},' +
    '...null==e?[]:[{type:"inputText",text:JSON.stringify(e)}]],success:!0}}' +
    'function L2(e){return{response:{contentItems:[{type:"inputText",text:e}],success:!1}}}' +
    'class Handler extends em.Ef{' +
    'async create(){return{item:{id:"created",status:"ACTIVE"}}}' +
    'async delete({id:e}){return this.#n(e,null)}' +
    'async #n(e,t){t?.assertCurrent();let{item:r,status:n}=this.habitatAutomationsService?' +
    'await this.habitatAutomationsService.delete(e):{item:(0,em.OeD)(e),status:(0,em.lgR)(e)},' +
    'i="deleted"===n||"not_found"===n;return{item:r,status:n,success:i}}' +
    'executeUpdateTool(e){return this.#re(e,this)}' +
    '#re(e,t){return"local"!==e.hostId?Promise.resolve({response:{success:!1,contentItems:[{type:"inputText",text:"Automations are only supported for local threads."}]}}):' +
    'this.habitatAutomationsService?.isLocalMigrationActive()?Promise.resolve({response:{success:!1,contentItems:[{type:"inputText",text:null!=this.habitatAutomationsService.getMigrationOwner()?"Sync complete":"Sync pending"}]}}):' +
    'async function(e,{threadId:t,argumentsValue:r},n){let i=bP.safeParse(r);if(!i.success)return L2("invalid");let s=i.data;' +
    'if("create"===s.mode){let{item:t}=await e.create(s);return{response:LZ({automationId:t.id,mode:"create",status:t.status})}}' +
    'if("delete"===s.mode){let t=s.id??"";let{item:r,status:n,success:i}=await e.delete({id:t});' +
    'return{response:i?LZ({automationId:t,mode:"delete",deleteStatus:n,snapshot:null}):L2("failed").response}}' +
    'return{response:LZ()}}(t,e,e=>e instanceof Zv?e.message:null)}}' +
    'module.exports={service:new Handler(),store:__store,readCount:()=>__reads};'
  );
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
  return `function ${functionName}(e,t){return(0,s.Qj8)(e)?{id:e.id,kind:"heartbeat",` +
    "name:e.name,prompt:e.prompt,status:t,targetThreadId:e.targetThreadId,model:null," +
    "reasoningEffort:null,notificationPolicy:e.notificationPolicy??null,rrule:e.rrule}:" +
    '{id:e.id,kind:"cron",autoArchive:e.autoArchive??!1,name:e.name,prompt:e.prompt,status:t,' +
    "projectId:e.target?.type===\"project\"?e.target.projectId:null," +
    "executionEnvironment:e.executionEnvironment,localEnvironmentConfigPath:e.localEnvironmentConfigPath," +
    "model:e.model,reasoningEffort:e.reasoningEffort,notificationPolicy:e.notificationPolicy??null,rrule:e.rrule}}";
}

const automationHostStub = {
  create: async () => ({ item: { id: "created", status: "ACTIVE" } }),
  update: async () => ({ item: { id: "updated", status: "ACTIVE" } }),
  delete: async ({ id }) => ({ item: null, status: "not_found", success: true, id }),
};

const automationToolCall = (argumentsValue) => [
  automationHostStub,
  { threadId: null, argumentsValue },
  () => null,
];

test("automation read view handler makes mode=view functional on official Linux 26.915", async () => {
  const fixture = officialAutomationMainFixture();
  assert.equal(matchesAutomationReadViewContract(fixture), true);
  const patched = applyAutomationReadViewPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(patched.split(AUTOMATION_READ_VIEW_MARKER).length - 1, 1);
  assert.equal(matchesAutomationReadViewContract(patched), true);
  assert.equal(applyAutomationReadViewPatch(patched), patched);

  // Upstream accepts mode=view but returns no structured result for it.
  const official = loadFixtureModule(fixture);
  const ignored = await official.lMe(...automationToolCall({ mode: "view", id: "a1" }));
  assert.equal(ignored.response.contentItems.length, 1);
  assert.equal(ignored.response.contentItems[0].text, "Rendered automation card in the app.");

  const linux = loadFixtureModule(patched);
  linux.store.set("a1", {
    id: "a1",
    kind: "cron",
    name: "Nightly digest",
    status: "ACTIVE",
    rrule: "FREQ=DAILY;BYHOUR=9",
    nextRunAt: 1_764_000_000_000,
    prompt: "confidential prompt body",
    cwds: ["/home/sandbox/private-checkout"],
    targetThreadId: "thread-2f9c",
    localEnvironmentConfigPath: "/home/sandbox/private-checkout/.codex/env.toml",
  });

  const read = await linux.lMe(...automationToolCall({ mode: "view", id: "a1" }));
  assert.equal(read.response.contentItems[0].text, "Read automation state from the app.");
  const payload = read.response.contentItems[1].text;
  assert.deepEqual(JSON.parse(payload), {
    automationId: "a1",
    mode: "view",
    exists: true,
    kind: "cron",
    name: "Nightly digest",
    status: "ACTIVE",
    rrule: "FREQ=DAILY;BYHOUR=9",
    hasNextRun: true,
    snapshot: { kind: "cron", name: "Nightly digest", rrule: "FREQ=DAILY;BYHOUR=9" },
  });
  // The read stays secret-safe: no prompt, no paths, no thread identity.
  for (const secret of [
    "confidential prompt body",
    "/home/sandbox/private-checkout",
    "thread-2f9c",
    "env.toml",
  ]) {
    assert.equal(payload.includes(secret), false, `read leaked ${secret}`);
  }

  const missing = await linux.lMe(...automationToolCall({ mode: "view", id: "gone" }));
  assert.equal(missing.response.contentItems[0].text, "Automation does not exist in the app.");
  assert.deepEqual(JSON.parse(missing.response.contentItems[1].text), {
    automationId: "gone",
    mode: "view",
    exists: false,
    snapshot: null,
  });
});

test("automation read view handler leaves the upstream create and delete modes intact", async () => {
  const patched = applyAutomationReadViewPatch(officialAutomationMainFixture());
  const linux = loadFixtureModule(patched);

  const created = await linux.lMe(...automationToolCall({ mode: "create", kind: "cron" }));
  assert.equal(created.response.contentItems[0].text, "Created automation in the app.");
  assert.equal(created.mutation.mode, "create");

  const deleted = await linux.lMe(...automationToolCall({ mode: "delete", id: "a1" }));
  assert.equal(
    deleted.response.contentItems[0].text,
    "Automation already does not exist in the app.",
  );
  assert.equal(deleted.mutation.mode, "delete");

  const rendered = await linux.lMe(...automationToolCall({ mode: "suggested_create" }));
  assert.equal(rendered.response.contentItems[0].text, "Rendered automation card in the app.");
  assert.equal(rendered.response.contentItems.length, 1);
});

test("automation read view handler tolerates upstream identifier churn", () => {
  const renamed = officialAutomationMainFixture({
    response: "qQ7",
    failure: "zB2",
    args: "u",
    namespace: "m$",
    readById: "gk",
  });
  assert.equal(matchesAutomationReadViewContract(renamed), true);
  const patched = applyAutomationReadViewPatch(renamed);
  assert.notEqual(patched, renamed);
  assert.match(patched, /return m\$\.gk\(e\)\?\?null/u);
  assert.match(patched, /if\(u\.mode===`view`\)\{/u);
});

test("automation read view handler fails closed on missing, duplicate, and partial contracts", () => {
  const fixture = officialAutomationMainFixture();
  const noStore = fixture.replace("async#n(e,t){t?.assertCurrent();", "async#n(e,t){");
  const noFallthrough = fixture.replace("return{response:xP()}}function wP(e){", "return null}function wP(e){");
  const noResponse = fixture.replace("`Rendered automation card in the app.`", "`Rendered the automation card.`");
  const duplicateArgs = `${fixture}if(a.mode===\`delete\`){}`;
  const partial = `${fixture}/*${AUTOMATION_READ_VIEW_MARKER}*/`;
  for (const drifted of [noStore, noFallthrough, noResponse, duplicateArgs, partial]) {
    assert.equal(matchesAutomationReadViewContract(drifted), false);
    assert.equal(applyAutomationReadViewPatch(drifted), drifted);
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

test("automation read view handler makes mode=view functional on the current bundle shape", async () => {
  const fixture = currentAutomationMainFixture();
  assert.equal(matchesAutomationReadViewContract(fixture), true);
  const patched = applyAutomationReadViewPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(patched.split(AUTOMATION_READ_VIEW_MARKER).length - 1, 1);
  assert.equal(matchesAutomationReadViewContract(patched), true);
  assert.equal(applyAutomationReadViewPatch(patched), patched);
  assert.match(patched, /if\("view"===s\.mode\)\{/u);
  assert.match(patched, /try\{return\(0,em\.OeD\)\(e\)\?\?null\}catch\{return null\}/u);

  const official = loadFixtureModule(fixture);
  const ignored = await official.lMe(...automationToolCall({ mode: "view", id: "a1" }));
  assert.equal(ignored.response.contentItems[0].text, "Rendered automation card in the app.");

  const linux = loadFixtureModule(patched);
  linux.store.set("a1", {
    id: "a1",
    kind: "cron",
    name: "Nightly digest",
    status: "PAUSED",
    rrule: "FREQ=DAILY;BYHOUR=9",
    nextRunAt: null,
    prompt: "confidential prompt body",
    cwds: ["/home/sandbox/private-checkout"],
    targetThreadId: "thread-2f9c",
  });

  const read = await linux.lMe(...automationToolCall({ mode: "view", id: "a1" }));
  assert.equal(read.response.contentItems[0].text, "Read automation state from the app.");
  const payload = read.response.contentItems[1].text;
  assert.deepEqual(JSON.parse(payload), {
    automationId: "a1",
    mode: "view",
    exists: true,
    kind: "cron",
    name: "Nightly digest",
    status: "PAUSED",
    rrule: "FREQ=DAILY;BYHOUR=9",
    hasNextRun: false,
    snapshot: { kind: "cron", name: "Nightly digest", rrule: "FREQ=DAILY;BYHOUR=9" },
  });
  for (const secret of ["confidential prompt body", "/home/sandbox/private-checkout", "thread-2f9c"]) {
    assert.equal(payload.includes(secret), false, `read leaked ${secret}`);
  }

  const missing = await linux.lMe(...automationToolCall({ mode: "view", id: "gone" }));
  assert.equal(missing.response.contentItems[0].text, "Automation does not exist in the app.");
  assert.deepEqual(JSON.parse(missing.response.contentItems[1].text), {
    automationId: "gone",
    mode: "view",
    exists: false,
    snapshot: null,
  });

  const created = await linux.lMe(...automationToolCall({ mode: "create", kind: "cron" }));
  assert.equal(created.response.contentItems[0].text, "Created automation in the app.");
  const deleted = await linux.lMe(...automationToolCall({ mode: "delete", id: "a1" }));
  assert.equal(deleted.response.contentItems[0].text, "Automation already does not exist in the app.");
});

test("automation read view handler fails closed on drifted current bundle contracts", () => {
  const fixture = currentAutomationMainFixture();
  const drifted = [
    fixture.replace('async #n(e,t){t?.assertCurrent();', "async #n(e,t){"),
    fixture.replace('return{response:LZ()}}function L2(e){', "return null}function L2(e){"),
    fixture.replace('"Rendered automation card in the app."', '"Rendered the automation card."'),
    fixture.replace('if("delete"===s.mode){', 'if(s.mode==="delete"){'),
    `${fixture}/*${AUTOMATION_READ_VIEW_MARKER}*/`,
  ];
  for (const source of drifted) {
    assert.equal(matchesAutomationReadViewContract(source), false);
    assert.equal(applyAutomationReadViewPatch(source), source);
  }
});

test("inline automation view reads remain inside the upstream host and migration guards", async () => {
  const fixture = inlineAutomationMainFixture();
  assert.equal(matchesAutomationReadViewContract(fixture), true);
  const patched = applyAutomationReadViewPatch(fixture);
  assert.notEqual(patched, fixture);
  assert.equal(matchesAutomationReadViewContract(patched), true);
  assert.equal(applyAutomationReadViewPatch(patched), patched);

  const linux = loadFixtureModule(patched);
  linux.store.set("a1", {
    id: "a1", kind: "cron", name: "Nightly digest", status: "PAUSED",
    rrule: "FREQ=DAILY", nextRunAt: null, prompt: "private prompt", cwds: ["/private"],
  });
  const call = (hostId, argumentsValue) => linux.service.executeUpdateTool({ hostId, threadId: null, argumentsValue });
  const read = await call("local", { mode: "view", id: "a1" });
  assert.equal(read.response.contentItems[0].text, "Read automation state from the app.");
  const payload = read.response.contentItems[1].text;
  assert.deepEqual(JSON.parse(payload), {
    automationId: "a1", mode: "view", exists: true, kind: "cron", name: "Nightly digest",
    status: "PAUSED", rrule: "FREQ=DAILY", hasNextRun: false,
    snapshot: { kind: "cron", name: "Nightly digest", rrule: "FREQ=DAILY" },
  });
  assert.doesNotMatch(payload, /private prompt|\/private/);
  const missing = await call("local", { mode: "view", id: "missing" });
  assert.equal(missing.response.contentItems[0].text, "Automation does not exist in the app.");
  assert.deepEqual(JSON.parse(missing.response.contentItems[1].text), {
    automationId: "missing", mode: "view", exists: false, snapshot: null,
  });
  assert.equal((await call("local", { mode: "create" })).response.contentItems[0].text, "Created automation in the app.");
  assert.equal((await call("local", { mode: "delete", id: "a1" })).response.contentItems[0].text, "Deleted automation in the app.");

  const readsBeforeGuard = linux.readCount();
  assert.equal((await call("remote", { mode: "view", id: "a1" })).response.success, false);
  linux.service.habitatAutomationsService = { isLocalMigrationActive: () => true, getMigrationOwner: () => null };
  assert.equal((await call("local", { mode: "view", id: "a1" })).response.success, false);
  assert.equal(linux.readCount(), readsBeforeGuard);
});

test("inline automation view fails closed for changed guards, scope, and partial patches", () => {
  const fixture = inlineAutomationMainFixture();
  const patched = applyAutomationReadViewPatch(fixture);
  const drifted = [
    fixture.replace("isLocalMigrationActive", "migrationGuardChanged"),
    fixture.replace("let s=i.data;", "let em={},s=i.data;"),
    fixture.replace("let s=i.data;", "let {em}=globalThis,s=i.data;"),
    fixture.replace("executeUpdateTool(e){", "}class OtherHandler{executeUpdateTool(e){"),
    fixture.replace("if(\"delete\"===s.mode)", "if(\"delete\"===other.mode)"),
    fixture.replace("e=>e instanceof Zv?e.message:null", "e=>e.message"),
    fixture + fixture,
    patched.replace("Read automation state from the app.", "Changed response."),
    patched.replace("kind:codexLinuxAutomationItem.kind", "kind:null"),
  ];
  for (const source of drifted) {
    assert.equal(matchesAutomationReadViewContract(source), false);
    assert.equal(applyAutomationReadViewPatch(source), source);
  }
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
  const buildChunks = fs.readdirSync(buildDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(buildDir, name), "utf8"));

  const viewOwners = buildChunks.filter((source) => matchesAutomationReadViewContract(source));
  assert.equal(viewOwners.length, 1);
  const patchedView = applyAutomationReadViewPatch(viewOwners[0]);
  assert.notEqual(patchedView, viewOwners[0]);
  assert.equal(applyAutomationReadViewPatch(patchedView), patchedView);

  const createOwners = buildChunks.filter((source) => patchAutomationPausedCreateSource(source).matched === 1);
  assert.equal(createOwners.length, 1);
  assert.equal(patchAutomationPausedCreateSource(createOwners[0]).changed, 0);
  const discovery = findAutomationPausedCreateBundle(appDir);
  assert.equal(discovery.result.matched, 1);
  assert.equal(discovery.result.changed, 0);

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
  const source = chunk(DYNAMIC_TOOLS);
  assert.equal(matchesAutomationUpdateEagerToolContract(source), false);
  assert.equal(applyAutomationUpdateEagerToolPatch(source), source);
});

test("retired inline host and migration guard spellings are rejected byte-identically", () => {
  const fixture = inlineAutomationMainFixture();
  const retiredHost = fixture.replace('#re(e,t){return"local"!==e.hostId?', "#re(e,t){return e.hostId!==zz.n?");
  assert.notEqual(retiredHost, fixture);
  assert.equal(matchesAutomationReadViewContract(retiredHost), false);
  assert.equal(applyAutomationReadViewPatch(retiredHost), retiredHost);
  const retiredMigration = fixture.replace(
    'text:null!=this.habitatAutomationsService.getMigrationOwner()?"Sync complete":"Sync pending"',
    'text:"Local automation changes must use the Automations app after migration consent."',
  );
  assert.notEqual(retiredMigration, fixture);
  assert.equal(matchesAutomationReadViewContract(retiredMigration), false);
  assert.equal(applyAutomationReadViewPatch(retiredMigration), retiredMigration);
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

function scheduleModule({ id = "qKlE", parser = "W", summary = "Q", combine = "es", number = "ee" } = {}) {
  return `${id}(e,t,n){var o=n("rr"),u=n("ut");` +
    `function ${number}(e){return Array.isArray(e)?"number"==typeof e[0]?e[0]:null:"number"==typeof e?e:null}` +
    `function ${combine}(e,t){return String(e).padStart(2,"0")+":"+String(t).padStart(2,"0")}` +
    `function ${parser}(e){if(!e)return null;try{var t,n,r;let i,a,l=(0,o.YI)(e),c=l.rrules()[0];if(!c)return null;let p=c.options,f=days(p),m=${number}(p.byminute);` +
    "return{freq:p.freq,isSingleRecurrence:1===l.rrules().length,hasMultipleTimeValues:Array.isArray(p.byhour)&&p.byhour.length>1||Array.isArray(p.byminute)&&p.byminute.length>1,interval:Math.max(1,Math.round(p.interval??1)),minute:m,origOptions:c.origOptions,rruleText:e," +
    `time:(t=p.byhour,n=p.byminute,r=p,i=${number}(t),a=${number}(n),null!=i&&null!=a?${combine}(i,a):r.dtstart?${combine}(r.dtstart.getHours(),r.dtstart.getMinutes()):h),weekdays:f}}catch{return null}}` +
    `function ${summary}(e,t){if(!e||e.hasMultipleTimeValues)return null;let n=L(e.weekdays),r=7===n.length;if(e.freq!==o.p3.DAILY&&e.freq!==o.p3.WEEKLY)return null;let i=(0,u.mm)(e.time,t);return i?function({intl:e,timeLabel:n}){return e.formatMessage({id:"settings.automations.scheduleSummary.daily",defaultMessage:"Daily at {time}"},{time:n})}({intl:t,isEveryDay:r,timeLabel:i,weekdays:n}):null}` +
    `function render(e,t){return ${summary}(${parser}(N(e)),t)??null}n.d(t,{render:()=>render})` +
    "}";
}

function renderSchedule(source, options) {
  const modules = loadChunkModules(source, { days: () => [], L: (value) => value, N: (value) => value, h: "00:00" });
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
  assert.match(patched, /hasMultipleTimeValues:codexLinuxRruleTimes\(p\.byhour,p\.byminute,p,es\)\.length>1,/u);
  assert.match(patched, /timeValues:codexLinuxRruleTimes\(p\.byhour,p\.byminute,p,es\),weekdays:f\}/u);
  assert.match(patched, /function Q\(e,t\)\{if\(!e\)return null;/u);
  assert.match(patched, /let i=codexLinuxAutomationTimeLabel\(e,t,\(e,t\)=>\(0,u\.mm\)\(e,t\)\);return i\?/u);
  assert.equal(matchesAutomationScheduleContract(patched), true);
  assert.equal(applyAutomationScheduleMultiTimePatch(patched), patched);

  const multi = { freq: 3, byhour: [17, 9], byminute: [0] };
  assert.equal(renderSchedule(source, multi), null);
  assert.equal(renderSchedule(patched, multi), "Daily at [09:00] and [17:00]");
  assert.equal(renderSchedule(patched, { freq: 3, byhour: [8], byminute: [30] }), "Daily at [08:30]");
});

test("schedule matcher rejects duplicate, partial, and incoherent owners", () => {
  const owner = scheduleModule();
  const cases = [
    chunk(owner, scheduleModule({ id: "aaaa", parser: "P", summary: "S" })),
    chunk(owner.replace("time:(t=p.byhour", "time:(t=p.byhours")),
    chunk(owner.replace("function render(e,t){return Q(W(N(e)),t)??null}", "")),
    chunk(owner.replace("if(!e||e.hasMultipleTimeValues)return null;", "if(!e)return null;")),
    chunk(owner.replace("let i=(0,u.mm)(e.time,t);", "let i=(0,u.mm)(e.dtstart,t);")),
    chunk(owner.replace("function render(", "function Q(e,t){if(!e||e.hasMultipleTimeValues)return null;return t}function render(")),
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

test("Neon automation response preserves extended prose and dollar-bearing identifiers", () => {
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const original = inlineAutomationMainFixture();
  const start = original.indexOf("function LZ(e){");
  const open = original.indexOf("{", start);
  const end = findMatchingBrace(original, open) + 1;
  const prose = "Created automation in the app. Cost is $$5 and $&.";
  assert.ok(start >= 0 && end > open);
  const helper = original.slice(start, end)
    .replace(/\be\b/g, () => "$$")
    .replace("Created automation in the app.", () => prose);
  const source = original.slice(0, start) + helper + original.slice(end);
  const patched = applyAutomationReadViewPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyAutomationReadViewPatch(patched), patched);
  assert.ok(patched.includes(JSON.stringify(prose)));
  assert.ok(patched.includes('"view"===$$.mode'));
  const drifted = source.replace(prose, "Unexpected create acknowledgement.");
  assert.equal(applyAutomationReadViewPatch(drifted), drifted);
});
