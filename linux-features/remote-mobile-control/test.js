#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

require("./gentoo-support.test.js");

const {
  enabledLinuxFeatureStageHooks,
  loadLinuxFeaturePatchDescriptors,
  stageEnabledLinuxFeatureInstall,
} = require("../../scripts/lib/linux-features.js");
const {
  createPatchReport,
  enabledFeatureFailuresFromReport,
} = require("../../scripts/lib/patch-report.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");
const {
  patchExtractedApp,
  patchMainBundleSource,
} = require("../../scripts/patches/runner.js");
const {
  applyLinuxRemoteControlDeviceKeyPatch,
  applyLinuxRemoteControlClientRevokeSetupResetPatch,
  applyLinuxRemoteControlClientRevocationRecoveryPatch,
  applyLinuxRemoteControlCopyPatch,
  applyLinuxRemoteControlLoadGatePatch,
  applyLinuxRemoteControlFeatureSyncPatch,
  applyLinuxRemoteControlEnablementBridgePatch,
  applyLinuxRemoteControlEnableForHostParamsPatch,
  applyLinuxRemoteMobileAppServerRemoteControlPatch,
  applyLinuxRemoteMobileConversationHydrationPatch,
  applyLinuxRemoteTerminalStatusRecoveryPatch,
  applyLinuxRemoteMobileActiveStatusPatch,
  hasLinuxRemoteMobileLocalAppServerRemoteControlPatch,
  applyLinuxRemoteMobileReasoningSummaryPatch,
  applyLinuxRemoteControlStatusReadGuardPatch,
  applyLinuxRemoteControlStatusWaitPatch,
  applyLinuxRemoteConnectionsRefreshPatch,
  applyLinuxRemoteControlSettingsUxPatch,
  remoteControlOutboundSettingsPlan,
  applyLinuxRemoteControlVisibilityPatch,
  matchesLinuxRemoteControlEnablementBridgeContract,
  validateLinuxRemoteControlAutoConnectContract,
} = require("./patch.js");
const remoteMobilePatchDescriptors = require("./patch.js");
const { findWebviewAssetsContaining, listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");

const REPO_ROOT = path.resolve(__dirname, "../..");
const VALID_DEVICE_KEY_NONCE = Buffer.alloc(32, 1).toString("base64url");
const VALID_DEVICE_KEY_DIGEST = Buffer.alloc(32, 2).toString("base64url");

function validEnrollmentPayload(overrides = {}) {
  return {
    type: "remoteControlClientEnrollment",
    nonce: VALID_DEVICE_KEY_NONCE,
    audience: "remote_control_client_enrollment",
    challengeId: "challenge_1",
    targetOrigin: "https://chatgpt.com",
    targetPath: "/backend-api/codex/remote/control/client/enroll/finish",
    accountUserId: "user_1",
    challengeExpiresAt: "2026-09-27T12:00:00.000Z",
    clientId: "client_1",
    deviceIdentitySha256Base64url: VALID_DEVICE_KEY_DIGEST,
    ignoredExtraField: "not-signed",
    ...overrides,
  };
}

function validConnectionPayload(overrides = {}) {
  return {
    type: "remoteControlClientConnection",
    nonce: VALID_DEVICE_KEY_NONCE,
    audience: "remote_control_client_websocket",
    targetOrigin: "https://chatgpt.com",
    targetPath: "/backend-api/codex/remote/control/connect",
    accountUserId: "user_1",
    clientId: "client_1",
    scopes: ["remote_control_controller_websocket"],
    sessionId: "session_1",
    tokenExpiresAt: "2026-09-27T12:00:00.000Z",
    tokenSha256Base64url: VALID_DEVICE_KEY_DIGEST,
    ignoredExtraField: "not-signed",
    ...overrides,
  };
}

function syntheticReasoningSummaryTurnStartBundle() {
  return "async function yY(e,t,n){let s=n,D=n.latestThreadSettings,ee=n.initialParams,me=!fm(e.getHostId());let Ee=e.getDefaultFeatureOverride(vJ)===!0,De=ee?.summary??`none`;D?.summary!==void 0&&(De=D.summary),Ee&&(De=`detailed`),s.summary!==void 0&&(De=s.summary);logger.info(`Reasoning summary turn-start config resolved`,{safe:{concurrentReasoningSummariesFeatureOverrideEnabled:Ee,summary:De}});return{featureOverride:Ee,summary:De}}";
}

// 26.1209 turn start: the caller that owns `turnStarts` hands its options
// object to the turn-start operation, which resolves the summary only when the
// request leaves it unset.
function syntheticCurrentReasoningSummaryTurnStartBundle() {
  return 'async function rsT(e,t){let n=e.observeRequest();try{return await async function({manager:e,conversationId:t,operation:n,capabilities:r,origin:i},h){let a=e.getConversation(t),j=a.latestThreadSettings??{},V=a.initialParams??{},e5=a.configRequirements,s={reasoningSummaryOverride:!0===e.getDefaultFeatureOverride("concurrent_reasoning_summaries")||"aeon"===n.context?.threadStartKind?"detailed":null},e8=h.summary;if(void 0===e8){let{summary:e=V.summary??"none"}=j;e8=null==e5?null:e5.model_reasoning_summary??s.reasoningSummaryOverride??e}e.logger.info("Reasoning summary turn-start config resolved",{safe:{reasoningSummaryOverride:s.reasoningSummaryOverride,summary:e8}});return{summary:e8}}(t,t.operation.request)}catch(e){throw e}}function rsK(e){let d=new Map;return(c,p)=>{let _={manager:e,conversationId:c,operation:p,turnStarts:d,capabilities:{}};return rsT(e,_)}}';
}

// 26.1204 resolved the summary unconditionally and let the request win last.
function syntheticRetiredOrderedReasoningSummaryTurnStartBundle() {
  return syntheticCurrentReasoningSummaryTurnStartBundle().replace(
    'e8=h.summary;if(void 0===e8){let{summary:e=V.summary??"none"}=j;e8=null==e5?null:e5.model_reasoning_summary??s.reasoningSummaryOverride??e}',
    'e8=V?.summary??"none";j?.summary!==void 0&&(e8=j.summary),null!=s.reasoningSummaryOverride&&(e8=s.reasoningSummaryOverride),e8=null==e5?null:e5.model_reasoning_summary??e8,void 0!==h.summary&&(e8=h.summary);',
  );
}

test("remote mobile README assigns every descriptor to one control topology", () => {
  const readme = fs.readFileSync(path.join(__dirname, "README.md"), "utf8");
  const rows = [...readme.matchAll(
    /^\| `(linux-remote-[^`]+)` \| `(mobile-host|outbound-control|remote-ssh|shared-boundary)` \|/gm,
  )];
  const documented = new Map(rows.map((match) => [match[1], match[2]]));
  const descriptorIds = remoteMobilePatchDescriptors.map((descriptor) => descriptor.id);
  const expected = new Map([
    ["linux-remote-control-device-key", "outbound-control"],
    ["linux-remote-control-client-revocation-recovery", "outbound-control"],
    ["linux-remote-mobile-app-server-remote-control", "mobile-host"],
    ["linux-remote-control-load-gate", "outbound-control"],
    ["linux-remote-control-feature-sync", "shared-boundary"],
    ["linux-remote-control-visibility", "outbound-control"],
    ["linux-remote-control-copy", "shared-boundary"],
    ["linux-remote-control-settings-ux", "shared-boundary"],
    ["linux-remote-control-client-revoke-setup-reset", "mobile-host"],
    ["linux-remote-connections-refresh", "shared-boundary"],
    ["linux-remote-mobile-reasoning-summary-none", "mobile-host"],
    ["linux-remote-mobile-conversation-hydration", "mobile-host"],
    ["linux-remote-terminal-status-recovery", "mobile-host"],
    ["linux-remote-control-status-read-guard", "shared-boundary"],
    ["linux-remote-control-status-wait", "shared-boundary"],
    ["linux-remote-control-enable-for-host-params", "shared-boundary"],
    ["linux-remote-control-enablement-bridge", "shared-boundary"],
    ["linux-remote-control-auto-connect-contract", "outbound-control"],
    ["linux-remote-mobile-active-status", "mobile-host"],
  ]);

  assert.equal(documented.size, rows.length, "topology table must not repeat descriptor ids");
  assert.deepEqual([...documented.keys()].sort(), descriptorIds.sort());
  assert.deepEqual([...documented].sort(), [...expected].sort());
  assert.match(readme, /retired upstream SSH installer/);
  assert.match(readme, /`set-experimental-feature-enablement-for-host`/);
  assert.match(readme, /`refresh-remote-connections`/);
  assert.match(readme, /`setRemoteControlEnabled`/);
  assert.match(readme, /service-owned auto-connect choices/);
});

// Mirrors the rspack/SWC-minified 26.1201 main-process provider: a base class
// routes every method through getAddon() and signBytes() and also backs the
// Mac installation ID store; its separately declared subclass inlines the
// signing payload serializer, validated by module-level helpers.
function syntheticDeviceKeyProvider({ digestValidator, noncePattern, nonceValidator, pathAlias, provider, requireVar }) {
  const base = `${provider}Base`;
  return [
    `let ${requireVar}=(0,b.createRequire)(__filename),${provider}Schema={parse:e=>e};`,
    `class ${base}{resourcesPath;addon=null;constructor(e){this.resourcesPath=e}createDeviceKey(e){return this.getAddon().createDeviceKey(e??"hardware_only")}deleteDeviceKey(e){return this.getAddon().deleteDeviceKey(e)}getDeviceKeyPublic(e){return this.getAddon().getDeviceKeyPublic(e)}getOrCreateMacInstallationId(e,t){let r=this.getAddon().getOrCreateMacInstallationId;if(null==r)throw Error("Mac installation ID storage is unavailable");return r(e,t)}signBytes(e,t){return this.getAddon().signDeviceKey(e,t)}`,
    `getAddon(){return null==this.addon&&(this.addon=${provider}Schema.parse(function(e){if(null==e)throw Error("Device keys require resourcesPath");return ${requireVar}((0,${pathAlias}.join)(e,"native","remote-control-device-key.node"))}(this.resourcesPath))),this.addon}}`,
    `let ${noncePattern}=/^[A-Za-z0-9_-]+$/u;class ${provider} extends ${base}{async signDeviceKey(e,t){var r;let n=(r=t,Buffer.from(JSON.stringify({domain:"codex-device-key-sign-payload/v1",payload:function(e){switch(e.type){case"remoteControlClientConnection":if(${nonceValidator}(e.nonce),"remote_control_client_websocket"!==e.audience)throw Error("Invalid remote-control device-key connection audience");if(1!==e.scopes.length||"remote_control_controller_websocket"!==e.scopes[0])throw Error("Invalid remote-control device-key connection scopes");return ${digestValidator}(e.tokenSha256Base64url),{accountUserId:e.accountUserId,audience:e.audience,clientId:e.clientId,nonce:e.nonce,scopes:e.scopes,sessionId:e.sessionId,targetOrigin:e.targetOrigin,targetPath:e.targetPath,tokenExpiresAt:e.tokenExpiresAt,tokenSha256Base64url:e.tokenSha256Base64url,type:e.type};case"remoteControlClientEnrollment":if(${nonceValidator}(e.nonce),"remote_control_client_enrollment"!==e.audience)throw Error("Invalid remote-control device-key enrollment audience");return ${digestValidator}(e.deviceIdentitySha256Base64url),{accountUserId:e.accountUserId,audience:e.audience,challengeExpiresAt:e.challengeExpiresAt,challengeId:e.challengeId,clientId:e.clientId,deviceIdentitySha256Base64url:e.deviceIdentitySha256Base64url,nonce:e.nonce,targetOrigin:e.targetOrigin,targetPath:e.targetPath,type:e.type}}}(r)}),"utf8"));return{...await this.signBytes(e,n),signedPayloadBase64:n.toString("base64")}}}`,
    `function ${nonceValidator}(e){if(!${noncePattern}.test(e)||Buffer.from(e,"base64url").length<32)throw Error("Invalid remote-control device-key nonce")}`,
    `function ${digestValidator}(e){if(!${noncePattern}.test(e)||32!==Buffer.from(e,"base64url").length)throw Error("Invalid remote-control device-key SHA-256 digest")}`,
  ].join("");
}

// Newer bundles moved the provider subclass far from the base class and
// restructured getAddon() behind a path helper.
function syntheticCurrentDeviceKeyMainBundle() {
  return [
    'let i=require("node:path"),o=require("node:fs"),s=require("node:crypto"),h=require("node:child_process"),fs={parse:e=>e},fr=e=>e,tb={vB9:()=>()=>({})};',
    "class DV{resourcesPath;addon=null;constructor(e){this.resourcesPath=e}createDeviceKey(e){return this.getAddon().createDeviceKey(e??\"hardware_only\")}deleteDeviceKey(e){return this.getAddon().deleteDeviceKey(e)}getDeviceKeyPublic(e){return this.getAddon().getDeviceKeyPublic(e)}getOrCreateMacInstallationId(e,t){let r=this.getAddon().getOrCreateMacInstallationId;if(null==r)throw Error(\"Mac installation ID storage is unavailable\");return r(e,t)}signBytes(e,t){return this.getAddon().signDeviceKey(e,t)}getAddon(){return null==this.addon&&(this.addon=fs.parse(function(e){if(null==e)throw Error(\"Device keys require resourcesPath\");return fr((0,i.join)(e,\"native\",\"remote-control-device-key.node\"))}(this.resourcesPath))),this.addon}}",
    "class Unrelated{marker(){return 1}}function v(e){return e}",
    "class wV extends DV{async signDeviceKey(e,t){var r;let n=(r=t,Buffer.from(JSON.stringify({domain:\"codex-device-key-sign-payload/v1\",payload:{type:e.type}}),\"utf8\"));return{...await this.signBytes(e,n),signedPayloadBase64:n.toString(\"base64\")}}}",
    "function Owner(){this.remoteControlDeviceKeyClient=new wV((0,tY.b)({resourcesPath:null})),this.executionHostRegistry={}}var tY={b:e=>e.resourcesPath};",
  ].join("");
}

function syntheticMainBundle() {
  return [
    'let i=require("node:path"),o=require("node:fs"),s=require("node:crypto"),h=require("node:child_process"),b={createRequire:()=>()=>({})};',
    syntheticDeviceKeyProvider({
      digestValidator: "DV",
      noncePattern: "CV",
      nonceValidator: "NV",
      pathAlias: "i",
      provider: "wV",
      requireVar: "bV",
    }),
    "function Owner(){this.deviceStorage=null,this.remoteControlDeviceKeyClient=new wV((0,tY.b)({resourcesPath:null})),this.executionHostRegistry={}}var tY={b:e=>e.resourcesPath};",
  ].join("");
}

function syntheticCurrentMainBundle() {
  return [
    'let i=require("node:path"),o=require("node:fs"),s=require("node:crypto"),h=require("node:child_process"),b={createRequire:()=>()=>({})};',
    syntheticDeviceKeyProvider({
      digestValidator: "efo",
      noncePattern: "efi",
      nonceValidator: "efa",
      pathAlias: "i",
      provider: "efs",
      requireVar: "efn",
    }),
    "function Owner(){this.remoteControlDeviceKeyClient=new efs(null),this.executionHostRegistry={}}",
  ].join("");
}

function syntheticCryptoAliasCollisionMainBundle() {
  return [
    'let a=require("node:path"),o=require("node:fs"),c=require("node:crypto"),h=require("node:child_process"),b={createRequire:()=>()=>({})};',
    syntheticDeviceKeyProvider({
      digestValidator: "efo",
      noncePattern: "efi",
      nonceValidator: "efa",
      pathAlias: "a",
      provider: "efs",
      requireVar: "efn",
    }),
    "function Owner(){this.remoteControlDeviceKeyClient=new efs(null),this.executionHostRegistry={}}",
  ].join("");
}

function captureWarns(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  try {
    return { value: callback(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function createPatchedDeviceKeyClient(configHome, moduleOverrides = {}, processEnv = {}) {
  const patched = applyLinuxRemoteControlDeviceKeyPatch(syntheticMainBundle());
  const context = {
    Buffer,
    clearTimeout,
    Date,
    Error,
    JSON,
    Promise,
    console,
    __filename: path.join(path.resolve(configHome), "early-bootstrap-916-2f6483d5bfd826f1.js"),
    module: { exports: {} },
    process: {
      env: { XDG_CONFIG_HOME: configHome, ...processEnv },
      getuid: typeof process.getuid === "function" ? process.getuid.bind(process) : undefined,
      pid: process.pid,
      platform: "linux",
    },
    require: (moduleName) => moduleOverrides[moduleName] ?? require(moduleName),
    setTimeout,
  };
  vm.runInNewContext(`${patched};module.exports=new Owner().remoteControlDeviceKeyClient;`, context);
  return context.module.exports;
}

function createSafeStorage({ backend = "gnome_libsecret", decryptError = null, encryptError = null } = {}) {
  const calls = { decrypt: [], encrypt: [] };
  return {
    calls,
    safeStorage: {
      decryptString(ciphertext) {
        calls.decrypt.push(Buffer.from(ciphertext));
        if (decryptError != null) throw decryptError;
        const encoded = Buffer.from(ciphertext).toString("utf8");
        assert.match(encoded, /^encrypted:/u);
        return encoded.slice("encrypted:".length);
      },
      encryptString(plaintext) {
        calls.encrypt.push(plaintext);
        if (encryptError != null) throw encryptError;
        return Buffer.from(`encrypted:${plaintext}`, "utf8");
      },
      getSelectedStorageBackend: () => backend,
      isEncryptionAvailable: () => true,
    },
  };
}

function findExecutableOnPath(name) {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function remoteControlKeyStorePaths(configHome) {
  const directory = path.join(configHome, "codex-desktop", "remote-control-device-keys");
  const store = path.join(directory, "remote-control-device-keys-v1.json");
  return { directory, lock: `${store}.lock`, store };
}

// 26.1027 throws 403 responses with the bare server detail (em1), so only the
// prefixed 403 key-material message is checked upstream.
function syntheticRecoverableErrorPredicateBundle() {
  return 'async function Bd(e){let p;try{await e()}catch(t){if(!((p=t)instanceof Error&&("Remote control request failed (404): Remote-control client not found"===p.message||"Remote-control client has been revoked"===p.message||"Remote control request failed (401): Remote-control client enrollment is incomplete"===p.message||"Remote control request failed (403): Remote-control client key material missing"===p.message)))throw t;return"recovered"}return"ok"}';
}

// The remote-control loader gate module of the signed webview chunk.
function syntheticRemoteConnectionVisibilityBundle() {
  return rspackChunk(24191, 'PIwo(e,t,n){var o=n("statsig");let d={key:"features.remote_connections"};function c(){return!0}function p(){return(0,o.Zj)("1042620455")}function h(){return[]}n.d(t,{Ik:()=>c,mC:()=>p,mw:()=>h})}');
}

// The main-process experimental feature enablement sync of the signed chunk.
function syntheticAppMainFeatureSyncBundle() {
  return '"use strict";exports.ids=[45],exports.modules={57240(e,t,r){class Sync{constructor(e){this.disposed=!1,this.evaluations=e}async sendEnablement(e,t){let r=await this.evaluations.readExecutionAssignments(),n=r.values.experimentalFeatureGates,i=function(e,t){let r={memories:!1};return r.remote_plugin=t,r}(r.defaultEnableFeatures,n.curatedRemoteMarketplace);i.mcp_connection_sharing=n.shareCodexAppTools??!1;let s=()=>{};let a=!1;try{let t=await e.connection.sendAppServerRequest("experimentalFeature/enablement/set",{enablement:i},s);a=null!=t.enablement.daybreak_program_propagation}catch(e){throw e}return a}}t.Sync=Sync}};';
}

function syntheticCurrentVisibilityBundle() {
  return "function Et({remoteControlConnectionsState:e,slingshotEnabled:t}){return t&&(e?.available??!0)}export{Et as t};";
}

function syntheticCurrentUsePluginVisibilityBundle() {
  return "function ke({remoteControlConnectionsState:e,slingshotEnabled:t}){return t&&(e?.available??!0)&&e?.accessRequired!==!0}export{ke as l};";
}

function syntheticMobileSetupDialogComputerUseBundle() {
  return "let y={id:\"codexMobile.setupDialog.connected.computerUse.description\",defaultMessage:\"Let ChatGPT control apps on your Mac\",description:\"Description for enabling Computer Use after mobile setup\"};";
}

function syntheticRemoteConnectionsSettingsCopyBundle() {
  return [
    syntheticCurrentVisibilityBundle(),
    "let a={id:\"settings.remoteConnections.tabs.controlThisMac\",defaultMessage:\"Control this Mac\",description:\"Tab label for settings that let other devices control this computer\"};",
    "let b={id:\"settings.remoteControlConnections.devices.title\",defaultMessage:\"Devices that can control this Mac\",description:\"Header title for devices that can control this Mac\"};",
    "let c={id:\"settings.remoteConnections.accessOtherDevices.header.title\",defaultMessage:\"Devices you can control from this Mac\",description:\"Header title for the devices this computer can access\"};",
    "let d={id:\"settings.remoteConnections.ssh.header.title\",defaultMessage:\"SSH connections from this Mac\",description:\"Header title for SSH connections from this Mac\"};",
    "let e={id:\"settings.remoteControlConnections.keepAwake.title\",defaultMessage:\"Keep this Mac awake\",description:\"Keep awake title\"};",
    "let f={id:\"settings.remoteConnections.connectedDevices.description\",defaultMessage:\"iPhone Pro and Samsung Galaxy devices connected to ChatGPT on a Mac\",description:\"Connected device description\"};",
  ].join("");
}

function syntheticMobileSetupDialogCopyBundle() {
  return [
    "let a={id:\"codexMobile.setupDialog.connected.lockedComputerUse.title\",defaultMessage:\"Use your Mac apps while locked\",description:\"Title for enabling Locked Computer Use after mobile setup\"};",
    "let b={id:\"codexMobile.setupDialog.connected.lockedComputerUse.description\",defaultMessage:\"Control Mac apps from your phone\",description:\"Description for enabling Locked Computer Use after mobile setup\"};",
    "let c={id:\"codexMobile.setupDialog.connected.computerUse.description\",defaultMessage:\"Let Codex control the apps on your Mac\",description:\"Description for enabling Computer Use after mobile setup\"};",
    "let d={id:\"codexMobile.setupPage.initial.heading\",defaultMessage:\"Connect your phone to this Mac\",description:\"Heading for Codex mobile setup\"};",
  ].join("");
}

// The SSH bootstrap chunk inlines the remote base args with `app-server`;
// it is not the local Desktop transport.
function syntheticLegacyWslAppServerLaunchBundle() {
  return 'exports.ids=[339],exports.modules={6226(e,t,n){"use strict";function o(e){return c(e,["-c","features.code_mode_host=true","app-server","--analytics-default-enabled"])}function c(e,t){return t}}};';
}

function syntheticCurrentLocalAppServerLaunchBundle() {
  return [
    'let O="Codex Desktop",A=["-c","features.code_mode_host=true"],R=[{configKey:"chatgpt_base_url",envVar:"CODEX_APP_SERVER_CHATGPT_BASE_URL"},{configKey:"openai_base_url",envVar:"CODEX_APP_SERVER_OPENAI_BASE_URL"}];',
    'function uB(){let e=R.flatMap(({configKey:e,envVar:t})=>{let r=process.env[t]?.trim();return null==r||""===r?[]:["-c",`${e}=${JSON.stringify(r)}`]});return 0===e.length?[...A,"app-server","--analytics-default-enabled"]:["app-server",...A,...e,"--analytics-default-enabled"]}',
    'function bc(e,t=[]){let r={executablePath:"codex",args:uB()};return((n=e.startupCommand?.args??[])=>({executablePath:r.executablePath,args:[...r.args,...n,...t.flatMap(e=>["-c",e])]}))()}',
  ].join("");
}

function syntheticStartupCommandAppServerLaunchBundle() {
  return syntheticCurrentLocalAppServerLaunchBundle();
}

// A local launch module wrapped as it ships in an rspack main-process chunk.
function syntheticCurrentLocalAppServerLaunchChunk() {
  return `exports.ids=[824],exports.modules={10824(e,t,r){"use strict";r.d(t,{uB:()=>uB});${syntheticCurrentLocalAppServerLaunchBundle()}}};`;
}

function syntheticAppServerHostBundle() {
  return `(()=>{"use strict";${syntheticStartupCommandAppServerLaunchBundle()}globalThis.hostLaunch=bc})();`;
}

function syntheticCurrentSettingsRefreshBundle() {
  return [
    'var Jn="[remote-connections/settings]",Xn=[],Zn=[];',
    'function Qn(){let ge=me(),et=!1,ne=B,label={id:"settings.remoteConnections.refresh"},tab={id:"settings.remoteConnections.tabs.accessOtherDevices"},ft=(0,Z.useEffectEvent)(async e=>{if(!et)try{await ne(e)}catch(e){if(e instanceof DOMException&&"AbortError"===e.name)return;M.debug(Jn+" auto_refresh_failed",{safe:{},sensitive:{error:e}})}});',
    "let xn=()=>{let e=null,t=!1,n=async()=>{t||(t=!0,e=new AbortController,await (async()=>{await ft(e.signal)})().finally(()=>{e=null,t=!1}))},r=window.setInterval(()=>{n()},15e3);return()=>{e?.abort(),window.clearInterval(r)}};return xn}",
  ].join("");
}

// rspack webview chunk: module factories keyed by hashed ids, imports bound by
// the factory's require parameter.
function rspackChunk(id, modules) {
  return `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
}

function defineRspackExports(target, getters, values = {}) {
  for (const [key, getter] of Object.entries(getters)) Object.defineProperty(target, key, { get: getter, enumerable: true });
  Object.assign(target, values);
}

// Runs one module factory of a chunk like the rspack runtime would.
function loadRspackModule(source, moduleId, imports = {}, globals = {}) {
  const sandbox = { ...globals };
  vm.runInNewContext(source.replace(/export const /g, "var "), sandbox);
  const exports = {};
  const load = (id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import ${id}`);
    return imports[id];
  };
  load.d = defineRspackExports;
  sandbox.__webpack_modules__[moduleId]({}, exports, load);
  return exports;
}

// The settings page shadows the app-services import binding (`T`) inside the
// component, as the signed bundle does.
function syntheticCurrentRevokeSetupResetBundle(neighbours = []) {
  return rspackChunk(14625, [[
    'GrdY(e,t,n){n.d(t,{Settings:()=>ni});var T=n("GaA7"),k=n("track");',
    'async function np(e){let t=T.appServices.remoteConnections;if(null==t)throw Error("Remote connections are unavailable");return t.setAutoConnect(e)}',
    'function ni(e){let t,n,T,{snapshot:a,store:$}=e,ec=a.localClientId,x={localRemoteControlClientId:ec},ej=a.query,',
    'Se={onRevoked:e=>{ej.setData(t=>t?.filter(t=>t.clientId!==e)),ej.invalidate()},onRevokeResult:e=>{(0,k.yy)($,"revoke",{result:e})}},',
    'toast={id:"remote-control-client-revoke-success"};return{handler:Se.onRevoked,query:ej,x}}}',
  ].join(""), ...neighbours].join(","));
}

function loadRevokeSettings(patched, data) {
  const writes = [];
  const query = {
    data,
    setData(update) { this.data = update(this.data); },
    invalidate() { this.invalidated = true; },
  };
  const { Settings } = loadRspackModule(patched, "GrdY", {
    GaA7: { appServices: { remoteConnections: {}, applicationState: { write: (key, value) => { writes.push([key, value]); return Promise.resolve({ success: true }); } } } },
    track: { yy() {} },
  });
  const { handler } = Settings({ snapshot: { localClientId: "desktop_1", query }, store: {} });
  return { handler, query, writes };
}

// Official 26.1212 builds the tab list in a selector, passes the settings
// page's read of it down as `tabs`, and derives both "Control other devices"
// panels from that list. A combined layout replaces the panels when the list
// also holds the remotes tab.
function syntheticOutboundSettingsModules() {
  return [
    'Tabs(e,t,n){var u=n("gates"),m=n("slingshot");let g=s.i(a.u,(e,{get:t})=>{let n=t(u.on),' +
      'i=n&&m.Z({remoteControlConnectionsState:t(d.h),slingshotEnabled:t(r.J,u.i)}),o="page"===e?r.J:c.P,a=[];' +
      'return i&&a.push("control-this-mac"),(i||0)&&!t(o,u.K)&&a.push("access-other-devices"),t(u.remotes)&&a.push("remotes"),a});n.d(t,{},{m:g})}',
    'Panels(e,t,n){var ee=n("Tabs");function Page(e){let l=_(ee.m,"page");return View({...e,tabs:l})}' +
      'function View(e){let U,e6,tg,th,tp,tN=[],{tabs:tE,activeConnectionsTab:tR,authorized:ed}=e;' +
      'tN[10]!==tE?(U=tE.includes("access-other-devices"),tN[10]=tE,tN[11]=U):U=tN[11];let nh=U;' +
      '!1!==tN[203]||tN[204]!==nh||tN[205]!==tE?(e6=tE.includes("remotes")&&nh&&!0,tN[203]=!1,tN[204]=nh,tN[205]=tE,tN[206]=e6):e6=tN[206];let sH=e6;' +
      'tN[277]!==sH?(tg=!sH&&nh&&"access-other-devices"===tR&&ed?(0,j.jsxs)(q.X,{children:["devices"]}):null,tN[277]=sH,tN[278]=tg):tg=tN[278],' +
      'tN[295]!==sH?(th=sH||!nh||"access-other-devices"!==tR||ed?null:(0,j.jsxs)(q.X,{children:["authorize"]}),tN[295]=sH,tN[296]=th):th=tN[296];' +
      'return tp=(0,j.jsxs)(q.L,{tabs:tE,children:[tg,th]}),tp}n.d(t,{},{Page:Page})}',
  ];
}

function syntheticOutboundSettingsGateBundle() {
  return rspackChunk(14626, syntheticOutboundSettingsModules().join(","));
}

// The settings layout's own chunk: the same tab selector module under the same
// id with other minified names, beside the layout that uses it.
function syntheticOutboundLayoutBundle() {
  return rspackChunk(14627, [
    'Tabs(x,y,z){var f=z("gates"),b=z("slingshot");let N=s.i(a.u,(l,{get:w})=>{let j=w(f.on),' +
      'A=j&&b.Z({remoteControlConnectionsState:w(d.h),slingshotEnabled:w(r.J,f.i)}),C="page"===l?r.J:c.P,R=[];' +
      'return A&&R.push("control-this-mac"),(A||0)&&!w(C,f.K)&&R.push("access-other-devices"),w(f.remotes)&&R.push("remotes"),R});z.d(y,{},{m:N})}',
    'Layout(e,t,n){var o=n("Tabs");n.d(t,{},{tabs:o.m})}',
  ].join(","));
}

// Runs the settings patch over an app that holds only the given async chunks.
function patchOutboundSettingsChunks(chunks) {
  const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-outbound-"));
  try {
    const dir = path.join(tempApp, "webview", "assets", "async");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, source] of Object.entries(chunks)) fs.writeFileSync(path.join(dir, `${name}.js`), source);
    drainStrategies();
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlSettingsUxPatch(tempApp));
    const patched = Object.fromEntries(Object.keys(chunks).map((name) => [name, fs.readFileSync(path.join(dir, `${name}.js`), "utf8")]));
    return { ...result, patched, warnings, strategies: drainStrategies().map(({ strategy }) => strategy) };
  } finally {
    fs.rmSync(tempApp, { recursive: true, force: true });
  }
}

function patchOutboundSettingsPage(source) {
  const { patched, warnings, strategies } = patchOutboundSettingsChunks({ page: source });
  return { result: patched.page, warnings, strategies };
}

// Render the settings page with every upstream gate read returning `hidden`.
// `steps` lists chunk sources to install and `{ use: id }` modules to run, in
// order. As in the app's runtime, a later chunk replaces a factory, but a module
// that already ran keeps its first instance.
function renderOutboundSettings(steps, { userAgent, hidden, remotes = false, authorized = true }) {
  const read = (token) => (token === "hide" ? hidden : token === "remotes" ? remotes : true);
  const globals = {
    navigator: { userAgent },
    s: { i: (_scope, family) => family }, a: {}, d: {}, c: {},
    r: { J: {} }, _: (family, key) => family(key, { get: (token, gate) => read(gate ?? token) }),
    j: { jsxs: (_type, props) => props }, q: {},
  };
  const factories = {};
  const instances = {
    gates: { on: "on", K: "hide", i: "slingshot", remotes: "remotes" }, slingshot: { Z: () => true },
  };
  const load = (id) => {
    if (!Object.hasOwn(instances, id)) factories[id]({}, instances[id] = {}, load);
    return instances[id];
  };
  load.d = defineRspackExports;
  for (const step of [steps].flat()) {
    if (step.use != null) {
      load(step.use);
      continue;
    }
    const sandbox = { ...globals };
    vm.runInNewContext(step.replace(/export const /g, "var "), sandbox);
    Object.assign(factories, sandbox.__webpack_modules__);
  }
  const { Page } = load("Panels");
  const { tabs, children } = Page({ activeConnectionsTab: "access-other-devices", authorized });
  return JSON.parse(JSON.stringify({ tabs, panels: children.map((panel) => panel?.children[0] ?? null) }));
}

function syntheticCurrentAppServerManagerSignalsBundle() {
  return [
    "function Of({resumeState:a,threadRuntimeStatus:o,threadSummary:r}){return{threadRuntimeStatus:a===`needs_resume`||o?.type===`notLoaded`?r?.threadRuntimeStatus??o??null:o??r?.threadRuntimeStatus??null,resumeState:a}}",
    "class T{onNotification(e){this.resumeNotificationBuffer.buffer(e);this.threadStartedNotificationDeferral.bufferNotification(e)}}",
  ].join("");
}

function syntheticCurrentConversationHydrationBundle() {
  return [
    "function qz(e){return e.threadId??null}function Y(e){return e}function mz(){return[]}function Jnn(e){return e}function QB(){return{}}function Ztn(){}function XO(e){return e.startsWith(`remote-control:`)}",
    "class NotificationBuffer{buffers=new Map;begin(e){this.buffers.has(e)||this.buffers.set(e,[])}buffer(e,t){let r=this.buffers.get(qz(e.notification.params));return r!=null&&(r.push({delivery:e,shouldIgnore:t}),!0)}bufferRequest(e){let r=this.buffers.get(qz(e.params));return r!=null&&(r.push({request:e}),!0)}release(e,t,n,r){let a=this.buffers.get(e);this.buffers.delete(e);for(let e of a??[])e.request?r(e.request):n(e.delivery,e.shouldIgnore)}discard(e){this.buffers.delete(e)}}",
    "class HydrationLifecycle{manager;context;schedule;buffer=new NotificationBuffer;pending=new Map;constructor(e,t,n){this.manager=e,this.context=t,this.schedule=n}bufferNotification(e,t){let{notification:n}=e,r=qz(n.params);if(r==null)return!1;let i=Y(r),a=this.pending.get(i);return null!=a?(a.ignored.add(t),\"thread/started\"!==n.method&&this.buffer.buffer(e,t)&&\"thread/status/changed\"!==n.method):(\"turn/started\"===n.method||\"turn/completed\"===n.method)&&(!!this.manager.isCloudHost||!!(0,XO)(this.manager.getHostId()))&&(this.beginDiscovery(i,t),this.buffer.buffer(e,t))}bufferRequest(e,t,n){if(e.method===`item/tool/requestSetupCodexContextPicker`||e.method===`item/tool/call`&&Jnn(e.params)?.status!==`pending`||e.method===`mcpServer/elicitation/request`&&QB(e.params,t.isOpenAIFormElicitationsEnabled?.()??!0,n.parseUrl)==null)return!1;let r=qz(e.params);if(r==null)return!1;let i=Y(r),a=this.pending.get(i);return a==null?!this.context.threadStore.conversations.has(i)&&!this.context.threadStore.isConversationSuppressed(i)&&this.beginDiscovery(i,void 0):a.ignored.add(void 0),this.buffer.bufferRequest(e)}discard(e){this.pending.get(e)?.cancelRetry?.(),this.pending.delete(e),this.buffer.discard(e)}clear(){for(let e of this.pending.keys())this.discard(e)}beginDiscovery(e,t){let n={ignored:new Set([t]),cancelRetry:null};this.pending.set(e,n),this.buffer.begin(e),this.hydrate(e,n,!1)}hydrate(e,t,n){let r=()=>this.pending.get(e)===t&&!this.context.threadStore.isConversationSuppressed(e)&&Array.from(t.ignored).some(e=>!e?.());if(this.pending.get(e)===t){if(!r()){this.discard(e);return}this.context.threadStore.hydrateActiveThread(e,r).then(i=>{if(this.pending.get(e)===t){if(!r())this.discard(e);else if(i){this.pending.delete(e);let t=this.manager.getConversationOrThrow(e);this.buffer.release(e,mz(t,this.context.turnMergePolicy),({notification:e,automationCapability:t,receivedAtMs:n},r)=>this.manager.onNotification(e.method,e.params,t,r,n),e=>this.manager.onRequest(e),t=>Ztn(this.manager,{method:`serverRequest/resolved`,params:{threadId:e,requestId:t.id}},t))}else n?this.discard(e):t.cancelRetry=this.schedule(()=>this.hydrate(e,t,!0),1e3)}}).catch(n=>{this.pending.get(e)===t&&this.discard(e),this.manager.logger.debug(\"Failed to discover thread from event\",{safe:{},sensitive:{conversationId:e,error:n}})})}}}",
  ].join("");
}

// Three modules of the signed chunk: the terminal status reducer with its
// list-state caller, the sidebar caller, and the pending-request resolver.
function syntheticRemoteTerminalStatusBundle() {
  return rspackChunk(24191, [
    'EU9a(e,t,n){var a=n("jotai"),o=n("state"),u=n("work");let h=(0,a.i1)(0,({conversationId:e,hostId:t},{get:n})=>{let r=n(o.pC,{conversationId:e,hostId:t}),i=n(o.ok,{hostId:t,threadId:e}),a=i?.resumeState,s=i?.summary.threadRuntimeStatus;return m({isResponseInProgress:i?.isResponseInProgress??null,resumeState:a??(null==r?null:"needs_resume"),threadRuntimeStatus:"needs_resume"===a||s?.type==="notLoaded"?r?.threadRuntimeStatus??s??null:s??r?.threadRuntimeStatus??null,latestTurnHasSystemError:i?.latestTurnError!=null})});function m({isResponseInProgress:t,latestTurnHasSystemError:n,resumeState:r,threadRuntimeStatus:i}){return i?.type==="systemError"?"error":i?.type==="active"?"loading":"needs_resume"===r?"idle":n?"error":!0===t?"loading":"idle"}n.d(t,{sX:()=>m},{h})}',
    'e9KY(e,t,n){var a=n("jotai"),s=n("state"),l=n("EU9a"),u=n("sZJm");let A=(0,a.i1)(0,(e,{get:t})=>{let{hostId:n,threadId:r}=e,i=t(s.pC,{conversationId:r,hostId:n}),a=t(s.ok,e),{resumeState:o,isResponseInProgress:q=null,latestTurnError:x}=a??{},d=a?.summary.threadRuntimeStatus,c=l.sX({isResponseInProgress:q,resumeState:o??(null==i?null:"needs_resume"),threadRuntimeStatus:"needs_resume"===o||d?.type==="notLoaded"?i?.threadRuntimeStatus??d??null:d??i?.threadRuntimeStatus??null,latestTurnHasSystemError:null!=x}),p=t(u.Z,{hostId:n,conversationId:r});return{type:p?.kind==="input"&&p.blocking?"idle":c}});n.d(t,{},{A})}',
    'sZJm(e,t,n){var a=n("jotai"),s=n("threads"),l=n("approvals");let f=(0,a.i1)(0,({conversationId:e,hostId:t},{get:n})=>{let r=n(s.hF,{hostId:t,threadId:e}),i=function({mcpServerElicitationKind:e,pendingRequestType:t,requests:n,resumeState:r,threadRuntimeStatus:i,userInputRequestId:a}){var y;if(null==n||null==r)return null;let o="mcpServerElicitation"===t;if("needs_resume"===r){if(i?.type!=="active")return null;let{activeFlags:e}=i;return o&&e.includes("waitingOnUserInput")?d():e.includes("waitingOnApproval")&&l.PZ(n)?o?d():u():e.includes("waitingOnUserInput")?d():null}if(o||"userInput"===t)return d();return l.w_(t)?u():null;function u(){return{blocking:!0,kind:"approval",source:m(t)}}function d(){return o?{autoResolution:null,blocking:!0,kind:"input",requestId:null,source:"mcp"}:{autoResolution:null,blocking:!0,kind:"input",requestId:a,source:"userInput"}}}({mcpServerElicitationKind:null,pendingRequestType:r?.pendingRequest?.kind??null,requests:r?.requests??null,resumeState:r?.resumeState??null,threadRuntimeStatus:r?.threadRuntimeStatus??null,userInputRequestId:r?.pendingRequest?.userInputRequestId??null});return i});function m(e){return"approval"}n.d(t,{Z:()=>f})}',
  ].join(","));
}

function syntheticAppServerManagerStatusBundle() {
  return [
    "var o={v:{error(){}}},i={C:e=>ou(e)},a={P:e=>e},u={};function h(e,t,n){return e.set(u,t,n)}",
    'function p(e,t,n,r){let s;if(i.C(t))return()=>{};let l=new AbortController,d=()=>!l.signal.aborted&&(r?.()??!0),c=e.get(u,t),p=n.subscribe({type:"notification",key:{hostId:t},methods:"remoteControl/status/changed",listener:({params:n})=>{d()&&h(e,t,n)}}),f=()=>{l.signal.aborted||(l.abort(),p[Symbol.dispose](),s?.[Symbol.dispose]())};return p.onRpcBroken(f),p.then(e=>{d()?(s=e,e.onRpcBroken(f)):e[Symbol.dispose]()},f),a.P(n.sendRequest("remoteControl/status/read",void 0),l.signal).then(n=>{e.get(u,t)===c&&d()&&h(e,t,n)}).catch(e=>{d()&&o.v.error("Failed to read remote-control status",{safe:{},sensitive:{error:e}})}),f}',
  ].join("");
}

function syntheticCurrentStatusWaitBundle() {
  return [
    'function p(e,t,n,r){return n.subscribe({type:"notification",key:{hostId:t},methods:"remoteControl/status/changed",listener:()=>{}})}',
    'function m(e,t,{ignoreCurrentError:n=!1}={}){return new Promise((n,r)=>{let a,s=!1,o=e=>{s||(s=!0,clearTimeout(l),a?.(),e instanceof Error?r(e):n(e))},l=setTimeout(()=>{o(Error("Timed out waiting for remote control to connect"))},5e3);a=e.watch(()=>{}),s&&a()})}',
  ].join("");
}

function syntheticAppMainActiveStatusBundle() {
  return [
    'let o={active:"Subscribed: active",follower:"Subscribed: follower",inactive:"Subscribed: idle","needs-resume":"Needs resume","read-only":"Read-only snapshot"};',
    'function ei(e){return o[function({latestTurnStatus:e,resumeState:t,streamRole:n,threadRuntimeStatus:a}){return null==n?"needs_resume"===t?"needs-resume":"read-only":"follower"===n.role?"follower":a?.type==="active"||"inProgress"===e?"active":"inactive"}(e)]}',
  ].join("");
}

function syntheticAppMainEnablementBridgeBundle() {
  return [
    'var su={Qg:"2055603567"};function p4(){let e,t,n,a,i=(0,c.c)(10),{checkGate:s,isLoading:r}=ed.cn();i[0]!==s?(e=s(su.Qg),i[0]=s,i[1]=e):e=i[1];let o=e;i[2]!==s||i[3]!==o?(t=s("1042620455")||o,i[2]=s,i[3]=o,i[4]=t):t=i[4];let l=t;return i[5]!==r||i[6]!==o||i[7]!==l?(n=()=>{let e=na.appServices.remoteConnections;r||null==e||e.setRemoteControlEnabled({enabled:l,oneToOnePairingInAppEnabled:o}).catch(e=>{y.v.warning("[remote-connections/gate-bridge] sync_failed",{safe:{remoteControlConnectionsEnabled:l},sensitive:{error:e}})})},a=[r,o,l],i[5]=r,i[6]=o,i[7]=l,i[8]=n,i[9]=a):(n=i[8],a=i[9]),(0,u.useEffect)(n,a),null}',
  ].join("");
}

// The host toggle request module (embedded in every chunk offering the toggle).
function syntheticCurrentAppMainEnablementBridgeBundle() {
  return [
    syntheticAppMainEnablementBridgeBundle(),
    'async function s(e,t,n,{shouldApplyStatus:r=()=>!0}={}){let o=e.get(i.AP,t),l=await (0,a.V)(e,t).sendRequest(n?"remoteControl/enable":"remoteControl/disable",null),c=e.get(i.AP,t);return!r()||(0,i.Lt)(e,t,l),l}',
  ].join("");
}

function syntheticAutoConnectServiceBundle() {
  return "class ConnectionsService{constructor(e){this.connections=e}setAutoConnect(e){return this.connections.setRemoteConnectionAutoConnect(e.hostId,e.autoConnect)}}";
}

function syntheticAutoConnectSettingsCallerBundle() {
  return 'async function np(e){let t=T.appServices.remoteConnections;if(null==t)throw Error("Remote connections are unavailable");return t.setAutoConnect(e)}';
}

function withTempFeatureRoot(enabled, fn) {
  // Mirror the repository layout so the copied patch module resolves the
  // shared patch helpers it requires through ../../scripts.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-feature-test-"));
  const root = path.join(base, "linux-features");
  try {
    fs.mkdirSync(root);
    fs.symlinkSync(path.join(REPO_ROOT, "scripts"), path.join(base, "scripts"));
    fs.writeFileSync(path.join(root, "features.example.json"), JSON.stringify({ enabled: [] }, null, 2));
    fs.writeFileSync(path.join(root, "features.json"), JSON.stringify({ enabled }, null, 2));
    fs.cpSync(__dirname, path.join(root, "remote-mobile-control"), { recursive: true });
    return fn(root);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function applyPatchTwice(patchFn, source, ...args) {
  const patched = patchFn(source, ...args);
  assert.equal(patchFn(patched, ...args), patched);
  return patched;
}

function withFeatureRootEnv(root, fn) {
  const previous = process.env.CODEX_LINUX_FEATURES_ROOT;
  process.env.CODEX_LINUX_FEATURES_ROOT = root;
  try {
    return fn();
  } finally {
    if (previous == null) {
      delete process.env.CODEX_LINUX_FEATURES_ROOT;
    } else {
      process.env.CODEX_LINUX_FEATURES_ROOT = previous;
    }
  }
}

function captureWarnings(fn) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

const COLD_START_TEST_ENV_KEYS = [
  "CODEX_HOME",
  "CODEX_LINUX_APP_DIR",
  "CODEX_REMOTE_CONTROL_CODEX_PATH",
  "CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_DISABLED",
  "CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_TIMEOUT_SECONDS",
  "CODEX_REMOTE_CONTROL_FORCE_COLD_START_DAEMON",
  "TEST_SYSTEMCTL_ACTIVE_STATUS",
  "TEST_SYSTEMCTL_CAT_STATUS",
  "TEST_SYSTEMCTL_ENABLED_STATUS",
];

function coldStartTestEnv(env) {
  const result = { ...process.env };
  for (const key of COLD_START_TEST_ENV_KEYS) {
    delete result[key];
  }
  return { ...result, ...env };
}

function runColdStartHook(env) {
  const tempBin = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-bin-"));
  try {
    const systemctl = path.join(tempBin, "systemctl");
    fs.writeFileSync(systemctl, [
      "#!/usr/bin/env sh",
      "case \"$*\" in",
      "  '--user is-active --quiet codex-remote-control.service') exit \"${TEST_SYSTEMCTL_ACTIVE_STATUS:-3}\" ;;",
      "  '--user is-enabled --quiet codex-remote-control.service') exit \"${TEST_SYSTEMCTL_ENABLED_STATUS:-3}\" ;;",
      "  '--user cat codex-remote-control.service') exit \"${TEST_SYSTEMCTL_CAT_STATUS:-3}\" ;;",
      "esac",
      "exit 3",
      "",
    ].join("\n"));
    fs.chmodSync(systemctl, 0o755);

    const childEnv = coldStartTestEnv(env);
    childEnv.PATH = `${tempBin}${path.delimiter}${childEnv.PATH ?? ""}`;
    return spawnSync("bash", [path.join(__dirname, "cold-start-hook.sh"), "--run-main"], {
      env: childEnv,
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(tempBin, { recursive: true, force: true });
  }
}

function runStageHook(env) {
  return spawnSync("bash", [path.join(__dirname, "stage.sh")], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function seedChromeBrowserService(installDir) {
  const client = path.join(installDir, "resources", "plugins", "openai-bundled", "plugins", "chrome", "scripts", "browser-service.mjs");
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, "export const upstreamBrowserService = true;\n");
  return client;
}

function writeDesktopAppServerRemoteControlMarker(appDir) {
  const marker = path.join(appDir, ".codex-linux", "desktop-app-server-remote-control-enabled");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, "version=1\nowner=desktop\n");
}

test("remote mobile control feature stays disabled until listed in features.json", () => {
  withTempFeatureRoot([], (root) => {
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot: root }), []);
    assert.deepEqual(enabledLinuxFeatureStageHooks({ featuresRoot: root }), []);
  });
});

test("remote mobile control feature exposes its stage hook when enabled", () => {
  withTempFeatureRoot(["remote-mobile-control"], (root) => {
    assert.deepEqual(enabledLinuxFeatureStageHooks({ featuresRoot: root }), [
      {
        id: "remote-mobile-control",
        path: path.join(root, "remote-mobile-control", "stage.sh"),
      },
    ]);
  });
});

test("remote mobile stage hook preserves official single-instance and browser RPC clients", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const installDir = path.join(tempRoot, "package", "opt", "codex-desktop");
    const workDir = path.join(tempRoot, "work");
    const buildDir = path.join(workDir, "app-extracted", ".vite", "build");
    const featureMarker = path.join(installDir, ".codex-linux", "remote-mobile-control-enabled");
    const marker = path.join(installDir, ".codex-linux", "desktop-app-server-remote-control-enabled");
    const coldStartHook = path.join(installDir, ".codex-linux", "cold-start.d", "remote-mobile-control");
    const browserClient = path.join(installDir, "resources", "plugins", "openai-bundled", "plugins", "chrome", "scripts", "browser-client.mjs");
    const browserSource = Buffer.from("export async function setupBrowserRuntime(options){const runtime=globalThis.nodeRepl;return runtime.rpc('browser',{method:'setup',params:options})}\n");
    fs.mkdirSync(path.dirname(browserClient), { recursive: true });
    fs.writeFileSync(browserClient, browserSource);
    const env = {
      ARCH: "x64",
      CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
      INSTALL_DIR: installDir,
      SCRIPT_DIR: REPO_ROOT,
      WORK_DIR: workDir,
    };

    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, "app-server-host.js"),
      applyLinuxRemoteMobileAppServerRemoteControlPatch(syntheticCurrentLocalAppServerLaunchBundle()),
    );
    seedChromeBrowserService(installDir);

    const featuresConfigPath = path.join(tempRoot, "features.json");
    fs.writeFileSync(featuresConfigPath, JSON.stringify({ enabled: ["remote-mobile-control"] }));
    stageEnabledLinuxFeatureInstall(installDir, {
      featuresRoot: path.join(REPO_ROOT, "linux-features"),
      featuresConfigPath,
    });
    const first = runStageHook(env);
    const second = runStageHook(env);

    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.deepEqual(fs.readFileSync(browserClient), browserSource);
    assert.doesNotMatch(first.stderr + second.stderr, /Chrome|browser-client|bridge patch/);

    assert.equal(fs.readFileSync(featureMarker, "utf8"), "remote-mobile-control\n");
    assert.equal(fs.readFileSync(marker, "utf8"), "version=1\nowner=desktop\n");
    assert.equal(fs.existsSync(path.join(installDir, ".codex-linux", "single-instance-required")), false);
    assert.equal(fs.statSync(coldStartHook).mode & 0o777, 0o755);
    assert.equal(
      fs.readFileSync(coldStartHook, "utf8"),
      fs.readFileSync(path.join(__dirname, "cold-start-hook.sh"), "utf8"),
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile stage hook rejects a patched bootstrap copy without a patched utility host", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const installDir = path.join(tempRoot, "package", "opt", "codex-desktop");
    const workDir = path.join(tempRoot, "work");
    const buildDir = path.join(workDir, "app-extracted", ".vite", "build");
    const marker = path.join(installDir, ".codex-linux", "desktop-app-server-remote-control-enabled");

    fs.mkdirSync(buildDir, { recursive: true });
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    seedChromeBrowserService(installDir);
    fs.writeFileSync(
      path.join(buildDir, "early-bootstrap-824-3c24dda6dba622ec.js"),
      applyLinuxRemoteMobileAppServerRemoteControlPatch(syntheticCurrentLocalAppServerLaunchBundle()),
    );
    for (const source of [null, syntheticCurrentLocalAppServerLaunchBundle()]) {
      if (source != null) fs.writeFileSync(path.join(buildDir, "app-server-host.js"), source);
      fs.writeFileSync(marker, "stale\n");
      const result = runStageHook({
        ARCH: "x64",
        CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
        INSTALL_DIR: installDir,
        SCRIPT_DIR: REPO_ROOT,
        WORK_DIR: workDir,
      });

      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(fs.existsSync(marker), false);
      assert.match(result.stderr, /Desktop app-server remote-control marker not found/);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile stage hook preserves the browser service across repeated runs", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const installDir = path.join(tempRoot, "package", "opt", "codex-desktop");
    const client = seedChromeBrowserService(installDir);
    const original = fs.readFileSync(client, "utf8");
    const env = {
      ARCH: "x64",
      CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
      INSTALL_DIR: installDir,
      SCRIPT_DIR: REPO_ROOT,
      WORK_DIR: path.join(tempRoot, "work"),
    };
    const first = runStageHook(env);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.doesNotMatch(first.stderr, /Chrome|bridge patch/);
    const staged = fs.readFileSync(client, "utf8");
    assert.equal(staged, original);
    const second = runStageHook(env);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(fs.readFileSync(client, "utf8"), staged);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile stage hook does not require a legacy browser service", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const result = runStageHook({
      ARCH: "x64",
      CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
      INSTALL_DIR: path.join(tempRoot, "package", "opt", "codex-desktop"),
      SCRIPT_DIR: REPO_ROOT,
      WORK_DIR: path.join(tempRoot, "work"),
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.doesNotMatch(result.stderr, /browser-service|Chrome|bridge patch/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile stage hook rejects an incomplete local Desktop patch marker", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const installDir = path.join(tempRoot, "package", "opt", "codex-desktop");
    const workDir = path.join(tempRoot, "work");
    const buildDir = path.join(workDir, "app-extracted", ".vite", "build");
    const marker = path.join(installDir, ".codex-linux", "desktop-app-server-remote-control-enabled");

    fs.mkdirSync(buildDir, { recursive: true });
    seedChromeBrowserService(installDir);
    fs.writeFileSync(path.join(buildDir, "app-server-host.js"), "globalThis.codexLinuxRemoteMobileLocalAppServerArgs=true;");

    const result = runStageHook({
      ARCH: "x64",
      CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
      INSTALL_DIR: installDir,
      SCRIPT_DIR: REPO_ROOT,
      WORK_DIR: workDir,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.existsSync(marker), false);
    assert.match(result.stderr, /Desktop app-server remote-control marker not found/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile stage hook replaces an ownership marker symlink without following it", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-stage-"));
  try {
    const installDir = path.join(tempRoot, "package", "opt", "codex-desktop");
    const workDir = path.join(tempRoot, "work");
    const buildDir = path.join(workDir, "app-extracted", ".vite", "build");
    const marker = path.join(installDir, ".codex-linux", "desktop-app-server-remote-control-enabled");
    const target = path.join(tempRoot, "must-not-change");

    fs.mkdirSync(buildDir, { recursive: true });
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, "app-server-host.js"),
      applyLinuxRemoteMobileAppServerRemoteControlPatch(syntheticCurrentLocalAppServerLaunchBundle()),
    );
    fs.writeFileSync(target, "preserved\n");
    fs.symlinkSync(target, marker);
    seedChromeBrowserService(installDir);

    const result = runStageHook({
      ARCH: "x64",
      CODEX_UPSTREAM_APP_DIR: path.join(tempRoot, "upstream-app"),
      INSTALL_DIR: installDir,
      SCRIPT_DIR: REPO_ROOT,
      WORK_DIR: workDir,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.readFileSync(target, "utf8"), "preserved\n");
    assert.equal(fs.lstatSync(marker).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(marker, "utf8"), "version=1\nowner=desktop\n");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook leaves the user's interactive Codex CLI untouched", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const userManagedCodex = path.join(tempRoot, "brew", "bin", "codex");
    const userCodex = path.join(home, ".local", "bin", "codex");

    fs.mkdirSync(path.dirname(userManagedCodex), { recursive: true });
    fs.mkdirSync(path.dirname(userCodex), { recursive: true });
    fs.writeFileSync(userManagedCodex, "#!/usr/bin/env sh\nexit 0\n");
    fs.chmodSync(userManagedCodex, 0o755);
    fs.symlinkSync(userManagedCodex, userCodex);

    const result = runColdStartHook({
      CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_DISABLED: "1",
      HOME: home,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.readlinkSync(userCodex), userManagedCodex);
    assert.doesNotMatch(
      fs.readFileSync(path.join(__dirname, "cold-start-hook.sh"), "utf8"),
      /chatgpt\.com\/codex\/install\.sh|CODEX_INSTALL_DIR|packages\/standalone/,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook skips daemon when Desktop app-server owns remote-control", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const appDir = path.join(tempRoot, "package", "share", "codex-desktop", "app");
    const callsLog = path.join(tempRoot, "calls.log");

    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    writeDesktopAppServerRemoteControlMarker(appDir);

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      CODEX_LINUX_APP_DIR: appDir,
      HOME: home,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.existsSync(callsLog), false);
    assert.match(result.stdout, /owner: desktop \(app-server launches with remote-control enabled\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook rejects an invalid Desktop owner marker", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const appDir = path.join(tempRoot, "app");
    const bundledCodex = path.join(appDir, "resources", "codex");
    const callsLog = path.join(tempRoot, "calls.log");

    fs.mkdirSync(path.dirname(bundledCodex), { recursive: true });
    fs.mkdirSync(path.join(appDir, ".codex-linux"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, ".codex-linux", "desktop-app-server-remote-control-enabled"),
      "desktop-app-server-remote-control\n",
    );
    fs.writeFileSync(bundledCodex, `#!/usr/bin/env sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}\n`);
    fs.chmodSync(bundledCodex, 0o755);

    const result = runColdStartHook({ CODEX_HOME: codexHome, CODEX_LINUX_APP_DIR: appDir, HOME: home });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /Ignoring invalid remote mobile control Desktop owner marker/);
    assert.match(result.stdout, /owner: bundled official Codex fallback/);
    assert.equal(fs.readFileSync(callsLog, "utf8"), "remote-control start\n");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook keeps explicit disablement ahead of the Desktop marker", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const appDir = path.join(tempRoot, "app");
    fs.mkdirSync(home, { recursive: true });
    writeDesktopAppServerRemoteControlMarker(appDir);

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      CODEX_LINUX_APP_DIR: appDir,
      CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_DISABLED: "1",
      HOME: home,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /owner: disabled by CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_DISABLED/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook keeps an enabled inactive systemd owner without starting fallback", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const callsLog = path.join(tempRoot, "calls.log");

    fs.mkdirSync(home, { recursive: true });

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      CODEX_REMOTE_CONTROL_DAEMON_AUTOSTART_DISABLED: "1",
      HOME: home,
      TEST_SYSTEMCTL_ACTIVE_STATUS: "3",
      TEST_SYSTEMCTL_ENABLED_STATUS: "0",
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /owner: systemd \(codex-remote-control.service is configured but inactive\)/);
    assert.equal(fs.existsSync(callsLog), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook reports an active systemd owner", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    fs.mkdirSync(home, { recursive: true });

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      HOME: home,
      TEST_SYSTEMCTL_ACTIVE_STATUS: "0",
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /owner: systemd \(codex-remote-control.service is active\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook does not bypass a present disabled systemd unit", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const callsLog = path.join(tempRoot, "calls.log");

    fs.mkdirSync(home, { recursive: true });

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      HOME: home,
      TEST_SYSTEMCTL_ACTIVE_STATUS: "3",
      TEST_SYSTEMCTL_CAT_STATUS: "0",
      TEST_SYSTEMCTL_ENABLED_STATUS: "1",
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /owner: systemd \(codex-remote-control.service is configured but inactive\)/);
    assert.equal(fs.existsSync(callsLog), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook removes dead pid files from both daemon namespaces when Desktop owns remote-control", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const daemonDir = path.join(codexHome, "app-server-daemon");
    const appDir = path.join(tempRoot, "package", "share", "codex-desktop", "app");
    const pidFiles = ["app-server.pid", "app-server-updater.pid", "daemon.pid", "daemon-updater.pid"]
      .map((name) => path.join(daemonDir, name));

    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    writeDesktopAppServerRemoteControlMarker(appDir);
    for (const pidFile of pidFiles) {
      fs.writeFileSync(pidFile, JSON.stringify({ pid: 999999, processStartTime: "fixture" }));
    }

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      CODEX_LINUX_APP_DIR: appDir,
      HOME: home,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const pidFile of pidFiles) {
      assert.equal(fs.existsSync(pidFile), false, pidFile);
    }
    assert.match(result.stdout, /Removed stale remote mobile control daemon pid file/);
    assert.match(result.stdout, /owner: desktop \(app-server launches with remote-control enabled\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("remote mobile cold-start hook preserves live pid files from both daemon namespaces when Desktop owns remote-control", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-cold-start-"));
  try {
    const home = path.join(tempRoot, "home");
    const codexHome = path.join(tempRoot, "codex-home");
    const daemonDir = path.join(codexHome, "app-server-daemon");
    const appDir = path.join(tempRoot, "package", "share", "codex-desktop", "app");
    const pidFiles = ["app-server.pid", "app-server-updater.pid", "daemon.pid", "daemon-updater.pid"]
      .map((name) => path.join(daemonDir, name));
    const pidRecord = JSON.stringify({ pid: process.pid, processStartTime: "fixture" });

    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(appDir, { recursive: true });
    writeDesktopAppServerRemoteControlMarker(appDir);
    for (const pidFile of pidFiles) {
      fs.writeFileSync(pidFile, pidRecord);
    }

    const result = runColdStartHook({
      CODEX_HOME: codexHome,
      CODEX_LINUX_APP_DIR: appDir,
      HOME: home,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const pidFile of pidFiles) {
      assert.equal(fs.readFileSync(pidFile, "utf8"), pidRecord, pidFile);
    }
    assert.doesNotMatch(result.stdout, /Removed stale remote mobile control daemon pid file/);
    assert.match(result.stdout, /owner: desktop \(app-server launches with remote-control enabled\)/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

// Writes an extracted app in the official rspack layout: main-process and
// app-server utility-host bundles, plus lazily loaded webview chunks under
// webview/assets/async, each found by its content rather than its name.
const RSPACK_REMOTE_MOBILE_ASSETS = {
  loadGate: "async/24191.7b05d5cf83.js",
  terminalStatus: "async/24192.0a1b2c3d4e.js",
  managerSignals: "async/24193.1a2b3c4d5e.js",
  visibility: "async/435221.eac941d988.js",
  visibilityCopy: "async/446738.83dee6513b.js",
  settings: "async/14625.95f35fcee5.js",
  mobileSetup: "async/996150.d04d0c8dc8.js",
  bridge: "async/855047.05049c3449.js",
  activeStatus: "async/86296.cc31aba811.js",
};
const RSPACK_REMOTE_MOBILE_MAIN = {
  deviceKey: "early-bootstrap-45-628adb74a9c47df1.js",
  appServer: "app-server-host.js",
  featureSync: "early-bootstrap-339-305d03d30317c879.js",
};

function writeRspackRemoteMobileApp(tempApp, overrides = {}) {
  const buildDir = path.join(tempApp, ".vite", "build");
  const assetsDir = path.join(tempApp, "webview", "assets");
  fs.mkdirSync(buildDir, { recursive: true });
  fs.mkdirSync(path.join(assetsDir, "async"), { recursive: true });
  fs.writeFileSync(path.join(tempApp, "package.json"), JSON.stringify({ name: "codex" }));
  const main = {
    deviceKey: syntheticMainBundle() + syntheticAutoConnectServiceBundle() + syntheticRecoverableErrorPredicateBundle(),
    appServer: syntheticAppServerHostBundle(),
    featureSync: syntheticAppMainFeatureSyncBundle(),
    ...overrides.main,
  };
  for (const [key, name] of Object.entries(RSPACK_REMOTE_MOBILE_MAIN)) {
    fs.writeFileSync(path.join(buildDir, name), main[key]);
  }
  const assets = {
    loadGate: syntheticRemoteConnectionVisibilityBundle(),
    terminalStatus: syntheticRemoteTerminalStatusBundle(),
    managerSignals: syntheticAppServerManagerStatusBundle() + syntheticCurrentStatusWaitBundle() +
      syntheticCurrentReasoningSummaryTurnStartBundle() + syntheticCurrentConversationHydrationBundle(),
    visibility: syntheticCurrentUsePluginVisibilityBundle(),
    visibilityCopy: syntheticCurrentUsePluginVisibilityBundle().replace("slingshotEnabled:t}){return t&&", "slingshotEnabled:n}){return n&&"),
    settings: syntheticCurrentRevokeSetupResetBundle(syntheticOutboundSettingsModules()) +
      syntheticRemoteConnectionsSettingsCopyBundle() + syntheticCurrentSettingsRefreshBundle(),
    mobileSetup: syntheticMobileSetupDialogCopyBundle() + syntheticMobileSetupDialogComputerUseBundle(),
    bridge: syntheticCurrentAppMainEnablementBridgeBundle(),
    activeStatus: syntheticAppMainActiveStatusBundle(),
    ...overrides.assets,
  };
  for (const [key, name] of Object.entries(RSPACK_REMOTE_MOBILE_ASSETS)) {
    fs.writeFileSync(path.join(assetsDir, name), assets[key]);
  }
  fs.writeFileSync(path.join(assetsDir, "app-test.png"), "");
  return { buildDir, assetsDir };
}

test("remote mobile control feature exposes opt-in main-bundle and webview patches", () => {
  withTempFeatureRoot(["remote-mobile-control"], (root) => {
    const descriptors = loadLinuxFeaturePatchDescriptors({ featuresRoot: root });
    const expected = [
      ["linux-remote-control-device-key", "main-bundle"],
      ["linux-remote-control-client-revocation-recovery", "main-bundle"],
      ["linux-remote-mobile-app-server-remote-control", "extracted-app:post-webview"],
      ["linux-remote-control-load-gate", "webview-asset"],
      ["linux-remote-control-feature-sync", "main-bundle"],
      ["linux-remote-control-visibility", "webview-asset"],
      ["linux-remote-control-copy", "webview-asset"],
      ["linux-remote-control-settings-ux", "extracted-app:post-webview"],
      ["linux-remote-control-client-revoke-setup-reset", "webview-asset"],
      ["linux-remote-connections-refresh", "webview-asset"],
      ["linux-remote-mobile-reasoning-summary-none", "webview-asset"],
      ["linux-remote-mobile-conversation-hydration", "webview-asset"],
      ["linux-remote-terminal-status-recovery", "webview-asset"],
      ["linux-remote-control-status-read-guard", "webview-asset"],
      ["linux-remote-control-status-wait", "webview-asset"],
      ["linux-remote-control-enable-for-host-params", "webview-asset"],
      ["linux-remote-control-enablement-bridge", "webview-asset"],
      ["linux-remote-control-auto-connect-contract", "extracted-app:post-webview"],
      ["linux-remote-mobile-active-status", "webview-asset"],
    ];
    assert.deepEqual(
      descriptors.map((descriptor) => [descriptor.id, descriptor.phase]),
      expected.map(([id, phase]) => [`feature:remote-mobile-control:${id}`, phase]),
    );

    // rspack chunk names identify nothing: webview descriptors select chunks
    // by stable strings, and those strings occur in the current fixtures.
    const fixtures = {
      "linux-remote-control-load-gate": syntheticRemoteConnectionVisibilityBundle(),
      "linux-remote-control-visibility": syntheticCurrentUsePluginVisibilityBundle(),
      "linux-remote-control-copy": syntheticMobileSetupDialogCopyBundle(),
      "linux-remote-control-client-revoke-setup-reset": syntheticCurrentRevokeSetupResetBundle(),
      "linux-remote-connections-refresh": syntheticCurrentSettingsRefreshBundle(),
      "linux-remote-mobile-reasoning-summary-none": syntheticCurrentReasoningSummaryTurnStartBundle(),
      "linux-remote-mobile-conversation-hydration": syntheticCurrentConversationHydrationBundle(),
      "linux-remote-terminal-status-recovery": syntheticRemoteTerminalStatusBundle(),
      "linux-remote-control-status-read-guard": syntheticAppServerManagerStatusBundle(),
      "linux-remote-control-status-wait": syntheticCurrentStatusWaitBundle(),
      "linux-remote-control-enable-for-host-params": syntheticCurrentAppMainEnablementBridgeBundle(),
      "linux-remote-control-enablement-bridge": syntheticAppMainEnablementBridgeBundle(),
      "linux-remote-mobile-active-status": syntheticAppMainActiveStatusBundle(),
    };
    for (const descriptor of descriptors.filter((candidate) => candidate.phase === "webview-asset")) {
      const id = descriptor.id.replace("feature:remote-mobile-control:", "");
      if (id === "linux-remote-control-copy") {
        // The copy descriptor selects by predicate across assets instead of by needles.
        const copy = fixtures[id];
        assert.equal(descriptor.assetMatch(copy), true, id);
        assert.equal(descriptor.assetMatch(descriptor.apply(copy)), true, id);
        assert.equal(descriptor.assetMatch(copy.replace(/codexMobile\.setupDialog\.|settings\.remoteConnections\./g, "other.")), false, id);
        continue;
      }
      assert.equal(descriptor.pattern, undefined, id);
      assert.equal(descriptor.assetPattern, undefined, id);
      assert.ok(descriptor.assetNeedles.length > 0, id);
      const fixture = fixtures[id];
      assert.ok(fixture, id);
      assert.ok(descriptor.assetNeedles.every((needle) => fixture.includes(needle)), id);
      if (descriptor.assetMatch != null) {
        assert.equal(descriptor.assetMatch(fixture, "async/1.fixture.js", {}), true, id);
        assert.equal(descriptor.assetMatch("function unrelated(){}", "async/2.fixture.js", {}), false, id);
      }
    }
    const byId = (id) => descriptors.find((descriptor) => descriptor.id === `feature:remote-mobile-control:${id}`);
    // Modules duplicated across chunks are patched in every copy.
    for (const id of ["linux-remote-control-visibility", "linux-remote-control-enable-for-host-params"]) {
      assert.equal(byId(id).assetMatch, undefined, id);
    }
    const hydration = byId("linux-remote-mobile-conversation-hydration");
    const hydrationOwner = syntheticCurrentConversationHydrationBundle();
    assert.equal(hydration.assetMatch(applyLinuxRemoteMobileConversationHydrationPatch(hydrationOwner)), true);
    assert.equal(hydration.assetMatch(hydrationOwner + hydrationOwner), false);
    const revoke = byId("linux-remote-control-client-revoke-setup-reset");
    const revokeOwner = syntheticCurrentRevokeSetupResetBundle();
    assert.equal(revoke.assetMatch(applyLinuxRemoteControlClientRevokeSetupResetPatch(revokeOwner)), true);
  });
});

test("retired plain hydration pending branch is rejected byte-identically", () => {
  const source = syntheticCurrentConversationHydrationBundle().replace(
    '"thread/started"!==n.method&&this.buffer.buffer(e,t)&&"thread/status/changed"!==n.method',
    "this.buffer.buffer(e,t)",
  );
  assert.notEqual(source, syntheticCurrentConversationHydrationBundle());
  const result = captureWarns(() => applyLinuxRemoteMobileConversationHydrationPatch(source));
  assert.equal(result.value, source);
  assert.match(result.warnings[0], /conversation-hydration lifecycle/);
});

test("Linux remote-mobile hydration preserves the current pending branch", () => {
  const source = syntheticCurrentConversationHydrationBundle();
  const patched = applyLinuxRemoteMobileConversationHydrationPatch(source);
  assert.notEqual(patched, source);
  assert.match(
    patched,
    /a\.ignored\.add\(t\),"thread\/started"!==n\.method&&this\.buffer\.buffer\(e,t\)&&"thread\/status\/changed"!==n\.method\)/,
  );
  assert.equal(applyLinuxRemoteMobileConversationHydrationPatch(patched), patched);
  assert.doesNotThrow(() => new Function(patched));
});

test("Linux remote-mobile hydration buffers local turn and item notifications in order", async () => {
  const source = syntheticCurrentConversationHydrationBundle();
  const patched = applyLinuxRemoteMobileConversationHydrationPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /codexLinuxRemoteMobileConversationHydration/u);
  assert.equal(applyLinuxRemoteMobileConversationHydrationPatch(patched), patched);

  const context = { module: { exports: null } };
  vm.runInNewContext(`${patched};module.exports=HydrationLifecycle;`, context);
  const HydrationLifecycle = context.module.exports;
  const conversations = new Map();
  const hydrateCalls = new Map();
  const pendingHydrations = new Map();
  const replayed = [];
  const replayedMetadata = [];
  const threadStore = {
    conversations,
    hydrateActiveThread(threadId) {
      hydrateCalls.set(threadId, (hydrateCalls.get(threadId) ?? 0) + 1);
      return new Promise((resolve) => pendingHydrations.set(threadId, () => {
        conversations.set(threadId, { items: [] });
        resolve(true);
      }));
    },
    isConversationSuppressed: () => false,
  };
  const manager = {
    isCloudHost: false,
    getHostId: () => "local",
    logger: { debug() {} },
    getConversationOrThrow: (threadId) => conversations.get(threadId),
    onNotification(method, params, automationCapability, shouldIgnore, receivedAtMs) {
      replayed.push(method);
      replayedMetadata.push({ automationCapability, shouldIgnore, receivedAtMs });
      if (method !== "item/started" && method !== "item/completed") return;
      const conversation = conversations.get(params.threadId);
      const existing = conversation.items.findIndex((item) => item.id === params.item.id);
      const item = { ...params.item, completed: method === "item/completed" };
      if (existing === -1) conversation.items.push(item);
      else conversation.items[existing] = item;
    },
  };
  const lifecycle = new HydrationLifecycle(manager, { threadStore }, (callback) => {
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  });
  const threadId = "thread-local-ordered";
  const notifications = [
    { method: "turn/started", params: { threadId, turn: { id: "turn-1" } } },
    { method: "item/started", params: { threadId, turnId: "turn-1", item: { id: "item-1" } } },
    { method: "item/completed", params: { threadId, turnId: "turn-1", item: { id: "item-1" } } },
    { method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } },
  ];

  for (const [index, notification] of notifications.entries()) {
    assert.equal(lifecycle.bufferNotification({
      notification, automationCapability: "allowed", receivedAtMs: index + 100,
    }, undefined), true);
  }
  assert.equal(hydrateCalls.get(threadId), 1);
  assert.deepEqual(replayed, []);

  pendingHydrations.get(threadId)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replayed, notifications.map(({ method }) => method));
  assert.deepEqual(replayedMetadata, notifications.map((_notification, index) => ({
    automationCapability: "allowed", shouldIgnore: undefined, receivedAtMs: index + 100,
  })));
  assert.deepEqual(conversations.get(threadId).items, [{ id: "item-1", completed: true }]);

  const completedOnlyThreadId = "thread-local-completed-only";
  assert.equal(lifecycle.bufferNotification({
    notification: {
      method: "item/completed",
      params: {
        threadId: completedOnlyThreadId,
        turnId: "turn-2",
        item: { id: "item-without-start" },
      },
    },
  }, undefined), true);
  assert.equal(hydrateCalls.get(completedOnlyThreadId), 1);
  pendingHydrations.get(completedOnlyThreadId)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(conversations.get(completedOnlyThreadId).items, [
    { id: "item-without-start", completed: true },
  ]);
});

test("Linux remote-mobile hydration leaves durable discovery notification scope unchanged", () => {
  const patched = applyLinuxRemoteMobileConversationHydrationPatch(
    syntheticCurrentConversationHydrationBundle(),
  );
  const context = { module: { exports: null } };
  vm.runInNewContext(`${patched};module.exports=HydrationLifecycle;`, context);
  const HydrationLifecycle = context.module.exports;
  const hydration = new HydrationLifecycle({
    isCloudHost: true,
    getHostId: () => "durable",
    logger: { debug() {} },
  }, {
    threadStore: {
      conversations: new Map(),
      hydrateActiveThread: () => new Promise(() => {}),
      isConversationSuppressed: () => false,
    },
  }, () => () => {});

  assert.equal(hydration.bufferNotification({
    notification: { method: "item/completed", params: { threadId: "thread-durable" } },
  }, undefined), false);
  assert.equal(hydration.bufferNotification({
    notification: { method: "turn/started", params: { threadId: "thread-durable" } },
  }, undefined), true);
});

test("Linux remote-mobile hydration rejects missing, duplicate, and partial lifecycle drift", () => {
  const source = syntheticCurrentConversationHydrationBundle();
  const drifted = [
    source.replace("this.context.threadStore.hydrateActiveThread(", "this.context.threadStore.loadThread("),
    source + source,
    source.replace(
      ':("turn/started"===n.method',
      ':/*codexLinuxRemoteMobileConversationHydration*/("turn/started"===n.method',
    ),
  ];

  for (const candidate of drifted) {
    const { result, warnings } = captureWarnings(() =>
      applyLinuxRemoteMobileConversationHydrationPatch(candidate)
    );
    assert.equal(result, candidate);
    assert.match(warnings.join("\n"), /unique complete conversation-hydration lifecycle/u);
  }
});

test("hydration preserves request replay and discards notifications when their owner disappears", async () => {
  const patched = applyLinuxRemoteMobileConversationHydrationPatch(syntheticCurrentConversationHydrationBundle());
  const context = { module: { exports: null } };
  vm.runInNewContext(`${patched};module.exports=HydrationLifecycle;`, context);
  const conversations = new Map();
  const replayed = [];
  let resolveHydration;
  const lifecycle = new context.module.exports({
    isCloudHost: false,
    getHostId: () => "local",
    getConversationOrThrow: (id) => conversations.get(id),
    logger: { debug() {} },
    onRequest: (request) => replayed.push(request.method),
    onNotification: (method) => replayed.push(method),
  }, { threadStore: {
    conversations,
    isConversationSuppressed: () => false,
    hydrateActiveThread: () => new Promise((resolve) => { resolveHydration = resolve; }),
  } }, () => () => {});
  const delivery = { notification: { method: "turn/started", params: { threadId: "thread" } } };
  assert.equal(lifecycle.bufferNotification(delivery), true);
  assert.equal(lifecycle.bufferRequest({ method: "item/tool/call", params: { threadId: "thread", status: "pending" } }, {}, {}), true);
  conversations.set("thread", {});
  resolveHydration(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replayed, ["turn/started", "item/tool/call"]);

  conversations.clear();
  replayed.length = 0;
  let ignored = false;
  assert.equal(lifecycle.bufferNotification(delivery, () => ignored), true);
  ignored = true;
  resolveHydration(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replayed, []);
  assert.equal(lifecycle.pending.size, 0);
  assert.equal(lifecycle.buffer.buffers.size, 0);

  assert.equal(lifecycle.bufferNotification(delivery), true);
  lifecycle.clear();
  resolveHydration(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(replayed, []);
  assert.equal(lifecycle.buffer.buffers.size, 0);
});

test("hydration cannot discover Remote SSH, outbound, suppressed, or already loaded conversations", () => {
  const patched = applyLinuxRemoteMobileConversationHydrationPatch(syntheticCurrentConversationHydrationBundle());
  const context = { module: { exports: null } };
  vm.runInNewContext(`${patched};module.exports=HydrationLifecycle;`, context);
  for (const [hostId, loaded, suppressed, method] of [
    ["remote-ssh:dev", false, false, "turn/started"],
    ["remote-control:env", false, false, "item/completed"],
    ["local", true, false, "turn/started"],
    ["local", false, true, "turn/started"],
    ["local", false, false, "thread/name/updated"],
  ]) {
    const lifecycle = new context.module.exports({
      isCloudHost: hostId === "durable",
      getHostId: () => hostId,
    }, { threadStore: {
      conversations: loaded ? new Map([["thread", {}]]) : new Map(),
      isConversationSuppressed: () => suppressed,
      hydrateActiveThread() { assert.fail("must not hydrate this host/conversation"); },
    } }, () => () => {});
    assert.equal(lifecycle.bufferNotification({ notification: { method, params: { threadId: "thread" } } }), false);
    assert.equal(lifecycle.pending.size, 0);
  }
});

test("Linux remote-control feature patch updates the device-key provider", () => {
  const source = syntheticMainBundle();
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /function codexLinuxRemoteControlDeviceKeyAddon\(\)/);
  assert.match(patched, /function codexLinuxRemoteControlDeviceKeyClient\(e\)\{let t=new e\(null\),n=codexLinuxRemoteControlDeviceKeyAddon\(\);return t\.getAddon=\(\)=>n,t\}class wVBase\{/);
  assert.match(patched, /remoteControlDeviceKeyClient=process\.platform===`linux`\?codexLinuxRemoteControlDeviceKeyClient\(wV\):new wV\(\(0,tY\.b\)\(\{resourcesPath:null\}\)\),this\.executionHostRegistry/);
  // Upstream keeps serializing and validating payloads before the addon signs.
  assert.match(patched, /signBytes\(e,t\)\{return this\.getAddon\(\)\.signDeviceKey\(e,t\)\}/);
  assert.match(patched, /return\{\.\.\.await this\.signBytes\(e,n\),signedPayloadBase64:n\.toString\("base64"\)\}/);
  assert.equal(applyLinuxRemoteControlDeviceKeyPatch(patched), patched);
  assert.doesNotThrow(() => new Function(patched));
});

test("Linux remote-control device-key patch handles separated provider classes", () => {
  const source = syntheticCurrentDeviceKeyMainBundle();
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /function codexLinuxRemoteControlDeviceKeyClient\(e\)\{/);
  assert.match(patched, /remoteControlDeviceKeyClient=process\.platform===`linux`\?codexLinuxRemoteControlDeviceKeyClient\(wV\):new wV\(/);
  assert.match(patched, /getOrCreateMacInstallationId\(e,t\)\{let r=this\.getAddon\(\)\.getOrCreateMacInstallationId/);
  assert.equal(applyLinuxRemoteControlDeviceKeyPatch(patched), patched);
  assert.doesNotThrow(() => new Function(patched));
});

test("Linux remote-control device-key patch rejects the retired provider shape", () => {
  const source = syntheticMainBundle().replace(
    'getAddon(){return null==this.addon&&(this.addon=wVSchema.parse(function(e){if(null==e)throw Error("Device keys require resourcesPath");return bV((0,i.join)(e,"native","remote-control-device-key.node"))}(this.resourcesPath))),this.addon}}',
    'getAddon(){if(null==this.resourcesPath)throw Error("Device keys require resourcesPath");return null==this.addon&&(this.addon=wVSchema.parse(bV((0,i.join)(this.resourcesPath,"native","remote-control-device-key.node")))),this.addon}}',
  );
  assert.notEqual(source, syntheticMainBundle());
  const result = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch(source));
  assert.equal(result.value, source);
  assert.equal(result.warnings.length, 1);
});

test("Linux remote-control device-key patch rejects cross-factory pairing", () => {
  const provider = syntheticDeviceKeyProvider({
    digestValidator: "DV",
    noncePattern: "CV",
    nonceValidator: "NV",
    pathAlias: "i",
    provider: "wV",
    requireVar: "bV",
  });
  const baseStart = provider.indexOf("class wVBase{");
  const subStart = provider.indexOf("class wV extends wVBase{");
  const base = provider.slice(baseStart, subStart);
  const sub = provider.slice(subStart);
  const source = [
    'exports.modules={111(e,t,r){"use strict";',
    base,
    "},222(e,t,r){\"use strict\";",
    "let CV=/^[A-Za-z0-9_-]+$/u;",
    sub,
    "function Owner(){this.remoteControlDeviceKeyClient=new wV((0,tY.b)({resourcesPath:null})),this.executionHostRegistry={}}var tY={b:e=>e.resourcesPath};}",
    "};",
  ].join("");
  const result = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch(source));
  assert.equal(result.value, source);
  assert.equal(result.warnings.length, 1);
});

test("Linux remote-control device-key patch handles current minified aliases", () => {
  const source = syntheticCurrentMainBundle().replace(
    "let efn=",
    "class precedingCurrentClass{}let efn=",
  );
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /codexLinuxRemoteControlDeviceKeyClient\(efs\):new efs\(null\)/);
  assert.doesNotThrow(() => new Function(patched));
  const warnings = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch(patched));
  assert.equal(warnings.value, patched);
  assert.deepEqual(warnings.warnings, []);
});

test("Linux remote-control device-key patch rejects incomplete current state", () => {
  for (const marker of ["codexLinuxRemoteControlDeviceKeyClient", "codexLinuxRemoteControlDeviceKeyAddon"]) {
    const source = `function ${marker}(){}${syntheticCurrentMainBundle()}`;
    const warnings = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch(source));

    assert.equal(warnings.value, source);
    assert.match(warnings.warnings.join("\n"), /incomplete Linux remote-control device-key patch/u);
  }
});

test("Linux remote-control device-key patch rejects ambiguous and unrelated anchors byte-identically", () => {
  const source = syntheticMainBundle();
  const providerStart = source.indexOf("class wVBase{");
  const providerEnd = source.indexOf("function NV(");
  const providerAnchor = source.slice(providerStart, providerEnd);
  const construction =
    "this.remoteControlDeviceKeyClient=new wV((0,tY.b)({resourcesPath:null})),this.executionHostRegistry";
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);
  const injectedProviderStart = patched.indexOf("const codexLinuxRemoteControlPath=");
  const injectedClientStart = patched.indexOf("function codexLinuxRemoteControlDeviceKeyClient");
  const partialPatched = patched.slice(0, injectedProviderStart) + patched.slice(injectedClientStart);
  const variants = {
    "duplicate provider anchor": source.slice(0, providerEnd) + providerAnchor + source.slice(providerEnd),
    "duplicate construction anchor": `${source}function Other(){${construction}={}}`,
    "provider bypasses its addon": source.replace(
      "deleteDeviceKey(e){return this.getAddon().deleteDeviceKey(e)}",
      "deleteDeviceKey(e){return nativeDelete(e)}",
    ),
    "provider loads another native module": source.replace(
      '"remote-control-device-key.node"',
      '"other-device-key.node"',
    ),
    "provider returns another signed payload": source.replace(
      'signedPayloadBase64:n.toString("base64")',
      'signedPayloadBase64:t.toString("base64")',
    ),
    "provider without the canonical sign domain": source.replace(
      '"codex-device-key-sign-payload/v1"',
      '"other-sign-payload/v1"',
    ),
    "provider in expression position": source.replace("};class wVBase{", "},X=class wVBase{"),
    "provider signs without the base addon route": source.replace(
      "signBytes(e,t){return this.getAddon().signDeviceKey(e,t)}",
      "signBytes(e,t){return nativeSign(e,t)}",
    ),
    "mixed current and patched construction": `${patched}function Other(){${construction}={}}`,
    "partial patched state": partialPatched,
  };

  for (const [name, drifted] of Object.entries(variants)) {
    assert.notEqual(drifted, source, name);
    const result = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch(drifted));
    assert.equal(result.value, drifted, name);
    assert.equal(result.warnings.length, 1, name);
  }
});

test("Linux remote-control device-key patch warns on unrelated main-process chunks", () => {
  const result = captureWarns(() => applyLinuxRemoteControlDeviceKeyPatch('exports.ids=[87],exports.modules={1(e){"use strict"}};'));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Could not find remote-control device-key bundle needles/);
});

