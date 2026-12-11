"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { rspackModules, validateChunkSyntax } = require("./rspack-utils.js");

const ID = "[A-Za-z_$][\\w$]*";
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Find the same project and task-CWD selectors that the upstream composer
// uses, by their behavior and exports rather than by a minified module ID.
function projectSelectors(assets) {
  const found = new Map();
  for (const asset of assets) {
    if (!asset.source.includes("activeLocalProjectCwd:") || !asset.source.includes("localConversationCwd:")) continue;
    for (const module of rspackModules(asset.source)) {
      const body = module.body, [,, requireName] = module.params, exportsName = module.params[1];
      if (!requireName || !exportsName) continue;
      // The current package derives the project selector through the store's
      // derived-atom factory: `(0,store.Q8)(family.PR,(scope,{selectedProject,
      // useScopedProject},{get,scope})=>scope.derived$(null,()=>{...}))`.
      const projects = [...body.matchAll(new RegExp(
        `(${ID})=\\(0,${ID}\\.${ID}\\)\\(${ID}\\.${ID},\\(${ID},\\{selectedProject:${ID},useScopedProject:${ID}\\},` +
        `\\{get:${ID},scope:${ID}\\}\\)=>${ID}\\.${ID}\\(null,\\(\\)=>\\{`, "g"))]
        .filter(match => body.slice(match.index, match.index + 1200).includes("activeLocalProjectCwd:"));
      const cwd = [...body.matchAll(new RegExp(`localConversationCwd:${ID}\\?\\.cwd\\?\\?${ID}\\((${ID})\\.(${ID}),${ID}\\)`, "g"))];
      if (projects.length !== 1 || cwd.length !== 1) continue;
      const exported = [...body.matchAll(new RegExp(`(?:\\{|,)(${ID}):\\(\\)=>${escape(projects[0][1])}(?=[,}])`, "g"))];
      const cwdImport = [...body.matchAll(new RegExp(`(?<![\\w$])${escape(cwd[0][1])}=${escape(requireName)}\\("([^"]+)"\\)`, "g"))];
      if (exported.length !== 1 || cwdImport.length !== 1) continue;
      const selectors = { projectModule: module.id, projectExport: exported[0][1], cwdModule: cwdImport[0][1], cwdExport: cwd[0][2] };
      found.set(JSON.stringify(selectors), selectors);
    }
  }
  if (found.size !== 1) return null;
  const selectors = [...found.values()][0];
  const workspaceKindExports = new Set();
  for (const asset of assets) {
    if (!asset.source.includes(".workspaceKind")) continue;
    for (const { id, body } of rspackModules(asset.source)) {
      if (id !== selectors.cwdModule) continue;
      const definitions = [...body.matchAll(new RegExp(
        `(${ID})=\\(0,${ID}\\.${ID}\\)\\(\\(\\{summary:(${ID})\\}\\)=>\\2\\.workspaceKind\\)`, "g"))];
      if (definitions.length !== 1) continue;
      const exports = [...body.matchAll(new RegExp(`(?:\\{|,)(${ID}):\\(\\)=>${escape(definitions[0][1])}(?=[,}])`, "g"))];
      if (exports.length === 1) workspaceKindExports.add(exports[0][1]);
    }
  }
  return workspaceKindExports.size === 1 ? { ...selectors, workspaceKindExport: [...workspaceKindExports][0] } : null;
}

