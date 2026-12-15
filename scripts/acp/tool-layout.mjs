// Locates the ACP feature directory and core directory for the owner tools
// (AGY Connect, the live ladders, the inventory probe) from wherever they run.
//
// Two layouts exist for the same files:
//   repository:  <repo>/scripts/acp/<tool>.mjs      with the feature at
//                <repo>/linux-features/acp-task-ui and the core at scripts/acp
//   installed:   <feature>/acp/<tool>.mjs            staged by the .deb, with
//                the feature one level up and the core beside the tool
// `--feature-dir <dir>` and `--core-dir <dir>` override either, and are
// removed from the returned argv so each tool's own parser never sees them.
// The installed layout is recognised by the feature's runtime module sitting
// one level above an `acp` directory, never by an absolute path.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_APP_DIR = "/opt/rosterloom";
export const INSTALLED_FEATURE_PATH = ".codex-linux/features/acp-task-ui";
export const INSTALLED_FEATURE_DIR = path.join(DEFAULT_APP_DIR, INSTALLED_FEATURE_PATH);
const FEATURE_MARKER = "host-runtime.mjs";

function absolute(value, flag) {
  if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value)) {
    throw new Error(`${flag} requires an absolute directory path`);
  }
  return path.resolve(value);
}

export function resolveToolLayout(importMetaUrl, argv = [], {
  exists = existsSync, preferInstalled = false, appDir = process.env.CODEX_LINUX_APP_DIR,
} = {}) {
  const installedFeatureDir = appDir && path.isAbsolute(appDir)
    ? path.join(appDir, INSTALLED_FEATURE_PATH) : INSTALLED_FEATURE_DIR;
  const rest = [];
  let featureDir = null;
  let coreDir = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--feature-dir") { featureDir = absolute(argv[index + 1], arg); index += 1; }
    else if (arg === "--core-dir") { coreDir = absolute(argv[index + 1], arg); index += 1; }
    else rest.push(arg);
  }
  let layout = "override";
  if (featureDir === null) {
    const toolDir = path.dirname(fileURLToPath(importMetaUrl));
    const staged = path.dirname(toolDir);
    if (path.basename(toolDir) === "acp" && exists(path.join(staged, FEATURE_MARKER))) {
      layout = "installed";
      featureDir = staged;
      coreDir ??= toolDir;
    } else if (preferInstalled && exists(path.join(installedFeatureDir, FEATURE_MARKER))) {
      layout = "installed";
      featureDir = installedFeatureDir;
      coreDir ??= path.join(installedFeatureDir, "acp");
    } else {
      layout = "repository";
      const repoRoot = path.resolve(toolDir, "..", "..");
      featureDir = path.join(repoRoot, "linux-features", "acp-task-ui");
      coreDir ??= path.join(repoRoot, "scripts", "acp");
    }
  }
  if (coreDir === null) {
    const staged = path.join(featureDir, "acp");
    coreDir = exists(path.join(staged, "core.mjs")) ? staged
      : path.resolve(path.dirname(fileURLToPath(importMetaUrl)));
  }
  if (!exists(path.join(featureDir, FEATURE_MARKER))) {
    throw new Error(`ACP feature directory has no ${FEATURE_MARKER}: ${featureDir}`);
  }
  if (!exists(path.join(coreDir, "core.mjs"))) {
    throw new Error(`ACP core directory has no core.mjs: ${coreDir}`);
  }
  return Object.freeze({ layout, featureDir, coreDir, argv: rest });
}
