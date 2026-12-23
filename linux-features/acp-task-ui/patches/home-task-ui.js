"use strict";

// The build-time slice that publishes the ACP task entry point on the Codex
// Home composer.

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { HOME_PATCH_MARKER, HOME_HEADER_ANCHOR, HOME_COMPOSER_ROOT_ANCHOR, countOccurrences } = require("./markers.js");
const { homeRendererSource } = require("../renderer/source.js");

function applyModernAcpHomeTaskUiPatch(source) {
  // In 26.924 the temporary-chat action moved to a shared header helper.
  // The Home component still owns chatHomeState, mode, and the Header child;
  // patch that bounded component instead of attaching ACP to every header.
  const componentMatches = [...source.matchAll(
    /function ([A-Za-z_$][\w$]*)\(e\)\{"use forget";let [A-Za-z_$][\w$]*=\(0,[A-Za-z_$][\w$]*\.c\)\(\d+\),\{[^}]{0,900}chatHomeState:([A-Za-z_$][\w$]*),[^}]{0,250}homeComposerMode:([A-Za-z_$][\w$]*)/g,
  )];
  if (componentMatches.length !== 1) return source;
  const componentStart = componentMatches[0].index;
  const componentEnd = source.indexOf("function ", componentStart + 9);
  if (componentEnd < 0 || componentEnd - componentStart > 50_000) return source;
  const component = source.slice(componentStart, componentEnd);
  const state = componentMatches[0][2], mode = componentMatches[0][3];
  const actionPattern = /let (?<child>[A-Za-z_$][\w$]*);(?<cache>[A-Za-z_$][\w$]*)\[(?<dependency>\d+)\]===(?<existing>[A-Za-z_$][\w$]*)\?\k<child>=\k<cache>\[(?<slot>\d+)\]:\(\k<child>=\(0,(?<jsx>[A-Za-z_$][\w$]*)\.jsx\)\((?<group>[A-Za-z_$][\w$]*),\{start:\(0,\k<jsx>\.jsx\)\((?<provider>[A-Za-z_$][\w$]*),\{children:\k<existing>\}\)\}\),\k<cache>\[\k<dependency>\]=\k<existing>,\k<cache>\[\k<slot>\]=\k<child>\);let (?<header>[A-Za-z_$][\w$]*)=\k<child>/g;
  const actions = [...component.matchAll(actionPattern)];
  const header = [...component.matchAll(/\(0,([A-Za-z_$][\w$]*)\.jsx\)\(([A-Za-z_$][\w$]*)\.Header,\{(?:contentFade:!1,)?children:([A-Za-z_$][\w$]*)\}\)/g)];
  if (actions.length !== 1 || header.length !== 1 ||
      header[0][1] !== actions[0].groups.jsx ||
      header[0][3] !== actions[0].groups.header) return source;
  const { child, existing, jsx, group, provider, header: headerVar } = actions[0].groups;
  // This is the *start* content of the Home toolbar, not an action registry.
  // A HeaderAction here registers into the end-action slot and is omitted on
  // the empty Home route. Render Entry's button directly in this slot.
  const entry = `(0,${jsx}.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:${state}?.composerProps?.conversationId??null,jsx:${jsx}.jsx,hideLegacyEntry:true})`;
  const replacement = `let ${child}=(0,${jsx}.jsx)(${group},{start:(0,${jsx}.jsxs)(${jsx}.Fragment,{children:[(0,${jsx}.jsx)(${provider},{children:${existing}}),${mode}===\`local\`?${entry}:null]})});let ${headerVar}=${child}`;
  const absolute = componentStart + actions[0].index;
  const patched = source.slice(0, absolute) + replacement +
    source.slice(absolute + actions[0][0].length) + homeRendererSource();
  return countOccurrences(patched, HOME_PATCH_MARKER) === 1 &&
    countOccurrences(patched, HOME_HEADER_ANCHOR) === 1 &&
    patched.includes(replacement) ? patched : source;
}

