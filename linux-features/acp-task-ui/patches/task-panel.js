"use strict";

// The build-time slice that publishes the ACP task panel in the local
// conversation page bundle.

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { findRspackLocalToolbar, hasLocalPageAnchor, LOCAL_SUMMARY_ACTION } = require("../../../scripts/patches/lib/rspack-local-toolbar.js");
const { rspackModules } = require("../../../scripts/patches/lib/rspack-modules.js");
const { PATCH_MARKER, SHARE_ANCHOR, RSPACK_SHARE_ANCHOR, MAX_PROPS_SCAN, countOccurrences } = require("./markers.js");
const { rendererSource } = require("../renderer/source.js");

function scanQuoted(source, index) {
  var quote = source[index];
  var i = index + 1;
  var n = source.length;
  while (i < n) {
    var ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i;
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      var end = scanBalanced(source, i + 1);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    i++;
  }
  return -1;
}

function scanRegex(source, index) {
  var i = index + 1;
  var n = source.length;
  var inClass = false;
  while (i < n) {
    var ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n") return -1;
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < n && /[a-z]/i.test(source[i])) i++;
      return i - 1;
    }
    i++;
  }
  return -1;
}

function isRegexStart(source, index) {
  var i = index - 1;
  while (
    i >= 0 &&
    (source[i] === " " ||
      source[i] === "\t" ||
      source[i] === "\n" ||
      source[i] === "\r")
  )
    i--;
  if (i < 0) return true;
  var prev = source[i];
  if ("([=:{},;!&|?+-*%<>^~".indexOf(prev) !== -1) return true;
  var word = source.slice(Math.max(0, i - 7), i + 1);
  return /(^|[^A-Za-z_$])(return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else)$/.test(
    word
  );
}

// openIndex points at "{". Returns the index of the matching "}" or -1.
// Parenthesis depth is tracked alongside brace depth: a ")" that arrives
// with no open "(" inside the scanned region closes a call that opened
// before the brace did, so the region is malformed and scanning fails.
// Likewise a brace close with unclosed parens inside is malformed.
function scanBalanced(source, openIndex) {
  var depth = 0;
  var parens = 0;
  var i = openIndex;
  var end = Math.min(source.length, openIndex + MAX_PROPS_SCAN);
  while (i < end) {
    var ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      var nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? end : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      var ce = source.indexOf("*/", i + 2);
      i = ce === -1 ? end : ce + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      var qe = scanQuoted(source, i);
      if (qe === -1) return -1;
      i = qe + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] !== "/" && source[i + 1] !== "*") {
      if (isRegexStart(source, i)) {
        var re = scanRegex(source, i);
        if (re !== -1) {
          i = re + 1;
          continue;
        }
      }
    }
    if (ch === "(") parens++;
    else if (ch === ")") {
      if (parens === 0) return -1;
      parens--;
    } else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        if (parens !== 0) return -1;
        return i;
      }
    }
    i++;
  }
  return -1;
}

function patchRspackTaskPanel(source) {
  const toolbar = findRspackLocalToolbar(source);
  if (!toolbar) return source;
  const { thread, jsx, header, insertAt } = toolbar;
  const entry = `(0,${jsx}.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:${thread},jsx:${jsx}.jsx,HeaderAction:${header}.HeaderAction,hideLegacyEntry:true})`;
  const patched = source.slice(0, insertAt) + "," + entry + source.slice(insertAt) + rendererSource();
  if (countOccurrences(patched, PATCH_MARKER) !== 1) return source;
  recordStrategy("acp-task-panel-shell", "upstream");
  return patched;
}

