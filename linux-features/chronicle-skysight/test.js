#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");

const {
  applyChronicleSkysightMainBridgePatch,
  applyChronicleSkysightPluginGatePatch,
  chronicleControllerContract,
  chronicleSkysightBridgeSource,
  chronicleSkysightRouteSource,
  descriptors,
  recordReplayRuntimeHelperSource,
} = require("./patch.js");

const featureDir = __dirname;

function repoRoot() {
  return path.resolve(featureDir, "../..");
}

// The GNOME extension serves the recorder only under the names it lists.
function gnomeExtensionRecorderNames() {
  const extension = fs.readFileSync(
    path.join(repoRoot(), "computer-use-linux/gnome-shell-extension/extension.js"),
    "utf8",
  );
  const [, names] = extension.match(/^const RECORDER_EXECUTABLES = \[(.*)\];$/m);
  return names.split(",").map((name) => name.trim().replaceAll("'", ""));
}

function captureWarns(fn) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

// Current signed window message handler: the one trusted IPC entry that owns
// the chunked reply sender. The shared host bridge adds its case here.
const HOST_HANDLER_FIXTURE = "class MessageHandler{globalState;chunkedMessageSender;constructor(){this.chunkedMessageSender={sendInlineMessageForView:(e,t)=>{(globalThis.viewMessages??=[]).push({view:e,message:t})}}}async handleMessage(e,t){switch(t.type){case\"log-message\":break}}}var messageHandler=new MessageHandler;";

// Previous Vite/rolldown minifier shape (template literals, `x==null`, `var X=class`).
function retiredMinifierChronicleMainFixture() {
  return [
    "var Base={Tf:class{}};",
    "var Empty={state:`stopped`,currentSegmentEventsPath:null,currentSegmentMetadataPath:null};",
    "var Hse=class{dependencies;cachedStatus=Empty;desiredState=`stopped`;pendingOperation=Promise.resolve();finishPendingPauseResume=null;pendingStatus=null;constructor(e){this.dependencies=e}getCachedStatus(){return this.cachedStatus}shouldReconcileAfterServiceRespawn(){return this.desiredState===`running`}status(){return this.pendingStatus??=this.request(`skysightStatus`).then(e=>(e.state===`stopped`&&this.finishPendingPauseResume?.(e),e)).finally(()=>{this.pendingStatus=null}),this.pendingStatus}enable(){return this.desiredState=`running`,this.runSerialized(()=>this.withFailedEnableRollback(async()=>(await this.dependencies.archiveLegacyChronicleSkill(),this.dependencies.reconcileComputerHistoryPluginInstallation(!0),this.request(`skysightStart`)))).catch(e=>{throw this.desiredState===`running`&&(this.desiredState=`stopped`),e})}reconcileEnabled(){return this.desiredState=`running`,this.runSerialized(()=>this.withFailedEnableRollback(async()=>{await this.dependencies.archiveLegacyChronicleSkill(),this.dependencies.reconcileComputerHistoryPluginInstallation(!0);let e=await this.status();return e.state===`stopped`?this.request(`skysightStart`):(this.desiredState===`running`&&(this.desiredState=e.state),e)}))}disable(){let e=this.desiredState;return this.desiredState=`stopped`,this.runSerialized(async()=>{let e=this.cachedStatus.state===`stopped`?this.cachedStatus:await this.stopRecorder();return this.dependencies.reconcileComputerHistoryPluginInstallation(!1),e}).catch(t=>{throw this.desiredState===`stopped`&&(this.desiredState=e),t})}stop(){return this.desiredState=`stopped`,this.runSerialized(()=>this.stopRecorder())}pause(e){let t=this.desiredState,n=e==null?`paused`:`running`;return this.desiredState=n,this.runSerialized(()=>this.requestPauseResume(`skysightPause`,e)).catch(e=>{throw this.desiredState===n&&(this.desiredState=t),e})}resume(){let e=this.desiredState;return this.desiredState=`running`,this.runSerialized(async()=>{let e=await this.status();return e.state===`stopped`?this.request(`skysightStart`):e.state===`running`?e:this.requestPauseResume(`skysightResume`)}).catch(t=>{throw this.desiredState===`running`&&(this.desiredState=e),t})}getSettings(){return this.dependencies.request({method:`skysightGetSettings`,params:{}})}updateSettings(e){return this.dependencies.request({method:`skysightUpdateSettings`,params:{settings:e}})}clearHistory(e,t){return this.dependencies.request({method:`skysightClearHistory`,params:{interval:t,scope:e}}).then(e=>(this.cachedStatus=e,e))}requestPauseResume(e,t){return new Promise((n,r)=>{this.finishPendingPauseResume=n,(e===`skysightPause`?this.dependencies.request({method:e,params:t==null?{}:{duration:t}}):this.dependencies.request({method:e,params:{}})).then(n,r)}).then(e=>(this.cachedStatus=e,e)).finally(()=>{this.finishPendingPauseResume=null})}request(e){return this.dependencies.request({method:e,params:{}}).then(e=>(this.cachedStatus=e,e))}async withFailedEnableRollback(e){try{return await e()}catch(e){try{await this.stopRecorder()}catch(t){throw AggregateError([e,t],`Failed to enable Chronicle and stop the recorder during rollback`)}throw e}}async stopRecorder(){let e=await this.request(`skysightStop`);if(e.state!==`stopped`||e.currentSegmentEventsPath!=null||e.currentSegmentMetadataPath!=null)throw Error(`invalid stop`);return e}runSerialized(e){let t=this.pendingOperation.then(e,e);return this.pendingOperation=t.then(()=>{},()=>{}),t}};",
    "var $O=class extends Base.Tf{constructor(e,t,n,r,i,a){super(),this.appServerConnection=e,this.getController=t,this.isEligible=n,this.loadApplications=r,this.loadApplicationsByBundleIdentifier=i,this.history=a}async getState(){let e=this.#i(),[t,n]=await Promise.all([this.appServerConnection.isChronicleFeatureConfigured(),e.status()]);return this.#t(t,n.state)}async retryActivation(){this.#r();try{await this.appServerConnection.reconcileSkysightChronicle()}catch{}return this.getState()}async setEnabled(e){if(!e)return this.#e();let t=this.#i();try{let e=await this.appServerConnection.enableSkysightChronicle();return await this.#n(!0),this.#t(!0,e.state)}catch(e){if(e===`pending`)return await this.#n(!0),{enabled:!0,recorderState:`stopped`,activationState:`waiting_for_permissions`};throw e}}async pause(){let e=await this.#i().pause();return this.#t(!0,e.state)}async resume(){this.#r();let e=await this.appServerConnection.resumeChronicle();return this.#t(e.enabled,e.running?`running`:`stopped`)}async getSettings(){return this.#i().getSettings()}async updateSettings(e){return this.#i().updateSettings(e)}async listApplications(){return this.#r(),this.loadApplications()}async resolveApplications(e){return this.#r(),this.loadApplicationsByBundleIdentifier(e)}async listHistory(){return this.#r(),this.history.list()}async listHistorySuggestions(){return this.#r(),this.history.listSuggestions()}async listHistorySummaryIntervals({sinceMs:e}){return this.#r(),this.history.listSummaryIntervals(e)}async clearHistory(e,t){await this.#i().clearHistory(e,t)}async#e(){return this.#i().disable()}#t(e,t){return{enabled:e,recorderState:t}}async#n(e){await this.appServerConnection.sendAppServerRequest(`config/value/write`,{keyPath:`chronicle`,value:e})}#r(){if(!this.isEligible())throw Error(`Chronicle is not available`)}#i(){this.#r();let e=this.getController();if(e==null)throw Error(`Chronicle is unavailable`);return e}};",
    "function Cr(){return{skysight:false}}let N=process.platform===`darwin`,xe;",
    "var Ce={requestComputerUseWorker(e){return globalThis.worker(e)}},Xe={reconcileComputerHistoryPluginInstallation(e){return globalThis.reconcileComputerHistoryPluginInstallation(e)}},U={broadcastQueryCacheInvalidation(){}},V={codexHome:`/tmp`};async function archive(e){return globalThis.archiveLegacyChronicleSkill(e)}",
    "N&&(xe=new Hse({request:Ce.requestComputerUseWorker,reconcileComputerHistoryPluginInstallation:e=>{Xe.reconcileComputerHistoryPluginInstallation(e)},archiveLegacyChronicleSkill:async()=>{await archive({codexHome:V.codexHome,reason:`skysight_gate_enabled`})&&U.broadcastQueryCacheInvalidation([`skills`])}}));",
    "var appOptions={getSkysightRecorderController:()=>Cr().skysight?xe:null,artifactSessionHostLifecycle:null};",
    "var connection={enableSkysightChronicle:()=>xe.enable(),resumeChronicle:()=>xe.resume()};",
    "var Host=class{constructor(){this.options=appOptions;let i=connection;this.services={chronicle:process.platform===`darwin`&&this.options.getSkysightRecorderController!=null?new $O(i,this.options.getSkysightRecorderController,()=>Cr().skysight,()=>globalThis.applications,e=>globalThis.resolvedApplications,{list:()=>globalThis.history,listSuggestions:()=>globalThis.historySuggestions,listSummaryIntervals:e=>[e]}):void 0}}};var host=new Host;",
    HOST_HANDLER_FIXTURE,
  ].join("");
}

