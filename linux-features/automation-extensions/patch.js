"use strict";

const {
  extractedAppPatch,
  mainBundlePatch,
  webviewAssetPatch,
} = require("../../scripts/patches/descriptor.js");
const {
  AUTOMATION_SCHEDULE_ASSET_NEEDLES,
  applyAutomationScheduleMultiTimePatch,
  matchesAutomationScheduleContract,
} = require("../../scripts/patches/impl/automation-schedule.js");
const {
  AUTOMATION_UPDATE_EAGER_TOOL_ASSET_NEEDLES,
  applyAutomationUpdateEagerToolPatch,
  matchesAutomationUpdateEagerToolContract,
} = require("./eager-update.js");
const {
  AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES,
  applyAutomationPausedCreatePatch,
  matchesAutomationCreateMapperStatusContract,
  patchAutomationCreateMapperStatus,
} = require("./paused-create.js");
const {
  AUTOMATION_READ_PROJECTION_ASSET_NEEDLES,
  applyAutomationReadProjectionPatch,
  applyAutomationReadViewPatch,
  matchesAutomationReadProjectionContract,
} = require("./read-projection.js");

// Both owners live in rspack webview chunks with content-hashed names, so
// they are located by stable content needles plus a unique semantic contract.
module.exports = [
  webviewAssetPatch({
    id: "multi-time-rrule",
    phase: "webview-asset",
    order: 20_100,
    ciPolicy: "optional",
    assetNeedles: AUTOMATION_SCHEDULE_ASSET_NEEDLES,
    assetMatch: matchesAutomationScheduleContract,
    missingDescription: "automation schedule bundle",
    skipDescription: "RRULE multi-time patch",
    apply: applyAutomationScheduleMultiTimePatch,
  }),
  extractedAppPatch({
    id: "paused-create-status",
    phase: "extracted-app:pre-webview",
    order: 20_105,
    ciPolicy: "optional",
    apply: applyAutomationPausedCreatePatch,
    status: (result, warnings) => {
      if (!result?.matched) {
        return { status: "skipped-optional", reason: result?.reason ?? warnings[0] ?? null };
      }
      return result.changed === 1 ? "applied" : "already-applied";
    },
  }),
  webviewAssetPatch({
    id: "paused-create-tool-mapper",
    phase: "webview-asset",
    order: 20_107,
    ciPolicy: "optional",
    pattern: /^(?:app-(?:initial|shared)-[^.]+|\d+\.[^.]+)\.js$/,
    assetNeedles: AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES,
    assetMatch: matchesAutomationCreateMapperStatusContract,
    missingDescription: "automation create tool mapper bundle",
    skipDescription: "automation create tool status mapper patch",
    apply: patchAutomationCreateMapperStatus,
  }),
  mainBundlePatch({
    id: "automation-read-view-handler",
    order: 20_108,
    ciPolicy: "optional",
    apply: applyAutomationReadViewPatch,
  }),
  webviewAssetPatch({
    id: "automation-read-projection",
    phase: "webview-asset",
    order: 20_109,
    ciPolicy: "optional",
    pattern: /^(?:app-(?:initial|shared)-[^.]+|\d+\.[^.]+)\.js$/,
    assetNeedles: AUTOMATION_READ_PROJECTION_ASSET_NEEDLES,
    assetMatch: matchesAutomationReadProjectionContract,
    missingDescription: "automation_update public read result bundle",
    skipDescription: "automation_update structured read projection patch",
    apply: applyAutomationReadProjectionPatch,
  }),
  webviewAssetPatch({
    id: "eager-automation-update",
    phase: "webview-asset",
    order: 20_111,
    ciPolicy: "optional",
    assetNeedles: AUTOMATION_UPDATE_EAGER_TOOL_ASSET_NEEDLES,
    assetMatch: matchesAutomationUpdateEagerToolContract,
    missingDescription: "dynamic Codex app tools bundle",
    skipDescription: "automation_update eager dynamic tool patch",
    apply: applyAutomationUpdateEagerToolPatch,
  }),
];