function applyAcpTaskUiPatch(source) {
  if (typeof source !== "string" || source === "") {
    console.warn(
      "WARN: ACP task UI patch received an empty bundle - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var markerCount = countOccurrences(source, PATCH_MARKER);
  recordStrategy("acp-task-panel-shell", "already-applied");
  if (markerCount === 1) return source;
  if (markerCount > 1) {
    console.warn(
      "WARN: Found " +
        markerCount +
        " ACP task UI markers - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }

  var anchorCount = countOccurrences(source, SHARE_ANCHOR) + countOccurrences(source, RSPACK_SHARE_ANCHOR);
  if (anchorCount === 0 && source.includes(LOCAL_SUMMARY_ACTION)) {
    const patched = patchRspackTaskPanel(source);
    if (patched !== source) return patched;
  }
  if (anchorCount !== 1) {
    console.warn(
      anchorCount === 0
        ? "WARN: Could not find the local-conversation share anchor - skipping ACP child-task UI panel patch"
        : "WARN: Found " +
            anchorCount +
            " local-conversation share anchors - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }

  var hasLayoutContract =
    hasLocalPageAnchor(source) &&
    source.includes("onOpenSubagentsPanel") &&
    source.includes("conversationId");
  if (!hasLayoutContract) {
    console.warn(
      "WARN: Could not prove the local-conversation task-view contract - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }

  // Locate the share HeaderAction call structurally. No minified identifier
  // is hard-coded: the jsx-runtime handle, the header namespace, and the
  // conversationId variable are captured from the source itself. The share
  // props object opens with `HeaderAction,{` immediately before the anchor,
  // so require exact abutment to avoid matching an unrelated call.
  var shareAnchor = source.includes(SHARE_ANCHOR) ? SHARE_ANCHOR : RSPACK_SHARE_ANCHOR;
  var anchorIndex = source.indexOf(shareAnchor);
  var callRe =
    /\(0,([A-Za-z_$][\w$]*)\.jsx?\)\(([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.HeaderAction,\{/g;
  var found = null;
  var m;
  callRe.lastIndex = 0;
  while ((m = callRe.exec(source)) !== null) {
    if (m.index > anchorIndex) break;
    if (m.index + m[0].length === anchorIndex) found = m;
  }
  if (!found) {
    console.warn(
      "WARN: Could not isolate the local-conversation share action call - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var jsxId = found[1];
  var headerNs = found[2];
  var propsOpen = found.index + found[0].length - 1;
  var propsClose = scanBalanced(source, propsOpen);
  if (propsClose === -1 || source[propsClose + 1] !== ")") {
    console.warn(
      "WARN: Could not bound the local-conversation share action call - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var callEnd = propsClose + 1;
  // The share action feeds a memo-cache assignment in the observed bundles
  // (`...})}),t[51]=<convo>`), so a well-formed splice ends `})` followed by
  // ",". A truncated bundle whose scan escapes the props object into trailing
  // code lands on a call end followed by something else and fails here.
  if (source[callEnd + 1] !== ",") {
    console.warn(
      "WARN: Could not verify the local-conversation share action boundary - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var original = source.slice(found.index, callEnd + 1);
  if (original.indexOf(shareAnchor) === -1) {
    console.warn(
      "WARN: Could not verify the local-conversation share action call - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var convo = /conversationId:([A-Za-z_$][\w$]*)/.exec(original);
  if (!convo) {
    console.warn(
      "WARN: Could not capture the task conversationId - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }

  // Keep the share action conditional on a canonical conversation ID, but
  // mount ACP while a new local task still has only a provisional client ID.
  // The panel is informational and send-disabled until that canonical ID
  // arrives. Preserve the upstream read-only/preview gate on both actions.
  // The upstream gate carries one or more flags beside the canonical-ID test:
  // official 26.915 added a preview flag, so `r==null||C?null:` became
  // `r==null||C||p?null:`. Every flag operand is preserved verbatim as the
  // outer gate; only the canonical-ID test is narrowed to the share action.
  var prefix = source.slice(Math.max(0, found.index - 100), found.index);
  var conditional = /(?:([A-Za-z_$][\w$]*)==null|null==([A-Za-z_$][\w$]*))((?:\|\|[A-Za-z_$][\w$]*)+)\?null:$/.exec(prefix);
  if (!conditional || (conditional[1] || conditional[2]) !== convo[1]) {
    console.warn("WARN: Could not isolate the new-task share gate - skipping ACP child-task UI panel patch");
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  var conditionalStart = found.index - conditional[0].length;
  var entry =
    "(0," +
    jsxId +
    ".jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:" +
    convo[1] +
    ",jsx:" +
    jsxId +
    ".jsx" +
    ",HeaderAction:" +
    headerNs +
    ".HeaderAction,hideLegacyEntry:true})";
  var upstreamGate = conditional[3].slice(2);
  // The current task layout suppresses its old Share action behind a header
  // migration flag while still rendering the task toolbar. That flag must
  // continue to hide Share, but it must not hide this independently owned ACP
  // action. Prove the exact two-flag shape: the second flag also controls the
  // full-bleed layout and titlebar, so it remains an outer gate for both.
  var componentStart = source.lastIndexOf("function ", found.index);
  var component = componentStart < 0 ? "" : source.slice(componentStart, found.index);
  var flags = /^\|\|([A-Za-z_$][\w$]*)\|\|([A-Za-z_$][\w$]*)$/.exec(conditional[3]);
  var escapedFlag = flags && flags[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  var shareOnlyFlag = flags &&
    new RegExp("(?<![\\w$])" + escapedFlag + "=(?:[A-Za-z_$][\\w$]*|\\(0,[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)+\\))\\([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\)").test(component) &&
    (component.includes(flags[2] + "?`full-bleed`:`thread-edge-scroll`") ||
      component.includes(flags[2] + '?"full-bleed":"thread-edge-scroll"')) &&
    component.includes(flags[2] + "?null:(0," + jsxId + ".jsx)(")
      ? flags[1] : null;
  if (flags && !shareOnlyFlag)
    console.warn("WARN: Could not prove the migrated Share-only gate - retaining the upstream ACP gate");
  if (shareOnlyFlag) upstreamGate = flags[2];
  var replacement =
    upstreamGate + "?null:(0," +
    jsxId +
    ".jsxs)(" +
    jsxId +
    ".Fragment,{children:[" + (shareOnlyFlag ? shareOnlyFlag + "||" : "") +
    convo[1] + "==null?null:" + original +
    "," +
    entry +
    "]})";
  var patched =
    source.slice(0, conditionalStart) + replacement + source.slice(callEnd + 1);

  patched += rendererSource();

  if (countOccurrences(patched, PATCH_MARKER) !== 1) {
    console.warn(
      "WARN: Could not verify the ACP task UI panel result - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  if (countOccurrences(patched, shareAnchor) !== 1) {
    console.warn(
      "WARN: ACP task UI panel patch disturbed the share anchor - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  if (patched.indexOf(original) === -1) {
    console.warn(
      "WARN: ACP task UI panel patch did not preserve the share action - skipping ACP child-task UI panel patch"
    );
    recordStrategy("acp-task-panel-shell", "none");
    return source;
  }
  recordStrategy("acp-task-panel-shell", "upstream");
  return patched;
}

// The chat-menu patches return their input unchanged when they cannot prove a
// match. Record that outcome so the engine can tell a verified match or an
// existing marker apart from drift.

module.exports = {
  scanQuoted,
  scanRegex,
  isRegexStart,
  scanBalanced,
  patchRspackTaskPanel,
  applyAcpTaskUiPatch,
};
