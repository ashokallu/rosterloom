#!/usr/bin/env node
"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GIB = 1024 ** 3;
const POST_PHASE_RESERVE_BYTES = 12 * GIB;
const MIN_POST_PHASE_RESERVE_INODES = 100_000;
const POST_PHASE_RESERVE_INODE_DIVISOR = 100;
// Combined computer-use, updater and recording validation exceeded 25 GiB.
const TOP_CARGO_HIGH_WATER_BYTES = 30 * GIB;
const SOURCE_RELEASE_HIGH_WATER_BYTES = 26 * GIB;
const OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES = 6 * GIB;
const NESTED_CARGO_HIGH_WATER_BYTES = 1 * GIB;
// A warm target can already exceed the absolute estimate while still growing.
const MIN_WARM_CARGO_GROWTH_BYTES = 2 * GIB;
// Private ACP npm closures plus acquisition/cache growth exceeded 1 GiB.
const MIN_JS_VALIDATION_BYTES = 2 * GIB;
const MIN_INSPECTION_BYTES = 4 * GIB;
const MIN_CANDIDATE_VERIFICATION_BYTES = 1 * GIB;
const MIN_PACKAGE_BYTES = 5 * GIB;
const MIN_PACKAGE_VERIFICATION_BYTES = 4 * GIB;
// Streamed payload verification reuses staging; only backend copies/evidence
// grow. No extraction, npm acquisition, compilation or provider prompts.
const PACKAGE_RECOVERY_VERIFICATION_BYTES = GIB / 2;
// Existing qualified closures only: verify the installed consumer, prepare and
// activate its frozen roster. No runtime acquisition or qualification campaign.
// An installed audit observed 1,085,444,096 bytes of system-wide available
// space consumption; its exact share attributable to the audit is unknown.
const INSTALLED_ADMISSION_ACCEPTANCE_BYTES = 3 * GIB / 2;

const PHASES = new Map([
  ["installed-admission-acceptance", {
    required: ["tmpdir", "eval_workspace"],
    writable: ["tmpdir", "eval_workspace"],
  }],
  ["package-recovery-verification", {
    required: ["tmpdir", "eval_workspace", "final_deb", "staged_payload"],
    writable: ["tmpdir", "eval_workspace"],
  }],
  ["js-skill-validation", {
    required: ["tmpdir", "eval_workspace"],
    writable: ["tmpdir", "eval_workspace"],
  }],
  ["rust-validation", {
    required: ["tmpdir", "top_target", "nested_target"],
    writable: ["tmpdir", "top_target", "nested_target"],
  }],
  ["native-release-helpers", {
    required: ["tmpdir", "top_target", "nested_target"],
    writable: ["tmpdir", "top_target", "nested_target"],
  }],
  ["source-release-build", {
    required: ["tmpdir", "source_release_output"],
    writable: ["tmpdir", "source_release_output"],
  }],
  ["official-agy-acp-acquisition", {
    required: ["tmpdir", "archive", "server_output", "helper_output"],
    writable: ["tmpdir", "archive", "server_output", "helper_output"],
  }],
  ["isolated-inspection", {
    required: ["tmpdir", "report_dir", "cache_dir", "upstream_package", "reference_app", "asar"],
    writable: ["tmpdir", "report_dir", "cache_dir"],
  }],
  ["full-inspection", {
    required: ["tmpdir", "report_dir", "cache_dir", "upstream_package", "reference_app", "asar"],
    writable: ["tmpdir", "report_dir", "cache_dir"],
  }],
  ["generated-candidate", {
    required: ["tmpdir", "output_app", "transaction_parent", "report_dir", "cache_dir", "upstream_package", "reference_app", "asar"],
    writable: ["tmpdir", "output_app", "transaction_parent", "report_dir", "cache_dir"],
  }],
  ["clean-app", {
    required: ["tmpdir", "output_app", "transaction_parent", "report_dir", "cache_dir", "upstream_package", "reference_app", "asar"],
    writable: ["tmpdir", "output_app", "transaction_parent", "report_dir", "cache_dir"],
  }],
  ["package-preparation", {
    required: ["tmpdir", "package_root", "output_dir", "upstream_package", "clean_app", "top_target", "nested_target", "updater_source"],
    writable: ["tmpdir", "package_root", "output_dir", "top_target", "nested_target"],
  }],
  ["final-package", {
    required: ["tmpdir", "package_root", "output_dir", "upstream_package", "clean_app", "top_target", "nested_target", "updater_source"],
    writable: ["tmpdir", "package_root", "output_dir", "top_target", "nested_target"],
  }],
  ["final-package-prebuilt", {
    required: ["tmpdir", "package_root", "output_dir", "upstream_package", "clean_app", "prebuilt_updater"],
    writable: ["tmpdir", "package_root", "output_dir"],
  }],
  ["candidate-artifact-verification", {
    required: ["tmpdir", "verification_workspace", "candidate_asar", "asar_cache"],
    writable: ["tmpdir", "verification_workspace", "asar_cache"],
  }],
  ["package-verification", {
    required: ["tmpdir", "verification_workspace", "final_deb", "clean_app", "report_dir"],
    writable: ["tmpdir", "verification_workspace", "report_dir"],
  }],
]);

