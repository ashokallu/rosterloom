"use strict";

// The in-progress files-changed tooltip is closed by Radix on an ancestor
// scroll, including automatic chat scrolling while its content is hovered.
// Mark only that trigger and keep its scroll handler open while the pointer
// is over the trigger or its tooltip. Other dismissal paths remain intact.
const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const TRIGGER_ATTRIBUTE = "data-codex-files-changed-trigger";
const HOVER_ATTRIBUTE = "data-codex-files-changed-hover";
const SCROLL_MARKER = "codexLinuxFilesChangedHoverV1";
const triggerPattern = /\(0,[\w$]+\.jsx\)\([\w$]+\.m\.Trigger,\{children:\(0,[\w$]+\.jsxs\)\("button",\{type:"button",(?=[\s\S]{0,500}\.formatMessage\([\w$]+\.filesChanged,\{fileCount:)/g;
// Official 26.1215+ (React Compiler) hoists the formatMessage(filesChanged) call
// above the Tooltip.Root (disableHoverableContent:!1) and passes the memoized
// string variable into the trigger button's truncate-text span alongside the
// diff linesAdded/linesRemoved summary.
const hoistedTriggerPattern = /\.formatMessage\([\w$]+\.filesChanged,\{fileCount:[\s\S]{0,600}disableHoverableContent:!1[\s\S]{0,120}(\(0,[\w$]+\.jsx\)\([\w$]+\.m\.Trigger,\{children:\(0,[\w$]+\.jsxs\)\("button",\{type:"button",)(?=[\s\S]{0,400}className:"truncate-text",children:[\s\S]{0,200}linesAdded:[\s\S]{0,80}linesRemoved:)/g;
const contentPattern = /\(0,[\w$]+\.jsx\)\([\w$]+\.m\.Content,\{(?=align:"center",side:"top",sideOffset:4,onMouseDown:)/g;
const scrollPattern = /([\w$]+)\.target instanceof Node&&\1\.target\.contains\(([\w$]+)\.trigger\)&&([\w$]+)\(\)/g;

function findFilesChangedTriggers(source) {
  const inline = [...source.matchAll(triggerPattern)].map(match => ({
    index: match.index,
    text: match[0],
  }));
  const hoisted = [...source.matchAll(hoistedTriggerPattern)].map(match => ({
    index: match.index + match[0].length - match[1].length,
    text: match[1],
  }));
  const byIndex = new Map();
  for (const hit of [...inline, ...hoisted]) {
    byIndex.set(hit.index, hit);
  }
  return [...byIndex.values()];
}

function patchFilesChangedTrigger(source) {
  if (typeof source !== "string") {
    recordStrategy("files-changed-hover-trigger", "none");
    return source;
  }
  if (source.includes(TRIGGER_ATTRIBUTE)) {
    recordStrategy("files-changed-hover-trigger", "already-applied");
    return source;
  }
  const matches = findFilesChangedTriggers(source);
  if (matches.length !== 1) {
    recordStrategy("files-changed-hover-trigger", "none");
    return source;
  }
  const match = matches[0];
  const contentMatches = [...source.matchAll(contentPattern)].filter(content =>
    content.index > match.index && content.index - match.index < 1024);
  if (contentMatches.length !== 1) {
    recordStrategy("files-changed-hover-trigger", "none");
    return source;
  }
  const content = contentMatches[0];
  const hoverEvents = `onPointerEnter:e=>e.currentTarget.setAttribute("${HOVER_ATTRIBUTE}",""),` +
    `onPointerLeave:e=>e.currentTarget.removeAttribute("${HOVER_ATTRIBUTE}"),`;
  const blurClear = `onBlur:e=>e.currentTarget.removeAttribute("${HOVER_ATTRIBUTE}"),`;
  const marked = match.text.replace('type:"button",', `"${TRIGGER_ATTRIBUTE}":"",${hoverEvents}${blurClear}type:"button",`);
  recordStrategy("files-changed-hover-trigger", "upstream");
  return source.slice(0, match.index) + marked + source.slice(match.index + match.text.length, content.index) +
    content[0] + hoverEvents + source.slice(content.index + content[0].length);
}

function patchTooltipScrollClose(source) {
  if (typeof source !== "string") {
    recordStrategy("files-changed-hover-scroll", "none");
    return source;
  }
  if (source.includes(SCROLL_MARKER)) {
    recordStrategy("files-changed-hover-scroll", "already-applied");
    return source;
  }
  if (!source.includes('"TooltipContentImpl"')) {
    recordStrategy("files-changed-hover-scroll", "none");
    return source;
  }
  const matches = [...source.matchAll(scrollPattern)];
  if (matches.length !== 1) {
    recordStrategy("files-changed-hover-scroll", "none");
    return source;
  }
  const match = matches[0];
  const [, event, tooltip, close] = match;
  const replacement = `${event}.target instanceof Node&&${event}.target.contains(${tooltip}.trigger)&&` +
    `!(/*${SCROLL_MARKER}*/${tooltip}.trigger.hasAttribute("${TRIGGER_ATTRIBUTE}")&&` +
    `(${tooltip}.trigger.hasAttribute("${HOVER_ATTRIBUTE}")||${tooltip}.trigger.ownerDocument.getElementById(${tooltip}.contentId)?.hasAttribute("${HOVER_ATTRIBUTE}")))&&${close}()`;
  recordStrategy("files-changed-hover-scroll", "upstream");
  return source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
}

const descriptors = [
  {
    id: "files-changed-hover-trigger",
    phase: "webview-asset",
    order: 20_810,
    ciPolicy: "optional",
    pattern: /^(?:\d+\.[^.]+)\.js$/,
    assetNeedles: [".filesChanged,{fileCount:", "disableHoverableContent:!1"],
    assetMatch: source => {
      return source.includes(TRIGGER_ATTRIBUTE) || findFilesChangedTriggers(source).length === 1;
    },
    missingDescription: "files-changed tooltip trigger",
    skipDescription: "files-changed tooltip trigger marked",
    apply: patchFilesChangedTrigger,
  },
  {
    id: "files-changed-hover-scroll",
    phase: "webview-asset",
    order: 20_811,
    ciPolicy: "optional",
    allowMultipleAssets: true,
    pattern: /^(?:\d+\.[^.]+)\.js$/,
    assetNeedles: ['"TooltipContentImpl"', '"handleScroll"'],
    assetMatch: source => {
      const matches = [...source.matchAll(scrollPattern)].length;
      if (source.includes(SCROLL_MARKER)) {
        if (matches > 0) throw new Error("Partially patched tooltip scroll handlers in one bundle");
        return true;
      }
      if (!source.includes('"TooltipContentImpl"')) return false;
      if (matches > 1) throw new Error("Ambiguous tooltip scroll handlers in one bundle");
      return matches === 1;
    },
    missingDescription: "tooltip ancestor scroll handler",
    skipDescription: "files-changed tooltip preserves hover during scrolling",
    apply: patchTooltipScrollClose,
  },
];

module.exports = { TRIGGER_ATTRIBUTE, HOVER_ATTRIBUTE, SCROLL_MARKER, patchFilesChangedTrigger, patchTooltipScrollClose, descriptors };
