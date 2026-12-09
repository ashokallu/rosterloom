"use strict";

const { createDesktopProviderRuntime } = require("./runtime.js");
const { createDesktopAppsControl } = require("./apps-control.js");
const { SESSION_CACHE_PROVIDERS } = require("./session-cache-profiles.js");
const { applyDesktopProviderMainRouting } = require("./main-patch.js");
const { applyAppsFetchRoutePatch } = require("./apps-fetch-route.js");
const { applyPickerPatch, pickerState } = require("./picker-patch.js");
const appsUI = require("./apps-ui-patch.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const IDENT = "[A-Za-z_$][\\w$]*";
const escapeIdent = escapeRegExp;
const ROUTING_MARKER = "codexLinuxDesktopProviderRuntimeV1";
const RSPACK_ROUTING_MARKER = "codexLinuxDesktopProviderRspackV1";
const RSPACK_HOME = "__codexLinuxDesktopReadHomeV1";

function preferenceContract(source) {
  const models = [...source.matchAll(new RegExp(
    `writeModel\\((?<model>${IDENT}),(?<effort>${IDENT}),(?<profile>${IDENT})\\)\\{return (?<body>[^{};]+)\\}`, "g"))];
  const tiers = [...source.matchAll(new RegExp(
    `(?<client>${IDENT})\\.sendRequest\\(\\x60config/batchWrite\\x60,\\{edits:\\[\\{` +
    `keyPath:(?<profile>${IDENT})==null\\?\\x60service_tier\\x60:\\x60profiles\\.\\$\\{\\k<profile>\\}\\.service_tier\\x60,` +
    `value:(?<tier>${IDENT})\\?\\?\\x60default\\x60,mergeStrategy:\\x60upsert\\x60\\}\\],` +
    `filePath:null,expectedVersion:null,reloadUserConfig:!0\\}\\)`, "g"))];
  if (models.length !== 1 || tiers.length !== 1) return null;
  const model = models[0], tier = tiers[0];
  const escape = value => value.replace(/[$]/g, "\\$");
  const calls = [...model.groups.body.matchAll(new RegExp(
    `(?<client>${IDENT})\\.sendRequest\\(\\x60config/batchWrite\\x60,${IDENT}\\(` +
    `${escape(model.groups.model)},${escape(model.groups.effort)},${escape(model.groups.profile)}\\)\\)`, "g"))];
  if (calls.length !== 1 || calls[0].groups.client !== tier.groups.client) return null;
  const call = calls[0], client = call.groups.client;
  const modelBody = `${client}.getHostId()===\`local\`?${ROUTING_MARKER}.saveModelPreferences(${model.groups.model},${model.groups.effort},${model.groups.profile}):${call[0]}`;
  const tierHook = `(${client}.getHostId()===\`local\`?${ROUTING_MARKER}.saveServiceTierPreference(${tier.groups.tier},${tier.groups.profile}):${tier[0]})`;
  const owner = source.lastIndexOf("async writeServiceTier(", tier.index);
  if (owner < 0 || tier.index - owner > 1200 ||
      source.lastIndexOf("function ", tier.index) > owner ||
      ![call[0], modelBody].includes(model.groups.body)) return null;
  return { model, call: call[0], modelBody, tier: tier[0], tierHook };
}

function routingContract(source) {
  const rawRead = `this\\.sendConfigReadRequest\\(\\k<params>,\\k<options>\\)`;
  const send = [...source.matchAll(new RegExp(
    `async sendRequest\\((?<method>${IDENT}),(?<params>${IDENT}),(?<options>${IDENT})\\)` +
    `\\{if\\(this\\.dispatchMessage==null\\)throw Error\\(\`AppServerRequestClient is missing a message dispatcher\`\\);` +
    `(?<hook>[^{};]*;)?return \\k<method>===\`config/read\`\\?` +
    `(?<read>${rawRead}|${ROUTING_MARKER}\\.mergeConfigPreferences\\(await ${rawRead},this\\.hostId\\)):this\\.enqueueRequest\\(`,
    "g",
  ))];
  const prewarm = [...source.matchAll(new RegExp(
    `prewarmConversation\\((?<input>${IDENT}),(?<factory>${IDENT})\\)\\{` +
    `(?<hook>if\\(this\\.params\\.requestClient\\.hostId===\`local\`\\)return \\k<factory>\\[Symbol\\.dispose\\]\\?\\.\\(\\),Promise\\.resolve\\(null\\);)?` +
    `let ${IDENT}=this\\.getRequestedThreadHistoryMode\\(\`default\`\\);if\\(this\\.params\\.prewarmedThreadManager\\.hasPrewarmedThread\\(`,
    "g",
  ))];
  // File access now belongs to the request client's filesystem service. The
  // removed renderer read-file RPC is no longer a valid routing witness.
  const homes = [...source.matchAll(new RegExp(
    `async function (?<home>${IDENT})\\((?<host>${IDENT})\\)\\{if\\((?<bridge>${IDENT})\\?\\.executionPaths!=null\\)` +
    `return ${IDENT}\\(\\k<bridge>\\.executionPaths\\.readCodexHome\\(\\k<host>\\)\\);` +
    `throw Error\\(\`Execution paths are unavailable\`\\)\\}`, "g"))];
  const exportTail = /export\{[^{}]*\};?\s*(?:\/\/# sourceMappingURL=[^\n]*\s*)?$/u.exec(source);
  const preferences = preferenceContract(source);
  if (send.length !== 1 || prewarm.length !== 1 || homes.length !== 1 || !exportTail || !preferences) return null;
  return { send: send[0], prewarm: prewarm[0], home: homes[0].groups.home, exportTail: exportTail[0], preferences };
}

// Serialized into the renderer alongside the runtime. File-service failures
// do not preserve Node errno, so require an ancestor listing to prove absence.
async function readProviderFile(method, input, client) {
  if (method !== "read-file" || input?.params?.hostId !== "local" || client?.hostId !== "local") {
    throw Error("Desktop provider file access is unavailable");
  }
  const path = input.params.path;
  let file;
  try {
    file = await client.enqueueRequest("fs/readFile", { path });
  } catch (error) {
    for (let entryPath = path; entryPath.startsWith("/") && entryPath !== "/";) {
      const split = entryPath.lastIndexOf("/");
      const name = entryPath.slice(split + 1);
      const parent = entryPath.slice(0, split) || "/";
      let listing;
      try {
        listing = await client.enqueueRequest("fs/readDirectory", { path: parent });
      } catch {
        entryPath = parent;
        continue;
      }
      if (Array.isArray(listing?.entries) && listing.entries.every(entry =>
        typeof entry?.fileName === "string" && entry.fileName !== name &&
        (entryPath !== path || (entry.fileName !== "desktop-model-providers.json" &&
          entry.fileName !== "desktop-models.json")))) return { absent: true };
      break;
    }
    throw error;
  }
  return { contents: new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(file.dataBase64), c => c.charCodeAt(0))) };
}