// Current rspack Home keeps its Codex flag, task state and header action
// group in one component, while the composer and temporary-chat control live
// in separate chunks. Rebuild the header child so its memo cannot hide the
// current task or the Codex-home flag.
function applyRspackAcpHomeTaskUiPatch(source) {
  const id = "[A-Za-z_$][\\w$]*";
  const ref = `${id}(?:\\.${id})*`;
  // Official 26.1218 marks the Home component with a `"use forget"` directive
  // ahead of its hoisted locals, so the function head admits that directive.
  const starts = [...source.matchAll(new RegExp(
    `function ${id}\\(e\\)\\{(?:"use [^";]{0,40}";)?(?:var [^;]{1,200};)?let [\\s\\S]{0,1500}?\\{[^}]{0,1500}isCodexHome:(${id}),chatHomeState:(${id}),[^}]{0,1500}homeComposerMode:(${id})`, "g"))];
  if (starts.length !== 1) return source;
  const match = starts[0], open = source.indexOf("{", match.index);
  const { findMatchingBrace } = require("../../../scripts/patches/lib/minified-js.js");
  const end = findMatchingBrace(source, open);
  if (end < 0 || end - open > 60000) return source;
  const component = source.slice(match.index, end + 1);
  // Official 26.1204 adds an optional scroll-under flag between the fade and
  // the header child; the child binding stays the anchor.
  const headers = [...component.matchAll(new RegExp(
    `\\(0,(${id})\\.jsx\\)\\((${ref})\\.Header,\\{contentFade:!1,(?:scrollUnder:${id},)?children:(${id})\\}\\)`, "g"))];
  if (headers.length !== 1) return source;
  const [, jsx, , child] = headers[0];
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const aliases = [...component.matchAll(new RegExp(`let ${escape(child)}=(${id});`, "g"))];
  if (aliases.length !== 1) return source;
  const oldChild = aliases[0][1];
  const groups = [...component.matchAll(new RegExp(
    `${escape(oldChild)}=\\(0,${escape(jsx)}\\.jsx\\)\\((${ref}),\\{start:\\(0,${escape(jsx)}\\.jsx\\)\\((${ref}),\\{children:(${id})\\}\\)\\}\\)`, "g"))];
  if (groups.length !== 1 || groups[0].index >= aliases[0].index || aliases[0].index >= headers[0].index) return source;
  const [, group, provider, existing] = groups[0];
  const entry = `(0,${jsx}.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:${match[2]}?.composerProps?.conversationId??null,jsx:${jsx}.jsx,hideLegacyEntry:true})`;
  const replacement = `let ${child}=(0,${jsx}.jsx)(${group},{start:(0,${jsx}.jsxs)(${jsx}.Fragment,{children:[(0,${jsx}.jsx)(${provider},{children:${existing}}),${match[1]}?${entry}:null]})});`;
  const index = match.index + aliases[0].index;
  return source.slice(0, index) + replacement + source.slice(index + aliases[0][0].length) + homeRendererSource();
}

