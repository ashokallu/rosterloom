"use strict";

const fs = require("node:fs");
const path = require("node:path");

const IDENT = "[A-Za-z_$][\\w$]*";
const BUILD_DIRECTORY = path.join(".vite", "build");
const PRELOAD = path.join(BUILD_DIRECTORY, "browser-page-preload.js");
const SNAPSHOT_FILTER = "codexLinuxBrowserRuntimeSnapshotFilter";
const START_SURFACE_OBSERVER = "codexLinuxStartAnnotationSurfaceObserver";
const MUTATION_ROOTS = "codexLinuxAnnotationMutationRoots";

function createSnapshotFilter() {
  const { isDeepStrictEqual } = require("node:util");
  const lastByConnection = new WeakMap();
  return (connection, guest, message, current) => {
    if (!current || message.type !== "browser-sidebar-runtime-sync" || message.interactionMode !== "browse" ||
        !Array.isArray(message.comments) || message.comments.length !== 0 || message.activeDesignChange != null ||
        message.isAgentControllingBrowser !== false || message.isTweaksEditorOpen !== false ||
        message.isOriginalViewEnabled !== false || guest.isBeingCaptured()) {
      lastByConnection.delete(connection);
      return Boolean(current);
    }
    if (isDeepStrictEqual(lastByConnection.get(connection), message)) return false;
    try {
      // The next snapshot may share mutable nested values with this one.
      lastByConnection.set(connection, structuredClone(message));
    } catch {
      lastByConnection.delete(connection);
    }
    return true;
  };
}

