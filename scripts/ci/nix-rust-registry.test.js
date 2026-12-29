#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const flake = fs.readFileSync(path.resolve(__dirname, "../../flake.nix"), "utf8");

test("directory installer retains the selected Mini helper in its runtime closure", () => {
  const closure = flake.slice(flake.indexOf("installerRuntimeClosure ="), flake.indexOf("installerPreviousRuntimeClosure ="));
  assert.match(closure, /globalDictationHelper\s+petKwinHelper\s+mcpReaperHelper/);
});

test("Nix Rust dependencies use the checksum-verified static crates.io endpoint", () => {
  assert.match(flake, /staticCratesFetchurl\s*=\s*args:\s*pkgs\.fetchurl/);
  assert.match(flake, /"https:\/\/crates\.io\/api\/v1\/crates"/);
  assert.match(flake, /"https:\/\/static\.crates\.io\/crates"/);
  assert.match(
    flake,
    /staticCratesImportCargoLock\s*=\s*pkgs\.rustPlatform\.importCargoLock\.override/,
  );
  assert.match(
    flake,
    /staticCratesBuildRustPackage\s*=\s*pkgs\.rustPlatform\.buildRustPackage\.override/,
  );

  for (const lockFile of [
    "./Cargo.lock",
    "./global-dictation-linux/Cargo.lock",
    "./linux-features/pet-overlay/kwin-helper/Cargo.lock",
    "./linux-features/mcp-helper-reaper/reaper/Cargo.lock",
    "./nix/watchbound-Cargo.lock",
  ]) {
    assert.ok(
      flake.includes(`cargoLock.lockFile = ${lockFile};`),
      `${lockFile} must use the static crates.io registry mapping`,
    );
  }

  assert.equal((flake.match(/staticCratesBuildRustPackage \{/g) ?? []).length, 5);
  assert.doesNotMatch(flake, /pkgs\.rustPlatform\.buildRustPackage \{/);
});

test("Nix rejects every feature that stages the composed CLI until the flake supplies it", () => {
  const root = path.resolve(__dirname, "../..");
  const features = path.join(root, "linux-features");
  // The composed CLI hook requires this independently recorded digest. A hook
  // that delegates to it has the same requirement.
  const needsComposedCli = fs.readdirSync(features, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((id) => {
      const hook = path.join(features, id, "stage.sh");
      return fs.existsSync(hook)
        && /CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256|structured-user-decisions\/stage\.sh/.test(fs.readFileSync(hook, "utf8"));
    })
    .sort();
  const nix = fs.readFileSync(path.join(root, "nix/linux-features.nix"), "utf8");
  const declared = [.../composedCliFeatureIds = \[([^\]]*)\]/.exec(nix)[1].matchAll(/"([^"]+)"/g)].map(([, id]) => id);
  assert.ok(needsComposedCli.length > 0);
  assert.deepEqual(declared, needsComposedCli);
  assert.match(nix, /internalFeatureIds \+\+ composedCliFeatureIds/);
  assert.match(nix, /if composedCli != \[ \] then\s+throw /);
  assert.doesNotMatch(flake, /CODEX_STRUCTURED_USER_DECISIONS_(?:SOURCE|EXPECTED_SHA256)/);
});