// Current rspack/SWC minifier shape (double quotes, Yoda comparisons, class declarations).
function currentChronicleMainFixture() {
  return [
    "var Base={TF:class{}};",
    "let Empty={state:\"stopped\",eventStreamRootPath:null,currentSegmentEventsPath:null,currentSegmentMetadataPath:null,suppressedEventsPath:null,startedAtMs:null,endedAtMs:null};",
    "class Hse{dependencies;cachedStatus=Empty;desiredState=\"stopped\";pendingOperation=Promise.resolve();finishPendingPauseResume=null;pendingStatus=null;constructor(e){this.dependencies=e}getCachedStatus(){return this.cachedStatus}shouldReconcileAfterServiceRespawn(){return\"running\"===this.desiredState}status(){return null==this.pendingStatus&&(this.pendingStatus=this.request(\"skysightStatus\").then(e=>(\"stopped\"===e.state&&this.finishPendingPauseResume?.(e),e)).finally(()=>{this.pendingStatus=null})),this.pendingStatus}enable(){return this.desiredState=\"running\",this.runSerialized(()=>this.withFailedEnableRollback(async()=>(await this.dependencies.archiveLegacyChronicleSkill(),this.dependencies.reconcileComputerHistoryPluginInstallation(!0),this.request(\"skysightStart\")))).catch(e=>{throw\"running\"===this.desiredState&&(this.desiredState=\"stopped\"),e})}reconcileEnabled(){return this.desiredState=\"running\",this.runSerialized(()=>this.withFailedEnableRollback(async()=>{await this.dependencies.archiveLegacyChronicleSkill(),this.dependencies.reconcileComputerHistoryPluginInstallation(!0);let e=await this.status();return\"stopped\"!==e.state?(\"running\"===this.desiredState&&(this.desiredState=e.state),e):this.request(\"skysightStart\")}))}disable(){let e=this.desiredState;return this.desiredState=\"stopped\",this.runSerialized(async()=>{let e=\"stopped\"===this.cachedStatus.state?this.cachedStatus:await this.stopRecorder();return this.dependencies.reconcileComputerHistoryPluginInstallation(!1),e}).catch(t=>{throw\"stopped\"===this.desiredState&&(this.desiredState=e),t})}stop(){return this.desiredState=\"stopped\",this.runSerialized(()=>this.stopRecorder())}pause(e){let t=this.desiredState,r=null==e?\"paused\":\"running\";return this.desiredState=r,this.runSerialized(()=>this.requestPauseResume(\"skysightPause\",e)).catch(e=>{throw this.desiredState===r&&(this.desiredState=t),e})}resume(){let e=this.desiredState;return this.desiredState=\"running\",this.runSerialized(async()=>{let e=await this.status();return\"stopped\"===e.state?this.request(\"skysightStart\"):\"running\"===e.state?e:this.requestPauseResume(\"skysightResume\")}).catch(t=>{throw\"running\"===this.desiredState&&(this.desiredState=e),t})}getSettings(){return this.dependencies.request({method:\"skysightGetSettings\",params:{}})}updateSettings(e){return this.dependencies.request({method:\"skysightUpdateSettings\",params:{settings:e}})}clearHistory(e,t){return this.dependencies.request({method:\"skysightClearHistory\",params:{interval:t,scope:e}}).then(e=>(this.cachedStatus=e,e))}requestPauseResume(e,t){return new Promise((r,n)=>{this.finishPendingPauseResume=r,(\"skysightPause\"===e?this.dependencies.request({method:e,params:null==t?{}:{duration:t}}):this.dependencies.request({method:e,params:{}})).then(r,n)}).then(e=>(this.cachedStatus=e,e)).finally(()=>{this.finishPendingPauseResume=null})}request(e){return this.dependencies.request({method:e,params:{}}).then(e=>(this.cachedStatus=e,e))}async withFailedEnableRollback(e){try{return await e()}catch(e){try{await this.stopRecorder()}catch(t){throw AggregateError([e,t],\"Failed to enable Chronicle and stop the recorder during rollback\")}throw e}}async stopRecorder(){let e=await this.request(\"skysightStop\");if(\"stopped\"!==e.state||null!=e.currentSegmentEventsPath||null!=e.currentSegmentMetadataPath)throw Error(\"Chronicle stopped but did not close its current segment\");return e}runSerialized(e){let t=this.pendingOperation.then(e,e);return this.pendingOperation=t.then(()=>{},()=>{}),t}}",
    "class $O extends Base.TF{appServerConnection;getController;isEligible;loadApplications;loadApplicationsByBundleIdentifier;history;constructor(e,t,r,n,i,s){super(),this.appServerConnection=e,this.getController=t,this.isEligible=r,this.loadApplications=n,this.loadApplicationsByBundleIdentifier=i,this.history=s}async getState(){let e=this.#tt(),[t,r]=await Promise.all([this.appServerConnection.isChronicleFeatureConfigured(),e.status()]);return this.#tr(t,r.state)}async retryActivation(){this.#tn();try{await this.appServerConnection.reconcileSkysightChronicle()}catch{}return this.getState()}async setEnabled(e){if(!e)return this.#ti();try{let e=await this.appServerConnection.enableSkysightChronicle();return await this.#ts(!0),this.#tr(!0,e.state)}catch(e){if(\"pending\"===e)return await this.#ts(!0),{enabled:!0,recorderState:\"stopped\",activationState:\"waiting_for_permissions\"};throw e}}async pause(){let e=await this.#tt().pause();return this.#tr(!0,e.state)}async resume(){this.#tn();let e=await this.appServerConnection.resumeChronicle();return this.#tr(e.enabled,e.running?\"running\":\"stopped\")}async getSettings(){return this.#tt().getSettings()}async updateSettings(e){return this.#tt().updateSettings(e)}async listApplications(){return this.#tn(),this.loadApplications()}async resolveApplications(e){return this.#tn(),this.loadApplicationsByBundleIdentifier(e)}async listHistory(){return this.#tn(),this.history.list()}async listHistorySuggestions(){return this.#tn(),this.history.listSuggestions()}async listHistorySummaryIntervals({sinceMs:e}){return this.#tn(),this.history.listSummaryIntervals(e)}async clearHistory(e,t){await this.#tt().clearHistory(e,t)}async #ti(){return this.#tt().disable()}#tr(e,t){return{enabled:e,recorderState:t}}async #ts(e){await this.appServerConnection.sendAppServerRequest(\"config/value/write\",{keyPath:\"chronicle\",value:e})}#tn(){if(!this.isEligible())throw Error(\"Chronicle is not available\")}#tt(){this.#tn();let e=this.getController();if(null==e)throw Error(\"Chronicle is unavailable\");return e}}",
    "var Fl={Cr(){return{skysight:false}}};let N=\"darwin\"===process.platform,xe;",
    "var Ce={requestComputerUseWorker(e){return globalThis.worker(e)}},Xe={reconcileComputerHistoryPluginInstallation(e){return globalThis.reconcileComputerHistoryPluginInstallation(e)}},U={broadcastQueryCacheInvalidation(){}},V={codexHome:\"/tmp\"};async function archive(e){return globalThis.archiveLegacyChronicleSkill(e)}",
    "N&&(xe=new Hse({request:Ce.requestComputerUseWorker,reconcileComputerHistoryPluginInstallation:e=>{Xe.reconcileComputerHistoryPluginInstallation(e)},archiveLegacyChronicleSkill:async()=>{null!=await archive({codexHome:V.codexHome,reason:\"skysight_gate_enabled\"})&&U.broadcastQueryCacheInvalidation([\"skills\"])}}));",
    "var appOptions={getSkysightRecorderController:()=>Fl.Cr().skysight?xe:null,artifactSessionHostLifecycle:null};",
    "var connection={enableSkysightChronicle:()=>xe.enable(),resumeChronicle:()=>xe.resume()};",
    "class Host{constructor(){this.options=appOptions;let i=connection;this.services={chronicle:\"darwin\"===process.platform&&null!=this.options.getSkysightRecorderController?new $O(i,this.options.getSkysightRecorderController,()=>Fl.Cr().skysight,()=>globalThis.applications,e=>globalThis.resolvedApplications,{list:()=>globalThis.history,listSuggestions:()=>globalThis.historySuggestions,listSummaryIntervals:e=>[e]}):void 0}}}var host=new Host;",
    HOST_HANDLER_FIXTURE,
  ].join("");
}

