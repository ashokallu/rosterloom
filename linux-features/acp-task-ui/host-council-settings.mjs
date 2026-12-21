// The narrow trusted settings API for the app-wide Council mode.
//
// The control panel may ask what the mode is and may ask for a new one. It
// never chooses where the mode lives: the host owns the child task root and
// passes it in, so a request can never point the mode at another folder.
//
// Enforce is never reached by accident. It needs an explicit confirmation
// beside the mode, so an upgrade, a restore, a replayed request or a stale
// view can not turn enforcement on. A write is read back from the private
// file before it is reported, so the panel only ever shows a mode the host
// actually persisted.
import { lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { currentMode, writeProductionMode } from "./host-council-mode.mjs";
import { PRODUCTION_MODES, loadProductionActivation } from "./host-council-policy.mjs";

export { PRODUCTION_MODES };

/** The host's own state root. It is created closed to group and others. */
function ensurePrivateRoot(rootDir) {
  try { mkdirSync(rootDir, { recursive: true, mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  const stat = lstatSync(rootDir);
  if (!stat.isDirectory()) throw new Error("the Council state root is not a directory");
  return rootDir;
}

/**
 * The mode the whole application is under right now.
 *
 * The status separates a missing or explicit off from a file the host cannot
 * trust: an invalid status still reads as off, because that is what the host
 * enforces, and the panel can say why the switch had no effect.
 */
export function readCouncilProductionMode({ rootDir } = {}) {
  if (typeof rootDir !== "string" || rootDir === "" || !isAbsolute(rootDir))
    throw new Error("the Council state root is required");
  const activation = loadProductionActivation({ rootDir });
  const status = ["off", "observe", "enforce", "invalid"].includes(activation.status) ? activation.status : "invalid";
  return {
    mode: status === "invalid" ? "off" : status,
    status,
    version: activation.version ?? null,
    protocolPinned: typeof activation.protocolDigest === "string" && activation.protocolDigest.length === 64,
    modes: [...PRODUCTION_MODES],
  };
}

/**
 * Writes one mode and answers the mode now in force.
 *
 * The mode must be one of the three the owner can set. Enforce additionally
 * needs confirmEnforce, so nothing but a deliberate action reaches it. The
 * result is read back from the private file, and a mode the host cannot
 * confirm is an error rather than a reported success.
 */
export function setCouncilProductionMode({ rootDir, mode, confirmEnforce = false } = {}) {
  if (typeof rootDir !== "string" || rootDir === "" || !isAbsolute(rootDir))
    throw new Error("the Council state root is required");
  if (!PRODUCTION_MODES.includes(mode)) throw new Error("the Council mode must be off, observe or enforce");
  if (mode === "enforce" && confirmEnforce !== true)
    throw new Error("enforcement needs an explicit confirmation");
  ensurePrivateRoot(rootDir);
  const previous = currentMode({ rootDir });
  const applied = writeProductionMode({ rootDir, mode });
  // The writer already reads the file back; read it once more, independently,
  // so the panel never shows a mode the host did not persist.
  const confirmed = readCouncilProductionMode({ rootDir });
  if (applied !== mode || confirmed.mode !== mode)
    throw new Error("the host could not confirm the new Council mode");
  return { ...confirmed, previous, changed: previous !== mode };
}

/** Where the mode lives under the host's state root. Never a request's choice. */
export function councilProductionConfigPath(rootDir) {
  if (typeof rootDir !== "string" || rootDir === "" || !isAbsolute(rootDir))
    throw new Error("the Council state root is required");
  return join(rootDir, "council-production", "config.json");
}
