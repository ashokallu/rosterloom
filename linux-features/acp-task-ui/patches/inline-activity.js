"use strict";

// The build-time slice that publishes the persistent ACP activity row in the
// conversation thread bundle.

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../../scripts/patches/lib/rspack-modules.js");
const { INLINE_PATCH_MARKER, LATEST_FOOTER_ANCHOR, countOccurrences } = require("./markers.js");
const { inlineRendererSource } = require("../renderer/source.js");

function latestTurnFooterPairs(source) {
  const footers = [...source.matchAll(LATEST_FOOTER_ANCHOR)];
  return footers.flatMap((match, index) => index > 0 &&
    match.index - footers[index - 1].index <= 350 &&
    match[1] === footers[index - 1][1] && match[2] === footers[index - 1][2]
    ? [[footers[index - 1], match]] : []);
}

// Current upstream renders either turn list inside a history wrapper. Match
// both branches and their shared thread/entries before using the persistent
// sibling after that wrapper; mounting inside a virtualized turn would cause
// the ACP panel to disappear as the user scrolls.
function virtualizedTurnListSlots(source) {
  const id = "[A-Za-z_$][\\w$]*";
  const member = id + "(?:\\." + id + ")*";
  const pattern = new RegExp(
    "\\(0,(?<jsx>" + id + ")\\.jsx\\)\\((?<wrapper>" + member + "),\\{entries:" + id +
    ",listRef:" + id + ",scrollController:" + id + ",usesNativeHistoryTimeline:[^,]{1,100},children:" + id +
    "\\?\\(0,\\k<jsx>\\.jsx\\)\\(" + member + ",\\{conversationId:(?<conversation>" + id +
    "),entries:(?<entries>" + id + "),[^}]{1,1200}\\}\\):\\(0,\\k<jsx>\\.jsx\\)\\(" + member +
    ",\\{collapseEmptyRows:" + id + ",entries:\\k<entries>,[^}]{1,1200}RowComponent:" + id +
    "\\}\\)\\},\\k<conversation>\\)\\]\\}\\)(?=,)", "g");
  // Official 26.1218 selects an alternative row renderer ahead of the history
  // wrapper, and passes a grouping prop before the conversation identity on
  // both turn-list branches. Admit those two positions while keeping the two
  // branches and the sibling slot they share as the identifying anchor.
  const prop = "(?:" + id + ":[^,{}]{1,80},)*";
  const outerBranch = "(?:" + id + "\\?\\(0,\\k<jsx>\\.jsx\\)\\(" + member +
    ",\\{[^{}]{0,800}\\}(?:," + id + ")?\\):)?";
  const nativeTimeline = new RegExp(
    "\\(0,(?<jsx>" + id + ")\\.jsx\\)\\(" + member +
    ",\\{status:" + id + ",waiting:[^,]{1,200},children:" + outerBranch +
    "\\(0,\\k<jsx>\\.jsx\\)\\(" + member + ",\\{ref:" + id + ",entries:" + id +
    ",listRef:" + id + ",scrollController:" + id + ",usesNativeHistoryTimeline:" + id +
    ",children:" + id + "\\?\\(0,\\k<jsx>\\.jsx\\)\\(" + member +
    ",\\{" + prop + "conversationId:(?<conversation>" + id + "),entries:(?<entries>" + id +
    "),(?:retainedTurnKeys:" + id + ",)?initialScrollOffset:" + id + ",[^{}]{1,1200}\\}\\):\\(0,\\k<jsx>\\.jsx\\)\\(" + member +
    ',\\{' + prop + 'mode:"virtualized",rows:\\k<entries>,[^{}]{1,1200}\\}\\)\\},\\k<conversation>\\)\\}\\)(?=\\]\\}\\))',
    "g");
  return [...source.matchAll(pattern), ...source.matchAll(nativeTimeline)];
}