test("chronicle-skysight is an independent disabled-by-default feature", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(featureDir, "feature.json"), "utf8"),
  );

  assert.equal(manifest.id, "chronicle-skysight");
  assert.equal(manifest.title, "Chronicle / Skysight Activity Memory");
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.requires ?? [], []);
  assert.equal(fs.existsSync(path.join(featureDir, "README.md")), true);
});

test("chronicle-skysight launcher hook shares one private runtime directory across launches", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(featureDir, "feature.json"), "utf8"));
  const { source, mode } = manifest.runtimeHooks.launcher;
  assert.equal(mode, "0755");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skysight-hook-"));
  try {
    // The directory name depends only on the user id, so a fake id keeps the
    // test away from the real runtime directory.
    const user = `test-${path.basename(workspace)}`;
    const runtimeDir = `/tmp/codex-skysight-${user}`;
    fs.writeFileSync(path.join(workspace, "id"), `#!/bin/sh\necho ${user}\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${workspace}:${process.env.PATH}` };
    delete env.CODEX_SKYSIGHT_RUNTIME_DIR;
    const run = (extra = {}) => execFileSync("bash", [path.join(featureDir, source)],
      { env: { ...env, ...extra }, encoding: "utf8" });
    try {
      assert.equal(run({ CODEX_SKYSIGHT_RUNTIME_DIR: "/custom/skysight" }), "");
      assert.equal(fs.existsSync(runtimeDir), false);
      const expected = `env CODEX_SKYSIGHT_RUNTIME_DIR=${runtimeDir}\n`;
      assert.equal(run(), expected);
      assert.equal(fs.statSync(runtimeDir).mode & 0o777, 0o700);
      assert.equal(run(), expected, "a later launch finds the same daemon state");
      fs.chmodSync(runtimeDir, 0o755);
      assert.equal(run(), "", "a directory others can read is refused");
      fs.rmdirSync(runtimeDir);
      fs.symlinkSync(workspace, runtimeDir);
      assert.equal(run(), "", "a symlink is refused");
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("chronicle-skysight owns standalone plugin and backend stage files", () => {
  for (const relative of [
    "stage.sh",
    "cleanup.sh",
    "plugin-template/.codex-plugin/plugin.json",
    "plugin-template/.mcp.json",
    "plugin-template/skills/chronicle-skysight/SKILL.md",
  ]) {
    assert.equal(fs.existsSync(path.join(featureDir, relative)), true, relative);
  }
});

test("chronicle-skysight stages restricted MCP plugin and shared backend", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-chronicle-skysight-stage-"));
  try {
    const installDir = path.join(workspace, "install");
    const fakeBinary = path.join(workspace, "codex-record-replay-linux");
    const marketplace = path.join(
      installDir,
      "resources/plugins/openai-bundled/.agents/plugins/marketplace.json",
    );
    fs.mkdirSync(path.dirname(marketplace), { recursive: true });
    fs.writeFileSync(marketplace, JSON.stringify({ plugins: [] }));
    fs.writeFileSync(fakeBinary, "#!/bin/sh\nprintf '{\"ok\":true}\\n'\n");
    fs.chmodSync(fakeBinary, 0o755);

    execFileSync("bash", [path.join(featureDir, "stage.sh")], {
      cwd: workspace,
      env: {
        ...process.env,
        SCRIPT_DIR: repoRoot(),
        INSTALL_DIR: installDir,
        CODEX_RECORD_REPLAY_LINUX_SOURCE: fakeBinary,
      },
      stdio: "pipe",
    });

    const nativeBinary = path.join(installDir, "resources/native/codex-record-replay-linux");
    const pluginDir = path.join(
      installDir,
      "resources/plugins/openai-bundled/plugins/computer-history",
    );
    const pluginManifest = JSON.parse(
      fs.readFileSync(path.join(pluginDir, ".codex-plugin/plugin.json"), "utf8"),
    );
    const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, ".mcp.json"), "utf8"));
    const plugins = JSON.parse(fs.readFileSync(marketplace, "utf8")).plugins;
    assert.equal(fs.statSync(nativeBinary).mode & 0o111 ? true : false, true);
    assert.equal(pluginManifest.name, "computer-history");
    assert.equal(fs.existsSync(path.join(pluginDir, "bin/codex-record-replay-linux")), true);
    assert.deepEqual(mcp.mcpServers["chronicle-skysight"], {
      command: "./bin/codex-record-replay-linux",
      args: ["skysight", "mcp"],
      cwd: ".",
      env_vars: ["CODEX_SKYSIGHT_RUNTIME_DIR"],
    });
    assert.ok(gnomeExtensionRecorderNames().includes(path.basename(mcp.mcpServers["chronicle-skysight"].command)));
    assert.equal(
      plugins.some(
        (plugin) => plugin.name === "computer-history"
          && plugin.source?.path === "./plugins/computer-history",
      ),
      true,
    );
    assert.equal(plugins.some((plugin) => plugin.name === "chronicle-skysight"), false);
    assert.equal(plugins.some((plugin) => plugin.name === "record-and-replay"), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("chronicle-skysight enables current computerHistory plugin descriptors on Linux", () => {
  for (const registryProperty of ["Ds", "Os"]) {
    const source = [
      "var descriptors=[",
      `{...n.${registryProperty}.recordAndReplay,isAvailable:({features:e,platform:t})=>t===\`darwin\`&&e.recordAndReplay},`,
      `{...n.${registryProperty}.computerHistory,isAvailable:({features:e,platform:t})=>t===\`darwin\`&&e.skysight},`,
      `{...n.${registryProperty}.latex,isAvailable:()=>!0}`,
      "];",
    ].join("");

    const patched = applyChronicleSkysightPluginGatePatch(source);

    assert.notEqual(patched, source);
    assert.equal(applyChronicleSkysightPluginGatePatch(patched), patched);
    assert.match(
      patched,
      new RegExp(
        `\\.${registryProperty}\\.computerHistory,isAvailable:\\(\\{features:e,platform:t\\}\\)=>t===\\\`linux\\\`\\|\\|t===\\\`darwin\\\`&&e\\.skysight`,
      ),
    );
    assert.match(
      patched,
      new RegExp(
        `\\.${registryProperty}\\.recordAndReplay,isAvailable:\\(\\{features:e,platform:t\\}\\)=>t===\\\`darwin\\\`&&e\\.recordAndReplay`,
      ),
    );
  }
});

test("chronicle-skysight recognizes the current Rspack plugin gate", () => {
  const source = '{...el.iRL.computerHistory,isAvailable:({features:e,platform:t})=>"darwin"===t&&e.skysight}';
  const patched = applyChronicleSkysightPluginGatePatch(source);
  assert.match(patched, /t===`linux`\|\|t===`darwin`&&e\.skysight/);
  assert.equal(applyChronicleSkysightPluginGatePatch(patched), patched);
});

test("chronicle-skysight plugin gate fails closed for missing, duplicate, and mixed contracts", () => {
  const current = "{...n.Os.computerHistory,isAvailable:({features:e,platform:t})=>t===`darwin`&&e.skysight}";
  const patched = "{...n.Os.computerHistory,isAvailable:({features:e,platform:t})=>t===`linux`||t===`darwin`&&e.skysight}";

  for (const source of [
    "var descriptors=[];",
    `${current},${current}`,
    `${current},${patched}`,
    `${patched},${patched}`,
  ]) {
    assert.equal(applyChronicleSkysightPluginGatePatch(source), source);
  }
});

test("chronicle-skysight reuses the updater-staged backend without Cargo", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "codex-chronicle-skysight-backend-"));
  try {
    const backend = path.join(workspace, "target/release/codex-record-replay-linux");
    fs.mkdirSync(path.dirname(backend), { recursive: true });
    fs.writeFileSync(backend, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const selected = execFileSync(
      "bash",
      ["-c", ". \"$FEATURE_DIR/shared-backend.sh\"; build_chronicle_skysight_backend"],
      {
        cwd: workspace,
        encoding: "utf8",
        env: {
          ...process.env,
          FEATURE_DIR: featureDir,
          SCRIPT_DIR: workspace,
          CODEX_RECORD_REPLAY_LINUX_SOURCE: "",
          HOME: path.join(workspace, "home-without-cargo"),
        },
      },
    ).trim();

    assert.equal(selected, backend);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("chronicle-skysight owns the activity-memory bridge", () => {
  const source = currentChronicleMainFixture();

  const patched = applyChronicleSkysightMainBridgePatch(source);

  assert.deepEqual(descriptors.map(({ id }) => id), [
    "linux-chronicle-skysight-plugin-gate",
    "linux-chronicle-skysight-main-bridge",
    "linux-chronicle-skysight-tray-controls",
  ]);
  assert.equal(chronicleControllerContract(source), "current");
  assert.notEqual(patched, source);
  assert.equal(chronicleControllerContract(patched), "patched");
  assert.equal(applyChronicleSkysightMainBridgePatch(patched), patched);
  const withLaterHandlers = patched.replace(
    ',"get-global-state":async({key:',
    ',"unrelated-handler":async()=>!0,"get-global-state":async({key:',
  );
  assert.equal(chronicleControllerContract(withLaterHandlers), "patched");
  assert.deepEqual(captureWarns(() => applyChronicleSkysightMainBridgePatch(withLaterHandlers)), {
    value: withLaterHandlers,
    warnings: [],
  });
  assert.match(patched, /"chronicle-permissions":async/);
  assert.match(patched, /"linux-record-replay-skysight-start":async/);
  assert.match(patched, /const codexLinuxChronicleBridgeHandlers=\{/);
  assert.equal(patched.split("case\"codex-linux-host-request\":").length, 2);
  assert.equal(patched.split(chronicleSkysightRouteSource()).length, 2);
  assert.doesNotMatch(patched, /set-remote-wsl-connections-enabled/);
  assert.match(patched, /\(N\|\|"linux"===process\.platform\)&&\(xe=new Hse\(/);
  assert.match(patched, /request:"linux"===process\.platform\?codexLinuxChronicleRequest:/);
  assert.match(patched, /reconcileComputerHistoryPluginInstallation:"linux"===process\.platform\?\(\)=>\{\}:/);
  assert.match(patched, /archiveLegacyChronicleSkill:"linux"===process\.platform\?async\(\)=>\{\}:/);
  assert.match(patched, /chronicle:"darwin"===process\.platform&&/);
  assert.doesNotMatch(patched, /chronicle:[^?]*"linux"===process\.platform/);
  assert.match(patched, /getSkysightRecorderController:\(\)=>"linux"===process\.platform\|\|Fl\.Cr\(\)\.skysight\?xe:null/);
  assert.doesNotMatch(patched, /"linux-record-replay-start":async/);
});

test("chronicle-skysight bridge rejects the obsolete plain accessor shape", () => {
  const source = currentChronicleMainFixture();
  assert.equal(chronicleControllerContract(source), "current");
  const patched = applyChronicleSkysightMainBridgePatch(source);
  assert.notEqual(patched, source);
  assert.equal(chronicleControllerContract(patched), "patched");
  assert.equal(applyChronicleSkysightMainBridgePatch(patched), patched);
  const plain = source.replaceAll(
    "()=>Fl.Cr().skysight",
    "()=>Cr().skysight",
  );
  assert.notEqual(plain, source);
  assert.equal(chronicleControllerContract(plain), "drifted");
  const result = captureWarns(() => applyChronicleSkysightMainBridgePatch(plain));
  assert.equal(result.value, plain);
  assert.equal(result.warnings.length, 1);
  const mixed = source.replace(
    "()=>Fl.Cr().skysight?xe:null",
    "()=>Cr().skysight?xe:null",
  );
  assert.equal(chronicleControllerContract(mixed), "drifted");
  assert.equal(applyChronicleSkysightMainBridgePatch(mixed), mixed);
  assert.doesNotMatch(patched, /"linux-record-replay-draft-skill":async/);
});

test("chronicle-skysight composes with Linux view-message route cases at the switch head", () => {
  // Opt-in features (start minimized to tray, agent workspaces) add their own
  // marked cases right after the switch head, before or after this bridge.
  const otherCase = '/*codex-linux-other-feature-route*/case"codex-linux-other-feature-request":globalThis.other(t);break;';
  const laterCase = '/*codex-linux-later-feature-route*/case"codex-linux-later-feature-request":await globalThis.later.call(this,t,m=>this.chunkedMessageSender.sendInlineMessageForView(e,m));break;';
  const source = currentChronicleMainFixture()
    .replace("switch(t.type){", `switch(t.type){${otherCase}`);
  const patched = applyChronicleSkysightMainBridgePatch(source);
  assert.equal(chronicleControllerContract(source), "current");
  assert.equal(chronicleControllerContract(patched), "patched");
  assert.equal(applyChronicleSkysightMainBridgePatch(patched), patched);
  assert.ok(patched.includes(`switch(t.type){${otherCase}case"codex-linux-host-request":`));
  const later = patched.replace("switch(t.type){", `switch(t.type){${laterCase}`);
  assert.equal(chronicleControllerContract(later), "patched");
  assert.equal(applyChronicleSkysightMainBridgePatch(later), later);
  const upstreamCase = currentChronicleMainFixture()
    .replace("switch(t.type){", 'switch(t.type){case"upstream-new":break;');
  assert.equal(chronicleControllerContract(upstreamCase), "drifted");
  const linuxCaseThenUpstream = currentChronicleMainFixture()
    .replace("switch(t.type){", `switch(t.type){${otherCase}case"upstream-new":break;`);
  assert.equal(chronicleControllerContract(linuxCaseThenUpstream), "drifted");
  const prefixBeforeSwitch = currentChronicleMainFixture()
    .replace("switch(t.type){", '/*codex-linux-prefix-feature-route*/if("codex-linux-prefix-feature-request"===t?.type)return;switch(t.type){');
  assert.equal(chronicleControllerContract(prefixBeforeSwitch), "drifted");
});

test("chronicle-skysight patches exactly one signed main-process chunk", { skip: !process.env.CODEX_SIGNED_EXTRACTED_APP }, () => {
  const buildDir = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite/build");
  const chunks = fs.readdirSync(buildDir).filter((name) => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name));
  assert.ok(chunks.length > 1);
  const patchedChunks = [];
  for (const name of chunks) {
    const source = fs.readFileSync(path.join(buildDir, name), "utf8");
    const { value: patched } = captureWarns(() => applyChronicleSkysightMainBridgePatch(source));
    if (patched === source) {
      assert.equal(chronicleControllerContract(source), "drifted", name);
      continue;
    }
    patchedChunks.push(name);
    assert.equal(chronicleControllerContract(source), "current", name);
    assert.equal(chronicleControllerContract(patched), "patched", name);
    const again = captureWarns(() => applyChronicleSkysightMainBridgePatch(patched));
    assert.equal(again.value, patched, name);
    assert.deepEqual(again.warnings, [], name);
    assert.doesNotThrow(() => new (require("node:vm").Script)(patched, { filename: name }), name);
  }
  assert.equal(patchedChunks.length, 1, patchedChunks.join(","));
});

test("chronicle-skysight binds an inlined archive callback to its controller", () => {
  const fixture = currentChronicleMainFixture();
  const original = 'null!=await archive({codexHome:V.codexHome,reason:"skysight_gate_enabled"})';
  const inlined = 'null!=await async function({codexHome:e,reason:t}){' +
    'let nested={value:`literal } ${1+1}`};' + "void nested;".repeat(35) +
    'return archive({codexHome:e,reason:t})}({codexHome:V.codexHome,reason:"skysight_gate_enabled"})';
  const source = fixture.replace(original, inlined);
  assert.notEqual(source, fixture);
  assert.equal(chronicleControllerContract(source), "current");
  const patched = applyChronicleSkysightMainBridgePatch(source);
  assert.notEqual(patched, source);
  assert.equal(chronicleControllerContract(patched), "patched");
  assert.equal(applyChronicleSkysightMainBridgePatch(patched), patched);
  assert.doesNotThrow(() => new (require("node:vm").Script)(patched));

  const outside = source.replace('reason:"skysight_gate_enabled"', 'reason:"other"') +
    ';var unrelated={reason:"skysight_gate_enabled"};';
  const unrelatedCallback = source.replace('reason:"skysight_gate_enabled"', 'reason:"other"') +
    ';var unrelated={archiveLegacyChronicleSkill:async()=>{await archive({reason:"skysight_gate_enabled"})}};';
  for (const drifted of [outside, unrelatedCallback]) {
    assert.equal(chronicleControllerContract(drifted), "drifted");
    assert.equal(applyChronicleSkysightMainBridgePatch(drifted), drifted);
  }
});

test("chronicle-skysight fails closed for missing duplicate ambiguous mixed and partial contracts", () => {
  const current = currentChronicleMainFixture();
  const patched = applyChronicleSkysightMainBridgePatch(current);
  const serviceStart = current.indexOf("class $O extends");
  const serviceEnd = current.indexOf("var Fl=", serviceStart);
  const duplicateService = current
    .slice(serviceStart, serviceEnd)
    .replace("class $O extends", "class $P extends");
  const controllerStart = current.indexOf("class Hse{");
  const duplicateController = current
    .slice(controllerStart, serviceStart)
    .replace("class Hse{", "class Hsf{");
  const variants = {
    retiredMinifier: retiredMinifierChronicleMainFixture(),
    retiredDirectFeatureFlagCall: current.replaceAll("Fl.Cr()", "Cr()"),
    retiredIndirectFeatureFlagCall: current.replaceAll("Fl.Cr()", "(0,Fl.Cr)()"),
    missingHostHandler: current.replace('case"log-message":', 'case"other-message":'),
    missingReplySender: current.replace("globalState;chunkedMessageSender;constructor", "globalState;constructor"),
    duplicateHostHandler: `${current}class OtherHandler{globalState;chunkedMessageSender;async handleMessage(e,t){switch(t.type){case"log-message":break}}}`,
    missingRoute: patched.replace("/*codex-linux-chronicle-skysight-route*/", ""),
    alteredRoute: patched.replace('throw Error("Unsupported Linux bridge method")', "return null"),
    missingHostBridgeCase: patched.replace(/case"codex-linux-host-request":\/\*codexLinuxHostBridgeV1\*\/[^;]+;break;/, ""),
    missingRegistry: patched.replace("const codexLinuxChronicleBridgeHandlers={", "const codexLinuxChronicleHandlers={"),
    missing: current.replace('this.request("skysightStatus")', 'this.request("statusChanged")'),
    missingRollback: current.replace("Failed to enable Chronicle and stop the recorder during rollback", "Failed"),
    duplicateController: current.slice(0, serviceStart) + duplicateController + current.slice(serviceStart),
    missingServiceGate: current.replace('chronicle:"darwin"===process.platform&&', 'chronicle:"win32"===process.platform&&'),
    mismatchedGetter: current.replace("getSkysightRecorderController:()=>Fl.Cr().skysight?xe:null", "getSkysightRecorderController:()=>Fl.Cr().skysight?ye:null"),
    missingReconciliationDependency: current.replace(
      "reconcileComputerHistoryPluginInstallation:e=>",
      "reconcileHistoryPluginInstallation:e=>",
    ),
    missingArchiveDependency: current.replace(
      "archiveLegacyChronicleSkill:async()=>",
      "archiveChronicleSkill:async()=>",
    ),
    ambiguousArchiveDependency: current
      + "var duplicateArchive={archiveLegacyChronicleSkill:async()=>{await archive({reason:\"skysight_gate_enabled\"})}};",
    duplicate: current + current,
    ambiguous: current.slice(0, serviceEnd) + duplicateService + current.slice(serviceEnd),
    mixed: current + patched,
    partial: patched.replace(
      'getSkysightRecorderController:()=>"linux"===process.platform||Fl.Cr().skysight?xe:null',
      "getSkysightRecorderController:()=>Fl.Cr().skysight?xe:null",
    ),
    missingBridgeHandler: patched.replace('"linux-record-replay-skysight-status":async', '"missing-skysight-status":async'),
    missingSettings: current.replace("async getSettings()", "async readSettings()"),
    missingApplicationResolution: current.replace("async resolveApplications(e)", "async resolvePrograms(e)"),
    missingHistory: current.replace("async listHistory()", "async readHistory()"),
    missingHistorySuggestions: current.replace("async listHistorySuggestions()", "async readHistorySuggestions()"),
    missingHistoryIntervals: current.replace("async listHistorySummaryIntervals({sinceMs:e})", "async readHistorySummaryIntervals({sinceMs:e})"),
    missingClear: current.replace("async clearHistory(e,t)", "async eraseHistory(e,t)"),
  };

  for (const [name, source] of Object.entries(variants)) {
    assert.equal(chronicleControllerContract(source), "drifted", name);
    const result = captureWarns(() => applyChronicleSkysightMainBridgePatch(source));
    assert.equal(result.value, source, name);
    assert.equal(result.warnings.length, 1, name);
    assert.match(result.warnings[0], /coherent current Chronicle controller contract/, name);
  }
});

test("chronicle-skysight drives recorder controls without exposing the unsupported Linux service", async () => {
  const source = currentChronicleMainFixture();
  const patched = applyChronicleSkysightMainBridgePatch(source);
  const calls = [];
  const responses = [
    { state: "stopped", is_running: false, currentSegmentEventsPath: "/last/events.jsonl", currentSegmentMetadataPath: "/last/metadata.json" },
    { state: "running", is_running: true },
    { state: "paused", is_running: true, paused: true },
    { state: "paused", is_running: true, paused: true },
    { state: "running", is_running: true },
    { state: "stopped", is_running: false, currentSegmentEventsPath: "/last/events.jsonl", currentSegmentMetadataPath: "/last/metadata.json" },
    { ok: true, exclusions: [{ kind: "app", value: "secret-app" }] },
    { ok: true, exclusions: [] },
    { state: "running", is_running: true },
  ];
  const childProcess = {
    execFile(_bin, args, _options, callback) {
      calls.push(args);
      callback(null, JSON.stringify(responses.shift()), "");
    },
  };
  const context = {
    console,
    globalThis: { worker() { throw new Error("mac worker unavailable"); } },
    JSON,
    Promise,
    String,
    process: {
      platform: "linux",
      env: { CODEX_RECORD_REPLAY_LINUX_BIN: "/tmp/codex-record-replay-linux" },
      cwd: () => "/tmp",
    },
    require(id) {
      if (id === "node:child_process") return childProcess;
      if (id === "node:fs") return fs;
      if (id === "node:path") return path;
      throw new Error(`unexpected require: ${id}`);
    },
  };

  require("node:vm").runInNewContext(
    `${patched};globalThis.chronicle=host.services.chronicle;globalThis.controller=xe;globalThis.bridge=codexLinuxChronicleBridgeHandlers;globalThis.messageHandler=messageHandler;globalThis.routes=globalThis.__codexLinuxHostRoutesV1;`,
    context,
  );
  assert.equal(context.globalThis.chronicle, undefined);
  for (const method of [
    "getSettings",
    "updateSettings",
    "listApplications",
    "resolveApplications",
    "listHistory",
    "listHistorySuggestions",
    "listHistorySummaryIntervals",
    "clearHistory",
  ]) {
    assert.equal(context.globalThis.chronicle?.[method], undefined, method);
  }
  assert.ok(context.globalThis.controller);
  assert.equal((await context.globalThis.controller.status()).state, "stopped");
  assert.equal((await context.globalThis.controller.enable()).state, "running");
  assert.equal((await context.globalThis.controller.pause()).state, "paused");
  assert.equal((await context.globalThis.controller.resume()).state, "running");
  assert.equal((await context.globalThis.controller.stop()).state, "stopped");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["skysight", "status"],
    ["skysight", "start", "--source", "chronicle-desktop", "--owner", "manual-continuous", "--summary-agent", "enabled"],
    ["skysight", "pause", "--reason", "chronicle-desktop"],
    ["skysight", "status"],
    ["skysight", "resume"],
    ["skysight", "stop"],
  ]);
  for (const invoke of [
    () => context.globalThis.controller.getSettings(),
    () => context.globalThis.controller.updateSettings({ excludedApplications: [] }),
    () => context.globalThis.controller.clearHistory("all", "all"),
  ]) {
    await assert.rejects(invoke(), /Unsupported Linux Chronicle method/);
  }
  const exclusions = await context.globalThis.bridge["linux-record-replay-skysight-list-exclusions"]();
  assert.deepEqual(JSON.parse(JSON.stringify(exclusions.json.exclusions)), [
    { kind: "app", value: "secret-app" },
  ]);
  const updated = await context.globalThis.bridge["linux-record-replay-skysight-update-exclusion"]({
    kind: "app",
    value: "secret-app",
    reason: "private",
    remove: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(updated.json.exclusions)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(-2))), [
    ["skysight", "list-exclusions"],
    ["skysight", "update-exclusion", "--kind", "app", "--value", "secret-app", "--reason", "private", "--remove"],
  ]);

  // Renderer requests reach the bridge through the signed window message handler.
  const send = (requestId, route, body) => context.globalThis.messageHandler.handleMessage("view",
    { type: "codex-linux-host-request", requestId, url: `vscode://codex/${route}`, body });
  await send("status-1", "linux-record-replay-skysight-status", "{}");
  await send("bad-body", "linux-record-replay-skysight-status", "{");
  await send("proto", "__proto__", "{}");
  await send("other", "linux-record-replay-start", "{}");
  await assert.rejects(context.globalThis.__codexLinuxChronicleRouteV1("toString", {}), /Unsupported Linux bridge method/);
  const messages = JSON.parse(JSON.stringify(context.globalThis.viewMessages));
  assert.deepEqual(messages.map(({ view, message }) => [view, message.type, message.requestId, message.responseType, message.status]), [
    ["view", "codex-linux-host-response", "status-1", "success", 200],
    ["view", "codex-linux-host-response", "bad-body", "error", 400],
    ["view", "codex-linux-host-response", "proto", "error", 404],
    ["view", "codex-linux-host-response", "other", "error", 404],
  ]);
  assert.equal(JSON.parse(messages[0].message.bodyJsonString).json.state, "running");
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ["skysight", "status"]);
});

test("chronicle-skysight Linux controller never invokes upstream migration dependencies", async () => {
  const patched = applyChronicleSkysightMainBridgePatch(currentChronicleMainFixture());
  const calls = [];
  const context = {
    console,
    globalThis: {
      archiveLegacyChronicleSkill() {
        throw new Error("Linux archived the legacy Chronicle skill");
      },
      reconcileComputerHistoryPluginInstallation() {
        throw new Error("Linux reconciled the upstream computer-history plugin");
      },
      worker() {
        throw new Error("mac worker unavailable");
      },
    },
    JSON,
    Promise,
    String,
    process: {
      platform: "linux",
      env: { CODEX_RECORD_REPLAY_LINUX_BIN: "/tmp/codex-record-replay-linux" },
      cwd: () => "/tmp",
    },
    require(id) {
      if (id === "node:child_process") {
        return {
          execFile(_bin, args, _options, callback) {
            calls.push(args);
            const state = args[1] === "stop"
              ? { state: "stopped", is_running: false }
              : { state: "running", is_running: true };
            callback(null, JSON.stringify(state), "");
          },
        };
      }
      if (id === "node:fs") return fs;
      if (id === "node:path") return path;
      throw new Error(`unexpected require: ${id}`);
    },
  };

  require("node:vm").runInNewContext(
    `${patched};globalThis.controller=xe;`,
    context,
  );
  assert.equal((await context.globalThis.controller.enable()).state, "running");
  assert.equal((await context.globalThis.controller.reconcileEnabled()).state, "running");
  assert.equal((await context.globalThis.controller.disable()).state, "stopped");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["skysight", "start", "--source", "chronicle-desktop", "--owner", "manual-continuous", "--summary-agent", "enabled"],
    ["skysight", "status"],
    ["skysight", "stop"],
  ]);
});