test("Linux remote-control device-key provider does not capture a function-local child-process alias", () => {
  const source = `function injectedFeature(){let __codexChild=require(\`node:child_process\`);return __codexChild}${syntheticMainBundle()}`;
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);

  assert.match(patched, /codexLinuxRemoteControlChildProcess\.spawn\(/);
  assert.doesNotMatch(patched, /__codexChild\.spawn\(/);
});

test("Linux remote-control device-key provider does not capture a function-local path alias", () => {
  const source = `function injectedFeature(){let n=require("node:path");return n}${syntheticMainBundle()}`;
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);

  assert.match(patched, /codexLinuxRemoteControlPath\.isAbsolute\(/);
  assert.doesNotMatch(patched, /n\.isAbsolute\(codexLinuxRemoteControlConfigRoot\)/);
});

test("Linux remote-control device-key provider avoids upstream minified alias collisions", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-collision-"));
  try {
    const patched = applyLinuxRemoteControlDeviceKeyPatch(syntheticCryptoAliasCollisionMainBundle());
    assert.match(patched, /\(0,codexLinuxRemoteControlCrypto\.generateKeyPairSync\)\(`/);
    assert.match(patched, /codexLinuxRemoteControlKeyRecord/);
    assert.doesNotMatch(patched, /let c=\{algorithm:`ecdsa_p256_sha256`/);

    const context = {
      Buffer,
      clearTimeout,
      Date,
      Error,
      JSON,
      Promise,
      console,
      __filename: path.join(configHome, "early-bootstrap-916-2f6483d5bfd826f1.js"),
      module: { exports: {} },
      process: {
        env: { XDG_CONFIG_HOME: configHome },
        pid: process.pid,
        platform: "linux",
      },
      require,
      setTimeout,
    };

    vm.runInNewContext(`${patched};module.exports=new Owner().remoteControlDeviceKeyClient;`, context);
    const created = await context.module.exports.createDeviceKey("allow_os_protected_nonextractable");
    assert.equal(created.algorithm, "ecdsa_p256_sha256");
    assert.equal(created.protectionClass, "os_protected_nonextractable");
    assert.match(created.keyId, /^[0-9a-f-]{36}$/u);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux remote-control client revocation triggers local cleanup and re-enrollment", async () => {
  const source = syntheticRecoverableErrorPredicateBundle();
  const patched = applyLinuxRemoteControlClientRevocationRecoveryPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /"Remote control request failed \(403\): Remote-control client key material missing"===p\.message\|\|"Remote-control client key material missing"===p\.message\)\)\)throw t/);
  const warnings = captureWarns(() => applyLinuxRemoteControlClientRevocationRecoveryPatch(patched));
  assert.equal(warnings.value, patched);
  assert.deepEqual(warnings.warnings, []);

  const context = {};
  vm.runInNewContext(`${patched};this.Bd=Bd;`, context);
  const ContextError = vm.runInNewContext("Error", context);
  for (const message of [
    "Remote-control client has been revoked",
    "Remote-control client key material missing",
    "Remote control request failed (403): Remote-control client key material missing",
  ]) {
    assert.equal(await context.Bd(() => { throw new ContextError(message); }), "recovered", message);
  }
  await assert.rejects(
    () => context.Bd(() => { throw new ContextError("Remote control request failed (500): boom"); }),
    /500/,
  );
});

test("Linux remote-control client recovery adds a missing revoked-client check", () => {
  const source = syntheticRecoverableErrorPredicateBundle().replace(
    '"Remote-control client has been revoked"===p.message||',
    "",
  );
  const patched = applyLinuxRemoteControlClientRevocationRecoveryPatch(source);

  assert.match(patched, /\|\|"Remote-control client key material missing"===p\.message\|\|"Remote-control client has been revoked"===p\.message\)\)\)throw t/);
});

test("Linux remote-control client recovery warns instead of reporting unrelated chunks as applied", () => {
  const source = syntheticRecoverableErrorPredicateBundle();
  for (const drifted of [
    'exports.ids=[87],exports.modules={1(e){"use strict"}};',
    source.replace('"Remote control request failed (403): Remote-control client key material missing"===p.message', '"x"===p.message'),
    `${source}${source}`,
  ]) {
    const result = captureWarns(() => applyLinuxRemoteControlClientRevocationRecoveryPatch(drifted));
    assert.equal(result.value, drifted);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /recoverable error predicate/);
  }
});

test("Linux remote mobile app-server launch keeps Desktop as the native Remote Control owner", () => {
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
    syntheticCurrentLocalAppServerLaunchBundle(),
  );
  const context = {
    JSON,
    module: { exports: {} },
    process: { env: {}, platform: "linux" },
  };

  vm.runInNewContext(`${patched};module.exports=uB;`, context);

  assert.deepEqual(Array.from(context.module.exports()), [
    "-c",
    "features.code_mode_host=true",
    "app-server",
    "--remote-control",
    "--analytics-default-enabled",
  ]);
  assert.equal(applyLinuxRemoteMobileAppServerRemoteControlPatch(patched), patched);
  assert.equal(hasLinuxRemoteMobileLocalAppServerRemoteControlPatch(patched), true);
});

test("Linux remote mobile app-server launch proxies Desktop RPCs to the declarative owner", () => {
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
    syntheticCurrentLocalAppServerLaunchBundle(),
  );
  const context = {
    JSON,
    module: { exports: {} },
    process: {
      env: {
        CODEX_REMOTE_CONTROL_APP_SERVER_MODE: "proxy",
        CODEX_REMOTE_CONTROL_APP_SERVER_PROXY_SOCKET:
          "%h/.codex/app-server-control/app-server-control.sock",
        HOME: "/home/tester",
      },
      platform: "linux",
    },
  };

  vm.runInNewContext(`${patched};module.exports=uB;`, context);

  assert.deepEqual(Array.from(context.module.exports()), [
    "-c",
    "features.code_mode_host=true",
    "app-server",
    "proxy",
    "--sock",
    "/home/tester/.codex/app-server-control/app-server-control.sock",
  ]);
});

test("Linux remote mobile app-server launch preserves current configured-base argument order", () => {
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
    syntheticCurrentLocalAppServerLaunchBundle(),
  );
  const context = {
    JSON,
    module: { exports: {} },
    process: {
      env: { CODEX_APP_SERVER_CHATGPT_BASE_URL: "https://example.test" },
      platform: "linux",
    },
  };

  vm.runInNewContext(`${patched};module.exports=uB;`, context);

  assert.deepEqual(Array.from(context.module.exports()), [
    "app-server",
    "-c",
    "features.code_mode_host=true",
    "-c",
    'chatgpt_base_url="https://example.test"',
    "--remote-control",
    "--analytics-default-enabled",
  ]);
});

test("utility-host launch preserves upstream arguments outside Linux", () => {
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
    syntheticCurrentLocalAppServerLaunchBundle(),
  );
  for (const platform of ["darwin", "win32"]) {
    const context = {
      JSON,
      module: { exports: {} },
      process: { env: { CODEX_REMOTE_CONTROL_APP_SERVER_MODE: "proxy" }, platform },
    };
    vm.runInNewContext(`${patched};module.exports=uB;`, context);
    assert.deepEqual(Array.from(context.module.exports()), [
      "-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled",
    ]);
  }
});

test("Linux startup config check never runs app-server with --remote-control", () => {
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
    syntheticStartupCommandAppServerLaunchBundle(),
  );
  const run = (env, startupCommand) => {
    const context = {
      JSON,
      module: { exports: {} },
      process: { env, platform: "linux" },
    };
    vm.runInNewContext(`${patched};module.exports=bc;`, context);
    return Array.from(context.module.exports({ startupCommand }).args);
  };
  const startupCommand = { args: ["--print-startup-config"] };

  assert.deepEqual(run({}, startupCommand), [
    "-c",
    "features.code_mode_host=true",
    "app-server",
    "--analytics-default-enabled",
    "--print-startup-config",
  ]);
  assert.deepEqual(
    run({ CODEX_REMOTE_CONTROL_APP_SERVER_MODE: "proxy", HOME: "/home/tester" }, startupCommand),
    ["-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled", "--print-startup-config"],
  );
  // The long-running Desktop app-server keeps owning Remote Control.
  assert.deepEqual(run({}, undefined), [
    "-c",
    "features.code_mode_host=true",
    "app-server",
    "--remote-control",
    "--analytics-default-enabled",
  ]);
  assert.equal(applyLinuxRemoteMobileAppServerRemoteControlPatch(patched), patched);
});

test("Linux startup config guard rejects a launch-only partial patch", () => {
  const source = syntheticStartupCommandAppServerLaunchBundle();
  const launchOnly = applyLinuxRemoteMobileAppServerRemoteControlPatch(source).replace(
    /codexLinuxStartupCommandAppServerArgs\(([\w$]+)\.args,([\w$]+)\.startupCommand\),/gu,
    "$1.args,",
  ).replace(/function codexLinuxStartupCommandAppServerArgs\(e,t\)\{.*?\}(?=function |let )/u, "");
  const result = captureWarns(() => applyLinuxRemoteMobileAppServerRemoteControlPatch(launchOnly));

  assert.equal(result.value, launchOnly);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /incomplete local Desktop app-server remote-control patch/u);
});

test("Linux startup config patch refuses duplicate argument consumers", () => {
  const source = syntheticStartupCommandAppServerLaunchBundle() +
    "const duplicateLaunch=(extraArgs=options.startupCommand?.args??[])=>({executablePath:launch.executablePath,args:[...launch.args,...extraArgs,\"--duplicate\"]});";
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(source);
  assert.equal(patched, source);
});
test("Linux startup config guards the local launch consumer when a WSL consumer is also present", () => {
  const source = syntheticStartupCommandAppServerLaunchBundle() +
    "function wsl(e){let n=[...uB.args,...e.startupCommand?.args??[]];return n}";
  const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(source);
  assert.equal(
    (patched.match(/codexLinuxStartupCommandAppServerArgs\(/g) || []).length,
    2,
  );
  assert.match(patched, /codexLinuxStartupCommandAppServerArgs\([A-Za-z_$][\w$]*\.args,[A-Za-z_$][\w$]*\.startupCommand\)/);
  assert.ok(patched.includes("function wsl(e){let n=[...uB.args,...e.startupCommand?.args??[]];return n}"));
});
test("Linux remote mobile app-server launch rejects an incomplete local patch marker", () => {
  const source = "globalThis.codexLinuxRemoteMobileLocalAppServerArgs=true;";

  assert.equal(applyLinuxRemoteMobileAppServerRemoteControlPatch(source), source);
  assert.equal(hasLinuxRemoteMobileLocalAppServerRemoteControlPatch(source), false);
});

for (const mode of ["native", "proxy"]) {
  for (const signOut of [false, true]) {
    test(`Linux startup policy read uses a one-shot CLI in ${mode} mode, sign-out ${signOut}`, () => {
      const patched = applyLinuxRemoteMobileAppServerRemoteControlPatch(
        syntheticStartupCommandAppServerLaunchBundle(),
      );
      const context = { JSON, module: { exports: {} }, process: { platform: "linux", env: {
        CODEX_REMOTE_CONTROL_APP_SERVER_MODE: mode,
        CODEX_REMOTE_CONTROL_APP_SERVER_PROXY_SOCKET: "%h/.codex/control.sock", HOME: "/home/tester",
        CODEX_APP_SERVER_CHATGPT_BASE_URL: "https://example.test",
      } } };
      vm.runInNewContext(`${patched};module.exports=bc;`, context);
      const startupArgs = ["--print-startup-config", "--startup-client-info", JSON.stringify({ name: "codex_desktop", version: "test" }),
        ...(signOut ? ["--startup-sign-out"] : [])];
      const args = Array.from(context.module.exports({ startupCommand: { args: startupArgs } }).args);
      assert(!args.includes("--remote-control"), "A one-shot policy read must not enable the daemon");
      assert(!args.includes("proxy"), "A one-shot policy read must not use the long-lived proxy");
      assert(!args.includes("--sock"));
      assert.deepEqual(args.slice(-startupArgs.length), startupArgs);
      assert(args.includes("features.code_mode_host=true"));
      assert(args.includes('chatgpt_base_url="https://example.test"'));
      const ordinary = Array.from(context.module.exports({}).args);
      assert(ordinary.includes(mode === "proxy" ? "proxy" : "--remote-control"));
    });
  }
}

test("Linux remote mobile app-server launch does not treat the legacy WSL path as the Desktop transport", () => {
  const source = syntheticLegacyWslAppServerLaunchBundle();

  assert.equal(applyLinuxRemoteMobileAppServerRemoteControlPatch(source), source);
});

test("Linux remote mobile extracted-app patch modifies the utility host, not the bootstrap copy", () => {
  const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-local-transport-"));
  try {
    const buildDir = path.join(tempApp, ".vite", "build");
    const wslFile = path.join(buildDir, "early-bootstrap-339-20e50e14cac1f3bf.js");
    const bootstrapFile = path.join(buildDir, "early-bootstrap-824-3c24dda6dba622ec.js");
    const localFile = path.join(buildDir, "app-server-host.js");
    const unrelatedFile = path.join(buildDir, "worker.js");
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(wslFile, syntheticLegacyWslAppServerLaunchBundle());
    fs.writeFileSync(bootstrapFile, syntheticCurrentLocalAppServerLaunchChunk());
    fs.writeFileSync(localFile, syntheticAppServerHostBundle());
    fs.writeFileSync(unrelatedFile, syntheticCurrentLocalAppServerLaunchBundle());

    const descriptor = remoteMobilePatchDescriptors.find(
      ({ id }) => id === "linux-remote-mobile-app-server-remote-control",
    );
    const result = descriptor.apply(tempApp);

    assert.deepEqual(result, { matched: 1, changed: 1 });
    assert.equal(fs.readFileSync(wslFile, "utf8"), syntheticLegacyWslAppServerLaunchBundle());
    assert.equal(fs.readFileSync(bootstrapFile, "utf8"), syntheticCurrentLocalAppServerLaunchChunk());
    assert.equal(fs.readFileSync(unrelatedFile, "utf8"), syntheticCurrentLocalAppServerLaunchBundle());
    const patchedChunk = fs.readFileSync(localFile, "utf8");
    assert.match(patchedChunk, /^function codexLinuxRemoteMobileLocalAppServerArgs\(e,t\)\{/u);
    assert.deepEqual(descriptor.apply(tempApp), { matched: 1, changed: 0 });

    const context = {
      JSON,
      process: { env: {}, platform: "linux" },
    };
    vm.runInNewContext(patchedChunk, context);
    assert.deepEqual(Array.from(context.hostLaunch({}).args), [
      "-c",
      "features.code_mode_host=true",
      "app-server",
      "--remote-control",
      "--analytics-default-enabled",
    ]);
  } finally {
    fs.rmSync(tempApp, { recursive: true, force: true });
  }
});

test("Linux remote mobile extracted-app patch rejects missing, drifted and ambiguous utility hosts", () => {
  const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-partial-transport-"));
  try {
    const buildDir = path.join(tempApp, ".vite", "build");
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(path.join(buildDir, "early-bootstrap-339-20e50e14cac1f3bf.js"), syntheticLegacyWslAppServerLaunchBundle());
    fs.writeFileSync(path.join(buildDir, "early-bootstrap-824-3c24dda6dba622ec.js"), syntheticCurrentLocalAppServerLaunchChunk());
    const hostFile = path.join(buildDir, "app-server-host.js");
    const descriptor = remoteMobilePatchDescriptors.find(
      ({ id }) => id === "linux-remote-mobile-app-server-remote-control",
    );
    for (const source of [
      null,
      "globalThis.codexLinuxRemoteMobileLocalAppServerArgs=true;",
      syntheticCurrentLocalAppServerLaunchBundle().replace('"--analytics-default-enabled"', '"--changed"'),
      syntheticCurrentLocalAppServerLaunchBundle() + syntheticCurrentLocalAppServerLaunchBundle(),
    ]) {
      if (source != null) fs.writeFileSync(hostFile, source);
      const { value: result } = captureWarns(() => descriptor.apply(tempApp));
      assert.deepEqual(result, {
        matched: 0,
        changed: 0,
        reason: source == null
          ? "missing app-server utility-host bundle"
          : "incomplete app-server utility-host remote-control patch",
      });
      if (source != null) assert.equal(fs.readFileSync(hostFile, "utf8"), source);
      assert.equal(
        fs.readFileSync(path.join(buildDir, "early-bootstrap-824-3c24dda6dba622ec.js"), "utf8"),
        syntheticCurrentLocalAppServerLaunchChunk(),
      );
    }
  } finally {
    fs.rmSync(tempApp, { recursive: true, force: true });
  }
});

test("retired reasoning-summary resolvers are rejected byte-identically", () => {
  for (const source of [
    syntheticReasoningSummaryTurnStartBundle(),
    syntheticRetiredOrderedReasoningSummaryTurnStartBundle(),
  ]) {
    const { result, warnings } = captureWarnings(() =>
      applyLinuxRemoteMobileReasoningSummaryPatch(source),
    );
    assert.equal(result, source);
    assert.ok(warnings.some((warning) => warning.includes("turn-start resolver")));
  }
});

test("reasoning-summary resolver without model configuration is rejected byte-identically", () => {
  const source = syntheticCurrentReasoningSummaryTurnStartBundle().replace(
    "e8=null==e5?null:e5.model_reasoning_summary??s.reasoningSummaryOverride??e",
    "e8=s.reasoningSummaryOverride??e",
  );
  assert.notEqual(source, syntheticCurrentReasoningSummaryTurnStartBundle());
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteMobileReasoningSummaryPatch(source),
  );
  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("turn-start resolver")));
});

test("reasoning-summary owner without the turn-start caller or header is rejected byte-identically", () => {
  const owner = syntheticCurrentReasoningSummaryTurnStartBundle();
  for (const source of [
    owner.replace("turnStarts:d,", ""),
    owner.replace("operation:n,capabilities:r,", "operation:n,origin2:r,"),
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteMobileReasoningSummaryPatch(source));
    assert.equal(result, source);
    assert.ok(warnings.some((warning) => warning.includes("incomplete reasoning-summary")));
  }
});

test("duplicate reasoning-summary owner pairs are rejected byte-identically", () => {
  const owner = syntheticCurrentReasoningSummaryTurnStartBundle();
  const source = owner + owner.replaceAll("rsT", "rsA").replaceAll("rsK", "rsB");
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteMobileReasoningSummaryPatch(source),
  );
  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("ambiguous reasoning-summary")));
});

test("mixed pristine and patched reasoning-summary owner pairs are rejected byte-identically", () => {
  const owner = syntheticCurrentReasoningSummaryTurnStartBundle();
  const patchedOwner = applyLinuxRemoteMobileReasoningSummaryPatch(owner);
  const pristineOwner = owner.replaceAll("rsT", "rsA").replaceAll("rsK", "rsB");
  const source = patchedOwner + pristineOwner;
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteMobileReasoningSummaryPatch(source),
  );
  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("ambiguous reasoning-summary")));
});

test("partial reasoning-summary owner pairs are rejected byte-identically", () => {
  const patched = applyLinuxRemoteMobileReasoningSummaryPatch(
    syntheticCurrentReasoningSummaryTurnStartBundle(),
  );
  const partialSources = [
    patched.replace(
      'codexLinuxRemoteMobileHost:"local"===e.getHostId()&&"durable"===e.getConversation(c)?.mode,',
      "",
    ),
    patched.replace("codexLinuxRemoteMobileHost:codexLinuxRemoteMobileHost,", ""),
    patched.replace(
      '/*codexLinuxRemoteMobileReasoningSummaryNone*/navigator.userAgent.includes("Linux")&&codexLinuxRemoteMobileHost&&void 0===h.summary&&(e8="none");',
      "",
    ),
  ];
  for (const source of partialSources) {
    assert.notEqual(source, patched);
    const { result, warnings } = captureWarnings(() =>
      applyLinuxRemoteMobileReasoningSummaryPatch(source),
    );
    assert.equal(result, source);
    assert.ok(warnings.some((warning) => warning.includes("incomplete reasoning-summary")));
  }
});

test("a reasoning-summary resolver with ambiguous callers is rejected byte-identically", () => {
  const owner = syntheticCurrentReasoningSummaryTurnStartBundle();
  const callerStart = owner.indexOf("function rsK");
  const duplicateCaller = owner.slice(callerStart).replace("rsK", "rsR");
  const source = owner + duplicateCaller;
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteMobileReasoningSummaryPatch(source),
  );
  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("ambiguous or incomplete")));
});

function loadReasoningSummaryTurnStart(patched, userAgent = "X11; Linux x86_64") {
  const context = { module: { exports: {} }, navigator: { userAgent } };
  vm.runInNewContext(`${patched};module.exports=rsK;`, context);
  return { context, makeStarter: context.module.exports };
}

function reasoningSummaryManager(hostId, conversation, rollout = true) {
  return {
    getConversation: () => conversation,
    getDefaultFeatureOverride: () => rollout,
    getHostId: () => hostId,
    logger: { info() {} },
    observeRequest: () => ({}),
  };
}

test("current reasoning-summary owner keeps durable mobile summaries off and preserves explicit summaries", async () => {
  const source = syntheticCurrentReasoningSummaryTurnStartBundle();
  const patched = applyLinuxRemoteMobileReasoningSummaryPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /codexLinuxRemoteMobileReasoningSummaryNone/);
  assert.match(patched, /codexLinuxRemoteMobileHost:"local"===e\.getHostId\(\)&&"durable"===e\.getConversation\(c\)\?\.mode,turnStarts:/);
  assert.equal(applyLinuxRemoteMobileReasoningSummaryPatch(patched), patched);

  const { makeStarter } = loadReasoningSummaryTurnStart(patched);
  const startTurn = (hostId, request, mode) => {
    const manager = reasoningSummaryManager(hostId, {
      configRequirements: { model_reasoning_summary: "model" },
      initialParams: { summary: "auto" },
      latestThreadSettings: { summary: "auto" },
      mode,
    });
    return makeStarter(manager)("thread-1", { request });
  };
  assert.equal((await startTurn("local", {}, "durable")).summary, "none");
  assert.equal((await startTurn("local", {}, "default")).summary, "model");
  assert.equal((await startTurn("remote-ssh:dev", {}, "durable")).summary, "model");
  assert.equal((await startTurn("local", { summary: "concise" }, "durable")).summary, "concise");
});

test("Aeon summaries keep their upstream override outside local Linux durable turns", async () => {
  const source = syntheticCurrentReasoningSummaryTurnStartBundle();
  const patched = applyLinuxRemoteMobileReasoningSummaryPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyLinuxRemoteMobileReasoningSummaryPatch(patched), patched);
  const { context, makeStarter } = loadReasoningSummaryTurnStart(patched);
  for (const userAgent of ["Linux", "Macintosh"]) {
    context.navigator.userAgent = userAgent;
    for (const host of ["local", "remote-ssh:dev", "durable"]) {
      for (const mode of ["durable", "default"]) {
        for (const aeon of [true, false]) {
          for (const explicit of [undefined, "concise", "none"]) {
            for (const rollout of [true, false]) {
              const manager = reasoningSummaryManager(
                host,
                { mode, configRequirements: {}, initialParams: { summary: "auto" } },
                rollout,
              );
              const result = await makeStarter(manager)("thread-1", {
                request: { summary: explicit },
                context: { threadStartKind: aeon ? "aeon" : "regular" },
              });
              const localDurable = userAgent === "Linux" && host === "local" && mode === "durable";
              const inherited = aeon || rollout ? "detailed" : "auto";
              const expected = explicit ?? (localDurable ? "none" : inherited);
              assert.equal(
                result.summary,
                expected,
                JSON.stringify({ userAgent, host, mode, aeon, explicit, rollout }),
              );
            }
          }
        }
      }
    }
  }
});

test("Linux remote mobile reasoning-summary patch reports upstream drift", () => {
  const source = "async function yY(){return 1}";
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteMobileReasoningSummaryPatch(source),
  );
  assert.equal(result, source);
  assert.deepEqual(warnings, [
    "WARN: Could not find reasoning-summary turn-start log marker - skipping Linux remote mobile summary patch",
  ]);
});

test("signed durable host owns unknown-conversation hydration and ordered replay", {
  skip: !process.env.CODEX_REMOTE_MOBILE_SIGNED_APP_SHARED,
}, () => {
  const source = fs.readFileSync(process.env.CODEX_REMOTE_MOBILE_SIGNED_APP_SHARED, "utf8");
  const anchors = [
    "threadStartedNotificationDeferral.bufferNotification(c,a)",
    "this.manager.getHostId()!==`durable`",
    "n.method!==`turn/started`&&n.method!==`turn/completed`",
    "this.beginDiscovery(i,t),this.buffer.buffer(e,t)",
    "this.buffer.begin(e),this.hydrate(e,n,!1)",
    "this.context.threadStore.hydrateActiveThread(e,r).then",
    "this.buffer.release(e,mx(t,this.context.turnMergePolicy)",
    "this.manager.onNotification(e.method,e.params,t,r,n)",
  ];
  for (const anchor of anchors) {
    assert.equal(source.split(anchor).length - 1, 1, anchor);
  }
  const hydration = remoteMobilePatchDescriptors.filter(({ id }) =>
    id === "linux-remote-mobile-conversation-hydration");
  assert.equal(hydration.length, 1);
  assert.equal(hydration[0].assetMatch(source), true);
  const patched = hydration[0].apply(source);
  assert.notEqual(patched, source);
  assert.equal(hydration[0].apply(patched), patched);
  for (const anchor of anchors.slice(3)) assert.equal(patched.split(anchor).length - 1, 1, anchor);
});

test("signed turn-start request keeps the mobile summary override fail closed", {
  skip: !process.env.CODEX_REMOTE_MOBILE_SIGNED_APP_SHARED,
}, () => {
  const source = fs.readFileSync(process.env.CODEX_REMOTE_MOBILE_SIGNED_APP_SHARED, "utf8");
  const patched = applyLinuxRemoteMobileReasoningSummaryPatch(source);
  assert.notEqual(patched, source);
  assert.equal(patched.split("codexLinuxRemoteMobileReasoningSummaryNone").length - 1, 1);
  assert.equal(applyLinuxRemoteMobileReasoningSummaryPatch(patched), patched);
  const drifted = source.replace("model_reasoning_summary??", "model_reasoning_summary_value??");
  assert.notEqual(drifted, source);
  assert.equal(applyLinuxRemoteMobileReasoningSummaryPatch(drifted), drifted);
});

test("Linux remote-control client revoke resets current setup state after the last client is removed", () => {
  const source = syntheticCurrentRevokeSetupResetBundle();
  const { result: patched, warnings } = captureWarnings(() =>
    applyLinuxRemoteControlClientRevokeSetupResetPatch(source),
  );

  assert.notEqual(patched, source);
  assert.deepEqual(warnings, []);
  assert.match(patched, /GrdY\(e,t,n\)\{function codexLinuxRemoteControlResetMobileSetupAfterRevoke\(e,t,n\)\{/);
  assert.match(patched, /T\.appServices\?\.applicationState\?\.write\("codex-mobile-has-connected-device",!1\)/);
  assert.match(patched, /ej\.setData\(t=>codexLinuxRemoteControlResetMobileSetupAfterRevoke\(t,e,ec\)\)/);
  assert.equal(applyLinuxRemoteControlClientRevokeSetupResetPatch(patched), patched);

  const { handler, query, writes } = loadRevokeSettings(patched, [{ clientId: "desktop_1" }, { clientId: "phone_1" }]);
  handler("phone_1");

  assert.deepEqual(query.data, [{ clientId: "desktop_1" }]);
  assert.deepEqual(writes, [["codex-mobile-has-connected-device", false]]);
  assert.equal(query.invalidated, true);
});

test("Linux remote-control client revoke handles snake-case cached client identities", () => {
  const patched = applyLinuxRemoteControlClientRevokeSetupResetPatch(syntheticCurrentRevokeSetupResetBundle());
  const { handler, query, writes } = loadRevokeSettings(patched, [{ client_id: "desktop_1" }, { client_id: "phone_1" }]);
  handler("phone_1");

  assert.deepEqual(query.data, [{ client_id: "desktop_1" }]);
  assert.deepEqual(writes, [["codex-mobile-has-connected-device", false]]);
});

test("Linux remote-control client revoke keeps current setup state while another client remains", () => {
  const patched = applyLinuxRemoteControlClientRevokeSetupResetPatch(syntheticCurrentRevokeSetupResetBundle());
  const { handler, query, writes } = loadRevokeSettings(patched, [{ clientId: "desktop_1" }, { clientId: "phone_1" }, { clientId: "tablet_1" }]);
  handler("phone_1");

  assert.deepEqual(query.data, [{ clientId: "desktop_1" }, { clientId: "tablet_1" }]);
  assert.deepEqual(writes, []);
});

test("Linux remote-control client revoke resets current setup when the cache omits the local client", () => {
  const patched = applyLinuxRemoteControlClientRevokeSetupResetPatch(syntheticCurrentRevokeSetupResetBundle());
  const { handler, query, writes } = loadRevokeSettings(patched, [{ clientId: "phone_1" }]);
  handler("phone_1");

  assert.deepEqual(query.data, []);
  assert.deepEqual(writes, [["codex-mobile-has-connected-device", false]]);
});

test("Linux remote-control client revoke preserves current setup when the cache is unknown", () => {
  const patched = applyLinuxRemoteControlClientRevokeSetupResetPatch(syntheticCurrentRevokeSetupResetBundle());
  const { handler, query, writes } = loadRevokeSettings(patched, undefined);
  handler("phone_1");

  assert.equal(query.data, undefined);
  assert.deepEqual(writes, []);
  assert.equal(query.invalidated, true);
});

test("Linux remote-control client revoke warns when a recognized bundle shape drifts", () => {
  const current = syntheticCurrentRevokeSetupResetBundle();
  const drifted = {
    reordered: current.replace(
      "onRevoked:e=>{ej.setData(t=>t?.filter(t=>t.clientId!==e)),ej.invalidate()}",
      "onRevoked:e=>{ej.invalidate(),ej.setData(t=>t?.filter(t=>t.clientId!==e))}",
    ),
    // The local client id must belong to the component that owns the handler.
    foreignLocalClient: current.replace("x={localRemoteControlClientId:ec},", "").replace(
      "async function np(e){",
      "function other(){let ec=1;return{localRemoteControlClientId:ec}}async function np(e){",
    ),
    // Injected module-scope code may only use the module's own import binding.
    unboundAppServices: current.replace('var T=n("GaA7"),', "var "),
    duplicateHandler: current.replace("return{handler:", "x2={onRevoked:e=>{ej.setData(t=>t?.filter(t=>t.clientId!==e)),ej.invalidate()},onRevokeResult:null};return{handler:"),
  };
  for (const [name, source] of Object.entries(drifted)) {
    assert.notEqual(source, current, name);
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlClientRevokeSetupResetPatch(source));
    assert.equal(result, source, name);
    assert.ok(warnings.some((warning) => warning.includes("revoke success handler")), name);
  }
});

test("Linux remote-control load gate enables remote-control environment loading", () => {
  const source = syntheticRemoteConnectionVisibilityBundle();
  const patched = applyLinuxRemoteControlLoadGatePatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /function p\(\)\{return codexLinuxRemoteControlLoadGateEnabled\(\)\|\|\(0,o\.Zj\)\("1042620455"\)\}function codexLinuxRemoteControlLoadGateEnabled\(\)\{/);
  assert.equal(applyLinuxRemoteControlLoadGatePatch(patched), patched);
  const gates = [];
  for (const userAgent of ["X11; Linux x86_64", "Macintosh"]) {
    const { mC } = loadRspackModule(patched, "PIwo", { statsig: { Zj: (gate) => { gates.push(gate); return false; } } }, { navigator: { userAgent } });
    assert.equal(mC(), userAgent.includes("Linux"));
  }
  assert.deepEqual(gates, ["1042620455"]);
});

test("Linux remote-control load gate supports the current inline Rspack export", () => {
  const source = rspackChunk(24191, 'PIwo(e,t,n){var o=n("statsig");let d={key:"features.remote_connections"};n.d(t,{},{mC:function(){return(0,o.Zj)("1042620455")}})}');
  const patched = applyLinuxRemoteControlLoadGatePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyLinuxRemoteControlLoadGatePatch(patched), patched);
  const gates = [];
  for (const userAgent of ["X11; Linux x86_64", "Macintosh"]) {
    const { mC } = loadRspackModule(patched, "PIwo", { statsig: { Zj: gate => { gates.push(gate); return false; } } }, { navigator: { userAgent } });
    assert.equal(mC(), userAgent.includes("Linux"));
  }
  assert.deepEqual(gates, ["1042620455"]);
});

test("Linux remote-control load gate rejects non-current and ambiguous shapes", () => {
  const current = syntheticRemoteConnectionVisibilityBundle();
  for (const source of [
    "function f(){return c(`1042620455`)}",
    current.replace('function p(){return(0,o.Zj)("1042620455")}', 'function p(){return(0,o.Zj)("1042620455")}function q(){return(0,o.Zj)("1042620455")}'),
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlLoadGatePatch(source));
    assert.equal(result, source);
    assert.match(warnings.join("\n"), /unique remote-control loader rollout gate/);
  }
});

test("Linux remote-control feature sync enables remote_control for the local app server only", async () => {
  const source = syntheticAppMainFeatureSyncBundle();
  const patched = applyLinuxRemoteControlFeatureSyncPatch(source);

  assert.notEqual(patched, source);
  assert.ok(patched.startsWith('"use strict";function codexLinuxRemoteControlFeatureSyncEnabled(e,t){'));
  assert.match(patched, /\{enablement:codexLinuxRemoteControlFeatureSyncEnabled\(i,e\.connection\.hostId\)\},s\)/);
  assert.equal(applyLinuxRemoteControlFeatureSyncPatch(patched), patched);
  new vm.Script(patched);

  for (const platform of ["linux", "darwin"]) {
    const exports = {};
    vm.runInNewContext(patched, { exports, process: { platform } });
    const factoryExports = {};
    exports.modules[57240]({}, factoryExports, () => ({}));
    const sync = new factoryExports.Sync({
      readExecutionAssignments: async () => ({ defaultEnableFeatures: {}, values: { experimentalFeatureGates: { curatedRemoteMarketplace: true } } }),
    });
    const sent = [];
    for (const hostId of ["local", "remote-ssh-discovered:devpod", "durable"]) {
      await sync.sendEnablement({
        connection: { hostId, sendAppServerRequest: async (method, params) => { sent.push({ hostId, method, params }); return { enablement: {} }; } },
      }, 1);
    }
    assert.deepEqual(sent.map(({ hostId, params }) => [hostId, params.enablement.remote_control, params.enablement.remote_plugin]), [
      ["local", platform === "linux" ? true : undefined, true],
      ["remote-ssh-discovered:devpod", undefined, true],
      ["durable", undefined, true],
    ]);
  }
});

test("Linux remote-control feature sync warns on unrelated, ambiguous, or partial chunks", () => {
  const source = syntheticAppMainFeatureSyncBundle();
  const patched = applyLinuxRemoteControlFeatureSyncPatch(source);
  const call = 'e.connection.sendAppServerRequest("experimentalFeature/enablement/set",{enablement:i},s)';
  for (const drifted of [
    'exports.ids=[87],exports.modules={1(e){"use strict"}};',
    source.replace(call, `${call},${call}`),
    patched.replace('"use strict";function codexLinuxRemoteControlFeatureSyncEnabled(e,t){return"linux"===process.platform&&"local"===t?{...e,remote_control:!0}:e}', '"use strict";'),
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlFeatureSyncPatch(drifted));
    assert.equal(result, drifted);
    assert.match(warnings.join("\n"), /experimental feature enablement sync/);
  }
});

test("Linux remote-control visibility patch rejects an owner without the current access gate", () => {
  const source = syntheticCurrentVisibilityBundle();
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteControlVisibilityPatch(source)
  );

  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("unique remote-control visibility gate")));
});

test("Linux remote-control visibility patch handles current use-plugin gate shape", () => {
  const source = syntheticCurrentUsePluginVisibilityBundle();
  const patched = applyLinuxRemoteControlVisibilityPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /navigator\.userAgent\.includes\(`Linux`\)/);
  assert.match(patched, /return\(codexLinuxRemoteControlOnLinux\|\|t\)&&\(codexLinuxRemoteControlOnLinux\|\|\(e\?\.available\?\?!0\)\)&&e\?\.accessRequired!==!0/);
  // A fresh local name cannot collide with minified parameters such as `n`.
  const renamed = applyLinuxRemoteControlVisibilityPatch(source.replace("slingshotEnabled:t}){return t&&", "slingshotEnabled:n}){return n&&"));
  assert.doesNotThrow(() => new Function(renamed.replace(/export\{[^}]*\};?$/, "")));
  assert.equal(applyLinuxRemoteControlVisibilityPatch(patched), patched);
});

test("Linux remote-control visibility recognizes only its complete marked owner after the UI patch", () => {
  const mobile = applyLinuxRemoteControlVisibilityPatch(syntheticCurrentUsePluginVisibilityBundle());
  const combined = mobile.replace(
    "/*codexLinuxRemoteControlVisibilityEnabled*/",
    "/*codexLinuxRemoteControlVisibilityEnabled*//*codexLinuxRemoteControlUiVisibilityEnabled*/",
  );
  assert.deepEqual(
    captureWarnings(() => applyLinuxRemoteControlVisibilityPatch(combined)),
    { result: combined, warnings: [] },
  );

  for (const partial of [
    combined.replace("e?.accessRequired!==!0", "e?.accessRequired===!1"),
    combined.replace("/*codexLinuxRemoteControlVisibilityEnabled*/", ""),
    combined + combined,
  ]) {
    const { result } = captureWarnings(() => applyLinuxRemoteControlVisibilityPatch(partial));
    assert.equal(result, partial);
  }
});

test("Linux mobile setup copy does not refer to Mac-only Computer Use", () => {
  const source = syntheticMobileSetupDialogComputerUseBundle();
  const patched = applyLinuxRemoteControlCopyPatch(source);

  assert.notEqual(patched, source);
  assert.doesNotMatch(patched, /apps on your Mac/);
  assert.match(patched, /apps on this Linux desktop/);
  assert.match(patched, /codexLinuxRemoteControlCopy/);
  assert.equal(applyLinuxRemoteControlCopyPatch(patched), patched);
});

test("Linux remote-control settings copy does not refer to this Mac", () => {
  const source = syntheticRemoteConnectionsSettingsCopyBundle();
  const patched = applyLinuxRemoteControlCopyPatch(source);

  assert.notEqual(patched, source);
  assert.doesNotMatch(patched, /defaultMessage:"[^"]*Mac/);
  assert.match(patched, /Control this Linux desktop/);
  assert.match(patched, /Devices that can control this Linux desktop/);
  assert.match(patched, /Devices you can control from this Linux desktop/);
  assert.match(patched, /SSH connections from this Linux desktop/);
  assert.match(patched, /Keep this Linux desktop awake/);
  assert.match(patched, /connected to ChatGPT on this Linux desktop/);
  assert.doesNotMatch(patched, /connected to ChatGPT on a Mac/);
  assert.equal(applyLinuxRemoteControlCopyPatch(patched), patched);
});

test("Linux mobile setup dialog copy does not refer to Mac-only setup", () => {
  const source = syntheticMobileSetupDialogCopyBundle();
  const patched = applyLinuxRemoteControlCopyPatch(source);

  assert.notEqual(patched, source);
  assert.doesNotMatch(patched, /defaultMessage:"[^"]*Mac/);
  assert.match(patched, /Use your Linux apps while locked/);
  assert.match(patched, /Control Linux apps from your phone/);
  assert.match(patched, /apps on this Linux desktop/);
  assert.match(patched, /Connect your phone to this Linux desktop/);
  assert.equal(applyLinuxRemoteControlCopyPatch(patched), patched);
});

test("Linux remote-control settings UX preserves the retired upstream SSH installer", () => {
  const retiredInstallAction =
    "function ro({action:e,disabled:t,hostId:n,onAuthenticate:r,onReconnect:i,onRestart:a}){if(e==null)return null;switch(e.kind){case`install-codex`:return null;case`login`:return{label:e.label,onClick:()=>r(n)};case`restart`:return{label:e.label,onClick:a};case`reconnect`:return{label:e.label,onClick:i};case`settings`:return null}}";
  const source = syntheticOutboundSettingsGateBundle() + syntheticRemoteConnectionsSettingsCopyBundle() + retiredInstallAction;
  const patched = patchOutboundSettingsPage(source).result;

  assert.notEqual(patched, source);
  assert.match(patched, /case`install-codex`:return null/);
  assert.doesNotMatch(patched, /codexLinuxRemoteControlSshInstall/);
  assert.match(patched, /Control this Linux desktop/);
  assert.match(patched, /Devices that can control this Linux desktop/);
  assert.match(patched, /Keep this Linux desktop awake/);
  assert.match(patched, /SSH connections from this Linux desktop/);
  assert.doesNotMatch(patched, /Control this Mac/);
  assert.doesNotMatch(patched, /this Mac/);
  assert.equal(patchOutboundSettingsPage(patched).result, patched);
});

test("Linux remote-control settings UX patch opens the derived outbound panels on Linux", () => {
  const source = syntheticOutboundSettingsGateBundle();
  const { result, warnings } = patchOutboundSettingsPage(source);

  assert.deepEqual(warnings, []);
  assert.match(result, /codexLinuxRemoteControlOutboundTabGate/);
  assert.equal(patchOutboundSettingsPage(result).result, result);
  const render = (code, scope) => renderOutboundSettings(code, { hidden: true, ...scope });
  const linux = { userAgent: "Linux" }, mac = { userAgent: "Macintosh" };
  assert.deepEqual(render(source, linux), { tabs: ["control-this-mac"], panels: [null, null] });
  assert.deepEqual(render(result, mac), { tabs: ["control-this-mac"], panels: [null, null] });
  // The opened tab always comes with exactly one of its two panels.
  const tabs = ["control-this-mac", "access-other-devices"];
  assert.deepEqual(render(result, linux), { tabs, panels: ["devices", null] });
  assert.deepEqual(render(result, { ...linux, authorized: false }), { tabs, panels: [null, "authorize"] });
  // The combined layout stays upstream's decision.
  assert.deepEqual(render(result, { ...linux, remotes: true }), { tabs: [...tabs, "remotes"], panels: [null, null] });
});

test("Linux remote-control settings UX patch leaves drifted outbound settings byte-identical", () => {
  const copy = syntheticRemoteConnectionsSettingsCopyBundle();
  const source = syntheticOutboundSettingsGateBundle() + copy;
  const patched = patchOutboundSettingsPage(source).result;
  assert.notEqual(patched, source);
  for (const [name, from, to] of [
    ["condition before the device panel", "(tg=!sH&&", "(tg=concealed&&!sH&&"],
    ["condition before the authorization panel", "(th=sH||", "(th=concealed||sH||"],
    ["condition inside the device panel", '&&nh&&"access-other-devices"', '&&nh&&!concealed&&"access-other-devices"'],
    ["condition inside the authorization panel", '"access-other-devices"!==tR||ed?', '"access-other-devices"!==tR||concealed||ed?'],
    ["condition on the device panel content", "&&ed?(0,", "&&ed?concealed?null:(0,"],
    ["condition on a rendered panel", "children:[tg,th]", "children:[concealed?null:tg,th]"],
    ["panel left out", "children:[tg,th]", "children:[th]"],
    ["changed gate alias", "let nh=U;", "let nh=U&&!concealed;"],
    ["reassigned gate alias", "let nh=U;", "let nh=U;nh=concealed;"],
    ["gate from another list", 'U=tE.includes("access-other-devices"),', 'U=other.includes("access-other-devices"),'],
    ["changed combined layout", "&&nh&&!0,", "&&concealed&&!0,"],
    ["layout alias replaced", "let sH=e6;", "let sH=concealed;"],
    ["tabs from another property", "{tabs:tE,", "{shown:tE,"],
    ["tabs from another module", 'ee=n("Tabs")', 'ee=n("Other")'],
    ["tabs read for another route", '_(ee.m,"page")', '_(ee.m,"nav")'],
    ["second tab producer", 'n.d(t,{},{m:g})', 'x.push("access-other-devices");n.d(t,{},{m:g})'],
    ["changed tab gate", "(i||0)&&", "(i||concealed)&&"],
  ]) {
    for (const [state, code] of [["upstream", source], ["patched", patched]]) {
      const drifted = code.replace(from, () => to);
      assert.notEqual(drifted, code, `${name}: ${state}`);
      const { result, warnings, strategies } = patchOutboundSettingsPage(drifted);
      assert.equal(result === drifted, true, `${name}: ${state}`);
      assert.equal(warnings.length, 1, `${name}: ${state}`);
      assert.match(warnings[0], /outbound settings gate/);
      assert.deepEqual(strategies, ["none"]);
    }
  }
  // The retired tab lists had no panel contract to prove.
  const retired = 'let tabs={id:"settings.remoteConnections.tabs.accessOtherDevices"};' +
    'function Uo(){let s={available:1};let o=[];if(o.push(x("ssh",t)),s&&!e(c.P,m.K0)&&o.push(x("access-other-devices",t)))return o;return o}';
  const { result, warnings } = patchOutboundSettingsPage(retired);
  assert.equal(result, retired);
  assert.equal(warnings.length, 1);
});

test("Linux remote-control settings UX patch opens the tab whichever chunk loads first", () => {
  const page = syntheticOutboundSettingsGateBundle(), layout = syntheticOutboundLayoutBundle();
  const { patched, matched, changed, warnings, strategies } = patchOutboundSettingsChunks({ page, layout });
  assert.deepEqual({ matched, changed, warnings, strategies }, { matched: 2, changed: 2, warnings: [], strategies: ["upstream"] });

  const scope = { userAgent: "Linux", hidden: true }, use = { use: "Tabs" };
  const orders = (first, second) => [
    ["page runs first", [first, use, second]],
    ["layout runs first", [second, use, first]],
    ["page installs last", [second, first, use]],
    ["layout installs last", [first, second, use]],
  ];
  const opened = { tabs: ["control-this-mac", "access-other-devices"], panels: ["devices", null] };
  const closed = { tabs: ["control-this-mac"], panels: [null, null] };
  for (const [name, steps] of orders(patched.page, patched.layout)) {
    assert.deepEqual(renderOutboundSettings(steps, scope), opened, name);
    assert.deepEqual(renderOutboundSettings(steps, { ...scope, userAgent: "Macintosh" }), closed, name);
    assert.deepEqual(renderOutboundSettings(steps, { ...scope, hidden: false }), opened, name);
  }
  // Patching the page's copy alone leaves the tab to load order.
  assert.deepEqual(
    orders(patched.page, layout).map(([, steps]) => renderOutboundSettings(steps, scope).tabs.length),
    [2, 1, 2, 1],
  );

  const again = patchOutboundSettingsChunks(patched);
  assert.deepEqual(again, { matched: 2, changed: 0, patched, warnings: [], strategies: ["already-applied"] });
});

test("Linux remote-control settings UX patch covers a second copy of the settings page", () => {
  const page = syntheticOutboundSettingsGateBundle(), layout = syntheticOutboundLayoutBundle();
  const { patched, matched, changed, warnings } = patchOutboundSettingsChunks({ page, layout, secondPage: page });
  assert.deepEqual({ matched, changed, warnings }, { matched: 3, changed: 3, warnings: [] });
  assert.equal(patched.secondPage, patched.page);

  const secondPage = page.replace("children:[tg,th]", "children:[th]");
  assert.notEqual(secondPage, page);
  const drifted = patchOutboundSettingsChunks({ page, layout, secondPage });
  assert.deepEqual(drifted.patched, { page, layout, secondPage });
  assert.deepEqual(drifted.strategies, ["none"]);
});

test("Linux remote-control settings UX patch writes no chunk when any copy drifts", () => {
  const page = syntheticOutboundSettingsGateBundle(), layout = syntheticOutboundLayoutBundle();
  const { patched } = patchOutboundSettingsChunks({ page, layout });
  const edit = (from, to) => (source) => {
    const next = source.replace(from, () => to);
    assert.notEqual(next, source, String(from));
    return next;
  };
  const both = [["upstream", { page, layout }], ["patched", patched]];
  const cases = [
    ["changed gate", edit("(A||0)&&", "(A||concealed)&&")],
    ["another hide gate", edit("w(C,f.K)", "w(C,f.remotes)")],
    ["another export name", edit("{m:N}", "{q:N}")],
    ["another import", edit('z("slingshot")', 'z("other")')],
    ["another route", edit('"page"===l', '"nav"===l')],
    ["another tab before the gate", edit('"control-this-mac"', '"other"')],
    ["changed code outside the gate", edit("w(f.remotes)&&", "")],
    ["swapped names", edit("R});z.d", "A});z.d")],
    ["gate outside the export", edit("{m:N}", "{m:b}")],
    ["tab left out", edit('R.push("access-other-devices")', "0")],
    ["same selector under another id", edit("Tabs(x,y,z)", "Other(x,y,z)")],
    ["copy in an unreadable chunk", edit("Layout(e,t,n){", "Layout:async(e,t,n)=>{")],
    ["copy as an arrow factory", edit("Tabs(x,y,z){", "Tabs:(x,y,z)=>{")],
    ["two copies in one chunk", (source) => source.replace("Layout(", () => `${/Tabs\(x[^]*?\{m:N\}\)\}/u.exec(source)[0]},Layout(`)],
  ].flatMap(([name, drift]) => both.map(([state, chunks]) => [`${name}: ${state}`, { ...chunks, layout: drift(chunks.layout) }]));
  cases.push(
    ["only the page is patched", { page: patched.page, layout }],
    ["only the layout is patched", { page, layout: patched.layout }],
    ["no settings page", { layout }],
    ["settings page without its selector", { page, layout, secondPage: rspackChunk(14628, syntheticOutboundSettingsModules()[1]) }],
    ["settings page in an unreadable chunk", {
      page, layout, secondPage: rspackChunk(14628, `Async:async(e,t,n)=>{},${syntheticOutboundSettingsModules()[1]}`),
    }],
  );
  for (const [name, chunks] of cases) {
    const result = patchOutboundSettingsChunks(chunks);
    assert.equal(Object.keys(chunks).every((key) => result.patched[key] === chunks[key]), true, name);
    assert.deepEqual([result.matched, result.changed, result.strategies], [0, 0, ["none"]], name);
    assert.equal(result.warnings.length, 1, name);
    assert.match(result.warnings[0], /outbound settings gate/);
  }
});

test("Linux remote-connections refresh patch shortens polling and refreshes on resume signals", () => {
  const source = syntheticCurrentSettingsRefreshBundle();
  const patched = applyLinuxRemoteConnectionsRefreshPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /r=window\.setInterval\(\(\)=>\{n\(\)\},5e3\);/);
  assert.doesNotMatch(patched, /15e3/);
  assert.match(patched, /codexLinuxRemoteConnectionsRefreshNow/);
  assert.match(patched, /codexLinuxRemoteConnectionsRefreshTimer=null/);
  assert.match(patched, /codexLinuxRemoteConnectionsRefreshLast=0/);
  assert.match(patched, /e-codexLinuxRemoteConnectionsRefreshLast<1e3/);
  assert.match(patched, /document\.addEventListener\(`visibilitychange`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.match(patched, /window\.addEventListener\(`focus`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.match(patched, /window\.addEventListener\(`online`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.match(patched, /window\.addEventListener\(`resume`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.match(patched, /window\.clearTimeout\(codexLinuxRemoteConnectionsRefreshTimer\)/);
  assert.match(patched, /document\.removeEventListener\(`visibilitychange`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.match(patched, /window\.removeEventListener\(`resume`,codexLinuxRemoteConnectionsRefreshNow\)/);
  assert.equal(applyLinuxRemoteConnectionsRefreshPatch(patched), patched);
});

test("Linux remote-connections refresh supports an inline async poll", () => {
  const source = 'eB=()=>{let e=null,t=!1,n=window.setInterval(()=>{(async()=>{t||(t=!0,e=new AbortController,await (async()=>{await oI(e.signal)})().finally(()=>{e=null,t=!1}))})()},15e3);return()=>{e?.abort(),window.clearInterval(n)}}';
  const patched = applyLinuxRemoteConnectionsRefreshPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /window\.setInterval\(\(\)=>\{codexLinuxRemoteConnectionsRefreshTick\(\)\},5e3\)/);
  assert.match(patched, /await oI\(e\.signal\)/);
  assert.equal(applyLinuxRemoteConnectionsRefreshPatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
});

test("Linux remote-connections refresh patch warns when upstream refresh needles drift", () => {
  for (const source of [
    'const marker={id:"settings.remoteConnections.refresh"};window.setInterval(()=>marker,15e3);',
    syntheticCurrentSettingsRefreshBundle().replace("15e3", "Yn"),
    syntheticCurrentSettingsRefreshBundle().repeat(2),
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteConnectionsRefreshPatch(source));
    assert.equal(result, source);
    assert.ok(warnings.some((warning) => warning.includes("unique remote-connections auto-refresh effect")));
  }
});

function remoteStatusHarness({ userAgent = "X11; Linux x86_64", skip = false } = {}) {
  const source = syntheticAppServerManagerStatusBundle();
  const patched = applyLinuxRemoteControlStatusReadGuardPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyLinuxRemoteControlStatusReadGuardPatch(patched), patched);
  const errors = [];
  const context = {
    module: { exports: {} },
    navigator: { userAgent },
    ou: () => skip,
    AbortController,
    Symbol,
  };
  vm.runInNewContext(`${patched};o.v.error=(...args)=>errors.push(args);module.exports=p;`,
    { ...context, errors });
  const SO = context.module.exports;
  const values = new Map();
  const store = {
    get: (_atom, hostId) => values.get(hostId) ?? null,
    set: (_atom, hostId, value) => values.set(hostId, value),
  };
  function connect(hostId, isCurrent) {
    let resolveRead, rejectRead, resolveSubscription, listener;
    const calls = [];
    const broken = [];
    let disposals = 0;
    const subscription = new Promise((resolve) => { resolveSubscription = resolve; });
    subscription[Symbol.dispose] = () => { disposals += 1; };
    subscription.onRpcBroken = (callback) => broken.push(callback);
    const cleanup = SO(store, hostId, {
      subscribe(options) {
        assert.equal(options.key.hostId, hostId);
        assert.equal(options.methods, "remoteControl/status/changed");
        listener = options.listener;
        return subscription;
      },
      sendRequest(method, params) {
        calls.push({ method, params });
        return new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
      },
    }, isCurrent);
    return {
      calls, cleanup, broken,
      notify: (params) => listener({ params }),
      resolveRead: (status) => resolveRead(status),
      rejectRead: (error) => rejectRead(error),
      resolveSubscription: () => resolveSubscription({
        [Symbol.dispose]() { disposals += 1; },
        onRpcBroken: (callback) => broken.push(callback),
      }),
      disposals: () => disposals,
    };
  }
  return { connect, values, errors };
}

test("Linux remote-control status guard skips remote reads and retains disposable notifications", async () => {
  const { connect, values } = remoteStatusHarness();
  for (const hostId of ["remote-ssh-discovered:dev", "remote-control:env_test"]) {
    const connection = connect(hostId);
    assert.deepEqual(connection.calls, []);
    assert.deepEqual(JSON.parse(JSON.stringify(values.get(hostId))), {
      status: "disabled", available: false, accessRequired: false,
    });
    connection.notify({ status: "connected" });
    assert.equal(values.get(hostId).status, "connected");
    connection.resolveSubscription();
    await new Promise((resolve) => setImmediate(resolve));
    connection.cleanup();
    connection.cleanup();
    assert.equal(connection.disposals(), 2);
    connection.notify({ status: "disabled" });
    assert.equal(values.get(hostId).status, "connected");
  }
});

test("local status reads preserve RPC parameters and cannot overwrite a newer notification", async () => {
  const { connect, values } = remoteStatusHarness();
  const connection = connect("local");
  assert.deepEqual(connection.calls, [{ method: "remoteControl/status/read", params: undefined }]);
  connection.notify({ status: "connected" });
  connection.resolveRead({ status: "disabled" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(values.get("local").status, "connected");
  connection.cleanup();
});

test("local status reads stop applying responses after disposal, stale ownership, or RPC break", async () => {
  const { connect, values, errors } = remoteStatusHarness();
  const disposed = connect("local");
  disposed.cleanup();
  disposed.resolveRead({ status: "connected" });
  disposed.resolveSubscription();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(values.has("local"), false);
  assert.equal(disposed.disposals(), 2);

  let current = true;
  const stale = connect("local", () => current);
  current = false;
  stale.notify({ status: "connected" });
  stale.resolveRead({ status: "connected" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(values.has("local"), false);
  stale.cleanup();

  const broken = connect("local");
  broken.broken[0]();
  broken.rejectRead(new Error("RPC broke"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(values.has("local"), false);
  assert.deepEqual(errors, []);
});

test("status guard preserves local responses and non-Linux remote reads", async () => {
  for (const [userAgent, hostId] of [["Linux", "local"], ["Macintosh", "remote-ssh:test"]]) {
    const { connect, values } = remoteStatusHarness({ userAgent });
    const connection = connect(hostId);
    assert.equal(connection.calls.length, 1);
    connection.resolveRead({ status: "connected" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(values.get(hostId).status, "connected");
    connection.cleanup();
  }
  const skipped = remoteStatusHarness({ skip: true }).connect("durable");
  assert.deepEqual(skipped.calls, []);
  assert.equal(typeof skipped.cleanup, "function");
});

test("status guard supports an anonymous upstream subscription export", () => {
  const source = syntheticAppServerManagerStatusBundle().replace("function p(e,t,n,r){", "var p=function(e,t,n,r){");
  const patched = applyLinuxRemoteControlStatusReadGuardPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /var p=function\(e,t,n,r\)\{function codexLinuxRemoteControlShouldReadStatus/);
  assert.equal(applyLinuxRemoteControlStatusReadGuardPatch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
});

test("status guard rejects incomplete, duplicate, mixed, and marker-only contracts", () => {
  const source = syntheticAppServerManagerStatusBundle();
  const patched = applyLinuxRemoteControlStatusReadGuardPatch(source);
  const drifted = [
    source.replace("new AbortController", "new Controller"),
    source.replace("p.onRpcBroken(f)", "p.onRpcBroken(other)"),
    source.replace("d()&&h(e,t,n)", "h(e,t,n)"),
    source.replace("let s;if(i.C(t))", "if(i.C(t))"),
    source + source,
    source + patched,
    patched + patched,
    source + "/*codexLinuxRemoteControlShouldReadStatus*/",
    patched.replace("available:!1", "available:!0"),
    patched.replace("remoteControl/status/read", "remoteControl/status/replaced"),
    "function codexLinuxRemoteControlShouldReadStatus(){}",
  ];
  for (const candidate of drifted) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlStatusReadGuardPatch(candidate));
    assert.equal(result, candidate);
    assert.match(warnings.join("\n"), /unique complete remote-control status subscription/);
  }
});

test("status guard warns instead of reporting an unrelated chunk as patched", () => {
  const source = "export function unrelatedStatus(){return null}";
  const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlStatusReadGuardPatch(source));
  assert.equal(result, source);
  assert.match(warnings.join("\n"), /unique complete remote-control status subscription/);
});

function loadTerminalStatusModules(patched) {
  const jotai = { i1: (_scope, read) => read };
  const terminal = loadRspackModule(patched, "EU9a", { jotai, state: { pC: "pC", ok: "ok" }, work: { Oz: "Oz" } });
  const isApproval = (requests) => Array.isArray(requests) && requests.some((request) => request.method.endsWith("/requestApproval"));
  const pending = loadRspackModule(patched, "sZJm", {
    jotai, threads: { hF: "hF" }, approvals: { PZ: isApproval, w_: (type) => type === "approval" },
  });
  return { terminal, pending };
}

test("Linux remote terminal status recovery treats stale waiting input as idle", () => {
  const source = syntheticRemoteTerminalStatusBundle();
  const patched = applyPatchTwice(applyLinuxRemoteTerminalStatusRecoveryPatch, source);

  assert.match(patched, /codexLinuxRemoteTerminalStatusActive=i\?\.type==="active"/);
  assert.match(patched, /latestTurnHasSystemError:i\?\.latestTurnError!=null,hasUserInputRequest:codexLinuxRemoteHasUserInputRequest\(i\?\.requests\)\}\)/);
  assert.match(patched, /latestTurnHasSystemError:null!=x,hasUserInputRequest:codexLinuxRemoteHasUserInputRequest\(a\?\.requests\)\}\)/);
  assert.match(patched, /:e\.includes\("waitingOnUserInput"\)&&codexLinuxRemoteHasUserInputRequest\(n\)\?d\(\):null\}/);
  // Every calling module declares its own helper: modules share no scope.
  for (const moduleId of ["EU9a", "e9KY", "sZJm"]) {
    assert.ok(patched.includes(`${moduleId}(e,t,n){function codexLinuxRemoteHasUserInputRequest(e){`), moduleId);
  }
  assert.doesNotMatch(patched, /i\?\.type==="active"\?"loading":"needs_resume"===r/);

  const { terminal, pending } = loadTerminalStatusModules(patched);
  const status = (overrides) => terminal.sX({
    isResponseInProgress: false, latestTurnHasSystemError: false,
    resumeState: null, threadRuntimeStatus: null, ...overrides,
  });
  const active = (activeFlags) => ({ type: "active", ...(activeFlags ? { activeFlags } : {}) });
  assert.deepEqual({
    stale: status({ threadRuntimeStatus: active([]) }),
    nullStatus: status({}),
    streaming: status({ isResponseInProgress: true, threadRuntimeStatus: active([]) }),
    waitingStale: status({ threadRuntimeStatus: active(["waitingOnUserInput"]), hasUserInputRequest: false }),
    waitingWithRequest: status({ threadRuntimeStatus: active(["waitingOnUserInput"]), hasUserInputRequest: true }),
    waitingWithoutWiredRequest: status({ threadRuntimeStatus: active(["waitingOnUserInput"]) }),
    unknownShape: status({ threadRuntimeStatus: active() }),
    systemError: status({ threadRuntimeStatus: { type: "systemError" } }),
    turnError: status({ latestTurnHasSystemError: true, threadRuntimeStatus: { type: "idle" } }),
    needsResume: status({ resumeState: "needs_resume", threadRuntimeStatus: { type: "idle" } }),
  }, {
    stale: "idle",
    nullStatus: "idle",
    streaming: "loading",
    waitingStale: "idle",
    waitingWithRequest: "loading",
    waitingWithoutWiredRequest: "loading",
    unknownShape: "loading",
    systemError: "error",
    turnError: "error",
    needsResume: "idle",
  });

  // The list-state caller wires the pending requests of the same thread.
  const listState = (requests) => ({
    requests,
    summary: { threadRuntimeStatus: active(["waitingOnUserInput"]) },
    isResponseInProgress: false,
    latestTurnError: null,
  });
  const atom = (state) => terminal.h({ conversationId: "thread", hostId: "local" }, {
    get: (key) => key === "ok" ? state : key === "Oz" ? false : null,
  });
  assert.equal(atom(listState([])), "idle");
  assert.equal(atom(listState([{ method: "item/tool/requestUserInput" }])), "loading");

  const resolve = (state) => {
    const result = pending.Z({ conversationId: "thread", hostId: "local" }, { get: () => state });
    return result == null ? null : result.kind === "input" ? "response" : result.kind;
  };
  const needsResume = (requests, activeFlags) => ({
    requests, resumeState: "needs_resume", threadRuntimeStatus: active(activeFlags), pendingRequest: null,
  });
  assert.deepEqual({
    pendingStale: resolve(needsResume([], ["waitingOnUserInput"])),
    pendingWithRequest: resolve(needsResume([{ method: "item/tool/requestUserInput" }], ["waitingOnUserInput"])),
    pendingApproval: resolve(needsResume([{ method: "item/commandExecution/requestApproval" }], ["waitingOnApproval"])),
    pendingLive: resolve({ requests: [], resumeState: "resumed", threadRuntimeStatus: active([]), pendingRequest: { kind: "userInput" } }),
  }, {
    pendingStale: null,
    pendingWithRequest: "response",
    pendingApproval: "approval",
    pendingLive: "response",
  });
});

test("Linux remote terminal status recovery rejects partial current-bundle drift", () => {
  const source = syntheticRemoteTerminalStatusBundle();
  const patched = applyLinuxRemoteTerminalStatusRecoveryPatch(source);
  const driftedSources = [
    source.replace("threadRuntimeStatus:i}){return", "threadRuntimeStatus:i,extra:o}){return"),
    source.replace(':e.includes("waitingOnUserInput")?d():null}', ':e.includes("waitingOnUserInput")||y?d():null}'),
    source.replace("latestTurnHasSystemError:null!=x})", "latestTurnHasSystemError:!1})"),
    source.replace("return m({", "return m({isResponseInProgress:i?.isResponseInProgress??null,resumeState:null,latestTurnHasSystemError:i?.latestTurnError!=null})||m({"),
    patched.replace(",hasUserInputRequest:codexLinuxRemoteHasUserInputRequest(a?.requests)", ""),
    source + "function codexLinuxRemoteTerminalStatusActive(){}",
  ];

  for (const driftedSource of driftedSources) {
    assert.notEqual(driftedSource, source);
    const { result, warnings } = captureWarnings(() =>
      applyLinuxRemoteTerminalStatusRecoveryPatch(driftedSource),
    );
    assert.equal(result, driftedSource);
    assert.ok(
      warnings.some((warning) =>
        warning.includes("skipping Linux remote terminal status recovery patch"),
      ),
    );
  }
});

test("Linux remote terminal status recovery warns on unrelated chunks", () => {
  const source = "const remoteMobileConversationChunk={threadRuntimeStatus:null};";
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteTerminalStatusRecoveryPatch(source),
  );

  assert.equal(result, source);
  assert.match(warnings.join("\n"), /skipping Linux remote terminal status recovery patch/);
});

test("Linux remote terminal status recovery escapes current minified function aliases", () => {
  const source = syntheticRemoteTerminalStatusBundle()
    .replace("return m({", "return $m({")
    .replace("function m({", "function $m({")
    .replace("sX:()=>m}", "sX:()=>$m}");
  const patched = applyLinuxRemoteTerminalStatusRecoveryPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /function \$m\(\{isResponseInProgress:t,[^}]*hasUserInputRequest:codexLinuxRemoteHasUserInputRequestPending=!0\}\)/);
  assert.equal(loadTerminalStatusModules(patched).terminal.sX({ threadRuntimeStatus: { type: "active", activeFlags: [] } }), "idle");
});

test("Linux remote-control status wait supports the current rspack bundle", () => {
  const source = syntheticCurrentStatusWaitBundle();
  const patched = applyLinuxRemoteControlStatusWaitPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /\},typeof navigator!=`undefined`&&navigator\.userAgent\.includes\(`Linux`\)\?3e4:5e3\/\*codexLinuxRemoteControlStatusWaitMs\*\/\)/);
  assert.equal(applyLinuxRemoteControlStatusWaitPatch(patched), patched);
});

test("Linux remote-control status wait rejects duplicate, missing, and partial timeouts", () => {
  const source = syntheticCurrentStatusWaitBundle();
  for (const drifted of [
    source + source,
    source.replace("},5e3);a=e.watch", "},F5t);a=e.watch"),
    source.replace('methods:"remoteControl/status/changed"', 'methods:"remoteControl/status/other"'),
    source + "/*codexLinuxRemoteControlStatusWaitMs*/",
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlStatusWaitPatch(drifted));
    assert.equal(result, drifted);
    assert.match(warnings.join("\n"), /unique remote-control status wait timeout/);
  }
});

test("Linux remote-control settings UX patch does not require retired SSH installer anchors", () => {
  const source = syntheticOutboundSettingsGateBundle() + syntheticRemoteConnectionsSettingsCopyBundle();
  const { result, warnings } = patchOutboundSettingsPage(source);

  assert.notEqual(result, source);
  assert.match(result, /Control this Linux desktop/);
  assert.deepEqual(warnings, []);
});

test("remote mobile feature patch report records feature metadata", () => {
  withTempFeatureRoot(["remote-mobile-control"], (root) => {
    const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-report-"));
    try {
      // The bridge chunk mentions the bridge but no longer holds its owner.
      writeRspackRemoteMobileApp(tempApp, {
        assets: {
          bridge: 'function OF(){let e=B.remoteConnections;return e.setRemoteControlEnabled({enabled:true}).catch(e=>{D.warning("[remote-connections/gate-bridge] sync_failed",{safe:{},sensitive:{error:e}})})}',
        },
      });

      const report = createPatchReport();
      withFeatureRootEnv(root, () => patchExtractedApp(tempApp, { report }));

      assert.deepEqual(report.enabledFeatures, ["remote-mobile-control"]);
      const settingsPatch = report.patches.find(
        (patch) => patch.name === "feature:remote-mobile-control:linux-remote-control-settings-ux",
      );
      assert.equal(settingsPatch.sourceKind, "feature");
      assert.equal(settingsPatch.featureId, "remote-mobile-control");
      assert.equal(settingsPatch.status, "applied");
      assert.equal(settingsPatch.warnings, undefined);

      const enablementBridgePatch = report.patches.find(
        (patch) =>
          patch.name ===
          "feature:remote-mobile-control:linux-remote-control-enablement-bridge",
      );
      assert.equal(enablementBridgePatch.status, "skipped-optional");
      assert.ok(
        enablementBridgePatch.warnings.some((warning) =>
          warning.includes("app main bundle"),
        ),
      );
    } finally {
      fs.rmSync(tempApp, { recursive: true, force: true });
    }
  });
});

test("remote-control settings UX refuses two different settings owners", () => {
  withTempFeatureRoot(["remote-mobile-control"], (root) => {
    const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-two-settings-"));
    try {
      const { assetsDir } = writeRspackRemoteMobileApp(tempApp);
      fs.writeFileSync(
        path.join(assetsDir, "async/second-settings.js"),
        syntheticOutboundSettingsGateBundle().replace("Panels(", "OtherPanels(") + syntheticCurrentSettingsRefreshBundle(),
      );
      const report = createPatchReport();
      withFeatureRootEnv(root, () => patchExtractedApp(tempApp, { report }));

      const settingsPatch = report.patches.find(
        (patch) => patch.name === "feature:remote-mobile-control:linux-remote-control-settings-ux",
      );
      assert.equal(settingsPatch.status, "skipped-optional");
      assert.ok(
        (settingsPatch.warnings ?? []).some((warning) => warning.includes("outbound settings gate")),
      );
      const read = (name) => fs.readFileSync(path.join(assetsDir, name), "utf8");
      assert.doesNotMatch(read("async/second-settings.js"), /codexLinuxRemoteControlOutboundTabGate/);
      assert.doesNotMatch(read(RSPACK_REMOTE_MOBILE_ASSETS.settings), /codexLinuxRemoteControlOutboundTabGate/);
    } finally {
      fs.rmSync(tempApp, { recursive: true, force: true });
    }
  });
});

test("Linux remote mobile active-status patch treats active thread status as active without stream role", () => {
  const source = syntheticAppMainActiveStatusBundle();
  const patched = applyLinuxRemoteMobileActiveStatusPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /codexLinuxRemoteMobileActiveStatus/);
  assert.equal(applyLinuxRemoteMobileActiveStatusPatch(patched), patched);

  const context = { module: { exports: {} } };
  vm.runInNewContext(`${patched};module.exports=ei;`, context);
  const labels = { "Subscribed: active": "active", "Subscribed: follower": "follower", "Needs resume": "needs-resume", "Read-only snapshot": "read-only", "Subscribed: idle": "inactive" };
  const status = (args) => labels[context.module.exports(args)];

  assert.equal(
    status({
      latestTurnStatus: "completed",
      resumeState: "needs_resume",
      streamRole: null,
      threadRuntimeStatus: { type: "active" },
    }),
    "active",
  );
  assert.equal(
    status({
      latestTurnStatus: "completed",
      resumeState: "needs_resume",
      streamRole: null,
      threadRuntimeStatus: { type: "notLoaded" },
    }),
    "needs-resume",
  );
  assert.equal(
    status({
      latestTurnStatus: "completed",
      resumeState: "resumed",
      streamRole: { role: "follower" },
      threadRuntimeStatus: { type: "active" },
    }),
    "follower",
  );
});

function runEnablementBridge(patched, { userAgent = "X11; Linux x86_64", checkGate = () => false, isLoading = false, result } = {}) {
  const calls = [];
  const context = {
    navigator: { userAgent },
    c: { c: () => [] },
    ed: { cn: () => ({ checkGate, isLoading }) },
    u: { useEffect(callback) { callback(); } },
    y: { v: { warning() {} } },
    na: { appServices: { remoteConnections: { setRemoteControlEnabled(params) {
      calls.push({ method: "setRemoteControlEnabled", params });
      return Promise.resolve(result);
    } } } },
  };
  vm.runInNewContext(`${patched};p4();`, context);
  return calls;
}

test("Linux remote-control enablement bridge loads remote-control clients on Linux", async () => {
  const source = syntheticAppMainEnablementBridgeBundle();
  const patched = applyLinuxRemoteControlEnablementBridgePatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /let l=t\|\|\/\*codexLinuxRemoteControlEnablementBridge\*\/typeof navigator!=`undefined`&&navigator\.userAgent\.includes\(`Linux`\);return /);
  assert.equal(applyLinuxRemoteControlEnablementBridgePatch(patched), patched);

  const calls = runEnablementBridge(patched);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "setRemoteControlEnabled");
  assert.equal(calls[0].params.enabled, true);
  assert.equal(calls[0].params.oneToOnePairingInAppEnabled, false);
});

test("Linux remote-control enablement bridge accepts the current service contract only", () => {
  const current = syntheticAppMainEnablementBridgeBundle();
  const patched = applyLinuxRemoteControlEnablementBridgePatch(current);
  assert.notEqual(patched, current);
  assert.match(patched, /\.setRemoteControlEnabled\(/u);
  assert.equal(applyLinuxRemoteControlEnablementBridgePatch(patched), patched);

  for (const retired of [
    current.replace(".setRemoteControlEnabled(", ".setRemoteConnectionsEnabled("),
    current.replace('t=s("1042620455")||o', 't=s("1042620455")'),
    current.replace("[remote-connections/gate-bridge]", "[remote-connections/other]"),
  ]) {
    const { result, warnings } = captureWarnings(() =>
      applyLinuxRemoteControlEnablementBridgePatch(retired),
    );
    assert.equal(result, retired);
    assert.ok(warnings.some((warning) => warning.includes("enablement bridge owner")));
  }
});

test("Linux remote-control enablement bridge rejects anchors outside its owner", () => {
  const source = [
    'var DF="[remote-connections/gate-bridge]";',
    syntheticAppMainEnablementBridgeBundle().replace('"[remote-connections/gate-bridge] sync_failed"', "DF"),
  ].join("");
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteControlEnablementBridgePatch(source),
  );

  assert.equal(result, source);
  assert.ok(warnings.some((warning) => warning.includes("owners=0")));
});

test("Linux remote-control enablement bridge rejects duplicate semantic owners byte-identically", () => {
  const source = syntheticAppMainEnablementBridgeBundle().repeat(2);
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteControlEnablementBridgePatch(source),
  );

  assert.equal(matchesLinuxRemoteControlEnablementBridgeContract(source), false);
  assert.equal(result, source);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /uniquely resolve current remote-control enablement bridge owner/);
  assert.match(warnings[0], /owners=2/);
});

test("Linux remote-control enablement bridge reports current anchor drift instead of false success", () => {
  const source =
    "function OF(){return B.remoteConnections.setRemoteControlEnabled({enabled:true})}";
  const { result, warnings } = captureWarnings(() =>
    applyLinuxRemoteControlEnablementBridgePatch(source),
  );

  assert.equal(result, source);
  assert.ok(
    warnings.some((warning) =>
      warning.includes("current remote-control enablement bridge owner"),
    ),
  );
});

test("Linux remote-control enablement bridge preserves the current second gate off Linux", () => {
  const patched = applyLinuxRemoteControlEnablementBridgePatch(
    syntheticAppMainEnablementBridgeBundle(),
  );
  const checkedGates = [];
  const calls = runEnablementBridge(patched, {
    userAgent: "Macintosh",
    checkGate(gate) {
      checkedGates.push(gate);
      return gate === "2055603567";
    },
  });

  assert.deepEqual(checkedGates, ["2055603567", "1042620455"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.enabled, true);
  assert.equal(calls[0].params.oneToOnePairingInAppEnabled, true);
});

test("Linux remote-control enablement bridge waits for current gates to load", () => {
  const patched = applyLinuxRemoteControlEnablementBridgePatch(
    syntheticAppMainEnablementBridgeBundle(),
  );
  assert.equal(runEnablementBridge(patched, { isLoading: true }).length, 0);
});

test("Linux remote-control host toggle omits params for the current request module", async () => {
  const source = syntheticCurrentAppMainEnablementBridgeBundle();
  const patched = applyLinuxRemoteControlEnableForHostParamsPatch(source);

  assert.notEqual(patched, source);
  assert.match(patched, /"remoteControl\/disable",void 0\/\*codexLinuxRemoteControlEnableForHostParams\*\/\)/);
  assert.doesNotMatch(patched, /"remoteControl\/disable",null/);
  assert.equal(applyLinuxRemoteControlEnableForHostParamsPatch(patched), patched);
  // The bridge and the toggle are separate contracts.
  assert.equal(applyLinuxRemoteControlEnablementBridgePatch(patched).includes("codexLinuxRemoteControlEnableForHostParams"), true);

  const calls = [];
  const statuses = [];
  const context = {
    i: { AP: "status", Lt: (_store, _host, status) => statuses.push(status) },
    a: { V: () => ({
      sendRequest(method, params) {
        calls.push({ method, params });
        return Promise.resolve({ status: "enabled" });
      },
    }) },
    store: { get: () => null },
  };
  await vm.runInNewContext(`${patched};s(store,"local",true);`, context);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "remoteControl/enable");
  assert.equal(calls[0].params, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(statuses)), [{ status: "enabled" }]);
});

test("Linux remote-control host toggle params patch warns when its request drifts", () => {
  const current = syntheticCurrentAppMainEnablementBridgeBundle();
  for (const source of [
    'async function s(e,t,n){return(0,a.V)(e,t).sendRequest((n?"remoteControl/enable":"remoteControl/disable"),null)}',
    current + current,
    current + "/*codexLinuxRemoteControlEnableForHostParams*/",
  ]) {
    const { result, warnings } = captureWarnings(() => applyLinuxRemoteControlEnableForHostParamsPatch(source));
    assert.equal(result, source);
    assert.ok(warnings.some((warning) => warning.includes("unique remote-control enable-for-host request")));
  }
});

test("Linux remote-control enablement bridge preserves service-owned auto-connect choices", async () => {
  const source = syntheticAppMainEnablementBridgeBundle();
  const patched = applyLinuxRemoteControlEnablementBridgePatch(source);

  assert.doesNotMatch(patched, /setAutoConnect|set-remote-connection-auto-connect/);

  const calls = runEnablementBridge(patched, { result: { remoteControlConnections: [] } });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "setRemoteControlEnabled");
  assert.equal(calls[0].params.enabled, true);
  assert.equal(calls[0].params.oneToOnePairingInAppEnabled, false);
});

test("upstream auto-connect service preserves an explicit settings choice", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-auto-connect-contract-"));
  try {
    const buildDir = path.join(root, ".vite", "build");
    const assetsDir = path.join(root, "webview", "assets");
    fs.mkdirSync(buildDir, { recursive: true });
    fs.mkdirSync(path.join(assetsDir, "async"), { recursive: true });
    const serviceSource = syntheticAutoConnectServiceBundle();
    const callerSource = syntheticAutoConnectSettingsCallerBundle();
    fs.writeFileSync(path.join(buildDir, "early-bootstrap-45-628adb74a9c47df1.js"), serviceSource);
    // The settings page is a lazily loaded rspack chunk.
    fs.writeFileSync(path.join(assetsDir, "async", "14625.95f35fcee5.js"), callerSource);

    assert.deepEqual(validateLinuxRemoteControlAutoConnectContract(root), {
      matched: true,
      changed: false,
    });

    const currentCaller = 'async function np(e){let{hostId:h,autoConnect:a}=e,t=T.appServices.remoteConnections;if(null==t)throw Error("Remote connections are unavailable");return t.setAutoConnect({hostId:h,autoConnect:a})}';
    fs.writeFileSync(path.join(assetsDir, "async", "14625.95f35fcee5.js"), currentCaller);
    assert.deepEqual(validateLinuxRemoteControlAutoConnectContract(root), { matched: true, changed: false });

    // Current upstream has both a service owner and a settings caller. The
    // owner is not a second caller, and cannot substitute for a missing one.
    const currentService = 'class ConnectionsService{async setRemoteControlEnabled(e){if(!this.canSetRemoteControlEnabled()){let e=this.connections.catalog.read().remoteControl;if(null==e)throw Error("Remote control connections are unavailable");return{remoteControlConnections:e}}return this.connections.setRemoteControlConnectionsEnabled(e.enabled)}getState(e){return this.connections.appServerConnectionState(e)}setAutoConnect(e){return this.connections.setRemoteConnectionAutoConnect(e.hostId,e.autoConnect)}}';
    fs.writeFileSync(path.join(buildDir, "early-bootstrap-45-628adb74a9c47df1.js"), currentService);
    assert.deepEqual(validateLinuxRemoteControlAutoConnectContract(root), { matched: true, changed: false });
    fs.appendFileSync(path.join(assetsDir, "async", "14625.95f35fcee5.js"), callerSource);
    let outcome = captureWarnings(() => validateLinuxRemoteControlAutoConnectContract(root));
    assert.equal(outcome.result.matched, false);
    assert.match(outcome.result.reason, /service=1, caller=2/);
    fs.unlinkSync(path.join(assetsDir, "async", "14625.95f35fcee5.js"));
    outcome = captureWarnings(() => validateLinuxRemoteControlAutoConnectContract(root));
    assert.equal(outcome.result.matched, false);
    assert.match(outcome.result.reason, /service=1, caller=0/);

    fs.writeFileSync(path.join(buildDir, "early-bootstrap-45-628adb74a9c47df1.js"), serviceSource);
    fs.writeFileSync(path.join(assetsDir, "async", "14625.95f35fcee5.js"), callerSource);

    const calls = [];
    const context = {
      T: { appServices: { remoteConnections: null } },
      module: { exports: {} },
    };
    vm.runInNewContext(`${serviceSource};module.exports=ConnectionsService;`, context);
    const service = new context.module.exports({
      setRemoteConnectionAutoConnect(hostId, autoConnect) {
        calls.push({ hostId, autoConnect });
        return Promise.resolve({ hostId, autoConnect });
      },
    });
    context.T.appServices.remoteConnections = service;
    vm.runInNewContext(`${callerSource};this.callAutoConnect=np;`, context);

    await context.callAutoConnect({ hostId: "host-1", autoConnect: false });
    await context.callAutoConnect({ hostId: "host-1", autoConnect: true });
    assert.deepEqual(calls, [
      { hostId: "host-1", autoConnect: false },
      { hostId: "host-1", autoConnect: true },
    ]);

    fs.appendFileSync(path.join(buildDir, "early-bootstrap-45-628adb74a9c47df1.js"), serviceSource);
    const { result, warnings } = captureWarnings(() =>
      validateLinuxRemoteControlAutoConnectContract(root),
    );
    assert.equal(result.matched, false);
    assert.match(result.reason, /service=2, caller=1/);
    assert.equal(warnings.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("patched Linux device-key provider signs upstream-canonical enrollment and connection payloads", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-store-"));
  try {
    const sharedConfigDirectory = path.join(configHome, "codex-desktop");
    fs.mkdirSync(sharedConfigDirectory, { mode: 0o755 });
    fs.chmodSync(sharedConfigDirectory, 0o755);
    const patched = applyLinuxRemoteControlDeviceKeyPatch(syntheticMainBundle());
    const context = {
      Buffer,
      clearTimeout,
      Date,
      Error,
      JSON,
      Promise,
      console,
      __filename: path.join(configHome, "early-bootstrap-916-2f6483d5bfd826f1.js"),
      module: { exports: {} },
      process: {
        env: { XDG_CONFIG_HOME: configHome },
        pid: process.pid,
        platform: "linux",
      },
      require,
      setTimeout,
    };

    vm.runInNewContext(`${patched};module.exports=new Owner().remoteControlDeviceKeyClient;`, context);
    const client = context.module.exports;
    const created = await client.createDeviceKey("allow_os_protected_nonextractable");
    assert.equal(created.algorithm, "ecdsa_p256_sha256");
    assert.equal(created.protectionClass, "os_protected_nonextractable");
    assert.match(created.publicKeySpkiDerBase64, /^[A-Za-z0-9+/]+=*$/);

    const readBack = await client.getDeviceKeyPublic(created.keyId);
    assert.deepEqual(readBack, created);

    const signature = await client.signDeviceKey(created.keyId, validEnrollmentPayload());
    assert.equal(signature.algorithm, "ecdsa_p256_sha256");
    assert.match(signature.signatureDerBase64, /^[A-Za-z0-9+/]+=*$/);
    assert.match(signature.signedPayloadBase64, /^[A-Za-z0-9+/]+=*$/);
    const signedPayload = Buffer.from(signature.signedPayloadBase64, "base64");
    assert.equal(signedPayload.toString("utf8"), JSON.stringify({
      domain: "codex-device-key-sign-payload/v1",
      payload: {
        accountUserId: "user_1",
        audience: "remote_control_client_enrollment",
        challengeExpiresAt: "2026-09-27T12:00:00.000Z",
        challengeId: "challenge_1",
        clientId: "client_1",
        deviceIdentitySha256Base64url: VALID_DEVICE_KEY_DIGEST,
        nonce: VALID_DEVICE_KEY_NONCE,
        targetOrigin: "https://chatgpt.com",
        targetPath: "/backend-api/codex/remote/control/client/enroll/finish",
        type: "remoteControlClientEnrollment",
      },
    }));
    const publicKey = crypto.createPublicKey({
      format: "der",
      key: Buffer.from(created.publicKeySpkiDerBase64, "base64"),
      type: "spki",
    });
    assert.equal(
      crypto.verify(
        "sha256",
        signedPayload,
        publicKey,
        Buffer.from(signature.signatureDerBase64, "base64"),
      ),
      true,
    );

    const connectionSignature = await client.signDeviceKey(created.keyId, validConnectionPayload());
    assert.equal(
      Buffer.from(connectionSignature.signedPayloadBase64, "base64").toString("utf8"),
      JSON.stringify({
        domain: "codex-device-key-sign-payload/v1",
        payload: {
          accountUserId: "user_1",
          audience: "remote_control_client_websocket",
          clientId: "client_1",
          nonce: VALID_DEVICE_KEY_NONCE,
          scopes: ["remote_control_controller_websocket"],
          sessionId: "session_1",
          targetOrigin: "https://chatgpt.com",
          targetPath: "/backend-api/codex/remote/control/connect",
          tokenExpiresAt: "2026-09-27T12:00:00.000Z",
          tokenSha256Base64url: VALID_DEVICE_KEY_DIGEST,
          type: "remoteControlClientConnection",
        },
      }),
    );

    const storeDirectory = path.join(sharedConfigDirectory, "remote-control-device-keys");
    const storePath = path.join(storeDirectory, "remote-control-device-keys-v1.json");
    assert.equal(fs.statSync(sharedConfigDirectory).mode & 0o777, 0o755);
    assert.equal(fs.statSync(storeDirectory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);

    await client.deleteDeviceKey(created.keyId);
    await assert.rejects(() => client.getDeviceKeyPublic(created.keyId), /not found/);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key provider preserves upstream payload validation", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-validation-"));
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    const created = await client.createDeviceKey("allow_os_protected_nonextractable");

    await assert.rejects(
      () => client.signDeviceKey(created.keyId, validEnrollmentPayload({ nonce: "short" })),
      /Invalid remote-control device-key nonce/u,
    );
    await assert.rejects(
      () => client.signDeviceKey(created.keyId, validEnrollmentPayload({ audience: "wrong" })),
      /Invalid remote-control device-key enrollment audience/u,
    );
    await assert.rejects(
      () => client.signDeviceKey(created.keyId, validEnrollmentPayload({ deviceIdentitySha256Base64url: "short" })),
      /Invalid remote-control device-key SHA-256 digest/u,
    );
    await assert.rejects(
      () => client.signDeviceKey(created.keyId, validConnectionPayload({ scopes: ["wrong"] })),
      /Invalid remote-control device-key connection scopes/u,
    );
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key provider encrypts protected records and decrypts them for signing", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-safe-storage-"));
  try {
    const storage = createSafeStorage();
    const client = createPatchedDeviceKeyClient(configHome, { electron: { safeStorage: storage.safeStorage } });
    const created = await client.createDeviceKey("allow_os_protected_nonextractable");
    const { store } = remoteControlKeyStorePaths(configHome);
    const persistedText = fs.readFileSync(store, "utf8");
    const record = JSON.parse(persistedText).keys[created.keyId];

    assert.equal(record.storageBackend, "gnome_libsecret");
    assert.equal(record.detectedBackend, "gnome_libsecret");
    assert.equal(typeof record.privateKeyCiphertextBase64, "string");
    assert.equal(record.privateKeyPkcs8Pem, undefined);
    assert.doesNotMatch(persistedText, /-----BEGIN PRIVATE KEY-----/u);

    const signature = await client.signDeviceKey(created.keyId, validEnrollmentPayload());
    assert.equal(signature.algorithm, "ecdsa_p256_sha256");
    assert.equal(storage.calls.encrypt.length, 1);
    assert.equal(storage.calls.decrypt.length, 1);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key provider falls back for basic_text and unavailable safeStorage", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-safe-storage-fallback-"));
  try {
    const basicText = createSafeStorage({ backend: "basic_text" });
    const basicTextClient = createPatchedDeviceKeyClient(path.join(root, "basic-text"), {
      electron: { safeStorage: basicText.safeStorage },
    });
    const basicTextKey = await basicTextClient.createDeviceKey("allow_os_protected_nonextractable");
    const basicTextRecord = JSON.parse(fs.readFileSync(remoteControlKeyStorePaths(path.join(root, "basic-text")).store, "utf8"))
      .keys[basicTextKey.keyId];
    assert.equal(basicTextRecord.storageBackend, "file_0600");
    assert.equal(basicTextRecord.detectedBackend, "basic_text");
    assert.equal(typeof basicTextRecord.privateKeyPkcs8Pem, "string");
    assert.equal(basicText.calls.encrypt.length, 0);

    const unavailableClient = createPatchedDeviceKeyClient(path.join(root, "unavailable"), { electron: {} });
    const unavailableKey = await unavailableClient.createDeviceKey("allow_os_protected_nonextractable");
    const unavailableRecord = JSON.parse(fs.readFileSync(remoteControlKeyStorePaths(path.join(root, "unavailable")).store, "utf8"))
      .keys[unavailableKey.keyId];
    assert.equal(unavailableRecord.storageBackend, "file_0600");
    assert.equal(unavailableRecord.detectedBackend, "unavailable");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Linux device-key migration retains the legacy PEM when encryption fails", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-safe-storage-migration-failure-"));
  try {
    const fallbackClient = createPatchedDeviceKeyClient(configHome);
    const created = await fallbackClient.createDeviceKey("allow_os_protected_nonextractable");
    const { store } = remoteControlKeyStorePaths(configHome);
    const original = fs.readFileSync(store, "utf8");
    const storage = createSafeStorage({ encryptError: new Error("keychain unavailable") });
    const protectedClient = createPatchedDeviceKeyClient(configHome, { electron: { safeStorage: storage.safeStorage } });

    assert.equal((await protectedClient.getDeviceKeyPublic(created.keyId)).keyId, created.keyId);
    assert.equal(fs.readFileSync(store, "utf8"), original);
    assert.equal(storage.calls.encrypt.length, 1);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key migration serializes with a concurrent key update through flock", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-safe-storage-lock-"));
  try {
    const fallbackClient = createPatchedDeviceKeyClient(configHome);
    const existing = await fallbackClient.createDeviceKey("allow_os_protected_nonextractable");
    const storage = createSafeStorage();
    const lockChildren = [];
    const waitingChildren = [];
    let spawnCalls = 0;
    const childProcess = require("node:child_process");
    const protectedClient = createPatchedDeviceKeyClient(configHome, {
      "node:child_process": {
        ...childProcess,
        spawn() {
          spawnCalls += 1;
          const child = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stdin = {
            end: () => {
              child.emit("close", 0);
              const next = waitingChildren.shift();
              if (next != null) setImmediate(() => next.stdout.emit("data", Buffer.from("ready\n")));
            },
          };
          child.kill = () => child.emit("close", 1);
          if (lockChildren.length > 0) waitingChildren.push(child);
          lockChildren.push(child);
          return child;
        },
      },
      electron: { safeStorage: storage.safeStorage },
    });

    const migration = protectedClient.getDeviceKeyPublic(existing.keyId);
    const concurrentCreate = protectedClient.createDeviceKey("allow_os_protected_nonextractable");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spawnCalls, 2, "migration and concurrent updates must each acquire the file lock");
    lockChildren[0].stdout.emit("data", Buffer.from("ready\n"));
    const [migrated, replacement] = await Promise.all([migration, concurrentCreate]);
    const persisted = JSON.parse(fs.readFileSync(remoteControlKeyStorePaths(configHome).store, "utf8"));
    assert.equal(migrated.keyId, existing.keyId);
    assert.ok(persisted.keys[existing.keyId]);
    assert.ok(persisted.keys[replacement.keyId]);
    assert.equal(persisted.keys[existing.keyId].privateKeyPkcs8Pem, undefined);
    assert.equal(typeof persisted.keys[existing.keyId].privateKeyCiphertextBase64, "string");
    assert.equal(storage.calls.encrypt.length, 2);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key replacement remains committed when directory fsync fails after rename", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-post-rename-"));
  try {
    let failedDirectorySync = false;
    const fsOverride = {
      ...fs,
      fsyncSync(fd) {
        if (!failedDirectorySync && fs.fstatSync(fd).isDirectory()) {
          failedDirectorySync = true;
          throw new Error("simulated directory fsync failure");
        }
        return fs.fsyncSync(fd);
      },
    };
    const client = createPatchedDeviceKeyClient(configHome, { "node:fs": fsOverride });
    const created = await client.createDeviceKey("allow_os_protected_nonextractable");
    const persisted = JSON.parse(fs.readFileSync(remoteControlKeyStorePaths(configHome).store, "utf8"));

    assert.equal(failedDirectorySync, true);
    assert.ok(persisted.keys[created.keyId]);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key store serializes concurrent updates", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-concurrency-"));
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    const created = await Promise.all(
      Array.from({ length: 8 }, () => client.createDeviceKey("allow_os_protected_nonextractable")),
    );
    const { directory, lock, store } = remoteControlKeyStorePaths(configHome);
    const persisted = JSON.parse(fs.readFileSync(store, "utf8"));

    assert.equal(persisted.version, 2);
    assert.deepEqual(new Set(Object.keys(persisted.keys)), new Set(created.map((key) => key.keyId)));
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store).mode & 0o777, 0o600);
    assert.equal(fs.statSync(lock).mode & 0o777, 0o600);

    const replacementPromise = client.createDeviceKey("allow_os_protected_nonextractable");
    const deletionPromise = client.deleteDeviceKey(created[0].keyId);
    const [replacement] = await Promise.all([replacementPromise, deletionPromise]);
    const updated = JSON.parse(fs.readFileSync(store, "utf8"));
    assert.equal(updated.keys[created[0].keyId], undefined);
    assert.ok(updated.keys[replacement.keyId]);
    assert.equal(Object.keys(updated.keys).length, 8);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key operations wait for lock process stdio to close", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-close-"));
  try {
    const child = new EventEmitter();
    child.stdin = { end() {} };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;

    const client = createPatchedDeviceKeyClient(configHome, {
      "node:child_process": {
        spawn() {
          return child;
        },
      },
    });
    let settled = false;
    const creation = client.createDeviceKey("allow_os_protected_nonextractable").then((value) => {
      settled = true;
      return value;
    });

    child.stdout.emit("data", Buffer.from("ready\n"));
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("exit", 0, null);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(settled, false, "the lock operation must not resolve before child stdio closes");

    child.emit("close", 0, null);
    await creation;
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key store contends on its validated lock file", { timeout: 10_000 }, async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-lock-"));
  let holder;
  let holderClosed;
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    await client.createDeviceKey("test");
    const { lock } = remoteControlKeyStorePaths(configHome);
    holder = spawn("flock", ["-x", lock, "sh", "-c", "printf 'ready\\n'; sleep 0.25"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    holderClosed = once(holder, "close");
    await new Promise((resolve, reject) => {
      let output = "";
      holder.once("error", reject);
      holder.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("ready\n")) resolve();
      });
    });

    const startedAt = Date.now();
    await client.createDeviceKey("test");
    const [holderExitCode] = await holderClosed;
    assert.ok(Date.now() - startedAt >= 150, "key update must wait for the existing file lock");
    assert.equal(holderExitCode, 0);
  } finally {
    if (holder && holder.exitCode == null && holder.signalCode == null) {
      holder.kill("SIGKILL");
    }
    await holderClosed?.catch(() => {});
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key lock helper resolves flock and sh outside usr bin fallbacks", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-nix-lock-"));
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-nix-bin-"));
  try {
    const realFlock = findExecutableOnPath("flock");
    const realShell = findExecutableOnPath("sh");
    assert.ok(realFlock, "flock must be available for the lock helper test");
    assert.ok(realShell, "sh must be available for the lock helper test");

    const fakeFlock = path.join(fakeBin, "flock");
    const fakeShell = path.join(fakeBin, "sh");
    fs.writeFileSync(fakeFlock, `#!${realShell}\nexec ${JSON.stringify(realFlock)} "$@"\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(fakeShell, `#!${realShell}\nexec ${JSON.stringify(realShell)} "$@"\n`, {
      mode: 0o755,
    });

    const hiddenFallbacks = new Set(["/usr/bin/flock", "/bin/flock", "/usr/bin/sh", "/bin/sh"]);
    const nativeFs = require("node:fs");
    const fsOverride = {
      ...nativeFs,
      realpathSync(candidate, ...args) {
        if (hiddenFallbacks.has(String(candidate))) {
          const error = new Error("hidden fallback");
          error.code = "ENOENT";
          throw error;
        }
        return nativeFs.realpathSync(candidate, ...args);
      },
      statSync(candidate, ...args) {
        if (hiddenFallbacks.has(String(candidate))) {
          const error = new Error("hidden fallback");
          error.code = "ENOENT";
          throw error;
        }
        return nativeFs.statSync(candidate, ...args);
      },
      accessSync(candidate, ...args) {
        if (hiddenFallbacks.has(String(candidate))) {
          const error = new Error("hidden fallback");
          error.code = "ENOENT";
          throw error;
        }
        return nativeFs.accessSync(candidate, ...args);
      },
    };
    const childProcess = require("node:child_process");
    const spawnCalls = [];
    const client = createPatchedDeviceKeyClient(
      configHome,
      {
        "node:child_process": {
          ...childProcess,
          spawn(command, args, options) {
            spawnCalls.push({ args, command });
            return childProcess.spawn(command, args, options);
          },
        },
        "node:fs": fsOverride,
      },
      { PATH: fakeBin },
    );

    await client.createDeviceKey("allow_os_protected_nonextractable");

    assert.ok(spawnCalls.length >= 1);
    assert.equal(spawnCalls[0].command, fakeFlock);
    assert.equal(spawnCalls[0].args[4], fakeShell);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
});

test("Linux device-key store migrates the legacy schema on the next write", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-migration-"));
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    const first = await client.createDeviceKey("allow_os_protected_nonextractable");
    const { store } = remoteControlKeyStorePaths(configHome);
    const legacy = JSON.parse(fs.readFileSync(store, "utf8"));
    delete legacy.version;
    fs.writeFileSync(store, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    fs.chmodSync(store, 0o600);

    const second = await client.createDeviceKey("allow_os_protected_nonextractable");
    const migrated = JSON.parse(fs.readFileSync(store, "utf8"));
    assert.equal(migrated.version, 2);
    assert.ok(migrated.keys[first.keyId]);
    assert.ok(migrated.keys[second.keyId]);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("remote control wizard targets the runtime's shared store only after exact confirmation", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "remote-control-wizard-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const wizard = path.resolve(__dirname, "../../scripts/bootstrap-wizard.sh");
  const source = fs.readFileSync(wizard, "utf8");
  const main = source.indexOf("\nmain() {");
  assert.ok(main > 0);
  const helpers = source.slice(0, main);

  for (const [appId, xdg, root] of [
    ["codex-desktop", "", path.join(home, ".config")],
    ["rosterloom", "  " + path.join(home, "custom config") + "  ", path.join(home, "custom config")],
  ]) {
    const env = { HOME: home, PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), XDG_CONFIG_HOME: xdg,
      CODEX_LINUX_APP_ID: appId, PACKAGE_NAME: appId, CODEX_BOOTSTRAP_CLEANUP_FEATURES: "remote-mobile-control" };
    const client = createPatchedDeviceKeyClient(xdg, {}, env);
    await client.createDeviceKey("allow_os_protected_nonextractable");
    const { store } = remoteControlKeyStorePaths(root);
    assert.ok(fs.existsSync(store));

    const run = (commands, input = "") => {
      const result = spawnSync("bash", ["-c", helpers + "\n" + commands, wizard], { env, input, encoding: "utf8" });
      assert.equal(result.status, 0);
      return result.stdout;
    };
    assert.ok(run("print_safe_disable_guidance remote-mobile-control").includes("Not deleting " + store));
    assert.ok(run("CODEX_BOOTSTRAP_DRY_RUN=1 run_feature_cleanup").includes("Would delete: " + store));
    const cleanup = "noninteractive_mode() { return 1; }\nrun_feature_cleanup";
    const otherStore = path.join(root, "rosterloom", path.basename(path.dirname(store)), path.basename(store));
    fs.mkdirSync(path.dirname(otherStore), { recursive: true });
    fs.writeFileSync(otherStore, "fixture");
    for (const answer of ["", "DELETE " + otherStore]) {
      assert.ok(run(cleanup, answer + "\n").includes("Skipped " + store));
      assert.ok(fs.existsSync(store));
    }
    assert.ok(run(cleanup, "DELETE " + store + "\n").includes("Deleted " + store));
    assert.ok(!fs.existsSync(store));
    assert.ok(fs.existsSync(otherStore));
    fs.symlinkSync(otherStore, store);
    run(cleanup, "DELETE " + store + "\n");
    assert.ok(fs.lstatSync(store).isSymbolicLink());
    assert.ok(fs.existsSync(otherStore));
  }
});

test("device-key confirmation rejects a replaced directory or rotated key", async (t) => {
  const helper = path.resolve(__dirname, "../../scripts/lib/remote-control-key-cleanup.py");
  for (const swap of ["directory", "file"]) {
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "remote-control-rotation-"));
    t.after(() => fs.rmSync(configHome, { recursive: true, force: true }));
    const client = createPatchedDeviceKeyClient(configHome);
    await client.createDeviceKey("allow_os_protected_nonextractable");
    const { directory, store } = remoteControlKeyStorePaths(configHome);
    const proc = spawn("python3", [helper, "confirm", store], { stdio: ["pipe", "pipe", "pipe"], timeout: 5000 });
    const closed = once(proc, "close");
    t.after(() => { if (proc.exitCode === null) proc.kill(); });
    let output = "";
    for await (const chunk of proc.stdout) {
      output += chunk;
      if (!output.endsWith("to skip: ")) continue;
      if (swap === "directory") {
        fs.renameSync(directory, directory + ".old");
        fs.mkdirSync(directory, { mode: 0o700 });
      } else {
        fs.renameSync(store, store + ".old");
      }
      fs.writeFileSync(store, "replacement", { mode: 0o600 });
      proc.stdin.end("DELETE " + store + "\n");
    }
    assert.equal((await closed)[0], 0);
    assert.equal(fs.readFileSync(store, "utf8"), "replacement");
    assert.ok(fs.existsSync(swap === "directory" ? path.join(directory + ".old", path.basename(store)) : store + ".old"));
  }
});

test("Linux device-key store moves the previous key file into its private directory", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-path-migration-"));
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    const created = await client.createDeviceKey("allow_os_protected_nonextractable");
    const { directory, lock, store } = remoteControlKeyStorePaths(configHome);
    const legacyStore = path.join(configHome, "codex-desktop", "remote-control-device-keys-v1.json");
    fs.rmSync(lock, { force: true });
    fs.renameSync(store, legacyStore);
    fs.rmdirSync(directory);

    const migratedClient = createPatchedDeviceKeyClient(configHome);
    assert.equal((await migratedClient.getDeviceKeyPublic(created.keyId)).keyId, created.keyId);
    assert.equal(fs.existsSync(legacyStore), false);
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key store rejects corruption without replacing it", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-corrupt-"));
  try {
    const { directory, store } = remoteControlKeyStorePaths(configHome);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(store, "{truncated", { mode: 0o600 });
    const client = createPatchedDeviceKeyClient(configHome);

    await assert.rejects(
      () => client.createDeviceKey("allow_os_protected_nonextractable"),
      /contains invalid JSON/,
    );
    assert.equal(fs.readFileSync(store, "utf8"), "{truncated");
    assert.deepEqual(
      fs.readdirSync(directory).filter((entry) => entry.includes(".tmp-")),
      [],
    );
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key store does not remove a colliding temporary file", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-temp-"));
  try {
    const { directory, store } = remoteControlKeyStorePaths(configHome);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const collisionPath = `${store}.tmp-collision`;
    fs.writeFileSync(collisionPath, "keep", { mode: 0o600 });
    const crypto = require("node:crypto");
    const randomValues = ["key-id", "collision"];
    const client = createPatchedDeviceKeyClient(configHome, {
      "node:crypto": { ...crypto, randomUUID: () => randomValues.shift() ?? crypto.randomUUID() },
    });

    await assert.rejects(() => client.createDeviceKey("test"), /EEXIST|file already exists/);
    assert.equal(fs.readFileSync(collisionPath, "utf8"), "keep");
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("Linux device-key store rejects unsafe filesystem objects", { timeout: 2_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-fs-"));
  try {
    const directorySymlinkHome = path.join(root, "directory-symlink");
    const directoryTarget = path.join(root, "directory-target");
    fs.mkdirSync(directorySymlinkHome, { mode: 0o700 });
    fs.mkdirSync(directoryTarget, { mode: 0o700 });
    fs.symlinkSync(directoryTarget, path.join(directorySymlinkHome, "codex-desktop"));
    await assert.rejects(
      () => createPatchedDeviceKeyClient(directorySymlinkHome).createDeviceKey("test"),
      /config path must be a regular directory/,
    );

    const storeSymlinkHome = path.join(root, "store-symlink");
    const storeSymlinkPaths = remoteControlKeyStorePaths(storeSymlinkHome);
    fs.mkdirSync(storeSymlinkPaths.directory, { recursive: true, mode: 0o700 });
    const target = path.join(root, "sensitive-target");
    fs.writeFileSync(target, "unchanged", { mode: 0o600 });
    fs.symlinkSync(target, storeSymlinkPaths.store);
    await assert.rejects(
      () => createPatchedDeviceKeyClient(storeSymlinkHome).createDeviceKey("test"),
      /must be a regular file/,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "unchanged");

    const fifoHome = path.join(root, "fifo");
    const fifoPaths = remoteControlKeyStorePaths(fifoHome);
    fs.mkdirSync(fifoPaths.directory, { recursive: true, mode: 0o700 });
    const mkfifo = spawnSync("mkfifo", [fifoPaths.store], { encoding: "utf8" });
    assert.equal(mkfifo.status, 0, mkfifo.stderr);
    fs.chmodSync(fifoPaths.store, 0o600);
    await assert.rejects(
      () => createPatchedDeviceKeyClient(fifoHome).getDeviceKeyPublic("missing"),
      /must be a regular file/,
    );

    const lockSymlinkHome = path.join(root, "lock-symlink");
    const lockClient = createPatchedDeviceKeyClient(lockSymlinkHome);
    await lockClient.createDeviceKey("test");
    const lockPaths = remoteControlKeyStorePaths(lockSymlinkHome);
    fs.rmSync(lockPaths.lock);
    fs.symlinkSync(target, lockPaths.lock);
    await assert.rejects(
      () => lockClient.createDeviceKey("test"),
      /ELOOP|too many symbolic links|must be a regular file/,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Linux device-key store enforces paths, permissions, and size bounds", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-bounds-"));
  try {
    await assert.rejects(
      () => createPatchedDeviceKeyClient("relative-config").createDeviceKey("test"),
      /config root must be absolute/,
    );

    const directoryModeHome = path.join(root, "directory-mode");
    const directoryModePaths = remoteControlKeyStorePaths(directoryModeHome);
    fs.mkdirSync(directoryModePaths.directory, { recursive: true, mode: 0o755 });
    fs.chmodSync(directoryModePaths.directory, 0o755);
    await assert.rejects(
      () => createPatchedDeviceKeyClient(directoryModeHome).createDeviceKey("test"),
      /directory permissions must be 0700/,
    );

    const storeModeHome = path.join(root, "store-mode");
    const storeModeClient = createPatchedDeviceKeyClient(storeModeHome);
    const storeModeKey = await storeModeClient.createDeviceKey("test");
    const storeModePaths = remoteControlKeyStorePaths(storeModeHome);
    fs.chmodSync(storeModePaths.store, 0o640);
    await assert.rejects(
      () => storeModeClient.getDeviceKeyPublic(storeModeKey.keyId),
      /permissions must be 0600/,
    );

    const oversizedHome = path.join(root, "oversized");
    const oversizedPaths = remoteControlKeyStorePaths(oversizedHome);
    fs.mkdirSync(oversizedPaths.directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(oversizedPaths.store, Buffer.alloc(1_048_577), { mode: 0o600 });
    await assert.rejects(
      () => createPatchedDeviceKeyClient(oversizedHome).getDeviceKeyPublic("missing"),
      /exceeds size limit/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Linux device-key store enforces its schema and key-count boundary", async () => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-key-count-"));
  try {
    const client = createPatchedDeviceKeyClient(configHome);
    const created = await client.createDeviceKey("test");
    const { store } = remoteControlKeyStorePaths(configHome);
    const persisted = JSON.parse(fs.readFileSync(store, "utf8"));
    const record = persisted.keys[created.keyId];
    const records = (length) => Object.fromEntries(
      Array.from({ length }, (_, index) => {
        const keyId = `key-${index}`;
        return [keyId, { ...record, keyId }];
      }),
    );
    persisted.keys = records(64);
    fs.writeFileSync(store, `${JSON.stringify(persisted)}\n`, { mode: 0o600 });
    fs.chmodSync(store, 0o600);
    assert.equal((await client.getDeviceKeyPublic("key-0")).keyId, "key-0");

    persisted.keys = records(65);
    fs.writeFileSync(store, `${JSON.stringify(persisted)}\n`, { mode: 0o600 });
    await assert.rejects(() => client.getDeviceKeyPublic("key-0"), /exceeds key limit/);

    persisted.keys = records(1);
    persisted.keys["key-0"].algorithm = "unexpected";
    fs.writeFileSync(store, `${JSON.stringify(persisted)}\n`, { mode: 0o600 });
    await assert.rejects(() => client.getDeviceKeyPublic("key-0"), /record is invalid/);

    persisted.keys["key-0"] = { ...record, keyId: "key-0" };
    persisted.version = 3;
    fs.writeFileSync(store, `${JSON.stringify(persisted)}\n`, { mode: 0o600 });
    await assert.rejects(() => client.getDeviceKeyPublic("key-0"), /schema is invalid/);
  } finally {
    fs.rmSync(configHome, { recursive: true, force: true });
  }
});

test("remote mobile control feature participates in ASAR patching and reports", () => {
  withTempFeatureRoot(["remote-mobile-control"], (root) => {
    withFeatureRootEnv(root, () => {
      const source = syntheticMainBundle();
      const patched = patchMainBundleSource(source, null);
      assert.match(patched, /codexLinuxRemoteControlDeviceKeyClient/);

      const tempApp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-app-"));
      try {
        const { buildDir, assetsDir } = writeRspackRemoteMobileApp(tempApp);
        const report = createPatchReport();
        const patchOptions = { corePatchRoot: path.join(tempApp, "empty-core") };
        patchExtractedApp(tempApp, { ...patchOptions, report });

        const readMain = (key) => fs.readFileSync(path.join(buildDir, RSPACK_REMOTE_MOBILE_MAIN[key]), "utf8");
        const readAsset = (key) => fs.readFileSync(path.join(assetsDir, RSPACK_REMOTE_MOBILE_ASSETS[key]), "utf8");
        assert.match(readMain("deviceKey"), /codexLinuxRemoteControlDeviceKeyClient/);
        assert.match(readMain("appServer"), /codexLinuxRemoteMobileLocalAppServerArgs/);
        assert.match(readMain("appServer"), /`--remote-control`/);
        assert.match(readMain("featureSync"), /\{\.\.\.e,remote_control:!0\}/);
        assert.match(readAsset("loadGate"), /codexLinuxRemoteControlLoadGateEnabled/);
        for (const key of ["visibility", "visibilityCopy"]) {
          assert.match(readAsset(key), /codexLinuxRemoteControlVisibilityEnabled/);
        }
        const settings = readAsset("settings");
        assert.match(settings, /codexLinuxRemoteControlOutboundTabGate/);
        assert.match(settings, /codexLinuxRemoteControlResetMobileSetupAfterRevoke/);
        assert.match(settings, /codexLinuxRemoteConnectionsRefreshNow/);
        assert.match(settings, /window\.setInterval\(\(\)=>\{n\(\)\},5e3\)/);
        assert.match(settings, /Control this Linux desktop/);
        assert.match(settings, /SSH connections from this Linux desktop/);
        assert.match(readAsset("mobileSetup"), /Connect your phone to this Linux desktop/);
        assert.match(readAsset("mobileSetup"), /apps on this Linux desktop/);
        assert.match(readAsset("terminalStatus"), /codexLinuxRemoteTerminalStatusWaitingOnUserInput/);
        const signals = readAsset("managerSignals");
        assert.match(signals, /codexLinuxRemoteControlShouldReadStatus/);
        assert.match(signals, /codexLinuxRemoteControlStatusWaitMs/);
        assert.match(signals, /codexLinuxRemoteMobileReasoningSummaryNone/);
        assert.match(signals, /codexLinuxRemoteMobileConversationHydration/);
        assert.match(readAsset("bridge"), /codexLinuxRemoteControlEnablementBridge/);
        assert.match(readAsset("bridge"), /codexLinuxRemoteControlEnableForHostParams/);
        assert.match(readAsset("activeStatus"), /codexLinuxRemoteMobileActiveStatus/);

        const statuses = Object.fromEntries(report.patches
          .filter((patch) => patch.featureId === "remote-mobile-control")
          .map((patch) => [patch.name.replace("feature:remote-mobile-control:", ""), patch.status]));
        assert.equal(report.patches.some((patch) => patch.sourceKind === "core"), false);
        for (const id of [
          "linux-remote-control-device-key",
          "linux-remote-control-client-revocation-recovery",
          "linux-remote-mobile-app-server-remote-control",
          "linux-remote-control-load-gate",
          "linux-remote-control-feature-sync",
          "linux-remote-control-visibility",
          "linux-remote-control-copy",
          "linux-remote-control-settings-ux",
          "linux-remote-control-client-revoke-setup-reset",
          "linux-remote-connections-refresh",
          "linux-remote-mobile-reasoning-summary-none",
          "linux-remote-mobile-conversation-hydration",
          "linux-remote-terminal-status-recovery",
          "linux-remote-control-status-read-guard",
          "linux-remote-control-status-wait",
          "linux-remote-control-enable-for-host-params",
          "linux-remote-control-enablement-bridge",
          "linux-remote-mobile-active-status",
        ]) {
          assert.equal(statuses[id], "applied", id);
        }
        assert.equal(statuses["linux-remote-control-auto-connect-contract"], "already-applied");

        const secondReport = createPatchReport();
        patchExtractedApp(tempApp, { ...patchOptions, report: secondReport });
        for (const id of [
          "linux-remote-mobile-app-server-remote-control",
          "linux-remote-terminal-status-recovery",
          "linux-remote-control-enablement-bridge",
          "linux-remote-control-visibility",
          "linux-remote-control-status-read-guard",
        ]) {
          assert.ok(
            secondReport.patches.some((patch) =>
              patch.name === `feature:remote-mobile-control:${id}` && patch.status === "already-applied"),
            id,
          );
        }

        // A patched bootstrap copy must not hide drift in the live utility host.
        fs.writeFileSync(
          path.join(buildDir, "early-bootstrap-824-3c24dda6dba622ec.js"),
          applyLinuxRemoteMobileAppServerRemoteControlPatch(syntheticCurrentLocalAppServerLaunchBundle()),
        );
        const driftedHost = 'console.log("drifted utility host");';
        fs.writeFileSync(path.join(buildDir, RSPACK_REMOTE_MOBILE_MAIN.appServer), driftedHost);
        const driftReport = createPatchReport();
        captureWarns(() => patchExtractedApp(tempApp, { ...patchOptions, report: driftReport }));
        assert.ok(enabledFeatureFailuresFromReport(driftReport).some((patch) =>
          patch.name === "feature:remote-mobile-control:linux-remote-mobile-app-server-remote-control",
        ));
        assert.equal(readMain("appServer"), driftedHost);
      } finally {
        fs.rmSync(tempApp, { recursive: true, force: true });
      }
    });
  });
});


const SIGNED_APP = process.env.CODEX_SIGNED_EXTRACTED_APP;

function signedMainProcessChunks() {
  const buildDir = path.join(SIGNED_APP, ".vite", "build");
  return fs.readdirSync(buildDir)
    .filter((name) => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(buildDir, name), "utf8") }));
}