function patchBrowserRuntimeSnapshots(source) {
  if (source.includes(SNAPSHOT_FILTER)) return null;
  const transport = new RegExp(String.raw`function ${IDENT}\((?<guest>${IDENT}),(?<message>${IDENT})\)\{var (?<view>${IDENT}),(?<alias>${IDENT});let (?<connection>${IDENT})=${IDENT}\.get\(\k<guest>\);if\(!\k<connection>\)\{(?<buffer>[\s\S]{0,2400}?)\}(?<current>\k<connection>\.current\(\))&&\(\k<view>=\k<connection>\.view,"browser-site-annotation-feature-preview"===\(\k<alias>=\k<message>\)\.type\?\k<view>\.previewAnnotation\(\k<alias>\.preview\):\k<view>\.receiveAnnotationMessage\(\k<alias>\)\)\.catch\(\(\)=>\k<connection>\.dispose\(\)\)\}`, "g");
  const matches = [...source.matchAll(transport)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { guest, message, connection, buffer, current } = match.groups;
  if (!["browser-sidebar-runtime-sync", "browser-sidebar-runtime-capture-text-selection"].every(type => buffer.includes(type))) return null;
  const guard = `${SNAPSHOT_FILTER}(${connection},${guest},${message},${current})`;
  const owner = match[0].replace(`${current}&&`, `${guard}&&`);
  const declaration = `const ${SNAPSHOT_FILTER}=(${createSnapshotFilter.toString()})();`;
  return source.slice(0, match.index) + declaration + owner + source.slice(match.index + match[0].length);
}

function quoteBinding(binding) {
  return binding.replace(/[$]/g, "\\$");
}

function patchAnnotationSurfaceObserver(source) {
  if (source.includes(START_SURFACE_OBSERVER)) return null;
  const observe = new RegExp(String.raw`let (?<observer>${IDENT})=new MutationObserver\((?<prune>\(\)=>\{for\(let (?<entry>${IDENT}) of (?<surfaces>${IDENT})\.values\(\)\)${IDENT}\(\k<entry>\.options\.element\)\|\|(?<remove>${IDENT})\(\k<entry>\)\})\);return \k<observer>\.observe\(document,\{childList:!0,subtree:!0\}\),!0;`, "g");
  const matches = [...source.matchAll(observe)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { observer, prune, surfaces, remove } = match.groups;
  const before = source.slice(Math.max(0, match.index - 2200), match.index);
  const afterStart = match.index + match[0].length;
  const after = source.slice(afterStart, afterStart + 5500);
  const register = new RegExp(String.raw`return ${quoteBinding(surfaces)}\.set\(${IDENT},${IDENT}\),(?=${IDENT}\("surfaces"\),${IDENT}\(${IDENT},"registered"\))`, "g");
  const cleanup = `${observer}.disconnect(),document.removeEventListener`;
  const unregister = new RegExp(String.raw`function ${quoteBinding(remove)}\((?<entry>${IDENT})\)\{${quoteBinding(surfaces)}\.delete\(\k<entry>\.options\.element\),[^;]{0,340}?,"disposed"\)\}`, "g");
  if (!before.includes('"registerSurface"') || [...before.matchAll(register)].length !== 1 ||
      before.split(cleanup).length !== 2 || [...after.matchAll(unregister)].length !== 1) return null;

  const installed = before.replace(register, `$&${START_SURFACE_OBSERVER}(),`)
    .replace(cleanup, `${observer}?.disconnect(),${observer}=null,document.removeEventListener`);
  const initializer = `let ${observer}=null;function ${START_SURFACE_OBSERVER}(){if(${observer}===null){` +
    `${observer}=new MutationObserver(${prune});${observer}.observe(document,{childList:!0,subtree:!0})}}return!0;`;
  const removed = after.replace(unregister, text => text.slice(0, -1) +
    `,0===${surfaces}.size&&(${observer}?.disconnect(),${observer}=null)}`);
  return source.slice(0, match.index - before.length) + installed + initializer + removed + source.slice(afterStart + after.length);
}

function codexLinuxAnnotationMutationRoots(records) {
  const additions = new Set();
  for (const record of records) {
    if (record.type === "attributes") continue;
    for (const node of record.addedNodes) {
      if (node instanceof Element && node.isConnected && node.ownerDocument === document) additions.add(node);
    }
  }
  if (additions.size < 2) return additions;

  const roots = new Set();
  for (const node of additions) {
    // Match querySelectorAll's tree boundary and use the node's current parent after moves.
    let ancestor = node.parentElement;
    while (ancestor !== null && !additions.has(ancestor)) ancestor = ancestor.parentElement;
    if (ancestor === null) roots.add(node);
  }
  return roots;
}

function patchAnnotationMutationScans(source) {
  if (source.includes(MUTATION_ROOTS)) return null;
  const detector = new RegExp([
    String.raw`(?<scan>${IDENT})=(?<root>${IDENT})=>\{\k<root>\.isConnected&&\k<root>\.ownerDocument===document&&\((?<track>${IDENT})\(\k<root>\),\k<root>\.querySelectorAll\("\*"\)\.forEach\(\k<track>\)\)\};`,
    String.raw`(?<handler>function (?<name>${IDENT})\((?<records>${IDENT})\)\{for\(let (?<record>${IDENT}) of \k<records>\)if\("attributes"===\k<record>\.type&&\k<record>\.target instanceof Element\)\k<track>\(\k<record>\.target\);`,
    String.raw`else for\(let (?<node>${IDENT}) of \k<record>\.addedNodes\)\k<node> instanceof Element&&\k<scan>\(\k<node>\);(?<reconcile>${IDENT})\(\)\})`,
    String.raw`(?=let ${IDENT}=${IDENT}=>\{let ${IDENT}=${IDENT}\.composedPath\(\)\[0\];[^{}]{1,180}\},(?<observer>${IDENT})=new MutationObserver\(\k<name>\);\k<observer>\.observe\(document,${IDENT}\))`,
  ].join(""), "g");
  const matches = [...source.matchAll(detector)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { scan, track, handler, name, records, record, node, reconcile } = match.groups;
  const roots = "codexLinuxPendingAnnotationRoots";
  if (source.includes(roots)) return null;
  const replacement = `${codexLinuxAnnotationMutationRoots.toString()}\n` +
    `function ${name}(${records}){const ${roots}=${MUTATION_ROOTS}(${records});` +
    `for(let ${record} of ${records})if("attributes"===${record}.type&&${record}.target instanceof Element)${track}(${record}.target);` +
    `else for(let ${node} of ${record}.addedNodes)${roots}.delete(${node})&&${scan}(${node});${reconcile}()}`;
  const start = match.index + match[0].length - handler.length;
  return source.slice(0, start) + replacement + source.slice(start + handler.length);
}

function applyBrowserRuntimeSnapshotPatch(extractedDir) {
  const buildDir = path.join(extractedDir, BUILD_DIRECTORY);
  if (!fs.existsSync(buildDir)) return { changed: false, assetNames: [] };
  const owners = [];
  for (const name of fs.readdirSync(buildDir)) {
    if (!name.endsWith(".js") || name === path.basename(PRELOAD)) continue;
    const relative = path.join(BUILD_DIRECTORY, name);
    const source = fs.readFileSync(path.join(extractedDir, relative), "utf8");
    if (!source.includes('"browser-site-annotation-feature-preview"')) continue;
    const patched = patchBrowserRuntimeSnapshots(source);
    if (patched !== null || source.includes(SNAPSHOT_FILTER)) owners.push({ relative, patched });
  }
  if (owners.length !== 1 || owners[0].patched === null) return { changed: false, assetNames: [] };
  const [{ relative, patched }] = owners;
  fs.writeFileSync(path.join(extractedDir, relative), patched, "utf8");
  return { changed: true, assetNames: [relative] };
}

function applyAnnotationSurfaceObserverPatch(extractedDir) {
  const file = path.join(extractedDir, PRELOAD);
  if (!fs.existsSync(file)) return { changed: false, assetNames: [] };
  const patched = patchAnnotationSurfaceObserver(fs.readFileSync(file, "utf8"));
  if (patched === null) return { changed: false, assetNames: [] };
  fs.writeFileSync(file, patched, "utf8");
  return { changed: true, assetNames: [PRELOAD] };
}

function applyAnnotationMutationScanPatch(extractedDir) {
  const file = path.join(extractedDir, PRELOAD);
  if (!fs.existsSync(file)) return { changed: false, assetNames: [] };
  const patched = patchAnnotationMutationScans(fs.readFileSync(file, "utf8"));
  if (patched === null) return { changed: false, assetNames: [] };
  fs.writeFileSync(file, patched, "utf8");
  return { changed: true, assetNames: [PRELOAD] };
}

module.exports = {
  applyAnnotationMutationScanPatch,
  applyAnnotationSurfaceObserverPatch,
  applyBrowserRuntimeSnapshotPatch,
  patchAnnotationMutationScans,
  patchAnnotationSurfaceObserver,
  patchBrowserRuntimeSnapshots,
};