test("chronicle-skysight rejects timed Linux pause before spawning and rolls back desired state", async () => {
  const patched = applyChronicleSkysightMainBridgePatch(currentChronicleMainFixture());
  const calls = [];
  const context = {
    console,
    globalThis: {
      archiveLegacyChronicleSkill() {
        throw new Error("Linux archived the legacy Chronicle skill");
      },
      reconcileComputerHistoryPluginInstallation() {
        throw new Error("Linux reconciled the upstream computer-history plugin");
      },
      worker() {
        throw new Error("mac worker unavailable");
      },
    },
    JSON,
    Promise,
    String,
    process: {
      platform: "linux",
      env: { CODEX_RECORD_REPLAY_LINUX_BIN: "/tmp/codex-record-replay-linux" },
      cwd: () => "/tmp",
    },
    require(id) {
      if (id === "node:child_process") {
        return {
          execFile(_bin, args, _options, callback) {
            calls.push(args);
            callback(null, JSON.stringify({ state: "running", is_running: true }), "");
          },
        };
      }
      if (id === "node:fs") return fs;
      if (id === "node:path") return path;
      throw new Error(`unexpected require: ${id}`);
    },
  };

  require("node:vm").runInNewContext(
    `${patched};globalThis.controller=xe;`,
    context,
  );
  await context.globalThis.controller.enable();
  const callsBeforePause = calls.length;
  await assert.rejects(
    context.globalThis.controller.pause(60_000),
    /Timed Linux Chronicle pause is unsupported/,
  );
  assert.equal(context.globalThis.controller.desiredState, "running");
  assert.equal(calls.length, callsBeforePause);
});