function applyToSignedChunks(patchFn) {
  const chunks = signedMainProcessChunks();
  assert.ok(chunks.length > 0);
  const changed = [];
  for (const chunk of chunks) {
    const result = captureWarns(() => patchFn(chunk.source));
    if (result.value !== chunk.source) {
      changed.push({ ...chunk, patched: result.value, warnings: result.warnings });
    } else {
      // Chunks without the anchor must report drift, never a silent no-op
      // that the engine would record as already applied.
      assert.equal(result.warnings.length, 1, chunk.name);
    }
  }
  assert.equal(changed.length, 1);
  const [owner] = changed;
  assert.deepEqual(owner.warnings, []);
  const reapplied = captureWarns(() => patchFn(owner.patched));
  assert.equal(reapplied.value, owner.patched);
  assert.deepEqual(reapplied.warnings, []);
  new vm.Script(owner.patched, { filename: owner.name });
  return owner;
}

test(
  "signed main-process chunk gets the Linux device-key addon behind the upstream provider",
  { skip: SIGNED_APP == null },
  async () => {
    const owner = applyToSignedChunks(applyLinuxRemoteControlDeviceKeyPatch);
    const { patched } = owner;
    const construction = patched.match(
      /this\.remoteControlDeviceKeyClient=process\.platform===`linux`\?codexLinuxRemoteControlDeviceKeyClient\(([\w$]+)\):new \1\(/u,
    );
    assert.notEqual(construction, null);
    const provider = construction[1];

    // Run the injected addon with the signed provider classes and payload
    // validators exactly as they ship: the injected declarations with the base
    // provider that follows them, then the separately declared signing
    // subclass with its nonce pattern and module-level validators.
    // The base getAddon (native addon + schema) is replaced and never runs.
    const injectedStart = patched.indexOf("const codexLinuxRemoteControlPath=");
    const clientStart = patched.indexOf("function codexLinuxRemoteControlDeviceKeyClient(", injectedStart);
    const providerStart = patched.indexOf(`class ${provider} extends `, clientStart);
    assert.ok(injectedStart >= 0 && clientStart > injectedStart && providerStart > clientStart);
    const providerOpen = patched.indexOf("{", providerStart);
    const providerEnd = findMatchingBrace(patched, providerOpen);
    assert.notEqual(providerEnd, -1);
    const providerHeader = patched.slice(providerStart, providerOpen);
    const inheritance = providerHeader.match(/^class [\w$]+ extends ([\w$]+)\.([\w$]+)$/u);
    assert.notEqual(inheritance, null);
    const providerSource = patched.slice(providerStart, providerEnd + 1);
    const validatorNames = providerSource.match(/if\(([\w$]+)\([^)]*\.nonce\)[\s\S]*?return ([\w$]+)\([^)]*Sha256Base64url\)/u);
    assert.notEqual(validatorNames, null);
    const validatorsStart = providerEnd + 1;
    const nextClass = patched.indexOf("class ", validatorsStart);
    const validators = patched.slice(validatorsStart, nextClass);
    assert.match(validators, new RegExp(`^function ${escapeRegExp(validatorNames[1])}\\(`, "u"));
    assert.match(validators, new RegExp(`function ${escapeRegExp(validatorNames[2])}\\(`, "u"));
    const regexBinding = validators.match(/if\(!([\w$]+)\.test\(/u);
    assert.notEqual(regexBinding, null);
    const regexStart = patched.lastIndexOf(`let ${regexBinding[1]}=`, injectedStart);
    const regexEnd = patched.indexOf(";", regexStart) + 1;
    assert.ok(regexStart >= 0 && regexEnd > regexStart && regexEnd <= injectedStart);
    const slice = patched.slice(regexStart, regexEnd) +
      patched.slice(injectedStart, providerStart) +
      patched.slice(providerStart, nextClass);

    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-remote-mobile-signed-key-"));
    try {
      const context = {
        Buffer,
        clearTimeout,
        console,
        module: { exports: {} },
        process: { env: { XDG_CONFIG_HOME: configHome }, getuid: process.getuid.bind(process), pid: process.pid, platform: "linux" },
        require,
        setTimeout,
        __filename: path.join(configHome, owner.name),
      };
      const BaseProvider = class {
        createDeviceKey(protectionClass) { return this.getAddon().createDeviceKey(protectionClass ?? "hardware_only"); }
        deleteDeviceKey(keyId) { return this.getAddon().deleteDeviceKey(keyId); }
        getDeviceKeyPublic(keyId) { return this.getAddon().getDeviceKeyPublic(keyId); }
        signBytes(keyId, bytes) { return this.getAddon().signDeviceKey(keyId, bytes); }
      };
      context[inheritance[1]] = { [inheritance[2]]: BaseProvider };
      vm.runInNewContext(
        `${slice};module.exports=codexLinuxRemoteControlDeviceKeyClient(${provider});`,
        context,
      );
      const client = context.module.exports;
      const created = await client.createDeviceKey();
      assert.equal(created.algorithm, "ecdsa_p256_sha256");
      const signature = await client.signDeviceKey(created.keyId, validEnrollmentPayload());
      const signedPayload = Buffer.from(signature.signedPayloadBase64, "base64");
      assert.equal(JSON.parse(signedPayload.toString("utf8")).domain, "codex-device-key-sign-payload/v1");
      const publicKey = crypto.createPublicKey({
        format: "der",
        key: Buffer.from(created.publicKeySpkiDerBase64, "base64"),
        type: "spki",
      });
      assert.equal(
        crypto.verify("sha256", signedPayload, publicKey, Buffer.from(signature.signatureDerBase64, "base64")),
        true,
      );
      await assert.rejects(
        () => client.signDeviceKey(created.keyId, validEnrollmentPayload({ nonce: "short" })),
        /Invalid remote-control device-key nonce/u,
      );
      await client.deleteDeviceKey(created.keyId);
      await assert.rejects(() => client.getDeviceKeyPublic(created.keyId), /not found/);
    } finally {
      fs.rmSync(configHome, { recursive: true, force: true });
    }
  },
);

test(
  "signed main-process chunk recovers bare 403 key-material errors",
  { skip: SIGNED_APP == null },
  () => {
    const { patched } = applyToSignedChunks(applyLinuxRemoteControlClientRevocationRecoveryPatch);
    const predicate = patched.match(
      /\("Remote control request failed \(404\): Remote-control client not found"===([\w$]+)\.message(?:\|\|"[^"]+"===\1\.message)+\)/u,
    );
    assert.notEqual(predicate, null);
    const checks = predicate[0].slice(1, -1).split("||");
    for (const message of [
      "Remote-control client has been revoked",
      "Remote-control client key material missing",
      "Remote control request failed (403): Remote-control client key material missing",
    ]) {
      assert.ok(checks.includes(`"${message}"===${predicate[1]}.message`), message);
    }
  },
);

test(
  "signed utility-host bundle launches the local Desktop app-server with remote control",
  { skip: SIGNED_APP == null },
  () => {
    const hostFile = path.join(SIGNED_APP, ".vite", "build", "app-server-host.js");
    const source = fs.readFileSync(hostFile, "utf8");
    const { value: patched, warnings } = captureWarns(() =>
      applyLinuxRemoteMobileAppServerRemoteControlPatch(source),
    );
    assert.notEqual(patched, source);
    assert.deepEqual(warnings, []);
    assert.equal(applyLinuxRemoteMobileAppServerRemoteControlPatch(patched), patched);
    new vm.Script(patched, { filename: hostFile });
    assert.equal(hasLinuxRemoteMobileLocalAppServerRemoteControlPatch(patched), true);
    assert.equal(patched.match(/codexLinuxStartupCommandAppServerArgs\([\w$]+\.args,[\w$]+\.startupCommand\)/gu).length, 1);
    assert.ok(patched.startsWith("function codexLinuxRemoteMobileLocalAppServerArgs(e,t){"));
    assert.match(patched.slice(0, 2000), /\}function codexLinuxStartupCommandAppServerArgs\(e,t\)\{/u);
  },
);

test(
  "signed webview status subscription gets the Linux remote status read guard",
  { skip: SIGNED_APP == null },
  () => {
    const assetsDir = path.join(SIGNED_APP, "webview", "assets");
    const owners = findWebviewAssetsContaining(SIGNED_APP, ['"remoteControl/status/read",void 0'])
      .map((name) => fs.readFileSync(path.join(assetsDir, name), "utf8"));
    assert.equal(owners.length, 1);
    const result = captureWarns(() => applyLinuxRemoteControlStatusReadGuardPatch(owners[0]));
    assert.notEqual(result.value, owners[0]);
    assert.deepEqual(result.warnings, []);
    assert.equal(applyLinuxRemoteControlStatusReadGuardPatch(result.value), result.value);
    assert.ok(/codexLinuxRemoteControlShouldReadStatus\([\w$]+\)\?[\w$]+\.[\w$]+\([\w$]+\.sendRequest\("remoteControl\/status\/read"/u.test(result.value));
  },
);

test(
  "signed main-process chunk syncs remote_control enablement for the local app server",
  { skip: SIGNED_APP == null },
  () => {
    const { patched } = applyToSignedChunks(applyLinuxRemoteControlFeatureSyncPatch);
    assert.match(patched, /sendAppServerRequest\("experimentalFeature\/enablement\/set",\{enablement:codexLinuxRemoteControlFeatureSyncEnabled\([\w$]+,[\w$]+\.connection\.hostId\)\},[\w$]+\)/u);
  },
);

test(
  "signed webview chunks satisfy every remote mobile webview contract",
  { skip: SIGNED_APP == null, timeout: 300_000 },
  () => {
    const assetsDir = path.join(SIGNED_APP, "webview", "assets");
    const patchedAssets = new Map();
    const descriptors = remoteMobilePatchDescriptors
      .filter((descriptor) => descriptor.phase === "webview-asset")
      .sort((left, right) => left.order - right.order);
    for (const descriptor of descriptors) {
      // The copy descriptor selects by predicate across assets instead of by needles.
      let names = findWebviewAssetsContaining(SIGNED_APP, descriptor.assetNeedles ?? []);
      const read = (name) => patchedAssets.get(name) ?? fs.readFileSync(path.join(assetsDir, name), "utf8");
      if (descriptor.assetMatch != null) names = names.filter((name) => descriptor.assetMatch(read(name), name, {}));
      assert.ok(names.length > 0, descriptor.id);
      if (descriptor.assetMatch != null && !descriptor.allowMultipleAssets) assert.equal(names.length, 1, descriptor.id);
      for (const name of names) {
        const source = read(name);
        const result = captureWarns(() => descriptor.apply(source, {}));
        assert.deepEqual(result.warnings, [], `${descriptor.id} ${name}`);
        assert.notEqual(result.value, source, `${descriptor.id} ${name}`);
        assert.equal(descriptor.apply(result.value, {}), result.value, `${descriptor.id} ${name}`);
        patchedAssets.set(name, result.value);
      }
    }
    // The mobile setup flag the revoke reset clears is still a global-state
    // key. Rspack may carry the same key registry in multiple chunks.
    const keys = findWebviewAssetsContaining(SIGNED_APP, ['CODEX_MOBILE_SETUP_COMPLETED:"codex-mobile-has-connected-device"']);
    assert.ok(keys.length > 0);
    for (const name of keys) {
      const source = fs.readFileSync(path.join(assetsDir, name), "utf8");
      assert.equal(source.split('CODEX_MOBILE_SETUP_COMPLETED:"codex-mobile-has-connected-device"').length - 1, 1, name);
    }
    // The settings panels derive from the tab list, so one gate rewrite covers
    // both, in every chunk that carries the tab selector.
    const names = listWebviewScriptAssets(SIGNED_APP);
    const read = (name) => patchedAssets.get(name) ?? fs.readFileSync(path.join(assetsDir, name), "utf8");
    const plan = remoteControlOutboundSettingsPlan(names, read);
    assert.ok(plan != null);
    assert.equal(plan.patched, false);
    assert.equal(plan.edits.length, 2);
    assert.deepEqual(plan.edits.map(({ name }) => name).sort(),
      names.filter((name) => read(name).includes('.push("access-other-devices")')).sort());
    for (const { name, next } of plan.edits) {
      assert.equal(next.split("codexLinuxRemoteControlOutboundTabGate").length, 2, name);
      patchedAssets.set(name, next);
    }
    const again = remoteControlOutboundSettingsPlan(names, read);
    assert.equal(again?.patched, true);
    assert.equal(again.edits.every(({ source, next }) => source === next), true);
    for (const [name, patched] of patchedAssets) {
      execFileSyncForModuleCheck(patched, name);
    }
  },
);

function execFileSyncForModuleCheck(source, name) {
  const result = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: source, stdio: ["pipe", "ignore", "ignore"] });
  assert.equal(result.status, 0, `${name} must remain a parseable ES module`);
}

test("Linux remote-control device-key patch supports anonymous exported base class", () => {
  const source = `},42(e,t,r){let x="Device keys require resourcesPath",y=["native","remote-control-device-key.node"];e.exports={Base:class{resourcesPath;addon=null;constructor(a){this.resourcesPath=a}createDeviceKey(c){return this.getAddon().createDeviceKey(c??"hardware_only")}deleteDeviceKey(d){return this.getAddon().deleteDeviceKey(d)}getDeviceKeyPublic(p){return this.getAddon().getDeviceKeyPublic(p)}getOrCreateMacInstallationId(i,f){let fn=this.getAddon().getOrCreateMacInstallationId;return fn(i,f)}signBytes(k,b){return this.getAddon().signDeviceKey(k,b)}getAddon(){return null==this.addon&&(this.addon=z.parse(ld.load(this.resourcesPath))),this.addon}}}},99(e,t,r){var ns=r(42);class Prov extends ns.Base{async signDeviceKey(k,p){let s=Buffer.from("codex-device-key-sign-payload/v1");return{...await this.signBytes(k,s),signedPayloadBase64:s.toString("base64")}}}function init(){this.remoteControlDeviceKeyClient=new Prov(this.resourcesPath),this.executionHostRegistry=1}}`;
  const patched = applyLinuxRemoteControlDeviceKeyPatch(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes("codexLinuxRemoteControlDeviceKeyClient(Prov)"));
  assert.equal(applyLinuxRemoteControlDeviceKeyPatch(patched), patched);
  const partial = patched.replace("codexLinuxRemoteControlDeviceKeyClient(Prov)", "new Prov(this.resourcesPath)");
  assert.equal(applyLinuxRemoteControlDeviceKeyPatch(partial), partial);
});

test("Linux remote mobile reasoning-summary patch supports arrow-function resolver header", () => {
  const source = `async function runTurn(){const f=({manager:m,conversationId:c,operation:op,capabilities:cap})=>{let sm=req.summary;if(void 0===sm){let{summary:fb=th.summary??"none"}=x;sm=null==mc?null:mc.model_reasoning_summary??th.reasoningSummaryOverride??fb}log("Reasoning summary turn-start config resolved")};let opts={manager:m,conversationId:c,operation:op,turnStarts:1};}`;
  const patched = applyLinuxRemoteMobileReasoningSummaryPatch(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes("codexLinuxRemoteMobileHost:codexLinuxRemoteMobileHost,capabilities:"));
  assert.equal(applyLinuxRemoteMobileReasoningSummaryPatch(patched), patched);
});