const SUBTRACT_EXISTING_ROLES = new Set([
  "eval_workspace",
  "top_target",
  "nested_target",
  "output_app",
  "package_root",
  "verification_workspace",
  "source_release_output",
  "archive",
  "server_output",
  "helper_output",
]);

function parseArguments(argv) {
  const result = { phase: null, repo: null, roles: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--phase") result.phase = argv[++index] ?? null;
    else if (argument === "--repo") result.repo = argv[++index] ?? null;
    else if (argument === "--role") {
      const raw = argv[++index] ?? "";
      const separator = raw.indexOf("=");
      if (separator <= 0 || separator === raw.length - 1) {
        throw new Error(`Invalid --role value ${JSON.stringify(raw)}; expected name=/absolute/path`);
      }
      result.roles.push({ name: raw.slice(0, separator), path: raw.slice(separator + 1) });
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!PHASES.has(result.phase)) throw new Error(`Unknown or missing phase: ${result.phase ?? "<missing>"}`);
  if (typeof result.repo !== "string" || !path.isAbsolute(result.repo)) {
    throw new Error("--repo must be an absolute path");
  }
  return result;
}

function assertRequiredRoles(phase, roles) {
  const names = roles.map(({ name }) => name);
  const allowed = new Set(PHASES.get(phase).required);
  const footprintAllowed = ["full-inspection", "clean-app", "final-package", "final-package-prebuilt", "package-verification"].includes(phase);
  for (const name of names) {
    if (!allowed.has(name) && !(name === "signed_footprint" && footprintAllowed)) throw new Error(`Role ${name} is not valid for phase ${phase}`);
  }
  for (const required of allowed) {
    if (!names.includes(required)) throw new Error(`Missing required role ${required} for phase ${phase}`);
  }
  for (const name of new Set(names)) {
    if (name !== "nested_target" && names.filter((candidate) => candidate === name).length !== 1) {
      throw new Error(`Duplicate role ${name} is not allowed for phase ${phase}`);
    }
  }
}

function nearestExistingPath(targetPath) {
  let candidate = targetPath;
  for (;;) {
    try {
      return { existingPath: candidate, metadata: fs.lstatSync(candidate) };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw new Error(`No existing ancestor for ${targetPath}`);
      candidate = parent;
    }
  }
}

function assertNoSymlinkChain(targetPath, existingPath) {
  let current = existingPath;
  for (;;) {
    const metadata = fs.lstatSync(current);
    if (metadata.isSymbolicLink()) throw new Error(`Unsafe symlink path component: ${current}`);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Unsafe symlink target: ${targetPath}`);
  }
}

function allocatedBytes(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const output = childProcess.execFileSync("/usr/bin/du", ["-s", "-B1", "--", targetPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const token = output.trim().split(/\s+/u)[0];
  const value = Number(token);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid allocated-byte result for ${targetPath}`);
  return value;
}

// Inputs will be copied into a new tree. Count each hardlinked pathname and
// logical file bytes; a source filesystem's block accounting is not its copy size.
function copyInputBytes(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const output = childProcess.execFileSync('/usr/bin/du', ['-s', '-B1', '--apparent-size', '--count-links', '--', targetPath], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
  });
  const value = Number(output.trim().split(/\s+/)[0]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid copy-byte result for ${targetPath}`);
  return value;
}

function safeStatFs(existingPath) {
  const value = fs.statfsSync(existingPath, { bigint: true });
  const available = value.bavail * value.bsize;
  const total = value.blocks * value.bsize;
  const availableInodes = value.ffree;
  const totalInodes = value.files;
  if (
    available < 0n ||
    total <= 0n ||
    availableInodes < 0n ||
    totalInodes <= 0n ||
    available > BigInt(Number.MAX_SAFE_INTEGER) ||
    total > BigInt(Number.MAX_SAFE_INTEGER) ||
    availableInodes > BigInt(Number.MAX_SAFE_INTEGER) ||
    totalInodes > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new Error(`Invalid filesystem capacity evidence for ${existingPath}`);
  }
  const dfOutput = childProcess.execFileSync("/usr/bin/df", ["-P", "-B1", "--", existingPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const dfLine = dfOutput.trim().split("\n").at(-1)?.trim();
  const mountPath = dfLine?.split(/\s+/u).at(-1);
  if (typeof mountPath !== "string" || !path.isAbsolute(mountPath)) {
    throw new Error(`Invalid filesystem mount evidence for ${existingPath}`);
  }
  return {
    availableBytes: Number(available),
    totalBytes: Number(total),
    availableInodes: Number(availableInodes),
    totalInodes: Number(totalInodes),
    mountPath,
  };
}

function inodeReserve(totalInodes) {
  if (!Number.isSafeInteger(totalInodes) || totalInodes <= 0) {
    throw new Error("Invalid total inode value");
  }
  const proportional = Number(
    (BigInt(totalInodes) + BigInt(POST_PHASE_RESERVE_INODE_DIVISOR - 1)) /
      BigInt(POST_PHASE_RESERVE_INODE_DIVISOR),
  );
  return Math.max(
    MIN_POST_PHASE_RESERVE_INODES,
    proportional,
  );
}

function readRole(role, repo) {
  if (typeof role.path !== "string" || !path.isAbsolute(role.path)) {
    throw new Error(`Role ${role.name} must use an absolute path`);
  }
  const resolved = path.resolve(role.path);
  const { existingPath } = nearestExistingPath(resolved);
  assertNoSymlinkChain(resolved, existingPath);
  const metadata = fs.statSync(existingPath);
  if (role.name === "prebuilt_updater" && (existingPath !== resolved || !metadata.isFile() || !(metadata.mode & 0o111))) {
    throw new Error("Prebuilt packaging requires an existing executable updater");
  }
  const statfs = safeStatFs(existingPath);
  const repoBound = new Set([
    "top_target", "nested_target", "output_app", "transaction_parent",
    "package_root", "output_dir",
  ]).has(role.name);
  if (repoBound && resolved !== repo && !resolved.startsWith(`${repo}${path.sep}`)) {
    throw new Error(`Role ${role.name} escapes the canonical repository: ${resolved}`);
  }
  return {
    ...role,
    path: resolved,
    existingPath,
    device: String(metadata.dev),
    allocatedBytes: SUBTRACT_EXISTING_ROLES.has(role.name) ? allocatedBytes(resolved) : 0,
    ...statfs,
  };
}

function roleBytes(records, name) {
  const matches = records.filter((record) => record.name === name);
  if (matches.length !== 1) throw new Error(`Phase formula requires exactly one ${name} role`);
  const bounds = { reference_app: "appBytes", clean_app: "appBytes", asar: "asarBytes", final_deb: "packageBytes" };
  const footprint = records.find(record => record.name === "signed_footprint")?.footprint;
  const bound = name === "asar" ? footprint?.archive.asarBytes : footprint?.[bounds[name]];
  const copyInput = new Set(['reference_app', 'clean_app', 'asar', 'upstream_package', 'final_deb', 'candidate_asar']);
  const input = matches[0].path;
  let bytes = (copyInput.has(name) ? copyInputBytes : allocatedBytes)(input);
  if (name === "asar" && path.basename(input) === "app.asar") {
    const renderer = path.join(path.dirname(input), "webview.asar");
    if (fs.existsSync(renderer)) bytes += copyInputBytes(renderer);
  }
  return Math.max(bytes, bound ?? 0);
}

function phaseHighWaterBytes(phase, records) {
  if (phase === "installed-admission-acceptance") return INSTALLED_ADMISSION_ACCEPTANCE_BYTES;
  if (phase === "package-recovery-verification") return PACKAGE_RECOVERY_VERIFICATION_BYTES;
  if (phase === "js-skill-validation") return MIN_JS_VALIDATION_BYTES;
  if (phase === "rust-validation" || phase === "native-release-helpers") {
    const nestedCount = records.filter(({ name }) => name === "nested_target").length;
    const byDevice = new Map();
    for (const record of records) {
      if (!PHASES.get(phase).writable.includes(record.name) || record.device == null) continue;
      const bytes = record.allocatedBytes ?? 0;
      const total = (byDevice.get(record.device) ?? 0) + bytes;
      if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(total))
        throw new Error("Invalid warm Cargo allocation");
      byDevice.set(record.device, total);
    }
    const warmHighWater = Math.max(0, ...byDevice.values()) + MIN_WARM_CARGO_GROWTH_BYTES;
    return Math.max(TOP_CARGO_HIGH_WATER_BYTES + nestedCount * NESTED_CARGO_HIGH_WATER_BYTES + GIB,
      warmHighWater);
  }
  if (phase === "source-release-build") return SOURCE_RELEASE_HIGH_WATER_BYTES;
  if (phase === "official-agy-acp-acquisition") return OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES;
  if (phase === "isolated-inspection" || phase === "full-inspection") {
    return Math.max(
      MIN_INSPECTION_BYTES,
      2 * roleBytes(records, "reference_app") +
        2 * roleBytes(records, "asar") +
        roleBytes(records, "upstream_package"),
    );
  }
  if (phase === "generated-candidate" || phase === "clean-app") {
    return 3 * roleBytes(records, "reference_app") +
      2 * roleBytes(records, "asar") +
      roleBytes(records, "upstream_package");
  }
  if (["package-preparation", "final-package", "final-package-prebuilt"].includes(phase)) {
    const targetRemaining = phase === "final-package-prebuilt" ? 0 : Math.max(0, TOP_CARGO_HIGH_WATER_BYTES - roleBytes(records, "top_target")) +
      records.filter(({ name }) => name === "nested_target")
        .reduce((sum, record) => sum + Math.max(0, NESTED_CARGO_HIGH_WATER_BYTES - allocatedBytes(record.path)), 0);
    return Math.max(
      MIN_PACKAGE_BYTES,
      2 * roleBytes(records, "clean_app") + roleBytes(records, "upstream_package") + targetRemaining,
    );
  }
  if (phase === "candidate-artifact-verification") {
    return Math.max(MIN_CANDIDATE_VERIFICATION_BYTES, 2 * roleBytes(records, "candidate_asar"));
  }
  if (phase === "package-verification") {
    return Math.max(
      MIN_PACKAGE_VERIFICATION_BYTES,
      2 * roleBytes(records, "clean_app") + roleBytes(records, "final_deb"),
    );
  }
  throw new Error(`No high-water formula for phase ${phase}`);
}

function evaluateDevices(phase, records, highWaterBytes, reserveBytes = POST_PHASE_RESERVE_BYTES) {
  for (const [label, value] of [["high-water", highWaterBytes], ["reserve", reserveBytes]]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label} byte value`);
  }
  const writableNames = new Set(PHASES.get(phase).writable);
  const devices = new Map();
  for (const record of records.filter(({ name }) => writableNames.has(name))) {
    const current = devices.get(record.device) ?? {
      device: record.device,
      paths: [],
      availableBytes: record.availableBytes,
      totalBytes: record.totalBytes,
      availableInodes: record.availableInodes,
      totalInodes: record.totalInodes,
      mountPath: record.mountPath,
      anchorPath: record.existingPath,
      existingOutputBytes: 0,
    };
    if (current.totalBytes !== record.totalBytes ||
        current.totalInodes !== record.totalInodes ||
        current.mountPath !== record.mountPath) {
      throw new Error(`Conflicting filesystem evidence for device ${record.device}`);
    }
    // Filesystem availability may legitimately move between adjacent statfs
    // calls while other processes are active. Keep the lowest observation so
    // the grouped result remains conservative without rejecting live systems.
    current.availableBytes = Math.min(current.availableBytes, record.availableBytes);
    current.availableInodes = Math.min(current.availableInodes, record.availableInodes);
    current.paths.push({ role: record.name, path: record.path });
    const nextExistingBytes = current.existingOutputBytes + record.allocatedBytes;
    if (!Number.isSafeInteger(nextExistingBytes) || nextExistingBytes < 0) {
      throw new Error(`Allocated-byte evidence overflow for device ${record.device}`);
    }
    current.existingOutputBytes = nextExistingBytes;
    devices.set(record.device, current);
  }
  if (devices.size === 0) throw new Error(`Phase ${phase} has no writable filesystem roles`);
  return [...devices.values()].map((device) => {
    const additionalPeakBytes = Math.max(0, highWaterBytes - device.existingOutputBytes);
    const requiredBytes = additionalPeakBytes + reserveBytes;
    const estimatedPostPhaseBytes = device.availableBytes - additionalPeakBytes;
    const reserveInodes = inodeReserve(device.totalInodes);
    if (!Number.isSafeInteger(requiredBytes) || !Number.isSafeInteger(estimatedPostPhaseBytes)) {
      throw new Error(`Capacity arithmetic overflow for device ${device.device}`);
    }
    return {
      ...device,
      highWaterBytes,
      additionalPeakBytes,
      reserveBytes,
      reserveInodes,
      requiredBytes,
      estimatedPostPhaseBytes,
      bytesOk: device.availableBytes >= requiredBytes,
      inodesOk: device.availableInodes > reserveInodes,
      ok: device.availableBytes >= requiredBytes && device.availableInodes > reserveInodes,
    };
  });
}

