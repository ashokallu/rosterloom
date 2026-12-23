"use strict";

const path = require("node:path");
const { createWebviewAssetEdits, listWebviewScriptAssets, stageCodexRequestWebviewAsset } = require("./assets.js");
const { findRspackTerminalExports } = require("./rspack-terminal.js");
const { rspackModules, validateChunkSyntax } = require("./rspack-modules.js");
const { braceDepthAt, findMatchingBrace } = require("./minified-js.js");

const ID = "[A-Za-z_$][\\w$]*";
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const all = (source, pattern) => [...source.matchAll(pattern)];
const count = (source, needle) => source.split(needle).length - 1;

// Consume a wrapper that provably awaits its declared callback, through its
// closing brace. Matching the whole body leaves no room for a nested function,
// shadowing binding, earlier exit or hoisted override. Two bodies qualify: a
// direct forward, and the signed telemetry wrapper.
function consumeAwaitingWrapper(step, block) {
  const head = step(`;return await async function\\(\\{(?:scope:(?<scope>${ID}),hostId:(?<host>${ID}),` +
    `tool:(?<tool>${ID}),)?isCancelled:${ID}\\},(?<run>${ID})\\)\\{`);
  if (!head) return false;
  const { scope, host, tool, run } = head.groups, invoke = escape(run);
  if (!tool) return Boolean(step(`return await ${invoke}\\(\\)\\}`));
  const name = escape(tool);
  const started = step(`if\\(null==${name}\\)return ${invoke}\\(\\(\\)=>\\{\\}\\);` +
    `let (?<facts>${ID})=\\{tool:${name},artifact_backing:"pages"\\},${ID}=performance\\.now\\(\\),` +
    `(?<outcome>${ID})="not_completed",(?<handled>${ID})=!1,(?<owner>${ID})=${ID}\\.${ID}\\(${escape(host)}\\);` +
    `${ID}\\.${ID}\\(${escape(scope)},\\k<owner>,"codex_artifacts","tool_call_started",\\k<facts>\\);`);
  if (!started) return false;
  const { outcome, handled, owner } = started.groups;
  return Boolean(step(`try\\{let (?<value>${ID})=await ${invoke}\\((?<result>${ID})=>` +
      `\\{${escape(outcome)}=\\k<result>\\.success\\?"succeeded":"failed"\\},${escape(owner)}\\);` +
      `return ${escape(handled)}=null!=\\k<value>,\\k<value>\\}` +
      `catch\\(${ID}\\)\\{`) && block() && step("finally\\{") && block() && step("\\}"));
}

// The signed claim handler returns unless it wins the claim, builds its cancel
// probe, then hands one callback to a wrapper proven to await it. Only a load at the
// head of that callback is on the claim's successful continuation. Each step
// matches at an exact position, so a neighbouring function can never qualify.
function claimContinuationLoadsDispatcher({ module, match }, executionId) {
  const body = module.body, loader = module.params[2];
  if (!loader) return false;
  const guard = new RegExp(`if\\((${ID})\\?\\.aborted\\|\\|null!=(${ID})\\.appServices\\.dynamicToolCalls&&` +
    `!await \\2\\.appServices\\.dynamicToolCalls\\.$`).exec(body.slice(Math.max(0, match.index - 300), match.index));
  if (!guard) return false;
  let at = match.index + match[0].length;
  const step = source => {
    const pattern = new RegExp(source, "y");
    pattern.lastIndex = at;
    const found = pattern.exec(body);
    if (found) at = pattern.lastIndex;
    return found;
  };
  // Skip the block whose opening brace the previous step consumed.
  const block = () => {
    const open = at - 1, close = findMatchingBrace(body, open);
    if (close < 0) return false;
    at = close + 1;
    return true;
  };
  const cancel = step(`\\|\\|${escape(guard[1])}\\?\\.aborted\\)return null;let (${ID})=async\\(\\)=>\\{`);
  if (!cancel || !block()) return false;
  if (!consumeAwaitingWrapper(step, block)) return false;
  const callback = step(`\\(\\{[^{};]{0,600}isCancelled:${escape(cancel[1])}\\},async\\((${ID}),(${ID})\\)=>\\{`);
  if (!callback) return false;
  const chunk = `${escape(loader)}\\.e\\(\\d+\\)`;
  // The dispatcher chunk is loaded either as one grouped chunk request or as a
  // single owned chunk request. Both must resolve through this module's own
  // loader and require the owned execution module; a foreign loader, a foreign
  // require or another module stays refused.
  const load = step(`let (${ID});try\\{\\(\\{executeDynamicToolCallRequest:\\1\\}=await ` +
    `(?:Promise\\.all\\(\\[${chunk}(?:,${chunk})*\\]\\)|${chunk})\\.then\\(\\(\\)=>` +
    `${escape(loader)}\\(${escape(JSON.stringify(executionId))}\\)\\)\\)\\}catch\\(${ID}\\)\\{`);
  if (!load || [callback[1], callback[2], load[1]].includes(loader) || !block()) return false;
  return Boolean(step(`return await ${escape(cancel[1])}\\(\\)\\?null:${escape(load[1])}\\(${ID},\\{`) &&
    block() && step(`\\)\\}\\)`));
}

