"use strict";

const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { findRspackLocalToolbar, hasLocalPageAnchor } = require("../../scripts/patches/lib/rspack-local-toolbar.js");
const MARKER = "codexLinuxTaskListHeaderV1";
const identifier = "[A-Za-z_$][\\w$]*";
const dotted = identifier + "(?:\\." + identifier + ")*";

// Reuse the already-installed ACP action when present; otherwise locate the
// upstream task Share action with the same task-view and gate checks.
function patchTaskHeader(source) {
  if (typeof source !== "string" || !hasLocalPageAnchor(source) ||
      !source.includes("onOpenSubagentsPanel") || !source.includes("conversationId")) return null;
  if (source.includes(MARKER)) return { source, changed: 0 };
  const acp = new RegExp(`\\(0,(${identifier})\\.jsx\\)\\(globalThis\\.__codexLinuxAcpTaskUi\\.Entry,\\{conversationId:(${identifier}),jsx:\\1\\.jsx,HeaderAction:(${dotted})\\.HeaderAction(?:,hideLegacyEntry:true)?\\}\\)`, "g");
  const matches = [...source.matchAll(acp)];
  if (matches.length > 1) return null;
  if (matches.length === 1) {
    const m = matches[0], jsx = m[1], thread = m[2], header = m[3];
    const task = `(0,${jsx}.jsx)(CodexLinuxLiveTaskListToolbar.Entry,{threadId:${thread},jsx:${jsx}.jsx,HeaderAction:${header}.HeaderAction})`;
    return { source: source.slice(0, m.index) + `/*${MARKER}*/(0,${jsx}.jsxs)(${jsx}.Fragment,{children:[${m[0]},${task}]})` + source.slice(m.index + m[0].length), changed: 1, jsx };
  }
  const anchors = [...source.matchAll(/actionId:(?:`codex-conversation-share`|"codex-conversation-share")/g)];
  if (anchors.length === 0) {
    const toolbar = findRspackLocalToolbar(source);
    if (!toolbar) return null;
    const { thread, jsx, header, insertAt } = toolbar;
    const task = `,/*${MARKER}*/(0,${jsx}.jsx)(CodexLinuxLiveTaskListToolbar.Entry,{threadId:${thread},jsx:${jsx}.jsx,HeaderAction:${header}.HeaderAction})`;
    return { source: source.slice(0, insertAt) + task + source.slice(insertAt), changed: 1, jsx };
  }
  if (anchors.length !== 1) return null;
  const anchor = anchors[0].index;
  const callRe = new RegExp(`\\(0,(${identifier})\\.jsx?\\)\\((${dotted})\\.HeaderAction,\\{`, "g");
  let found = null, match;
  while ((match = callRe.exec(source)) && match.index <= anchor) if (match.index + match[0].length === anchor) found = match;
  if (!found) return null;
  const jsx = found[1], header = found[2], open = found.index + found[0].length - 1;
  const end = findMatchingBrace(source, open);
  if (end < 0 || end - open > 8000 || source[end + 1] !== ")" || source[end + 2] !== ",") return null;
  const original = source.slice(found.index, end + 2);
  const convo = /conversationId:([A-Za-z_$][\w$]*)/.exec(original);
  if (!convo) return null;
  const prefix = source.slice(Math.max(0, found.index - 100), found.index);
  const gate = /(?:([A-Za-z_$][\w$]*)==null|null==([A-Za-z_$][\w$]*))((?:\|\|[A-Za-z_$][\w$]*)+)\?null:$/.exec(prefix);
  if (!gate || (gate[1] || gate[2]) !== convo[1]) return null;
  let outer = gate[3].slice(2), shareOnly = null;
  const flags = /^\|\|([A-Za-z_$][\w$]*)\|\|([A-Za-z_$][\w$]*)$/.exec(gate[3]);
  if (flags) {
    const start = source.lastIndexOf("function ", found.index), component = start < 0 ? "" : source.slice(start, found.index);
    const escaped = flags[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("(?<![\\w$])" + escaped + "=(?:[A-Za-z_$][\\w$]*|\\(0,[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)+\\))\\([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\)").test(component) &&
        (component.includes(flags[2] + "?`full-bleed`:`thread-edge-scroll`") || component.includes(flags[2] + '?"full-bleed":"thread-edge-scroll"')) &&
        component.includes(flags[2] + "?null:(0," + jsx + ".jsx)(")) { shareOnly = flags[1]; outer = flags[2]; }
  }
  const task = `(0,${jsx}.jsx)(CodexLinuxLiveTaskListToolbar.Entry,{threadId:${convo[1]},jsx:${jsx}.jsx,HeaderAction:${header}.HeaderAction})`;
  const replacement = `/*${MARKER}*/${outer}?null:(0,${jsx}.jsxs)(${jsx}.Fragment,{children:[${shareOnly ? shareOnly + "||" : ""}${convo[1]}==null?null:${original},${task}]})`;
  return { source: source.slice(0, found.index - gate[0].length) + replacement + source.slice(end + 2), changed: 1, jsx };
}
module.exports = { MARKER, patchTaskHeader };
