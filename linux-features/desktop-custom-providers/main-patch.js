"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// The current Desktop owns an AppServerManager in the app-server host utility
// process as well as the older renderer manager. Patching only the renderer
// misses real requests whenever the main-process service is available.
const MARKER = "codexLinuxDesktopProviderMainV1";
const GROUP = "desktop-provider-main-routing";
const RUNTIME = 'require(process.env.CODEX_LINUX_APP_DIR+"/.codex-linux/features/desktop-custom-providers/main-runtime.cjs").getRuntime()';
// The signed main process forwards the request id when it is available; the
// argument is optional so both upstream shapes keep resolving to one owner.
const SEND = /async sendRequest\((?<method>[\w$]+),(?<params>[\w$]+),(?<options>[\w$]+)(?<extra>,[\w$]+)?\)\{return await this\.send\(this\.createRequest\(\k<method>,\k<params>,\k<options>\?\.trace(?<requestId>,\k<options>\?\.requestId)?\),\k<options>,!1,(?<special>[^,{}]+)\k<extra>\)\}/g;
// Both prewarm entry points of the host's thread-creation helper reach
// `prewarmThreadStart`, which sends `thread/start` without `sendRequest` and so
// without routing. A prewarmed task would keep the default provider.
const PREWARM = /async prewarmConversation\([\w$]+,(?<factory>[\w$]+),[\w$]+\)\{(?=let [^;]{0,500}?(?:"local"===this\.params\.hostId&&[^;]{0,300}?this\.getRequestedThreadHistoryMode\("default"\),(?<manager>[\w$]+)=this\.params\.prewarmedThreadManager,[\w$]+=\k<manager>\.getPrewarmedThreadPromise\(|[\w$]+\.[\w$]+\(this\.params\.hostId\)\)return\{params:\{\.\.\.[\w$]+,personality:await [\w$]+\(\)\}\};[\s\S]{0,400}?[\w$]+=this\.params\.prewarmedThreadManager,))/g;
const CLOUD_PREWARM = /prewarmCloudConversation\([\w$]+,(?<factory>[\w$]+),[\w$]+\)\{(?=let [\w$]+=this\.getRequestedThreadHistoryMode\("default"\);return this\.params\.prewarmedThreadManager\.prewarmCloudThread\()/g;
const PREWARM_GUARD = 'if("local"===this.params.hostId)return ';
const MODEL = /writeModel:\((?<model>[\w$]+),(?<effort>[\w$]+),(?<profile>[\w$]+)\)=>(?<client>[\w$]+)\.sendRequest\("config\/batchWrite",[\w$]+\.[\w$]+\(\k<model>,\k<effort>,\k<profile>\)\)/g;
const MODEL_INLINE = /writeModel:\((?<model>[\w$]+),(?<effort>[\w$]+),(?<profile>[\w$]+)\)=>\{let (?<prefix>[\w$]+);return (?<client>[\w$]+)\.sendRequest\("config\/batchWrite",\(\k<prefix>=\k<profile>\?`profiles\.\$\{\k<profile>\}\.`:"",\{edits:\[\{keyPath:`\$\{\k<prefix>\}model`,value:\k<model>,mergeStrategy:"upsert"\},\{keyPath:`\$\{\k<prefix>\}model_reasoning_effort`,value:\k<effort>,mergeStrategy:"upsert"\}\],filePath:null,expectedVersion:null,reloadUserConfig:!0\}\)\)\}/g;
const TIER = /(?<client>[\w$]+)\.sendRequest\("config\/batchWrite",\{edits:\[\{keyPath:null==(?<profile>[\w$]+)\?"service_tier":`profiles\.\$\{\k<profile>\}\.service_tier`,value:(?<tier>[\w$]+)\?\?"default",mergeStrategy:"upsert"\}\],filePath:null,expectedVersion:null,reloadUserConfig:!0\}\)/g;

// The renderer carries the same helper class, so it shares this rewrite.
function skipLocalPrewarm(match) {
  return `${match[0]}${PREWARM_GUARD}${match.groups.factory}[Symbol.dispose]?.(),Promise.resolve(null);`;
}

function mainRoutingAnchors(source) {
  return [[...source.matchAll(SEND)], [...source.matchAll(PREWARM)], [...source.matchAll(CLOUD_PREWARM)],
    [...source.matchAll(MODEL), ...source.matchAll(MODEL_INLINE)], [...source.matchAll(TIER)]];
}

function applyMainRoutingPatch(source) {
  if (source.includes(MARKER)) {
    const verified = source.split(MARKER).length === 2 &&
      source.split(`${RUNTIME}.route(`).length === 2 &&
      source.split(`${RUNTIME}.mergeConfigPreferences(`).length === 2 &&
      source.split(`${RUNTIME}.saveModelPreferences(`).length === 2 &&
      source.split(`${RUNTIME}.saveServiceTierPreference(`).length === 2 &&
      source.split(PREWARM_GUARD).length === 3;
    recordStrategy(GROUP, verified ? "already-applied" : "none");
    return source;
  }

  const matches = mainRoutingAnchors(source);
  if (matches.some(found => found.length !== 1)) {
    recordStrategy(GROUP, "none");
    return source;
  }
  const [[send], [prewarm], [cloudPrewarm], [model], [tier]] = matches;
  if (model.groups.client !== tier.groups.client ||
      !send.groups.special.includes('"thread/start"') ||
      !send.groups.special.includes('"turn/start"') ||
      source.lastIndexOf("async writeServiceTier(", tier.index) < 0 ||
      tier.index - source.lastIndexOf("async writeServiceTier(", tier.index) > 1200) {
    recordStrategy(GROUP, "none");
    return source;
  }
  const sg = send.groups, mg = model.groups, tg = tier.groups;
  const extra = sg.extra ?? "";
  const requestId = sg.requestId ?? "";
  const sendPatch = `async sendRequest(${sg.method},${sg.params},${sg.options}${extra}){/*${MARKER}*/` +
    `${sg.params}=await ${RUNTIME}.route(${sg.method},${sg.params},this.hostId,this);` +
    `let __codexDesktopResult=await this.send(this.createRequest(${sg.method},${sg.params},${sg.options}?.trace${requestId}),` +
    `${sg.options},!1,${sg.special}${extra});return ${sg.method}==="config/read"?` +
    `${RUNTIME}.mergeConfigPreferences(__codexDesktopResult,this.hostId):__codexDesktopResult}`;
  const modelCall = model[0].slice(model[0].indexOf("=>") + 2);
  const saveModel = `${RUNTIME}.saveModelPreferences(${mg.model},${mg.effort},${mg.profile})`;
  const modelParams = `writeModel:(${mg.model},${mg.effort},${mg.profile})=>`;
  const modelPatch = modelCall.startsWith("{")
    ? `${modelParams}{if(${mg.client}.getHostId()==="local")return ${saveModel};${modelCall.slice(1)}`
    : `${modelParams}${mg.client}.getHostId()==="local"?${saveModel}:${modelCall}`;
  const tierPatch = `(${tg.client}.getHostId()==="local"?${RUNTIME}.saveServiceTierPreference(${tg.tier},${tg.profile}):${tier[0]})`;
  recordStrategy(GROUP, "upstream");
  return source.replace(send[0], () => sendPatch).replace(prewarm[0], () => skipLocalPrewarm(prewarm))
    .replace(cloudPrewarm[0], () => skipLocalPrewarm(cloudPrewarm))
    .replace(model[0], () => modelPatch).replace(tier[0], () => tierPatch);
}

// The signed Desktop keeps its AppServerManager in the app-server host utility
// process; the Electron main bundle no longer carries a copy of it. The same
// request, prewarm and preference owners now live in that one bundle, so the
// descriptor resolves its single owner there and leaves the Linux edits
// and their relationship checks unchanged.
function splitHostAnchors(source) {
  return [[...source.matchAll(PREWARM)], [...source.matchAll(CLOUD_PREWARM)],
    [...source.matchAll(MODEL), ...source.matchAll(MODEL_INLINE)], [...source.matchAll(TIER)]];
}

function applySendRoutingPatch(source) {
  if (source.includes(MARKER)) {
    const verified = source.split(MARKER).length === 2 &&
      source.split(`${RUNTIME}.route(`).length === 2 &&
      source.split(`${RUNTIME}.mergeConfigPreferences(`).length === 2;
    return { source, verified, changed: false };
  }
  const sends = [...source.matchAll(SEND)];
  if (sends.length !== 1 ||
      !sends[0].groups.special.includes('"thread/start"') ||
      !sends[0].groups.special.includes('"turn/start"')) {
    return { source, verified: false, changed: false };
  }
  const [send] = sends, sg = send.groups;
  const extra = sg.extra ?? "";
  const requestId = sg.requestId ?? "";
  const sendPatch = `async sendRequest(${sg.method},${sg.params},${sg.options}${extra}){/*${MARKER}*/` +
    `${sg.params}=await ${RUNTIME}.route(${sg.method},${sg.params},this.hostId,this);` +
    `let __codexDesktopResult=await this.send(this.createRequest(${sg.method},${sg.params},${sg.options}?.trace${requestId}),` +
    `${sg.options},!1,${sg.special}${extra});return ${sg.method}==="config/read"?` +
    `${RUNTIME}.mergeConfigPreferences(__codexDesktopResult,this.hostId):__codexDesktopResult}`;
  return { source: source.replace(send[0], () => sendPatch), verified: true, changed: true };
}

function applyHostPreferenceRoutingPatch(source) {
  if (source.includes(PREWARM_GUARD)) {
    const verified = source.split(`${RUNTIME}.saveModelPreferences(`).length === 2 &&
      source.split(`${RUNTIME}.saveServiceTierPreference(`).length === 2 &&
      source.split(PREWARM_GUARD).length === 3;
    return { source, verified, changed: false };
  }
  const matches = splitHostAnchors(source);
  if (matches.some(found => found.length !== 1)) return { source, verified: false, changed: false };
  const [[prewarm], [cloudPrewarm], [model], [tier]] = matches;
  if (model.groups.client !== tier.groups.client ||
      source.lastIndexOf("async writeServiceTier(", tier.index) < 0 ||
      tier.index - source.lastIndexOf("async writeServiceTier(", tier.index) > 1200) {
    return { source, verified: false, changed: false };
  }
  const mg = model.groups, tg = tier.groups;
  const modelCall = model[0].slice(model[0].indexOf("=>") + 2);
  const saveModel = `${RUNTIME}.saveModelPreferences(${mg.model},${mg.effort},${mg.profile})`;
  const modelParams = `writeModel:(${mg.model},${mg.effort},${mg.profile})=>`;
  const modelPatch = modelCall.startsWith("{")
    ? `${modelParams}{if(${mg.client}.getHostId()==="local")return ${saveModel};${modelCall.slice(1)}`
    : `${modelParams}${mg.client}.getHostId()==="local"?${saveModel}:${modelCall}`;
  const tierPatch = `(${tg.client}.getHostId()==="local"?${RUNTIME}.saveServiceTierPreference(${tg.tier},${tg.profile}):${tier[0]})`;
  return {
    source: source.replace(prewarm[0], () => skipLocalPrewarm(prewarm))
      .replace(cloudPrewarm[0], () => skipLocalPrewarm(cloudPrewarm))
      .replace(model[0], () => modelPatch).replace(tier[0], () => tierPatch),
    verified: true,
    changed: true,
  };
}

function applyDesktopProviderMainRouting(extractedDir) {
  const buildDir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(buildDir)) {
    recordStrategy(GROUP, "none");
    return { matched: 0, changed: 0, reason: "Signed main-process bundles not found" };
  }
  const allBundles = fs.readdirSync(buildDir)
    .filter((name) => name.endsWith(".js"))
    .sort()
    .map((name) => {
      const file = path.join(buildDir, name);
      return { name, file, source: fs.readFileSync(file, "utf8") };
    });
  const candidates = allBundles
    // The prewarm owner names the manager, so a bundle without it cannot own
    // the contract; the marker keeps an already patched owner discoverable.
    .filter(({ source }) => source.includes("prewarmConversation") || source.includes(MARKER));
  const owners = candidates.filter(({ source }) =>
    mainRoutingAnchors(source).every((found) => found.length === 1));
  const patched = candidates.filter(({ source }) => source.includes(MARKER));
  if (owners.length === 1 && patched.length === 0) {
    const owner = owners[0];
    const next = applyMainRoutingPatch(owner.source);
    if (next === owner.source) return { matched: 1, changed: 0, target: owner.name };
    fs.writeFileSync(owner.file, next, "utf8");
    return { matched: 1, changed: 1, target: owner.name };
  }
  if (owners.length === 0 && patched.length === 1 && patched[0].source.includes("prewarmConversation")) {
    // An already patched combined owner keeps the descriptor idempotent.
    applyMainRoutingPatch(patched[0].source);
    return { matched: 1, changed: 0, target: patched[0].name };
  }

  // Current 26.1215 builds split AppServerClient.sendRequest into a chunk
  // loaded directly by the app-server host bundle while keeping prewarm and
  // preference writes in the host entry. Bind the split send chunk strictly by
  // its reference inside the unique host owner and fail closed on duplicates,
  // stray markers, or half-patched split state.
  const splitHosts = owners.length === 0 ? allBundles.filter(({ source }) =>
    source.includes("prewarmConversation") &&
    (source.includes(PREWARM_GUARD) || splitHostAnchors(source).every((found) => found.length === 1))) : [];
  if (splitHosts.length === 1) {
    const host = splitHosts[0];
    const hostBase = host.name.replace(/\.js$/, "");
    const sendChunks = allBundles.filter(({ name, source }) => {
      if (name === host.name) return false;
      const chunkMatch = name.match(new RegExp(`^${hostBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)-([0-9a-f]+)\\.js$`));
      const referenced = host.source.includes(name) ||
        (chunkMatch != null && host.source.includes(`${chunkMatch[1]}:"${chunkMatch[2]}"`));
      return referenced && (source.includes(MARKER) || [...source.matchAll(SEND)].length === 1);
    });
    if (sendChunks.length === 1) {
      const sendChunk = sendChunks[0];
      const strayMarkers = allBundles.filter(({ name, source }) =>
        name !== host.name && name !== sendChunk.name &&
        (source.includes(MARKER) || source.includes(PREWARM_GUARD)));
      if (strayMarkers.length === 0) {
        const sendRes = applySendRoutingPatch(sendChunk.source);
        const hostRes = applyHostPreferenceRoutingPatch(host.source);
        if (sendRes.verified && hostRes.verified) {
          if (sendRes.changed !== hostRes.changed) {
            recordStrategy(GROUP, "none");
            return {
              matched: 0,
              changed: 0,
              reason: "Split Desktop app-server host routing patch is partially applied",
            };
          }
          if (sendRes.changed) {
            fs.writeFileSync(sendChunk.file, sendRes.source, "utf8");
            fs.writeFileSync(host.file, hostRes.source, "utf8");
            recordStrategy(GROUP, "upstream");
            return { matched: 1, changed: 1, target: `${host.name},${sendChunk.name}` };
          }
          recordStrategy(GROUP, "already-applied");
          return { matched: 1, changed: 0, target: `${host.name},${sendChunk.name}` };
        }
      }
    }
  }
  recordStrategy(GROUP, "none");
  return {
    matched: 0,
    changed: 0,
    reason: `Found ${owners.length} Desktop app-server host bundles instead of one`,
  };
}

module.exports = {
  CLOUD_PREWARM, PREWARM, PREWARM_GUARD,
  applyDesktopProviderMainRouting, applyMainRoutingPatch, skipLocalPrewarm,
};