// A writable role names a directory this run owns. A shared temporary root
// such as /tmp (sticky, world-writable) holds other users' private entries
// that `du` cannot read, so sizing it fails as a guard fault although the
// caller's own output was never at issue. Build scratch is also forbidden in
// shared temporary trees and on RAM-backed filesystems, including paths that
// do not exist yet. Input roles are not affected.
function assertRunOwnedWritableRoles(phase, roles) {
  const writable = new Set(PHASES.get(phase).writable);
  const home = os.homedir();
  for (const role of roles) {
    if (!writable.has(role.name) || typeof role.path !== "string" || !path.isAbsolute(role.path)) continue;
    const resolved = path.resolve(role.path);
    if (["/tmp", "/var/tmp", "/dev/shm"].some(root => resolved === root || resolved.startsWith(root + path.sep))) {
      throw new Error(`Role ${role.name} must be a run-owned disk-backed directory outside shared temporary trees`);
    }
    const { existingPath } = nearestExistingPath(resolved);
    assertNoSymlinkChain(resolved, existingPath);
    if ([0x01021994, 0x858458f6].includes(fs.statfsSync(existingPath).type)) {
      throw new Error(`Role ${role.name} must be a run-owned disk-backed directory, not tmpfs or ramfs`);
    }
    if (!fs.existsSync(resolved)) continue;
    const metadata = fs.statSync(resolved);
    if (!metadata.isDirectory()) continue;
    const sharedTemp = (metadata.mode & 0o1000) !== 0 && (metadata.mode & 0o002) !== 0;
    const root = resolved === path.parse(resolved).root;
    if (sharedTemp || root || resolved === home) {
      throw new Error(
        `Role ${role.name} must be a run-owned directory, not the shared ${resolved}; ` +
        `create one first under the disk-backed codex-desktop-dev cache and pass that path`,
      );
    }
  }
}