function patchRspackNativeTools(extractedDir, api) {
  const definitionsFn = api.definitionsFn ?? "codexLinuxAcpToolDefinitions";
  const namesFn = api.namesFn ?? "codexLinuxAcpToolNames";
  if (!/^codexLinux[A-Za-z0-9_$]+ToolDefinitions$/.test(definitionsFn) ||
      !/^codexLinux[A-Za-z0-9_$]+ToolNames$/.test(namesFn))
    return { matched: 0, changed: 0, reason: "native tool runtime names invalid" };
  const root = path.join(extractedDir, "webview", "assets");
  const pending = createWebviewAssetEdits(root);
  const assets = listWebviewScriptAssets(extractedDir).map(name => ({ name, source: pending.read(name) }))
    .filter(asset => asset.source.includes("Read the current app terminal output") ||
      asset.source.includes("executeDynamicToolCallRequest:"));
  if (!assets.length) return null;
  let request;
  if (api.TOOL_ACTIONS.length > 0) {
    try { request = stageCodexRequestWebviewAsset(root, pending); }
    catch { return { matched: 0, changed: 0, reason: "host request module not isolated" }; }
    const shared = assets.find(asset => asset.name === request.assetName);
    if (shared) shared.source = pending.read(shared.name);
  }
  const modules = assets.flatMap(asset => rspackModules(asset.source).map(module => ({ ...module, asset })));
  const terminals = modules.filter(module => module.body.includes('"read_thread_terminal"') &&
    module.body.includes("Read the current app terminal output"));
  const executions = modules.filter(module => /executeDynamicToolCallRequest:\(\)=>/.test(module.body));
  if (terminals.length !== 1 || executions.length !== 1)
    return { matched: 0, changed: 0, reason: "native terminal or dispatcher module not unique" };
  const terminal = terminals[0], execution = executions[0];
  const terminalExports = findRspackTerminalExports(terminal);
  if (!terminalExports) return { matched: 0, changed: 0, reason: "native terminal exports unavailable" };
  const { schemaExport, nameExport } = terminalExports;
  const importFor = module => module.params[2] ? all(module.body,
    new RegExp(`(?<![\\w$])(${ID})=${escape(module.params[2])}\\(${JSON.stringify(terminal.id)}\\)`, "g")) : [];
  // The advertised tool list spreads either the exported definition itself or
  // that definition's `definition` member. Exactly one of those anchors may
  // exist in a module that imports the terminal, so the list builder stays
  // unique and an unrelated reader of the same export cannot qualify.
  const listAnchors = alias => [`,${alias}.${schemaExport},...`, `,${alias}.${schemaExport}.definition,...`];
  const initialCandidates = modules.flatMap(module => importFor(module).flatMap(match => {
    const anchors = listAnchors(match[1]).filter(anchor => module.body.includes(anchor));
    return anchors.length === 1 ? [{ module, listAnchor: anchors[0] }] : [];
  }));
  const execImports = importFor(execution);
  if (initialCandidates.length !== 1 || execImports.length !== 1)
    return { matched: 0, changed: 0, reason: "native terminal imports not unique" };
  const { module: initial, listAnchor } = initialCandidates[0], execAlias = execImports[0][1];
  const already = [initial, execution].map(module => module.body.includes(api.PATCH_MARKER));
  if (already.some(Boolean) && !already.every(Boolean))
    return { matched: 0, changed: 0, reason: "partial native agent tools patch" };
  const terminalRef = `${execAlias}.${nameExport}`;
  // The eager names are the Set that the tool-list builder receives as
  // eagerToolNames. The terminal tool is no longer one of its members, so the
  // consumer names the set instead of a member proving it.
  const eagerRefs = all(initial.body, new RegExp(`eagerToolNames:(${ID})(?=[,}])`, "g"));
  const eager = eagerRefs.length === 1 ? all(initial.body, new RegExp(
    `(?<![\\w$.])(${escape(eagerRefs[0][1])})=new Set\\(\\[([^\\]]{0,8000})\\]\\)`, "g")) : [];
  const allow = all(execution.body, /([A-Za-z_$][\w$]*)=new Set\(\[([^\]]{0,8000})\]\)/g)
    .filter(match => match[2].split(",").includes(terminalRef));
  // The dispatcher receives the server request params directly and reads the
  // tool off them, so the dispatch switch is identified by the terminal tool
  // case it contains instead of by the variable it switches on. The request
  // fields reach it either through its own parameter object, or through a
  // first parameter it destructures once at the head of its body. Both heads
  // must expose the same fields, and exactly one dispatcher may match.
  const requestFields = `scope:(?<scope>${ID}),params:(?<params>${ID}),hostId:(?<host>${ID}),` +
    `queryClient:${ID},signal:(?<signal>${ID}),transport:${ID}(?:,callerSource:${ID}=["\`][^"\`]+["\`])?`;
  const dispatcher = [
    new RegExp(`async function (?<name>${ID})\\(\\{${requestFields}\\}` +
      `(?:,\\{[^{}()]{0,600}\\})?\\)\\{let (?:${ID},)*\\{threadId:(?<thread>${ID})\\}=\\k<params>[,;]`, "g"),
    new RegExp(`async function (?<name>${ID})\\((?<request>${ID}),\\{[^{}()]{0,600}\\}\\)` +
      `\\{let (?:${ID},)*\\{${requestFields}\\}=\\k<request>,\\{threadId:(?<thread>${ID})\\}=\\k<params>[,;]`, "g"),
  ].flatMap(pattern => all(execution.body, pattern));
  const cases = all(execution.body, new RegExp(`case ${escape(terminalRef)}:\\{(?:var ${ID}(?:,${ID})*;)?let ${ID}=${ID}\\.${ID}\\((${ID})\\);(${ID})=await`, "g"));
  if (eager.length !== 1 || allow.length !== 1 || dispatcher.length !== 1 || cases.length !== 1 ||
      cases[0][1] !== dispatcher[0].groups.thread ||
      !execution.body.includes(`executeDynamicToolCallRequest:()=>${dispatcher[0].groups.name}`))
    return { matched: 0, changed: 0, reason: "native dispatcher anchors unavailable" };
  const dispatchOpen = dispatcher[0].index + dispatcher[0][0].lastIndexOf("{let ");
  const dispatchEnd = findMatchingBrace(execution.body, dispatchOpen);
  // The dispatch switch is the one the terminal tool case sits directly in,
  // so the case proves the switch instead of the switched variable.
  const switches = all(execution.body, new RegExp(`switch\\((?<expression>${ID}(?:\\.${ID})?)\\)\\{`, "g"))
    .filter(match => {
      const open = match.index + match[0].length - 1, end = findMatchingBrace(execution.body, open);
      return match.index > dispatchOpen && match.index < dispatchEnd && end > cases[0].index && end < dispatchEnd &&
        braceDepthAt(execution.body, dispatchOpen, match.index) > 0 &&
        braceDepthAt(execution.body, open, cases[0].index) === 1;
    });
  if (switches.length !== 1)
    return { matched: 0, changed: 0, reason: "native dispatcher switch unavailable" };
  const switchOpen = switches[0].index + switches[0][0].length - 1;
  const claims = modules.flatMap(module => all(module.body, /tryClaimExecution\(\{callId:([A-Za-z_$][\w$]*)\.callId,hostId:([A-Za-z_$][\w$]*),threadId:([A-Za-z_$][\w$]*),turnId:\1\.turnId\}\)/g)
    .map(match => ({ module, match })));
  const dispatcherReferences = modules.reduce((total, module) => total + count(module.body, JSON.stringify(execution.id)), 0);
  if (claims.length !== 1 || dispatcherReferences !== 1 || !claimContinuationLoadsDispatcher(claims[0], execution.id))
    return { matched: 0, changed: 0, reason: "native dispatcher claim unavailable" };
  let requestExportName, requestBinding, requestLoader;
  if (request) {
    const loader = execution.params[2];
    const bindings = all(execution.body, new RegExp(`(?<![\\w$])(${ID})=${escape(loader)}\\(${JSON.stringify(request.moduleId)}\\)`, "g"));
    requestExportName = request.exportName;
    if (bindings.length === 1) requestBinding = bindings[0][1];
    else if (bindings.length === 0 && request.ipcAdapter) {
      requestLoader = `${loader}.e(${request.chunkId}).then(()=>${loader}(${JSON.stringify(request.moduleId)}))`;
    } else return { matched: 0, changed: 0, reason: "host request binding unavailable" };
  }
  const routes = Object.fromEntries(api.TOOL_ACTIONS.map(action => [action, api.ROUTES[action]]));
  if (Object.values(routes).some(route => typeof route !== "string")) return { matched: 0, changed: 0, reason: "host routes unavailable" };
  const dispatch = dispatcher[0].groups;
  const context = `{threadId:${dispatch.thread},turnId:${dispatch.params}.turnId,hostId:${dispatch.host},callId:${dispatch.params}.callId,signal:${dispatch.signal}}`;
  const definitions = api.toolRuntimeSource({ routes, parts: "definitions" });
  const runtime = api.toolRuntimeSource({ routes, parts: "dispatch", requestBinding, requestExportName, requestLoader });
  const injected = api.injectedToolCases(cases[0][2], dispatch.params, context);
  const snippets = injected.split(/(?=case `)/).filter(Boolean);
  const labels = [...injected.matchAll(/case `([^`]+)`:/g)].map(match => match[1]);
  const advertised = api.toolNames ?? [...definitions.matchAll(/\{name:"(acp_[a-z_]+)",description:/g)].map(match => match[1]);
  if (!Array.isArray(advertised) || !advertised.length || labels.length !== advertised.length ||
      snippets.length !== labels.length || new Set(labels).size !== labels.length ||
      labels.some(label => !advertised.includes(label) || !/^[a-z][a-z0-9_]*$/.test(label) ||
        count(definitions, `{name:"${label}",description:`) !== 1))
    return { matched: 0, changed: 0, reason: "native tool definitions and cases disagree" };
  const contributions = () => {
    const at = initial.body.indexOf(listAnchor);
    if (at < 0 || count(initial.body, listAnchor) !== 1) return null;
    return /^(?:codexLinux[A-Za-z0-9_$]+ToolDefinitions\(\),\.\.\.)*/.exec(initial.body.slice(at + listAnchor.length))[0];
  };
  if (already.every(Boolean)) {
    const list = contributions();
    const complete = count(initial.body, api.PATCH_MARKER) === 1 && count(execution.body, api.PATCH_MARKER) === 1 &&
      count(initial.body, definitions) === 1 && count(execution.body, runtime) === 1 &&
      list !== null && count(list, `${definitionsFn}(),...`) === 1 &&
      count(eager[0][2], `...${definitionsFn}().map(x=>x.name)`) === 1 &&
      count(allow[0][2], `...${namesFn}()`) === 1 &&
      snippets.every(snippet => count(execution.body, snippet) === 1 &&
        braceDepthAt(execution.body, switchOpen, execution.body.indexOf(snippet)) === 1) &&
      labels.every(label => count(execution.body, `case \`${label}\`:`) === 1);
    return complete ? { matched: 2, changed: pending.commit() } :
      { matched: 0, changed: 0, reason: "incomplete native agent tools patch" };
  }
  const list = contributions();
  if (list === null || labels.some(label => count(execution.body, `case \`${label}\`:`) !== 0) ||
      count(initial.body, `${definitionsFn}(`) || count(execution.body, `${namesFn}(`))
    return { matched: 0, changed: 0, reason: "native tool contribution conflicts with existing code" };
  const retained = api.appendAfterExisting === true ? list : "";
  let initialBody = initial.body.replace(listAnchor + retained, () => listAnchor + retained + `${definitionsFn}(),...`);
  initialBody = initialBody.replace(eager[0][0], () => `${eager[0][1]}=new Set([${eager[0][2]},...${definitionsFn}().map(x=>x.name)])`);
  initialBody = initialBody.slice(0, -1) + ";" + definitions + "}";
  let executionBody = execution.body.replace(allow[0][0], () => `${allow[0][1]}=new Set([${allow[0][2]},...${namesFn}()])`);
  executionBody = executionBody.replace(`case ${terminalRef}:`, () => injected + `case ${terminalRef}:`);
  executionBody = executionBody.slice(0, -1) + ";" + runtime + "}";
  const grouped = new Map();
  for (const [module, body] of [[initial, initialBody], [execution, executionBody]]) {
    if (!grouped.has(module.asset.name)) grouped.set(module.asset.name, { ...module.asset, edits: [] });
    grouped.get(module.asset.name).edits.push({ start: module.start, end: module.end, body });
  }
  const writes = [...grouped.values()];
  for (const asset of writes) {
    asset.next = asset.source;
    for (const edit of asset.edits.sort((a, b) => b.start - a.start))
      asset.next = asset.next.slice(0, edit.start) + edit.body + asset.next.slice(edit.end);
    validateChunkSyntax(asset.next, asset.name);
    pending.stage(asset.name, asset.source, asset.next);
  }
  return { matched: 2, changed: pending.commit() };
}

module.exports = { patchRspackNativeTools };
