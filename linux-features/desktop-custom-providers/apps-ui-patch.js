"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { findMatchingBrace, braceDepthAt } = require("../../scripts/patches/lib/minified-js.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const IDENT = "[A-Za-z_$][\\w$]*";
const UI = "codexLinuxDesktopAppsUIV2";

function owners(source) {
  const starts = [...source.matchAll(new RegExp(`function ${IDENT}\\(`, "g"))];
  return starts.map((match, index) => ({ start: match.index,
    text: source.slice(match.index, starts[index + 1]?.index ?? source.length) }));
}

function setupContract(source) {
  const candidates = owners(source).filter(({ text }) =>
    text.includes("id:`composer.newTask.thisComputer`") &&
    /^function [^(]+\([^)]*\)\{let [^;]+\{selection:/.test(text) &&
    text.includes("onLocalSelected:") && text.includes("presentation:"));
  if (candidates.length !== 2) return null;
  const changes = [];
  for (const owner of candidates) {
    const selection = /\{selection:([\w$]+),presentation:([\w$]+)/.exec(owner.text);
    const disabled = /,disabled:([\w$]+),/.exec(owner.text);
    const hidden = /,hideExecutionSelector:([\w$]+),/.exec(owner.text);
    const react = new RegExp(`\\(0,(${IDENT})\\.useState\\)`).exec(owner.text);
    const jsx = [...owner.text.matchAll(new RegExp(`\\(0,(${IDENT})\\.jsxs\\)`, "g"))].at(-1);
    const tail = new RegExp(`,(?<value>${IDENT})\\}(?=var |$)`).exec(owner.text);
    if (!selection || !disabled || !react || !jsx || !tail) return null;
    const value = tail.groups.value;
    const hook = `window.${UI}.setupElement(${value},{react:${react[1]},jsx:${jsx[1]}.jsx,selection:${selection[1]},presentation:${selection[2]},disabled:${disabled[1]},hidden:${hidden?.[1] ?? "false"}})`;
    changes.push({ before: tail[0], after: `,${hook}}`, owner });
  }
  return changes;
}

function menuContract(source) {
  const candidates = owners(source).filter(({ text }) =>
    /^function [^(]+\(\{scope:/.test(text) && text.includes("surface:") &&
    text.includes("id:`archive-thread`,onSelect:") && text.includes("id:`lifecycle`,items:"));
  const menu = owners(source).filter(({ text }) => /\{ariaLabel:[\w$]+,awaitBeforeOpen:[\w$]+,getItems:/.test(text.slice(0, 250)) &&
    text.includes("preserveBrowserContextMenu:!0") && text.includes("useState"));
  if (candidates.length !== 1 || menu.length !== 1) return null;
  const owner = candidates[0];
  const target = /let\{conversationId:([\w$]+),hostId:([\w$]+),cwd:/.exec(owner.text);
  const surface = /,surface:([\w$]+),/.exec(owner.text);
  const jsx = [...menu[0].text.matchAll(new RegExp(`\\(0,(${IDENT})\\.jsx\\)`, "g"))].at(-1);
  const tail = /return ([\w$]+)\}var /.exec(owner.text);
  if (!target || !surface || !jsx || !tail) return null;
  const factories = [...source.matchAll(new RegExp(`\\b${jsx[1]}=(${IDENT})\\(\\)`, "g"))];
  if (factories.length !== 1) return null;
  const hook = `window.${UI}.menuItems(${tail[1]},{id:${target[1]},hostId:${target[2]},surface:${surface[1]},jsx:${factories[0][1]}().jsx})`;
  return [{ before: tail[0], after: `return ${hook}}var `, owner }];
}

function state(source, contract) {
  // Reconstruct only our own exact hooks; partial/mixed patches stay rejected.
  const hooks = [...source.matchAll(new RegExp(`window\\.${UI}\\.(?:setupElement|menuItems)\\([^;]*?\\}\\)`, "g"))];
  let plain = source;
  for (const hook of hooks) {
    const value = /\(([^,]+),\{/.exec(hook[0])?.[1];
    if (!value) return null;
    plain = plain.replace(hook[0], () => value);
  }
  const changes = contract(plain);
  if (!changes) return null;
  let patched = plain;
  for (const change of changes) patched = patched.replace(change.owner.text,
    () => change.owner.text.replace(change.before, () => change.after));
  if (hooks.length === 0) return { kind: "current", patched };
  return source === patched && hooks.length === changes.length ? { kind: "patched", patched } : null;
}

function rspackSetup(module) {
  const body = module.body, candidates = [];
  for (const start of body.matchAll(/function [A-Za-z_$][\w$]*\(e\)\{/g)) {
    const end = findMatchingBrace(body, start.index + start[0].length - 1);
    if (end < 0) return null;
    const text = body.slice(start.index, end + 1);
    if (!text.includes('id:"composer.newTask.thisComputer"') || !text.includes("onLocalSelected:")) continue;
    const selection = /\{selection:([\w$]+),registerOpenCommand:[\w$]+,presentation:([\w$]+)/.exec(text.slice(0, 1000));
    if (!selection) continue;
    const disabled = /,disabled:([\w$]+),/.exec(text.slice(0, 1000)),
      hidden = /,hideExecutionSelector:([\w$]+),/.exec(text.slice(0, 1000)), tail = /,([\w$]+)\}$/.exec(text),
      react = [...new Set([...text.matchAll(/\(0,([\w$]+)\.useState\)/g)].map(match => match[1]))],
      jsx = [...new Set([...text.matchAll(/\(0,([\w$]+)\.jsx(?:s)?\)/g)].map(match => match[1]))];
    if (!selection || !disabled || !tail || react.length !== 1 || jsx.length !== 1) return null;
    const hook = `window.${UI}.setupElement(${tail[1]},{react:${react[0]},jsx:${jsx[0]}.jsx,selection:${selection[1]},presentation:${selection[2]},disabled:${disabled[1]},hidden:${hidden?.[1] ?? "false"}})`;
    candidates.push({ start: start.index, end: end + 1, text: text.slice(0, -tail[0].length) + `,${hook}}` });
  }
  if (candidates.length !== 1) return null;
  const edit = candidates[0];
  return body.slice(0, edit.start) + edit.text + body.slice(edit.end);
}

function rspackJsxModule(modules) {
  const ids = new Set();
  for (const module of modules) {
    const requireName = module.params[2];
    if (!requireName) continue;
    for (const match of module.body.matchAll(/\(0,([\w$]+)\.jsx\)/g)) {
      const alias = match[1].replace(/[$]/g, "\\$");
      const binding = new RegExp(`(?<![\\w$])${alias}=${requireName}\\("([^"]+)"\\)`).exec(module.body);
      if (binding) ids.add(binding[1]);
    }
  }
  return ids.size === 1 ? [...ids][0] : null;
}

function rspackMenu(module, jsxModule) {
  const body = module.body, anchor = body.indexOf('id:"archive-thread",onSelect:');
  if (anchor < 0 || !body.includes('id:"lifecycle",items:') || !jsxModule) return null;
  const jsxLoader = "__codexLinuxDesktopAppsMenuJsxV1";
  if (new RegExp(`\\b${jsxLoader}\\b`).test(body)) return null;
  const starts = [...body.slice(0, anchor).matchAll(/(?:async )?function [A-Za-z_$][\w$]*\(\{scope:/g)];
  // Official 26.1204 takes one props object and destructures the scope,
  // target and surface from it, then returns the composed menu expression.
  const propStarts = [...body.slice(0, anchor).matchAll(
    /(?:async )?function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\)\{let\{scope:[\w$]+,target:([\w$]+),surface:([\w$]+),[^}]*\}=\1,\{conversationId:([\w$]+),hostId:([\w$]+),cwd:[\w$]+\}=\2/g)];
  if (!starts.length && !propStarts.length) return null;
  const legacy = starts.length && (!propStarts.length || starts.at(-1).index > propStarts.at(-1).index);
  const start = legacy ? starts.at(-1).index : propStarts.at(-1).index, open = body.indexOf("){", start) + 1;
  if (open === 0) return null;
  const end = findMatchingBrace(body, open), text = body.slice(start, end + 1);
  if (end < anchor || !module.params[2]) return null;
  let patched;
  let target, surface;
  if (legacy) {
    target = /let\{conversationId:([\w$]+),hostId:([\w$]+),cwd:/.exec(text);
    surface = /,surface:([\w$]+),/.exec(text);
    const tail = /return ([\w$]+)\}$/.exec(text);
    if (!target || !surface || !tail) return null;
    const value = tail[1].replace(/[$]/g, "\\$");
    const returns = new RegExp(`return ${value}(?=[;}])`, "g");
    // Capture the module loader outside the menu function: its destructured
    // parameters can reuse the loader's minified name for the actions object.
    const hook = `window.${UI}.menuItems(${tail[1]},{id:${target[1]},hostId:${target[2]},surface:${surface[1]},jsx:${jsxLoader}()})`;
    patched = text.replace(returns, () => `return ${hook}`);
  } else {
    const head = propStarts.at(-1);
    target = [null, head[4], head[5]];
    surface = [null, head[3]];
    // Wrap the final top-level return expression of the menu function.
    const returns = [...text.matchAll(/(?<![\w$.])return (?=[^;])/g)]
      .filter(match => braceDepthAt(text, open - start, match.index) === 1);
    const last = returns.at(-1);
    if (!last) return null;
    // The returned expression runs to the closing brace: no further statement
    // may follow it at the function's own depth.
    const statementEnds = [...text.slice(last.index).matchAll(/;/g)]
      .filter(match => braceDepthAt(text, open - start, last.index + match.index) === 1);
    if (statementEnds.length) return null;
    const expression = text.slice(last.index + last[0].length, -1);
    if (!expression.trim() || expression.includes(`window.${UI}.`)) return null;
    const hook = `window.${UI}.menuItems((${expression}),{id:${target[1]},hostId:${target[2]},surface:${surface[1]},jsx:${jsxLoader}()})`;
    patched = text.slice(0, last.index) + `return ${hook}}`;
  }
  if (patched === text) return null;
  const result = body.slice(0, start) + patched + body.slice(end + 1);
  return result.slice(0, -1) + `;function ${jsxLoader}(){return ${module.params[2]}(${JSON.stringify(jsxModule)}).jsx}` + result.slice(-1);
}

function patchAssets(extractedDir, pattern, contract, rspackKind) {
  const root = path.join(extractedDir, "webview", "assets"), names = listWebviewScriptAssets(extractedDir);
  const assets = names.map(name => ({ name, file: path.join(root, name), source: fs.readFileSync(path.join(root, name), "utf8") }));
  const needle = rspackKind === "setup" ? 'id:"composer.newTask.thisComputer"' : 'id:"lifecycle",items:';
  const candidates = assets.filter(asset => asset.source.includes("__webpack_modules__={") && asset.source.includes(needle));
  if (candidates.length) {
    const writes = [], existing = [];
    for (const asset of candidates) {
      const modules = rspackModules(asset.source), jsx = rspackKind === "menu" ? rspackJsxModule(modules) : null;
      const owners = modules.filter(module => rspackKind === "setup" ? module.body.includes(needle) && module.body.includes("onLocalSelected:")
        : module.body.includes(needle) && module.body.includes('id:"archive-thread",onSelect:'));
      for (const module of owners) {
        const marker = `window.${UI}.${rspackKind === "setup" ? "setupElement" : "menuItems"}(`;
        if (module.body.includes(marker)) { existing.push(module.id); continue; }
        const body = rspackKind === "setup" ? rspackSetup(module) : rspackMenu(module, jsx);
        if (!body) return { matched: 0, changed: 0, reason: "Desktop Apps owner unavailable" };
        writes.push({ ...asset, module, body });
      }
    }
    if (!writes.length && !existing.length) return { matched: 0, changed: 0, reason: "Desktop Apps owner unavailable" };
    if (writes.length && existing.length) return { matched: 0, changed: 0, reason: "partial Desktop Apps patch" };
    const grouped = new Map();
    for (const edit of writes) {
      if (!grouped.has(edit.name)) grouped.set(edit.name, { ...edit, edits: [] });
      grouped.get(edit.name).edits.push(edit);
    }
    for (const asset of grouped.values()) {
      asset.next = asset.source;
      for (const edit of asset.edits.sort((a, b) => b.module.start - a.module.start))
        asset.next = asset.next.slice(0, edit.module.start) + edit.body + asset.next.slice(edit.module.end);
      if (!javascriptSourceParses(asset.next)) return { matched: 0, changed: 0, reason: "Desktop Apps syntax invalid" };
    }
    try { for (const asset of grouped.values()) fs.writeFileSync(asset.file, asset.next); }
    catch (error) { for (const asset of grouped.values()) fs.writeFileSync(asset.file, asset.source); throw error; }
    return { matched: writes.length + existing.length, changed: grouped.size };
  }
  const old = assets.filter(asset => pattern.test(path.basename(asset.name)) && state(asset.source, contract));
  if (old.length !== 1) return { matched: 0, changed: 0, reason: "Desktop Apps owner unavailable" };
  const result = state(old[0].source, contract);
  if (result.kind === "patched") return { matched: 1, changed: 0 };
  if (!javascriptSourceParses(result.patched)) return { matched: 0, changed: 0, reason: "Desktop Apps syntax invalid" };
  fs.writeFileSync(old[0].file, result.patched);
  return { matched: 1, changed: 1 };
}

function descriptor(id, pattern, contract, order, recordMatch) {
  return { id, phase: "extracted-app:post-webview", order, ciPolicy: "optional",
    apply(extractedDir) {
      const result = patchAssets(extractedDir, pattern, contract, id === "desktop-apps-setup" ? "setup" : "menu");
      recordMatch(result.changed ? "upstream" : result.reason ? "none" : "already-applied");
      return result;
    } };
}

const descriptors = [
  descriptor("desktop-apps-setup", /^composer-utility-bar-[^.]+\.js$/, setupContract, 20652, strategy => recordStrategy("desktop-apps-setup", strategy)),
  descriptor("desktop-apps-task-menu", /^app-primary-[^.]+\.js$/, menuContract, 20653, strategy => recordStrategy("desktop-apps-task-menu", strategy)),
];
module.exports = { UI, descriptors, setupContract, menuContract, rspackSetup, rspackMenu };
