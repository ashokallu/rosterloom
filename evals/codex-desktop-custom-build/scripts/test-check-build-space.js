#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const guardPath = path.resolve(
  __dirname,
  "../../../.codex/skills/codex-desktop-custom-build/scripts/check-build-space.js",
);
const {
  GIB,
  MIN_POST_PHASE_RESERVE_INODES,
  POST_PHASE_RESERVE_BYTES,
  SOURCE_RELEASE_HIGH_WATER_BYTES,
  OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES,
  assertRequiredRoles,
  evaluateDevices,
  inodeReserve,
  parseArguments,
  phaseHighWaterBytes,
} = require(guardPath);

test('installed acceptance uses the measured 1.5 GiB allowance', () => {
  assert.equal(phaseHighWaterBytes('installed-admission-acceptance', []), 3 * GIB / 2);
});

function record({
  name,
  device = "1",
  availableBytes = 30 * GIB,
  totalBytes = 100 * GIB,
  availableInodes = 2_000_000,
  totalInodes = 100_000_000,
  allocatedBytes = 0,
  rolePath = `/tmp/${name}`,
  mountPath = "/",
}) {
  return {
    name,
    device,
    availableBytes,
    totalBytes,
    availableInodes,
    totalInodes,
    allocatedBytes,
    mountPath,
    path: rolePath,
    existingPath: rolePath,
  };
}

test("device evaluation groups shared roles and clamps subtraction at zero", () => {
  const highWater = 4 * GIB;
  const records = [
    record({ name: "tmpdir", allocatedBytes: 0 }),
    record({ name: "verification_workspace", allocatedBytes: 5 * GIB }),
    record({ name: "report_dir", allocatedBytes: 0 }),
    record({ name: "final_deb", allocatedBytes: 0 }),
    record({ name: "clean_app", allocatedBytes: 0 }),
  ];
  const [filesystem] = evaluateDevices(
    "package-verification",
    records,
    highWater,
  );
  assert.equal(filesystem.additionalPeakBytes, 0);
  assert.equal(filesystem.requiredBytes, POST_PHASE_RESERVE_BYTES);
  assert.equal(filesystem.paths.length, 3);
  assert.equal(filesystem.ok, true);
});

test("device evaluation conservatively tolerates live availability drift", () => {
  const highWater = 4 * GIB;
  const records = [
    record({ name: "tmpdir", availableBytes: 30 * GIB }),
    record({ name: "verification_workspace", availableBytes: 30 * GIB - 4096 }),
    record({ name: "report_dir", availableBytes: 30 * GIB - 8192 }),
    record({ name: "final_deb" }),
    record({ name: "clean_app" }),
  ];
  const [filesystem] = evaluateDevices("package-verification", records, highWater);
  assert.equal(filesystem.availableBytes, 30 * GIB - 8192);
  assert.equal(filesystem.ok, true);
});

test("device evaluation protects independent filesystems and exact threshold", () => {
  const highWater = 2 * GIB;
  const available = highWater + POST_PHASE_RESERVE_BYTES;
  const records = [
    record({ name: "tmpdir", device: "1", availableBytes: available }),
    record({
      name: "verification_workspace",
      device: "2",
      availableBytes: available - 1,
      rolePath: "/mnt/verify",
      mountPath: "/mnt/verify",
    }),
    record({ name: "candidate_asar", device: "1", availableBytes: available }),
    record({ name: "asar_cache", device: "1", availableBytes: available }),
  ];
  const filesystems = evaluateDevices("candidate-artifact-verification", records, highWater);
  assert.equal(filesystems.length, 2);
  assert.equal(filesystems.find(({ device }) => device === "1").ok, true);
  assert.equal(filesystems.find(({ device }) => device === "2").ok, false);
});

test("source release has exact roles and a fixed 26 GiB high-water", () => {
  assert.doesNotThrow(() => assertRequiredRoles("source-release-build", [
    { name: "tmpdir", path: "/tmp" },
    { name: "source_release_output", path: "/tmp/source-release" },
  ]));
  assert.equal(phaseHighWaterBytes("source-release-build", []), SOURCE_RELEASE_HIGH_WATER_BYTES);
  assert.equal(SOURCE_RELEASE_HIGH_WATER_BYTES, 26 * 1024 ** 3);
  assert.throws(
    () => assertRequiredRoles("source-release-build", [{ name: "tmpdir", path: "/tmp" }]),
    /Missing required role source_release_output/u,
  );
});