// Reuse the app-actions service already imported by the conversation module.
// The signed bundle supplies its minified names; no hashed asset or module ID
// is hard-coded. Older bundles keep the ACP activity row without this action.
function workbenchServiceBinding(source, index) {
  const owner = rspackModules(source).find(module => module.start <= index && index < module.end);
  const requireName = owner?.params[2];
  if (!requireName) return null;
  const { body, start } = owner;
  const aliases = new Set([...body.matchAll(/\b([A-Za-z_$][\w$]*)\.appServices(?:\?\.|\.)/g)].map(m => m[1]));
  const candidates = [...aliases].flatMap(alias => {
    const pattern = new RegExp("\\b" + alias.replace(/[$]/g, "\\$") + "=" +
      requireName.replace(/[$]/g, "\\$") + "\\([\"'][A-Za-z0-9_$]+[\"']\\)", "g");
    return [...body.matchAll(pattern)].filter(found => start + found.index < index)
      .map(found => ({ alias, assignment: found[0], index: start + found.index }));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function workbenchServiceAlias(source, index) {
  return workbenchServiceBinding(source, index)?.alias ?? null;
}

function applyAcpTaskInlinePatch(source) {
  if (typeof source !== "string" || source === "") return source;
  const markerCount = countOccurrences(source, INLINE_PATCH_MARKER);
  recordStrategy("acp-task-inline-activity", "already-applied");
  if (markerCount === 1) return source;
  const modernSlots = virtualizedTurnListSlots(source);
  if (markerCount === 0 && modernSlots.length === 1 && latestTurnFooterPairs(source).length === 0) {
    const slot = modernSlots[0];
    const { jsx, conversation, entries } = slot.groups;
    const service = workbenchServiceBinding(source, slot.index);
    const openPreview = service === null ? "" : ",openPreview:(path)=>{" +
      "let actions=globalThis.__codexLinuxAcpWorkbenchServices?.appServices?.appActions;" +
      "if(typeof actions?.runInPrimaryWindow!==\"function\")throw Error(\"The workbench is unavailable.\");" +
      "return actions.runInPrimaryWindow({action:{type:\"windows.tabs.open\",windowId:\"current\"," +
      "threadId:" + conversation + ",target:{type:\"file\",path},placement:\"right\"}," +
      "sourceHostId:\"local\",sourceThreadId:" + conversation + "})}";
    const entry = "(0," + jsx + ".jsx)(globalThis.__codexLinuxAcpTaskInline.Entry,{conversationId:" +
      conversation + ",entries:" + entries + ",jsx:" + jsx + ".jsx" + openPreview + "})";
    const at = slot.index + slot[0].length;
    let patched = source.slice(0, at) + "," + entry + source.slice(at);
    if (service !== null) {
      const assignment = service.assignment.replace("=", "=globalThis.__codexLinuxAcpWorkbenchServices=");
      patched = patched.slice(0, service.index) + assignment + patched.slice(service.index + service.assignment.length);
    }
    patched += inlineRendererSource();
    if (countOccurrences(patched, INLINE_PATCH_MARKER) === 1 && countOccurrences(patched, entry) === 1) {
      recordStrategy("acp-task-inline-activity", "upstream");
      return patched;
    }
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  const footers = [...source.matchAll(LATEST_FOOTER_ANCHOR)];
  const pair = latestTurnFooterPairs(source);
  if (markerCount > 1 || pair.length !== 1) {
    console.warn("WARN: Could not isolate both latest-turn footer paths - skipping ACP inline activity");
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  const [firstFooter, secondFooter] = pair[0];
  const first = firstFooter.index;
  const second = secondFooter.index;
  if (second - first > 350 || first < 400) {
    console.warn("WARN: Latest-turn footer paths are not adjacent - skipping ACP inline activity");
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  const before = source.slice(first - 1000, first);
  const firstCall = [...before.matchAll(/\(0,([A-Za-z_$][\w$]*)\.jsx\)\(([A-Za-z_$][\w$]*),\{conversationId:([A-Za-z_$][\w$]*),entries:([A-Za-z_$][\w$]*)/g)].at(-1);
  const between = source.slice(first + firstFooter[0].length, second);
  const secondCall = /\(0,([A-Za-z_$][\w$]*)\.jsx\)\(([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*),\{collapseEmptyRows:(?:!1|[A-Za-z_$][\w$]*),entries:([A-Za-z_$][\w$]*)/.exec(between);
  if (!firstCall || !secondCall || firstCall[1] !== secondCall[1] ||
      firstCall[2] === secondCall[2] || firstCall[4] !== secondCall[3] ||
      !/^\}(?:,[A-Za-z_$][\w$]*)?\):/.test(between)) {
    console.warn("WARN: Latest-turn renderer contract changed - skipping ACP inline activity");
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  // Both list implementations share a sibling slot immediately after the
  // ternary. Mount there once, regardless of which renderer owns the latest
  // turn or whether it chooses to display a footer at all.
  // Insert a sibling after the complete second list call. The current
  // renderer uses this position for a conditional status row; older bundles
  // used a null slot. In both cases the sibling array must close nearby.
  const tailRegion = source.slice(second, second + 1500);
  const tails = [...tailRegion.matchAll(/RowComponent:([A-Za-z_$][\w$]*)\}(?:\)\})?,([A-Za-z_$][\w$]*)\)(?:,(?:null,)?|(?=\]))/g)];
  const tail = tails.length === 1 ? tails[0] : null;
  const closes = tail && tailRegion.slice(tail.index + tail[0].length).indexOf("]})");
  if (!tail || tail[2] !== firstCall[3] || closes < 0 || closes > 700) {
    console.warn("WARN: Could not isolate a persistent task-content slot - skipping ACP inline activity");
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  const tailStart = second + tail.index;
  const service = workbenchServiceBinding(source, first);
  const openPreview = service === null ? "" : ",openPreview:(path)=>{" +
    "let actions=globalThis.__codexLinuxAcpWorkbenchServices?.appServices?.appActions;" +
    "if(typeof actions?.runInPrimaryWindow!==\"function\")throw Error(\"The workbench is unavailable.\");" +
    "return actions.runInPrimaryWindow({action:{type:\"windows.tabs.open\",windowId:\"current\"," +
    "threadId:" + firstCall[3] + ",target:{type:\"file\",path},placement:\"right\"}," +
    "sourceHostId:\"local\",sourceThreadId:" + firstCall[3] + "})}";
  const entry = "(0," + firstCall[1] +
    ".jsx)(globalThis.__codexLinuxAcpTaskInline.Entry,{conversationId:" +
    firstCall[3] + ",entries:" + firstCall[4] + ",jsx:" + firstCall[1] + ".jsx" + openPreview + "})";
  const trailingComma = tail[0].endsWith(",");
  const replacement = tail[0].replace(/null,$/, "") + (trailingComma ? "" : ",") + entry + (trailingComma ? "," : "");
  let patched = source.slice(0, tailStart) + replacement +
    source.slice(tailStart + tail[0].length);
  if (service !== null) {
    // A conversation component may shadow the minified module alias with a
    // local value. Capture the imported module while it is assigned at module
    // scope, and read its live appServices getter when the button is clicked.
    const assignment = service.assignment.replace("=", "=globalThis.__codexLinuxAcpWorkbenchServices=");
    patched = patched.slice(0, service.index) + assignment + patched.slice(service.index + service.assignment.length);
  }
  patched += inlineRendererSource();
  if (countOccurrences(patched, INLINE_PATCH_MARKER) !== 1 ||
      [...patched.matchAll(LATEST_FOOTER_ANCHOR)].length !== footers.length ||
      countOccurrences(patched, entry) !== 1 ||
      !patched.includes(replacement)) {
    console.warn("WARN: ACP inline activity splice could not be verified - skipping");
    recordStrategy("acp-task-inline-activity", "none");
    return source;
  }
  recordStrategy("acp-task-inline-activity", "upstream");
  return patched;
}

// A new Codex task starts on the Home page before it has a canonical task ID.
// Its header lives in the shared app-primary bundle, not the local task page.
// Add the same entry only to Codex Home, leaving ChatGPT/Work headers intact.

module.exports = {
  latestTurnFooterPairs,
  virtualizedTurnListSlots,
  workbenchServiceBinding,
  workbenchServiceAlias,
  applyAcpTaskInlinePatch,
};