function applyAcpHomeTaskUiPatch(source) {
  if (typeof source !== "string" || source === "") {
    recordStrategy("acp-home-new-task-entry", "none");
    return source;
  }
  const markerCount = countOccurrences(source, HOME_PATCH_MARKER);
  if (markerCount === 1) {
    recordStrategy("acp-home-new-task-entry", "already-applied");
    return source;
  }
  if (markerCount === 0) {
    const current = applyRspackAcpHomeTaskUiPatch(source);
    if (current !== source) {
      recordStrategy("acp-home-new-task-entry", "upstream");
      return current;
    }
  }
  if (markerCount > 1 || countOccurrences(source, HOME_HEADER_ANCHOR) !== 1 ||
      countOccurrences(source, HOME_COMPOSER_ROOT_ANCHOR) !== 1) {
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Could not isolate Codex Home header - skipping ACP new-task entry");
    return source;
  }
  const anchor = source.indexOf(HOME_HEADER_ANCHOR);
  const starts = [...source.slice(Math.max(0, anchor - 22000), anchor).matchAll(
    /function [A-Za-z_$][\w$]*\(e\)\{"use forget";/g)];
  const last = starts.at(-1);
  const functionStart = last ? Math.max(0, anchor - 22000) + last.index : -1;
  if (functionStart < 0 || anchor - functionStart > 20000) {
    const modern = applyModernAcpHomeTaskUiPatch(source);
    if (modern !== source) {
      recordStrategy("acp-home-new-task-entry", "upstream");
      return modern;
    }
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Codex Home component boundary changed - skipping ACP new-task entry");
    return source;
  }
  const component = source.slice(functionStart, Math.min(source.length, functionStart + 650));
  const state = /chatHomeState:([A-Za-z_$][\w$]*)/.exec(component);
  const mode = /homeComposerMode:([A-Za-z_$][\w$]*)/.exec(component);
  const headerCall = new RegExp("\\(0,([A-Za-z_$][\\w$]*)\\.jsx\\)\\(([A-Za-z_$][\\w$]*)\\.HeaderAction,\\{" +
    HOME_HEADER_ANCHOR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "").exec(source.slice(anchor - 100, anchor + HOME_HEADER_ANCHOR.length));
  if (!state || !mode || !headerCall) {
    const modern = applyModernAcpHomeTaskUiPatch(source);
    if (modern !== source) {
      recordStrategy("acp-home-new-task-entry", "upstream");
      return modern;
    }
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Codex Home header render contract changed - skipping ACP new-task entry");
    return source;
  }
  const jsx = headerCall[1], headerNamespace = headerCall[2];
  const tail = source.slice(anchor, anchor + 1600);
  const headerRender = new RegExp("\\(0," + jsx + "\\.jsx\\)\\(" + headerNamespace +
    "\\.Header,\\{children:([A-Za-z_$][\\w$]*)\\}\\)").exec(tail);
  if (!headerRender) {
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Codex Home header child changed - skipping ACP new-task entry");
    return source;
  }
  const headerStart = anchor + headerRender.index;
  const ownerRegion = source.slice(functionStart, headerStart);
  const actionOwnerPattern = new RegExp(
    "([A-Za-z_$][\\w$]*)=\\(0," + jsx + "\\.jsx\\)\\(([A-Za-z_$][\\w$]*),\\{start:" +
      "([A-Za-z_$][\\w$]*),startActions:([A-Za-z_$][\\w$]*)\\}\\)",
    "g",
  );
  const actionOwners = [...ownerRegion.matchAll(actionOwnerPattern)];
  if (actionOwners.length === 0) {
    // The current Home header passes its actions directly to the Header
    // component, rather than through a cached action-group child.
    const directOwnerPattern = new RegExp(
      "([A-Za-z_$][\\w$]*)=\\(0," + jsx + "\\.jsx\\)\\(([A-Za-z_$][\\w$]*),\\{start:([A-Za-z_$][\\w$]*)\\}\\)",
      "g",
    );
    const directOwners = [...ownerRegion.matchAll(directOwnerPattern)];
    if (directOwners.length !== 1 ||
        !source.includes("function " + directOwners[0][2] + "(e)") ||
        !source.slice(source.indexOf("function " + directOwners[0][2] + "(e)"),
          source.indexOf("function " + directOwners[0][2] + "(e)") + 180).includes("startActions:")) {
      recordStrategy("acp-home-new-task-entry", "none");
      console.warn("WARN: Codex Home header action owner changed - skipping ACP new-task entry");
      return source;
    }
    const directOwner = directOwners[0];
    const directAliases = [...ownerRegion.matchAll(new RegExp(
      "let ([A-Za-z_$][\\w$]*)=" + directOwner[1] + "(?=,)", "g",
    ))].filter((match) => match[1] === headerRender[1]);
    if (directAliases.length !== 1) {
      recordStrategy("acp-home-new-task-entry", "none");
      console.warn("WARN: Codex Home header action alias changed - skipping ACP new-task entry");
      return source;
    }
    const entry = "(0," + jsx + ".jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:" + state[1] +
      "?.composerProps?.conversationId??null,jsx:" + jsx + ".jsx,HeaderAction:" +
      headerNamespace + ".HeaderAction,hideLegacyEntry:true})";
    const replacement = "let " + headerRender[1] + "=(0," + jsx + ".jsx)(" + directOwner[2] +
      ",{start:" + directOwner[3] + ",startActions:" + mode[1] + "===`local`?" + entry + ":null})";
    const aliasStart = functionStart + directAliases[0].index;
    const patched = source.slice(0, aliasStart) + replacement +
      source.slice(aliasStart + directAliases[0][0].length) + homeRendererSource();
    if (countOccurrences(patched, HOME_PATCH_MARKER) === 1 &&
        countOccurrences(patched, HOME_HEADER_ANCHOR) === 1 && patched.includes(replacement)) {
      recordStrategy("acp-home-new-task-entry", "upstream");
      return patched;
    }
    recordStrategy("acp-home-new-task-entry", "none");
    return source;
  }
  if (actionOwners.length !== 1) {
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Codex Home header action owner changed - skipping ACP new-task entry");
    return source;
  }
  const actionOwner = actionOwners[0];
  const childAliasPattern = new RegExp(
    "let " + headerRender[1] + "=" + actionOwner[1] + "(?=[,;])",
    "g",
  );
  const childAliases = [...ownerRegion.matchAll(childAliasPattern)];
  if (childAliases.length !== 1) {
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: Codex Home header action alias changed - skipping ACP new-task entry");
    return source;
  }
  // Home may have a mounted Codex composer before chatHomeState exposes
  // composerProps; the mode and shared composer own the setup affordance. The
  // Header owns one structured action group, so add ACP to that group's
  // startActions instead of rendering another sibling that the Header does not
  // expose. Rebuild only the aliased child so current mode/task identity cannot
  // be hidden behind the upstream action-group memo.
  const entry = "(0," + jsx + ".jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:" + state[1] +
    "?.composerProps?.conversationId??null,jsx:" + jsx + ".jsx,HeaderAction:" +
    headerNamespace + ".HeaderAction,hideLegacyEntry:true})";
  const actionChildren = "(0," + jsx + ".jsxs)(" + jsx + ".Fragment,{children:[" + actionOwner[4] +
    "," + mode[1] + "===`local`?" + entry + ":null]})";
  const headerChild = "(0," + jsx + ".jsx)(" + actionOwner[2] + ",{start:" + actionOwner[3] +
    ",startActions:" + actionChildren + "})";
  const replacement = "let " + headerRender[1] + "=" + headerChild;
  const aliasStart = functionStart + childAliases[0].index;
  let patched = source.slice(0, aliasStart) + replacement +
    source.slice(aliasStart + childAliases[0][0].length);
  patched += homeRendererSource();
  if (countOccurrences(patched, HOME_PATCH_MARKER) !== 1 ||
      countOccurrences(patched, HOME_HEADER_ANCHOR) !== 1 ||
      !patched.includes(replacement)) {
    recordStrategy("acp-home-new-task-entry", "none");
    console.warn("WARN: ACP new-task entry splice could not be verified - skipping");
    return source;
  }
  recordStrategy("acp-home-new-task-entry", "upstream");
  return patched;
}

module.exports = {
  applyModernAcpHomeTaskUiPatch,
  applyRspackAcpHomeTaskUiPatch,
  applyAcpHomeTaskUiPatch,
};