function patchComposerModule(module, selectors) {
  const source = module.body, requireName = module.params[2];
  const requireAlias = "__codexLinuxAcpRequire";
  if (source.includes(requireAlias)) return null;
  // Upstream 26.1120 added a `ref` prop to the shared composer root, so the
  // root element's props are no longer exactly `className` followed by the
  // composer markers. Admit the optional ref prop and keep the marker props
  // themselves as the identifying anchor.
  const roots = [...source.matchAll(/\(0,([A-Za-z_$][\w$]*)\.jsxs\)\("div",\{className:([A-Za-z_$][\w$]*),(?:ref:[A-Za-z_$][\w$]*,)?"data-codex-composer-root":"","data-composer-placement":([A-Za-z_$][\w$]*(?:\.kind)?),children:\[([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\]\}\)/g)];
  if (!requireName || roots.length !== 1) return null;
  const root = roots[0], start = source.lastIndexOf("function ", root.index);
  if (start < 0 || root.index - start > 25000) return null;
  const region = source.slice(start, root.index + root[0].length);
  if (!region.includes("prepareLocalSubmit:") || !region.includes("handleSubmitLocal:")) return null;
  const tasks = [...region.matchAll(/\{conversationId:([A-Za-z_$][\w$]*),hostId:([A-Za-z_$][\w$]*)\}/g)];
  const pairs = [...new Set(tasks.map(match => `${match[1]}:${match[2]}`))];
  const projects = [...new Set([...region.matchAll(/selectedProject:([A-Za-z_$][\w$]*)/g)].map(match => match[1]))];
  const submits = [...region.matchAll(/onSubmitLocal:([A-Za-z_$][\w$]*),/g)];
  if (pairs.length !== 1 || projects.length !== 1 || submits.length !== 1) return null;
  const [task, host] = pairs[0].split(":"), submit = submits[0], submitAt = start + submit.index;
  // The host binding proves the store-read form the composer uses: a direct
  // store hook (26.1201, `(0,x._U)(selector,args)`) or a memoised selector
  // binding (26.1204, `(0,x.L7)((0,y.WT)(selector,args))`). The injected
  // bindings below read their selectors through the same form.
  const directGetters = [...region.matchAll(/([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\._U\)\(([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)/g)]
    .filter(match => match[1] === host && match[5] === task)
    .map(match => ({ read: (selector, args) => `(0,${match[2]}._U)(${selector},${args})` }));
  const memoGetters = [...region.matchAll(/([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\.L7\)\(\(0,([A-Za-z_$][\w$]*)\.WT\)\(([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\)/g)]
    .filter(match => match[1] === host && match[6] === task)
    .map(match => ({ read: (selector, args) => `(0,${match[2]}.L7)((0,${match[3]}.WT)(${selector},${args}))` }));
  const getters = [...directGetters, ...memoGetters];
  if (getters.length !== 1) return null;
  const readStore = getters[0].read;
  const hook = source.indexOf("let{createPendingWorktree:", start);
  if (hook < 0 || hook >= submitAt) return null;

  const beforeRoot = source.slice(Math.max(start, root.index - 1800), root.index);
  const rootMemo = /([A-Za-z_$][\w$]*)\[(\d+)\]!==[^?]{0,1700}\?\(([A-Za-z_$][\w$]*)=$/.exec(beforeRoot);
  if (!rootMemo) return null;
  const cache = rootMemo[1], rootValue = rootMemo[3];
  const cacheCalls = [...region.matchAll(new RegExp(`(?<![\\w$])${escape(cache)}=\\(0,${ID}\\.c\\)\\((\\d+)\\)`, "g"))];
  if (cacheCalls.length !== 1) return null;
  const count = Number(cacheCalls[0][1]);
  const rootTail = source.slice(root.index + root[0].length, root.index + root[0].length + 800);
  const rootEnd = new RegExp(`,(${escape(cache)}\\[(\\d+)\\]=${escape(rootValue)})\\):${escape(rootValue)}=${escape(cache)}\\[\\2\\]`).exec(rootTail);
  if (!rootEnd || Number(rootEnd[2]) !== count - 1) return null;
  // Newer upstream builds assign placement.kind to a local before passing
  // it to the root. Admit that form only when the alias is unique and the
  // existing memo guard and assignment both track the same property.
  if (!root[3].endsWith(".kind")) {
    const aliases = [...region.matchAll(new RegExp(`(?<![\\w$.])${escape(root[3])}=(${ID})\\.kind(?=[,;])`, "g"))];
    if (aliases.length !== 1) return null;
    const placement = `${aliases[0][1]}.kind`;
    const guards = [...rootMemo[0].matchAll(new RegExp(`${escape(cache)}\\[(\\d+)\\]!==${escape(placement)}`, "g"))];
    if (guards.length !== 1 || !rootTail.includes(`${cache}[${guards[0][1]}]=${placement}`)) return null;
  }

  const submitQuestion = source.lastIndexOf("?(" , submitAt);
  const submitMemo = /^\?\(([A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.jsx\)\(/.exec(source.slice(submitQuestion, submitQuestion + 100));
  if (!submitMemo || submitQuestion < start || !source.slice(Math.max(start, submitQuestion - 1500), submitQuestion).includes(`${cache}[`)) return null;
  const submitValue = submitMemo[1];
  const submitTail = source.slice(submitAt, root.index);
  const submitEnd = new RegExp(`,(${escape(cache)}\\[(\\d+)\\]=${escape(submitValue)})\\):${escape(submitValue)}=${escape(cache)}\\[\\2\\]`).exec(submitTail);
  if (!submitEnd) return null;
  const binding = `let codexLinuxAcpLocalProject=${readStore(`${requireAlias}(${JSON.stringify(selectors.projectModule)}).${selectors.projectExport}`, `{selectedProject:${projects[0]},useScopedProject:${task}!=null}`)}.activeLocalProjectCwd,` +
    `codexLinuxAcpTaskCwd=${readStore(`${requireAlias}(${JSON.stringify(selectors.cwdModule)}).${selectors.cwdExport}`, task)},` +
    `codexLinuxAcpWorkspaceKind=${readStore(`${requireAlias}(${JSON.stringify(selectors.cwdModule)}).${selectors.workspaceKindExport}`, task)},` +
    `codexLinuxAcpProjectScope=${host}==="local"&&${task}!=null?` +
    `(codexLinuxAcpWorkspaceKind==="project"||codexLinuxAcpWorkspaceKind==="projectless"?codexLinuxAcpWorkspaceKind:"pending"):null,` +
    `codexLinuxAcpProjectRoot=${host}==="local"?(${task}!=null?(codexLinuxAcpProjectScope==="project"?codexLinuxAcpTaskCwd:null):` +
    `(${projects[0]}?.type==="local"?codexLinuxAcpLocalProject:null)):null;`;
  const picker = `(0,${root[1]}.jsx)(globalThis.__codexLinuxAcpTurnPicker.Entry,{jsx:${root[1]}.jsx,submitKey:${submit[1]},taskId:${task},projectRoot:codexLinuxAcpProjectRoot,projectScope:codexLinuxAcpProjectScope})`;
  const rootReplacement = root[0].replace(/\]\}\)$/, `,${picker}]})`);
  if (rootReplacement === root[0]) return null;
  const rootQuestion = root.index - 1;
  const edits = [
    // The composer can shadow the factory's minified require parameter.
    { start: 1, end: 1, text: `var ${requireAlias}=${requireName};` },
    { start: start + cacheCalls[0].index, end: start + cacheCalls[0].index + cacheCalls[0][0].length,
      text: cacheCalls[0][0].replace(`(${count})`, `(${count + 4})`) },
    { start: hook, end: hook, text: binding },
    { start: submitQuestion, end: submitQuestion, text: `||${cache}[${count}]!==${task}` },
    { start: submitAt, end: submitAt + submit[0].length,
      text: `onSubmitLocal:globalThis.__codexLinuxAcpTurnPicker.wrap(${submit[1]},${task}),` },
    { start: submitAt + submitEnd.index + 1, end: submitAt + submitEnd.index + 1,
      text: `${cache}[${count}]=${task},` },
    { start: rootQuestion - rootMemo[3].length - 2, end: rootQuestion - rootMemo[3].length - 2,
      text: `||${cache}[${count + 1}]!==${task}||${cache}[${count + 2}]!==codexLinuxAcpProjectRoot||${cache}[${count + 3}]!==codexLinuxAcpProjectScope` },
    { start: root.index, end: root.index + root[0].length, text: rootReplacement },
    { start: root.index + root[0].length + rootEnd.index + 1, end: root.index + root[0].length + rootEnd.index + 1,
      text: `${cache}[${count + 1}]=${task},${cache}[${count + 2}]=codexLinuxAcpProjectRoot,${cache}[${count + 3}]=codexLinuxAcpProjectScope,` },
  ];
  let patched = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  return patched;
}

function patchRspackComposerAssets(extractedDir, rendererSource) {
  const root = path.join(extractedDir, "webview", "assets");
  const assets = listWebviewScriptAssets(extractedDir).map(name => ({ name, filePath: path.join(root, name), source: fs.readFileSync(path.join(root, name), "utf8") }));
  const composers = assets.filter(asset => asset.source.includes("CodexComposerAdapter:") && asset.source.includes("data-codex-composer-root"));
  if (composers.length === 0) return null;
  const selectors = projectSelectors(assets);
  if (!selectors) return { matched: 0, changed: 0, reason: "shared composer project selectors unavailable" };
  const edits = [];
  for (const asset of composers) {
    const modules = rspackModules(asset.source).filter(module => module.body.includes("CodexComposerAdapter:") && module.body.includes("data-codex-composer-root"));
    if (modules.length !== 1) return { matched: 0, changed: 0, reason: "shared composer module not unique" };
    if (asset.source.includes("codexLinuxAcpTurnPickerV1")) continue;
    const module = modules[0], patched = patchComposerModule(module, selectors);
    if (!patched) return { matched: 0, changed: 0, reason: "shared composer anchors unavailable" };
    const next = asset.source.slice(0, module.start) + patched + asset.source.slice(module.end) + rendererSource();
    validateChunkSyntax(next, asset.name);
    edits.push({ ...asset, next });
  }
  if (edits.length && edits.length !== composers.length) return { matched: 0, changed: 0, reason: "partial shared composer patch" };
  try { for (const edit of edits) fs.writeFileSync(edit.filePath, edit.next); }
  catch (error) { for (const edit of edits) fs.writeFileSync(edit.filePath, edit.source); throw error; }
  return { matched: composers.length, changed: edits.length };
}

module.exports = { projectSelectors, patchComposerModule, patchRspackComposerAssets };