test("official AGY ACP acquisition requires exact output roles and reserves 6 GiB", () => {
  const roles = [
    { name: "tmpdir", path: "/tmp" },
    { name: "archive", path: "/tmp/agy-acp.zip" },
    { name: "server_output", path: "/tmp/agy_acp_server.par" },
    { name: "helper_output", path: "/tmp/localharness_external" },
  ];
  assert.doesNotThrow(() => assertRequiredRoles("official-agy-acp-acquisition", roles));
  assert.equal(phaseHighWaterBytes("official-agy-acp-acquisition", []),
    OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES);
  assert.throws(() => assertRequiredRoles("official-agy-acp-acquisition", roles.slice(0, 3)),
    /Missing required role helper_output/u);
  const [filesystem] = evaluateDevices("official-agy-acp-acquisition",
    roles.map(({ name, path: rolePath }) => record({ name, rolePath,
      availableBytes: OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES + POST_PHASE_RESERVE_BYTES })),
    OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES);
  assert.equal(filesystem.additionalPeakBytes, OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES);
  assert.equal(filesystem.ok, true);
});

test("inode reserve uses one percent or 100,000 and blocks at equality", () => {
  assert.equal(inodeReserve(1_000_000), MIN_POST_PHASE_RESERVE_INODES);
  assert.equal(inodeReserve(25_000_001), 250_001);
  assert.equal(
    inodeReserve(Number.MAX_SAFE_INTEGER),
    Number((BigInt(Number.MAX_SAFE_INTEGER) + 99n) / 100n),
  );
  const highWater = GIB;
  const base = {
    name: "tmpdir",
    availableBytes: highWater + POST_PHASE_RESERVE_BYTES,
    totalInodes: 25_000_001,
  };
  const [equal] = evaluateDevices(
    "js-skill-validation",
    [
      record({ ...base, availableInodes: 250_001 }),
      record({ name: "eval_workspace", totalInodes: 25_000_001, availableInodes: 250_001 }),
    ],
    highWater,
  );
  assert.equal(equal.bytesOk, true);
  assert.equal(equal.inodesOk, false);
  assert.equal(equal.ok, false);

  const [above] = evaluateDevices(
    "js-skill-validation",
    [
      record({ ...base, availableInodes: 250_002 }),
      record({ name: "eval_workspace", totalInodes: 25_000_001, availableInodes: 250_002 }),
    ],
    highWater,
  );
  assert.equal(above.inodesOk, true);
  assert.equal(above.ok, true);
});

test("device grouping keeps the lowest inode observation", () => {
  const [filesystem] = evaluateDevices(
    "js-skill-validation",
    [
      record({ name: "tmpdir", availableInodes: 1_500_000 }),
      record({ name: "eval_workspace", availableInodes: 1_250_000 }),
    ],
    GIB,
  );
  assert.equal(filesystem.availableInodes, 1_250_000);
  assert.equal(filesystem.paths.length, 2);
});

test("phase roles reject missing, unknown, duplicate, and malformed inputs", () => {
  assert.throws(
    () => assertRequiredRoles("js-skill-validation", [{ name: "tmpdir", path: "/tmp" }]),
    /Missing required role eval_workspace/u,
  );
  assert.throws(
    () => assertRequiredRoles("js-skill-validation", [
      { name: "tmpdir", path: "/tmp" },
      { name: "eval_workspace", path: "/tmp/a" },
      { name: "unexpected", path: "/tmp/b" },
    ]),
    /not valid/u,
  );
  assert.throws(
    () => parseArguments([
      "--phase", "js-skill-validation",
      "--repo", "/tmp/repo",
      "--role", "tmpdir",
    ]),
    /Invalid --role/u,
  );
});