function runtimeSource(home) {
  // The native execution-path API returns a path, whereas the runtime's
  // internal codex-home RPC consumes an object with that path as codexHome.
  return `\nvar ${appsUI.UI}=window.${appsUI.UI}=(${createDesktopAppsControl.toString()})({ deferUnknownTasks: true });\nvar ${ROUTING_MARKER}=window.${ROUTING_MARKER}=(${createDesktopProviderRuntime.toString()})({appsControl:${appsUI.UI},sessionCacheProviders:${JSON.stringify(SESSION_CACHE_PROVIDERS)},rpc:async(method,input,client)=>{if(method===\`codex-home\`)return{codexHome:await ${home}(input?.params?.hostId)};return (${readProviderFile.toString()})(method,input,client)}});\n`;
}

function rspackRoutingState(source) {
  if (!source.includes("__webpack_modules__={") || !source.includes("sendConfigReadRequest(") ||
      !source.includes("writeServiceTier(") || !source.includes("Execution paths are unavailable")) return null;
  if (source.includes(RSPACK_ROUTING_MARKER)) {
    return source.split(RSPACK_ROUTING_MARKER).length === 2 &&
      source.includes(`window.${RSPACK_HOME}=`) && source.includes("async sendAppServerExtensionRequest(") &&
      source.split(`window.${ROUTING_MARKER}.route(`).length === 3 &&
      source.includes(`window.${ROUTING_MARKER}.mergeConfigPreferences(`) &&
      source.includes(`window.${ROUTING_MARKER}.saveModelPreferences(`) &&
      source.includes(`window.${ROUTING_MARKER}.saveServiceTierPreference(`)
      ? { kind: "patched" } : null;
  }
  const modules = rspackModules(source);
  const sendPattern = /async sendRequest\((?<method>[\w$]+),(?<params>[\w$]+),(?<options>[\w$]+)(?:,(?<context>[\w$]+))?\)\{if\(null==this\.dispatchMessage\)throw Error\("AppServerRequestClient is missing a message dispatcher"\);return"config\/read"===\k<method>(?<contextGuard>&&null==\k<context>)?\?this\.sendConfigReadRequest\(\k<params>,\k<options>\):this\.enqueueRequest\(/g;
  const extensionPattern = /(?:async )?sendAppServerExtensionRequest\(\.\.\.\[(?<method>[\w$]+),(?<params>[\w$]+),(?<options>[\w$]+)\]\)\{if\(null==this\.dispatchMessage\)throw Error\("AppServerRequestClient is missing a message dispatcher"\);if\("thread\/start"===\k<method>\)\{let (?<request>[\w$]+)=\{\.\.\.\k<params>\.request,daybreakProgramPropagationEnrolled:\k<params>\.daybreakProgramPropagationEnrolled\};return this\.enqueueRequest\(\k<method>,\k<request>,\k<options>\)\}/g;
  const flattenedExtensionPattern = /(?:async )?sendAppServerExtensionRequest\(\.\.\.\[(?<method>[\w$]+),(?<params>[\w$]+),(?<options>[\w$]+)\]\)\{if\(null==this\.dispatchMessage\)throw Error\("AppServerRequestClient is missing a message dispatcher"\);if\("turn\/addUserMessage"!==\k<method>\)\{let\{request:(?<request>[\w$]+),\.\.\.(?<rest>[\w$]+)\}=\k<params>;return this\.enqueueRequest\(\k<method>,\{\.\.\.\k<request>,\.\.\.\k<rest>\},\k<options>\)\}/g;
  const prewarmPattern = /prewarmConversation\((?<input>[\w$]+),(?<factory>[\w$]+)\)\{let [\w$]+=this\.getRequestedThreadHistoryMode\("default"\);if\(this\.params\.prewarmedThreadManager\.hasPrewarmedThread\(/g;
  const modelPattern = /writeModel:\((?<model>[\w$]+),(?<effort>[\w$]+),(?<profile>[\w$]+)\)=>(?<client>[\w$]+)\.sendRequest\("config\/batchWrite",\(0,[\w$]+\.[\w$]+\)\(\k<model>,\k<effort>,\k<profile>\)\)/g;
  const tierPattern = /(?<client>[\w$]+)\.sendRequest\("config\/batchWrite",\{edits:\[\{keyPath:null==(?<profile>[\w$]+)\?"service_tier":`profiles\.\$\{\k<profile>\}\.service_tier`,value:(?<tier>[\w$]+)\?\?"default",mergeStrategy:"upsert"\}\],filePath:null,expectedVersion:null,reloadUserConfig:!0\}\)/g;
  const homePattern = /async function (?<home>[\w$]+)\((?<host>[\w$]+)\)\{if\([\w$]+\.appServices\?\.executionPaths!=null\)return\(0,[\w$]+\.[\w$]+\)\([\w$]+\.appServices\.executionPaths\.readCodexHome\(\k<host>\)\);throw Error\("Execution paths are unavailable"\)\}/g;
  const collect = pattern => modules.flatMap(module => [...module.body.matchAll(pattern)].map(match => ({ module, match })));
  const sends = collect(sendPattern), extensions = [...collect(extensionPattern), ...collect(flattenedExtensionPattern)], prewarms = collect(prewarmPattern), models = collect(modelPattern),
    tiers = collect(tierPattern), homes = collect(homePattern);
  if ([sends, extensions, prewarms, models, tiers, homes].some(entries => entries.length !== 1) ||
      Boolean(sends[0].match.groups.context) !== Boolean(sends[0].match.groups.contextGuard) ||
      sends[0].module !== extensions[0].module ||
      models[0].match.groups.client !== tiers[0].match.groups.client || models[0].module !== tiers[0].module ||
      models[0].module !== prewarms[0].module ||
      tiers[0].module.body.lastIndexOf("async writeServiceTier(", tiers[0].match.index) < 0) return null;
  return { kind: "current", sends, extensions, prewarms, models, tiers, homes };
}

function applyRspackRoutingPatch(source, state) {
  const edits = new Map(), add = (module, before, after) => {
    const body = edits.get(module) ?? module.body;
    if (body.split(before).length !== 2) throw Error("Desktop provider rspack anchor changed");
    edits.set(module, body.replace(before, () => after));
  };
  const { module: sendModule, match: send } = state.sends[0], sg = send.groups;
  const read = `this.sendConfigReadRequest(${sg.params},${sg.options})`;
  const sendHook = `${sg.params}=await window.${ROUTING_MARKER}.route(${sg.method},${sg.params},this.hostId,this);`;
  add(sendModule, send[0], send[0].replace(";return", `;${sendHook}return`)
    .replace(read, `window.${ROUTING_MARKER}.mergeConfigPreferences(await ${read},this.hostId)`));
  const { module: extensionModule, match: extension } = state.extensions[0], eg = extension.groups;
  // The runtime owns the list of task methods, so the seam cannot drift from
  // it. A creation method the seam skipped would keep upstream's own task
  // configuration and would record no choice for the task.
  const extensionHook = `if(window.${ROUTING_MARKER}.routes(${eg.method}))${eg.request}=await window.${ROUTING_MARKER}.route(${eg.method},${eg.request},this.hostId,this);`;
  const extensionBody = eg.rest
    ? extension[0].replace(`return this.enqueueRequest(${eg.method},{...${eg.request},...${eg.rest}},${eg.options})`,
      `let codexLinuxExtensionRequest={...${eg.request},...${eg.rest}};if(window.${ROUTING_MARKER}.routes(${eg.method}))codexLinuxExtensionRequest=await window.${ROUTING_MARKER}.route(${eg.method},codexLinuxExtensionRequest,this.hostId,this);return this.enqueueRequest(${eg.method},codexLinuxExtensionRequest,${eg.options})`)
    : extension[0].replace(`return this.enqueueRequest(${eg.method},${eg.request},${eg.options})`, `${extensionHook}return this.enqueueRequest(${eg.method},${eg.request},${eg.options})`);
  add(extensionModule, extension[0], extensionBody.replace(/^(?:async )?sendAppServerExtensionRequest\(/, "async sendAppServerExtensionRequest("));
  const { module: prewarmModule, match: prewarm } = state.prewarms[0];
  add(prewarmModule, prewarm[0], prewarm[0].replace("{let ",
    `{if(this.params.requestClient.hostId==="local")return ${prewarm.groups.factory}[Symbol.dispose]?.(),Promise.resolve(null);let `));
  const { module: modelModule, match: model } = state.models[0], mg = model.groups;
  const originalCall = model[0].slice(model[0].indexOf("=>") + 2);
  add(modelModule, model[0], `writeModel:(${mg.model},${mg.effort},${mg.profile})=>${mg.client}.getHostId()==="local"?` +
    `window.${ROUTING_MARKER}.saveModelPreferences(${mg.model},${mg.effort},${mg.profile}):${originalCall}`);
  const { module: tierModule, match: tier } = state.tiers[0], tg = tier.groups;
  add(tierModule, tier[0], `(${tg.client}.getHostId()==="local"?window.${ROUTING_MARKER}.saveServiceTierPreference(${tg.tier},${tg.profile}):${tier[0]})`);
  const { module: homeModule, match: home } = state.homes[0];
  const homeBody = edits.get(homeModule) ?? homeModule.body;
  edits.set(homeModule, homeBody.slice(0, -1) + `;window.${RSPACK_HOME}=${home.groups.home};}`);
  let patched = source;
  for (const [module, body] of [...edits.entries()].sort((a, b) => b[0].start - a[0].start))
    patched = patched.slice(0, module.start) + body + patched.slice(module.end);
  return patched + `\n/*${RSPACK_ROUTING_MARKER}*/` + runtimeSource(`window.${RSPACK_HOME}`);
}

function routingState(source) {
  const contract = routingContract(source);
  if (!contract) return null;
  const { send, prewarm, home, exportTail, preferences } = contract;
  const hook = `${send.groups.params}=await ${ROUTING_MARKER}.route(${send.groups.method},${send.groups.params},this.hostId,this);`;
  const prewarmHook = `if(this.params.requestClient.hostId===\`local\`)return ${prewarm.groups.factory}[Symbol.dispose]?.(),Promise.resolve(null);`;
  const generated = runtimeSource(home);
  const read = `this.sendConfigReadRequest(${send.groups.params},${send.groups.options})`;
  const readHook = `${ROUTING_MARKER}.mergeConfigPreferences(await ${read},this.hostId)`;
  if (source.includes(ROUTING_MARKER)) {
    if (send.groups.hook !== hook || prewarm.groups.hook !== prewarmHook ||
        send.groups.read !== readHook || preferences.model.groups.body !== preferences.modelBody ||
        source.split(preferences.tierHook).length !== 2 ||
        source.split(generated).length !== 2 ||
        source.indexOf(generated) + generated.length > source.length - exportTail.length) return null;
    const remainder = source.replace(generated, "").replace(hook, "").replace(prewarmHook, "")
      .replace(readHook, read).replace(preferences.modelBody, preferences.call).replace(preferences.tierHook, preferences.tier);
    const reasoning = reasoningState(remainder);
    return (reasoning?.kind === "patched" ? reasoning.plain : remainder).includes(ROUTING_MARKER)
      ? null : { kind: "patched", contract };
  }
  return send.groups.hook || prewarm.groups.hook || send.groups.read !== read ? null
    : { kind: "current", contract, hook, prewarmHook, generated, read, readHook };
}

function applyRoutingPatch(source) {
  const rspack = rspackRoutingState(source);
  if (rspack) {
    recordStrategy("desktop-provider-routing", rspack.kind === "current" ? "upstream" : "already-applied");
    return rspack.kind === "current" ? applyRspackRoutingPatch(source, rspack) : source;
  }
  const state = routingState(source);
  recordStrategy("desktop-provider-routing", state?.kind === "current" ? "upstream" :
    state?.kind === "patched" ? "already-applied" : "none");
  if (state?.kind !== "current") return source;
  const { contract, hook, prewarmHook, generated, read, readHook } = state;
  const { send, prewarm, preferences } = contract;
  const patched = source
    .replace(send[0], send[0].replace("return ", hook + "return ").replace(read, readHook))
    .replace(prewarm[0], prewarm[0].replace("{let ", `{${prewarmHook}let `))
    .replace(preferences.model[0], preferences.model[0].replace(preferences.call, preferences.modelBody))
    .replace(preferences.tier, preferences.tierHook);
  // Other enabled features resolve native bindings from this final export
  // clause. Keep it last, including any source-map trailer.
  return patched.slice(0, -contract.exportTail.length) + generated + contract.exportTail;
}

// Official 26.1204 projects turn items through a context object that carries
// the turn (`{turn,options,items,stream,...}`); the reasoning case no longer
// binds the turn itself, so the hook hoists it from that context. The
// visibility predicate still receives the turn as `conversationTurn`.
const REASONING_TURN = "codexLinuxReasoningTurn";

function rspackProjectionReasoningState(source, hooks, plainWithHoist) {
  const hoist = `,turn:${REASONING_TURN}}=`;
  const plain = plainWithHoist.replaceAll(hoist, "}=");
  const heads = [...plain.matchAll(new RegExp(
    `function\\((?<ctx>${IDENT}),(?<item>${IDENT}),(?<pos>${IDENT})\\)\\{let\\{items:${IDENT},options:\\{projectionBudget:(?<budget>${IDENT})\\},` +
    `stream:\\{liveTailIndex:${IDENT}\\}\\}=\\k<ctx>;switch\\(\\k<item>\\.type\\)\\{`, "g"))];
  const cases = [...plain.matchAll(new RegExp(
    `case"reasoning":\\{let\\{index:${IDENT}\\}=(?<pos>${IDENT});if\\((?<budget>${IDENT})\\?\\.fits\\((?<item>${IDENT})\\.summary\\)===!1\\)return;` +
    `let ${IDENT}=\\(0,(?<format>${IDENT}\\.${IDENT})\\)\\(\\k<item>\\.summary\\);`, "g"))];
  const visibleHeads = [...plain.matchAll(new RegExp(
    `function\\((?<item>${IDENT}),\\{conversationTurn:(?<turn>${IDENT}),isBackgroundSubagentsEnabled:${IDENT}\\}\\)\\{var (?<alias>${IDENT});return `, "g"))];
  if (heads.length !== 1 || cases.length !== 1 || visibleHeads.length !== 1) return null;
  const [head] = heads, [render] = cases, [visibleHead] = visibleHeads;
  if (head.groups.item !== render.groups.item || head.groups.pos !== render.groups.pos || head.groups.budget !== render.groups.budget) return null;
  const renderOpen = head.index + head[0].indexOf("{"), renderEnd = findMatchingBrace(plain, renderOpen);
  if (renderEnd < 0 || render.index < renderOpen || render.index > renderEnd) return null;
  const visibleOpen = head.index === visibleHead.index ? -1 : visibleHead.index + visibleHead[0].lastIndexOf("{var ");
  const visibleEnd = findMatchingBrace(plain, visibleOpen);
  if (visibleOpen < 0 || visibleEnd < 0) return null;
  const { item: visibleItem, turn, alias } = visibleHead.groups;
  const tails = [...plain.slice(visibleOpen, visibleEnd).matchAll(new RegExp(
    `"reasoning"===\\(${escapeIdent(alias)}=${escapeIdent(visibleItem)}\\)\\.type\\?\\(0,(?<format>${IDENT}\\.${IDENT})\\)\\(${escapeIdent(alias)}\\.summary\\)\\.length>0:`, "g"))];
  if (tails.length !== 1 || tails[0].groups.format !== render.groups.format || plain.split(tails[0][0]).length !== 2) return null;
  const hook = (item, turnName) => `window.${ROUTING_MARKER}.reasoningParts(${item},${turnName})`;
  const patched = plain
    .replace(head[0], head[0].replace(`}=${head.groups.ctx};`, `${hoist}${head.groups.ctx};`))
    .replace(render[0], render[0].replaceAll(`${render.groups.item}.summary`, hook(render.groups.item, REASONING_TURN)))
    .replace(tails[0][0], tails[0][0].replace(`${alias}.summary`, hook(alias, turn)));
  if (hooks.length === 0) return { kind: "current", patched };
  return hooks.length === 3 && source === patched ? { kind: "patched", plain } : null;
}

function reasoningState(source) {
  if (source.includes("__webpack_modules__={")) {
    const call = new RegExp(`window\\.${ROUTING_MARKER}\\.reasoningParts\\((${IDENT}),(${IDENT})\\)`, "g");
    const hooks = [...source.matchAll(call)], plain = source.replace(call, "$1.summary");
    const render = [...plain.matchAll(new RegExp(
      `case"reasoning":\\{if\\((?<budget>${IDENT})\\?\\.fits\\((?<item>${IDENT})\\.summary\\)===!1\\)break;` +
      `let ${IDENT}="inProgress"===(?<turn>${IDENT})\\.status&&${IDENT}>=0&&${IDENT}===${IDENT},` +
      `${IDENT}=\\(0,(?<format>${IDENT}\\.${IDENT})\\)\\(\\k<item>\\.summary\\);`, "g"))];
    const visible = [...plain.matchAll(new RegExp(
      `function(?: ${IDENT})?\\((?<item>${IDENT}),\\{conversationTurn:(?<turn>${IDENT}),(?:isAeonThread:${IDENT},)?` +
      `isBackgroundSubagentsEnabled:${IDENT}\\}\\)\\{let ${IDENT}=\\k<turn>\\.status;switch\\(\\k<item>\\.type\\)\\{` +
      `[^{}]{0,1200}case"reasoning":return\\(0,(?<format>${IDENT}\\.${IDENT})\\)\\(\\k<item>\\.summary\\)\\.length>0;`, "g"))];
    if (render.length === 0 && visible.length === 0) return rspackProjectionReasoningState(source, hooks, plain);
    if (render.length !== 1 || visible.length !== 1 || render[0].groups.format !== visible[0].groups.format) return null;
    let patched = plain;
    for (const match of [render[0], visible[0]]) {
      const { item, turn } = match.groups;
      patched = patched.replace(match[0], match[0].replaceAll(`${item}.summary`, `window.${ROUTING_MARKER}.reasoningParts(${item},${turn})`));
    }
    if (hooks.length === 0) return { kind: "current", patched };
    return hooks.length === 3 && source === patched ? { kind: "patched", plain } : null;
  }
  const call = new RegExp(`${ROUTING_MARKER}\\.reasoningParts\\((${IDENT}),(${IDENT})\\)`, "g");
  const hooks = [...source.matchAll(call)];
  const plain = source.replace(call, "$1.summary");
  const render = [...plain.matchAll(new RegExp(
    `case\`reasoning\`:\\{if\\((?<budget>${IDENT})\\?\\.fits\\((?<item>${IDENT})\\.summary\\)===!1\\)break;` +
    `let ${IDENT}=(?<turn>${IDENT})\\.status===\`inProgress\`&&(?<latest>${IDENT})>=0&&${IDENT}===\\k<latest>,` +
    `${IDENT}=(?<format>${IDENT})\\(\\k<item>\\.summary\\);`, "g"))];
  const visible = [...plain.matchAll(new RegExp(
    `function ${IDENT}\\((?<item>${IDENT}),\\{conversationTurn:(?<turn>${IDENT}),isAeonThread:${IDENT},` +
    `isBackgroundSubagentsEnabled:${IDENT}\\}\\)\\{let ${IDENT}=\\k<turn>\\.status;switch\\(\\k<item>\\.type\\)\\{` +
    `[^{}]{0,1000}case\`reasoning\`:return (?<format>${IDENT})\\(\\k<item>\\.summary\\)\\.length>0;`, "g"))];
  if (render.length !== 1 || visible.length !== 1 || render[0].groups.format !== visible[0].groups.format) return null;
  let patched = plain;
  for (const match of [render[0], visible[0]]) {
    const { item, turn } = match.groups;
    patched = patched.replace(match[0], match[0].replaceAll(`${item}.summary`, `${ROUTING_MARKER}.reasoningParts(${item},${turn})`));
  }
  if (hooks.length === 0) return { kind: "current", patched };
  return hooks.length === 3 && source === patched ? { kind: "patched", plain } : null;
}

function applyReasoningPatch(source) {
  const state = reasoningState(source);
  recordStrategy("desktop-provider-reasoning", state?.kind === "current" ? "upstream" :
    state?.kind === "patched" ? "already-applied" : "none");
  return state?.kind === "current" ? state.patched : source;
}

// One asset descriptor owns the atomic routing insertion set. Enabled-feature
// enforcement makes a missing, ambiguous or partial contract reject the build.
const descriptors = [
  {
    id: "desktop-provider-routing", phase: "webview-asset", order: 20650,
    ciPolicy: "optional", pattern: /^(?:app-initial-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: (source) => routingState(source) != null || rspackRoutingState(source) != null,
    missingDescription: "Desktop request routing, prewarm and preference owners", apply: applyRoutingPatch,
  },
  {
    id: "desktop-provider-reasoning", phase: "webview-asset", order: 20651,
    ciPolicy: "optional", pattern: /^(?:app-initial-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: (source) => reasoningState(source) != null,
    missingDescription: "Desktop reasoning projection and visibility owners", apply: applyReasoningPatch,
  },
  {
    id: "desktop-provider-picker-default", phase: "webview-asset", order: 20652,
    ciPolicy: "optional", pattern: /^(?:app-initial-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: (source) => pickerState(source) != null,
    missingDescription: "Desktop configured default and draft model picker", apply: applyPickerPatch,
  },
  {
    // The AppServerManager the Desktop routes through now lives in the
    // app-server host utility process, so this owner is an extracted-app
    // descriptor instead of a main-process chunk descriptor.
    id: "desktop-provider-main-routing", phase: "extracted-app:pre-webview", order: 20649,
    ciPolicy: "optional", apply: applyDesktopProviderMainRouting,
    targetSummary: "current Desktop app-server host bundle",
    status: (result, warnings) => {
      if (result?.matched !== 1) {
        return {
          status: "skipped-optional",
          reason: result?.reason ?? warnings[0] ?? null,
        };
      }
      return result.changed === 1 ? "applied" : "already-applied";
    },
  },
  {
    id: "desktop-apps-fetch-route", phase: "main-bundle", order: 20647,
    ciPolicy: "optional", apply: applyAppsFetchRoutePatch,
  },
  ...appsUI.descriptors,
];

module.exports = { applyRoutingPatch, applyReasoningPatch, routingContract, descriptors };