function buildReport({ phase, repo, roles }) {
  assertRequiredRoles(phase, roles);
  // Before any role is sized: `du` on a shared directory is the fault itself.
  assertRunOwnedWritableRoles(phase, roles);
  const repoPath = fs.realpathSync(repo);
  if (!fs.statSync(repoPath).isDirectory()) throw new Error(`Canonical repository is not a directory: ${repoPath}`);
  const records = roles.map((role) => readRole(role, repoPath));
  const manifest = records.find(record => record.name === "signed_footprint");
  if (manifest) {
    manifest.footprint = require("../../../../scripts/lib/build-footprint.js").readFootprint(manifest.path);
    const pkg = records.find(record => record.name === "upstream_package");
    if (manifest.footprint.repo !== repoPath || pkg && manifest.footprint.upstreamDeb !== pkg.path)
      throw Error("BUILD_FOOTPRINT_ROLE_MISMATCH");
  }
  const highWaterBytes = phaseHighWaterBytes(phase, records);
  if (!Number.isSafeInteger(highWaterBytes) || highWaterBytes <= 0) {
    throw new Error(`Invalid high-water result for phase ${phase}`);
  }
  const filesystems = evaluateDevices(phase, records, highWaterBytes);
  const ok = filesystems.every((filesystem) => filesystem.ok);
  return {
    schema_version: 1,
    phase,
    repository: repoPath,
    high_water_bytes: highWaterBytes,
    reserve_bytes: POST_PHASE_RESERVE_BYTES,
    roles: records.map(({ name, path: rolePath, device, existingPath, allocatedBytes: bytes }) => ({
      name, path: rolePath, device, existing_path: existingPath, allocated_bytes: bytes,
    })),
    filesystems: filesystems.map((filesystem) => ({
      device: filesystem.device,
      mount_path: filesystem.mountPath,
      paths: filesystem.paths,
      available_bytes: filesystem.availableBytes,
      total_bytes: filesystem.totalBytes,
      available_inodes: filesystem.availableInodes,
      total_inodes: filesystem.totalInodes,
      reserve_inodes: filesystem.reserveInodes,
      anchor_path: filesystem.anchorPath,
      existing_output_bytes: filesystem.existingOutputBytes,
      high_water_bytes: filesystem.highWaterBytes,
      additional_peak_bytes: filesystem.additionalPeakBytes,
      reserve_bytes: filesystem.reserveBytes,
      required_bytes: filesystem.requiredBytes,
      estimated_post_phase_bytes: filesystem.estimatedPostPhaseBytes,
      bytes_ok: filesystem.bytesOk,
      inodes_ok: filesystem.inodesOk,
      ok: filesystem.ok,
    })),
    ok,
    attention_required: !ok,
    message: ok
      ? `Storage guard passed for ${phase}.`
      : `Storage guard blocked ${phase}; no materializing command is authorized.`,
  };
}

function main() {
  try {
    const report = buildReport(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      schema_version: 1,
      ok: false,
      attention_required: true,
      message: error instanceof Error ? error.message : String(error),
    }, null, 2)}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  copyInputBytes,
  GIB,
  NESTED_CARGO_HIGH_WATER_BYTES,
  MIN_POST_PHASE_RESERVE_INODES,
  PHASES,
  POST_PHASE_RESERVE_INODE_DIVISOR,
  POST_PHASE_RESERVE_BYTES,
  SOURCE_RELEASE_HIGH_WATER_BYTES,
  OFFICIAL_AGY_ACP_ACQUISITION_HIGH_WATER_BYTES,
  TOP_CARGO_HIGH_WATER_BYTES,
  assertRequiredRoles,
  assertRunOwnedWritableRoles,
  buildReport,
  evaluateDevices,
  inodeReserve,
  nearestExistingPath,
  parseArguments,
  phaseHighWaterBytes,
  safeStatFs,
  assertNoSymlinkChain,
};

if (require.main === module) main();