test("chronicle-skysight preserves upstream migration dependencies outside Linux", async () => {
  const patched = applyChronicleSkysightMainBridgePatch(currentChronicleMainFixture());
  const archived = [];
  const reconciled = [];
  const context = {
    console,
    globalThis: {
      archiveLegacyChronicleSkill(options) {
        archived.push(options);
        return {};
      },
      reconcileComputerHistoryPluginInstallation(enabled) {
        reconciled.push(enabled);
      },
      async worker({ method }) {
        return method === "skysightStop"
          ? { state: "stopped", currentSegmentEventsPath: null, currentSegmentMetadataPath: null }
          : { state: "running" };
      },
    },
    JSON,
    Promise,
    String,
    process: { platform: "darwin", env: {}, cwd: () => "/tmp" },
  };

  require("node:vm").runInNewContext(
    `${patched};globalThis.controller=xe;`,
    context,
  );
  await context.globalThis.controller.enable();
  await context.globalThis.controller.reconcileEnabled();
  await context.globalThis.controller.disable();
  assert.equal(archived.length, 2);
  assert.deepEqual(reconciled, [true, true, false]);
});

test("chronicle-skysight rejects unsupported and failed Linux controller requests", async () => {
  const helperSource = recordReplayRuntimeHelperSource({
    childProcessVar: "childProcess",
    fsVar: "fs",
    pathVar: "path",
  });
  const context = {
    childProcess: {
      execFile(_bin, _args, _options, callback) {
        callback(new Error("backend failed"), "", "failed");
      },
    },
    fs,
    path,
    process: {
      env: { CODEX_RECORD_REPLAY_LINUX_BIN: "/tmp/codex-record-replay-linux" },
      cwd: () => "/tmp",
    },
    JSON,
    Promise,
    String,
  };
  await assert.rejects(
    require("node:vm").runInNewContext(
      `${helperSource};codexLinuxChronicleRequest({method:"skysightStatus",params:{}})`,
      context,
    ),
    /backend failed/,
  );
  await assert.rejects(
    require("node:vm").runInNewContext(
      `${helperSource};codexLinuxChronicleRequest({method:"unknown",params:{}})`,
      context,
    ),
    /Unsupported Linux Chronicle method/,
  );
});

test("chronicle-skysight bridges activity-memory through windowManager sender", () => {
  const baseFixture = currentChronicleMainFixture();
  const windowManagerFixture = baseFixture.replaceAll("chunkedMessageSender;", "windowManager;");
  assert.notEqual(windowManagerFixture, baseFixture);
  const { value: patched, warnings } = captureWarns(() =>
    applyChronicleSkysightMainBridgePatch(windowManagerFixture),
  );
  assert.deepEqual(warnings, []);
  assert.notEqual(patched, windowManagerFixture);
  assert.ok(patched.includes("owner.windowManager.sendInlineMessageForView("));
  assert.equal(applyChronicleSkysightMainBridgePatch(patched), patched);

  const missingSender = baseFixture.replaceAll("chunkedMessageSender;", "");
  const { value: rejected, warnings: rejectWarnings } = captureWarns(() =>
    applyChronicleSkysightMainBridgePatch(missingSender),
  );
  assert.equal(rejected, missingSender);
  assert.ok(rejectWarnings.length > 0);
});