test("device evaluation rejects unsafe integer arithmetic", () => {
  assert.throws(
    () => evaluateDevices(
      "candidate-artifact-verification",
      [
        record({ name: "tmpdir", allocatedBytes: Number.MAX_SAFE_INTEGER }),
        record({ name: "verification_workspace", allocatedBytes: 1 }),
        record({ name: "candidate_asar" }),
        record({ name: "asar_cache" }),
      ],
      GIB,
    ),
    /overflow/u,
  );
  assert.throws(
    () => evaluateDevices(
      "candidate-artifact-verification",
      [record({ name: "tmpdir" }), record({ name: "verification_workspace" })],
      Number.MAX_SAFE_INTEGER,
    ),
    /Capacity arithmetic overflow/u,
  );
});

test("CLI emits terminal attention on missing roles", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-space-guard-missing-"));
  try {
    const result = childProcess.spawnSync(process.execPath, [
      guardPath,
      "--phase", "js-skill-validation",
      "--repo", repo,
      "--role", `tmpdir=${os.tmpdir()}`,
    ], { encoding: "utf8" });
    assert.equal(result.status, 2);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.attention_required, true);
    assert.match(report.message, /Missing required role/u);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("CLI rejects symlinked role ancestry and accepts a complete local phase", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-space-guard-valid-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codex-space-guard-outside-"));
  try {
    const temporary = path.join(repo, "tmp");
    const workspace = path.join(repo, "eval-workspace");
    fs.mkdirSync(temporary);
    fs.mkdirSync(workspace);
    const good = childProcess.spawnSync(process.execPath, [
      guardPath,
      "--phase", "js-skill-validation",
      "--repo", repo,
      "--role", `tmpdir=${temporary}`,
      "--role", `eval_workspace=${workspace}`,
    ], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stdout || good.stderr);
    const report = JSON.parse(good.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.attention_required, false);
    assert.ok(report.filesystems.every(({ estimated_post_phase_bytes: bytes }) => bytes >= POST_PHASE_RESERVE_BYTES));

    const unsafe = path.join(repo, "unsafe");
    fs.symlinkSync(outside, unsafe);
    const bad = childProcess.spawnSync(process.execPath, [
      guardPath,
      "--phase", "js-skill-validation",
      "--repo", repo,
      "--role", `tmpdir=${temporary}`,
      "--role", `eval_workspace=${unsafe}`,
    ], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.equal(JSON.parse(bad.stdout).attention_required, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CLI permits external inspection reports while generated outputs stay repository-bound", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-space-guard-boundaries-"));
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  const referenceApp = path.join(root, "reference-app");
  const upstreamPackage = path.join(root, "chatgpt.deb");
  const asar = path.join(referenceApp, "resources", "app.asar");
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    fs.mkdirSync(path.dirname(asar), { recursive: true });
    fs.writeFileSync(upstreamPackage, "");
    fs.writeFileSync(asar, "");

    const inspection = childProcess.spawnSync(process.execPath, [
      guardPath,
      "--phase", "full-inspection",
      "--repo", repo,
      "--role", `tmpdir=${outside}`,
      "--role", `report_dir=${path.join(outside, "report")}`,
      "--role", `cache_dir=${outside}`,
      "--role", `upstream_package=${upstreamPackage}`,
      "--role", `reference_app=${referenceApp}`,
      "--role", `asar=${asar}`,
    ], { encoding: "utf8" });
    assert.equal(inspection.status, 0, inspection.stdout || inspection.stderr);
    assert.equal(JSON.parse(inspection.stdout).ok, true);

    const generated = childProcess.spawnSync(process.execPath, [
      guardPath,
      "--phase", "generated-candidate",
      "--repo", repo,
      "--role", `tmpdir=${outside}`,
      "--role", `output_app=${path.join(outside, "candidate")}`,
      "--role", `transaction_parent=${repo}`,
      "--role", `report_dir=${path.join(outside, "report")}`,
      "--role", `cache_dir=${outside}`,
      "--role", `upstream_package=${upstreamPackage}`,
      "--role", `reference_app=${referenceApp}`,
      "--role", `asar=${asar}`,
    ], { encoding: "utf8" });
    assert.equal(generated.status, 2);
    assert.match(JSON.parse(generated.stdout).message, /Role output_app escapes/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
