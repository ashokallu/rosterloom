"use strict";

// The renderer bundles that publish the ACP factories. Every slice owns one
// of these so a marker stays next to the code it publishes.

const { PATCH_MARKER, HOME_PATCH_MARKER, COMPOSER_PATCH_MARKER, INLINE_PATCH_MARKER } = require("../patches/markers.js");
const { acpMarkdownFactory } = require("./markdown.js");
const { acpTaskUiFactory } = require("./task-ui.js");
const { acpTaskInlineFactory } = require("./task-inline.js");
const { acpTurnPickerFactory } = require("./turn-picker.js");
const { acpSlashMenuFactory } = require("./slash-menu.js");
const { acpCouncilActivityViewFactory } = require("./council-activity-view.js");
const { workbenchRuntimeSource } = require("./workbench-runtime.js");

function markdownRendererSource() {
  return ";if(!globalThis.__codexLinuxAcpMarkdown)globalThis.__codexLinuxAcpMarkdown=(" +
    acpMarkdownFactory.toString() + ")();";
}

// The Phase 5B read-only Council activity surface. Both the inline seam and
// the task panel delegate to it, so every slice that mounts one of those
// surfaces publishes the factory first.
function councilActivityViewRendererSource() {
  return ";if(!globalThis.__codexLinuxAcpCouncilActivityView)globalThis.__codexLinuxAcpCouncilActivityView=(" +
    acpCouncilActivityViewFactory.toString() + ")();";
}

// The session slash menu serves the activity cards' follow-up composers, so
// it rides with the panel and inline activity slices. It is registered before
// those Activity factories: a mount during bootstrap must find the factory
// already present, or its composer silently loses the menu.
function slashMenuRendererSource() {
  return ";if(!globalThis.__codexLinuxAcpSlashMenu)globalThis.__codexLinuxAcpSlashMenu=(" +
    acpSlashMenuFactory.toString() + ")();";
}

function rendererSource() {
  return (
    "\n;/*" +
    PATCH_MARKER +
    "*/" + markdownRendererSource() +
    slashMenuRendererSource() +
    councilActivityViewRendererSource() +
    "if(!globalThis.__codexLinuxAcpTaskUi)globalThis.__codexLinuxAcpTaskUi=(" +
    acpTaskUiFactory.toString() +
    ")();"
  );
}

function homeRendererSource() {
  return "\n;/*" + HOME_PATCH_MARKER +
    "*/" + markdownRendererSource() +
    councilActivityViewRendererSource() +
    "if(!globalThis.__codexLinuxAcpTaskUi)globalThis.__codexLinuxAcpTaskUi=(" +
    acpTaskUiFactory.toString() + ")();";
}

function composerRendererSource() {
  return (
    "\n;/*" + COMPOSER_PATCH_MARKER +
    "*/;if(!globalThis.__codexLinuxAcpTurnPicker)globalThis.__codexLinuxAcpTurnPicker=(" +
    acpTurnPickerFactory.toString() + ")();" +
    // The picker carries the council Workbench button, so the request helper
    // has to sit next to it.
    workbenchRuntimeSource()
  );
}

function inlineRendererSource() {
  return "\n;/*" + INLINE_PATCH_MARKER +
    "*/" + markdownRendererSource() +
    slashMenuRendererSource() +
    councilActivityViewRendererSource() +
    "globalThis.__codexLinuxAcpTaskInline=(" +
    acpTaskInlineFactory.toString() + ")();" +
    // The activity row carries the activity Workbench button.
    workbenchRuntimeSource();
}

module.exports = {
  markdownRendererSource,
  councilActivityViewRendererSource,
  rendererSource,
  homeRendererSource,
  composerRendererSource,
  inlineRendererSource,
  slashMenuRendererSource,
};
