#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const script = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/inventory-build-artifacts.sh",
);

test("inventory includes both backup families, nested targets, and selected paths", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-inventory-"));
  const externalCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-desktop-ci-root-"));
  const externalCache = path.join(externalCacheRoot, "codex-desktop-linux-ci");
  fs.mkdirSync(externalCache);
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(externalCacheRoot, { recursive: true, force: true });
  });
  childProcess.execFileSync("git", ["init", "--quiet", repo]);
  const paths = [
    "codex-app.backup-one",
    "codex-app-next.backup-two",
    "target",
    "linux-features/example/reaper/target",
    "codex-app-candidate-v3",
    "reports/current",
  ];
  for (const relative of paths) {
    fs.mkdirSync(path.join(repo, relative), { recursive: true });
    fs.writeFileSync(path.join(repo, relative, "generated"), relative);
  }
  const packages = ["dist/rosterloom_1_amd64.deb", "dist-next/codex-desktop_1_amd64.deb"];
  for (const relative of packages) {
    fs.mkdirSync(path.dirname(path.join(repo, relative)), { recursive: true });
    fs.writeFileSync(path.join(repo, relative), relative);
  }

  const result = childProcess.spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      CODEX_DESKTOP_CUSTOM_REPO: repo,
      CODEX_DESKTOP_CANDIDATE_PATH: path.join(repo, "codex-app-candidate-v3"),
      CODEX_DESKTOP_REPORT_DIR: path.join(repo, "reports/current"),
      XDG_CACHE_HOME: externalCacheRoot,
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  const byPath = new Map(report.artifacts.map((artifact) => [artifact.path, artifact]));
  for (const relative of paths) {
    assert.ok(byPath.has(path.join(repo, relative)), `missing ${relative}`);
  }
  for (const relative of packages) {
    assert.equal(byPath.get(path.join(repo, relative))?.kind, "package-output", `missing ${relative}`);
  }
  assert.equal(byPath.get(path.join(repo, "codex-app-next.backup-two")).kind, "codex-app-backup");
  assert.equal(
    byPath.get(path.join(repo, "linux-features/example/reaper/target")).kind,
    "nested-cargo-target",
  );
  assert.equal(byPath.get(path.join(repo, "codex-app-candidate-v3")).tracked_entries, 0);
  assert.equal(report.external_artifacts.length, 1);
  assert.equal(report.external_artifacts[0].path, externalCache);
  assert.equal(report.external_artifacts[0].kind, "cross-distro-ci-cache");
  assert.equal(report.external_artifacts[0].evidence_only, true);
});
