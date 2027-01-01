"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");

test("native package hooks start only an enabled updater", () => {
  const packaging = path.join(repoRoot, "packaging/linux");
  for (const name of [
    "codex-update-manager.postinst",
    "codex-desktop.spec",
    "codex-desktop.install",
  ]) {
    const hook = fs.readFileSync(path.join(packaging, name), "utf8");
    assert.match(hook, /codex_start_enabled_user_service \|\| true/, name);
    assert.doesNotMatch(hook, /codex_ensure_user_service_running|enable --now/, name);
  }

  const helper = path.join(packaging, "codex-update-manager-user-service.sh");
  const script = [
    'set -eu',
    '. "$1"',
    'codex_run_systemctl_user() {',
    '    printf "%s\\n" "$4"',
    '    case "$4" in',
    '        is-active) [ "$UPDATER_STATE" = active ] ;;',
    '        is-enabled) [ "$UPDATER_STATE" = enabled ] ;;',
    '    esac',
    '}',
    'codex_start_one_enabled_user_service user /run/user/1000 bus',
  ].join("\n");

  for (const [state, expected] of [
    ["disabled", ["daemon-reload", "is-active", "is-enabled"]],
    ["enabled", ["daemon-reload", "is-active", "is-enabled", "start"]],
    ["active", ["daemon-reload", "is-active"]],
  ]) {
    const output = childProcess.execFileSync("sh", ["-c", script, "sh", helper], {
      encoding: "utf8",
      env: { ...process.env, UPDATER_STATE: state },
    });
    assert.deepEqual(output.trimEnd().split("\n"), expected, state);
  }
});

function runPackageCommon(script, appDir, sourceRoot = repoRoot, env = process.env) {
  return childProcess.execFileSync("bash", ["-c", [
    "set -euo pipefail",
    `REPO_DIR=${JSON.stringify(sourceRoot)}`,
    `APP_DIR=${JSON.stringify(appDir)}`,
    `. ${JSON.stringify(path.join(repoRoot, "scripts/lib/package-common.sh"))}`,
    script,
  ].join("\n")], { encoding: "utf8", env });
}

function copyFeatureHelpers(sourceRoot, targetRoot) {
  fs.mkdirSync(path.join(targetRoot, "scripts/lib"), { recursive: true });
  fs.mkdirSync(path.join(targetRoot, "scripts/patches"), { recursive: true });
  for (const name of ["linux-features.js", "gentoo-dependencies.js"]) {
    fs.copyFileSync(path.join(sourceRoot, "scripts/lib", name), path.join(targetRoot, "scripts/lib", name));
  }
  // linux-features.js also loads the patch-descriptor ordering rule.
  fs.copyFileSync(path.join(sourceRoot, "scripts/patches", "descriptor.js"),
    path.join(targetRoot, "scripts/patches", "descriptor.js"));
}

function fileSha256(file) {
  return require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function scopeGateFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-scope-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  copyFeatureHelpers(repoRoot, sourceRoot);
  fs.mkdirSync(path.join(sourceRoot, "linux-features"), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "linux-features/compatibility.json"),
    path.join(sourceRoot, "linux-features/compatibility.json"));
  fs.copyFileSync(path.join(repoRoot, "linux-features/features.example.json"),
    path.join(sourceRoot, "linux-features/features.example.json"));
  const featureDir = path.join(sourceRoot, "linux-features/acp-task-ui");
  fs.mkdirSync(featureDir, { recursive: true });
  fs.writeFileSync(path.join(featureDir, "README.md"), "Fixture\n");
  fs.writeFileSync(path.join(featureDir, "feature.json"), JSON.stringify({
    id: "acp-task-ui", title: "ACP task UI fixture", description: "Scope-gate carry-forward fixture",
    defaultEnabled: false, resources: [],
  }));
  const app = path.join(root, "app");
  const helper = path.join(app, ".codex-linux/features/acp-task-ui/host-scope-gate");
  const peerVerifier = path.join(app, ".codex-linux/features/acp-task-ui/agy-peercred-verify");
  const pidfdHelper = path.join(app, ".codex-linux/features/acp-task-ui/acp-pidfd-signal");
  if (options.createHelper !== false) {
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(peerVerifier, "#!/bin/sh\nexit 0\n", { mode: 0o555 });
    fs.writeFileSync(helper, options.helperBytes ?? "#!/bin/sh\nexit 0\n", { mode: options.helperMode ?? 0o555 });
    fs.chmodSync(helper, options.helperMode ?? 0o555);
  }
  const builder = path.join(root, "builder");
  fs.mkdirSync(builder, { recursive: true });
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: options.enabled ?? ["acp-task-ui"] })}\n`);
  const target = path.join(builder,
    "linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate");
  const run = (script, env = process.env) => runPackageCommon(script, app, sourceRoot, env);
  return { root, sourceRoot, app, helper, peerVerifier, pidfdHelper, builder, config, target, run };
}

function scopeGateScript(fixture, command, rows) {
  return [
    `export CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(fixture.config)}`,
    rows === undefined ? "" : `export CODEX_NATIVE_HELPER_SOURCES=${JSON.stringify(JSON.stringify(rows))}`,
    command,
  ].filter(Boolean).join("\n");
}

test("Desktop-only updater keeps the shared Muse credential parser without the ACP closure", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-builder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  childProcess.execFileSync("bash", ["-c", [
    "set -euo pipefail",
    '. "$1/scripts/lib/package-common.sh"',
    'REPO_DIR="$1"',
    'linux_feature_enabled() { [[ "$1" == desktop-custom-providers ]]; }',
    'stage_update_builder_desktop_provider_helpers "$2"',
  ].join("\n"), "fixture", repoRoot, root]);
  const staged = path.join(root, "scripts/acp/muse-credential.mjs");
  assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(path.join(repoRoot, "scripts/acp/muse-credential.mjs")));
  assert.deepEqual(fs.readdirSync(path.dirname(staged)), ["muse-credential.mjs"]);
});

for (const [fileMode, directoryMode] of [[0o644, 0o755], [0o600, 0o700], [0o755, 0o755]]) {
  test(`package permission restoration traverses directory resources with mode ${fileMode.toString(8)}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-package-directory-mode-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, "opt/rosterloom");
    const featuresRoot = path.join(root, "linux-features");
    const featureDir = path.join(featuresRoot, "fixture");
    const target = ".codex-linux/features/fixture/extension";
    fs.mkdirSync(path.join(featureDir, "extension/nested"), { recursive: true });
    fs.writeFileSync(path.join(featureDir, "extension/extension.js"), "companion source\n");
    fs.writeFileSync(path.join(featureDir, "extension/nested/metadata.json"), "{}\n");
    fs.writeFileSync(path.join(featureDir, "README.md"), "Fixture\n");
    fs.writeFileSync(path.join(featureDir, "feature.json"), JSON.stringify({
      id: "fixture", title: "Fixture", description: "Directory mode regression", defaultEnabled: false,
      resources: [{ source: "extension", target, mode: fileMode.toString(8) }],
    }));
    const featuresConfigPath = path.join(featuresRoot, "features.json");
    fs.writeFileSync(featuresConfigPath, JSON.stringify({ enabled: ["fixture"] }));
    require("./linux-features.js").stageEnabledLinuxFeatureInstall(app, { featuresRoot, featuresConfigPath });
    runPackageCommon([
      "PACKAGE_NAME=rosterloom",
      `normalize_package_payload_permissions ${JSON.stringify(root)}`,
      `restore_linux_feature_payload_permissions ${JSON.stringify(root)}`,
    ].join("\n"), app);
    for (const relative of ["", "nested"]) {
      assert.equal(fs.statSync(path.join(app, target, relative)).mode & 0o777, directoryMode);
    }
    for (const [relative, content] of [["extension.js", "companion source\n"], ["nested/metadata.json", "{}\n"]]) {
      const file = path.join(app, target, relative);
      assert.equal(fs.statSync(file).mode & 0o777, fileMode);
      assert.equal(fs.readFileSync(file, "utf8"), content);
    }
    const archive = path.join(root, "payload.tar");
    childProcess.execFileSync("tar", ["-cf", archive, "-C", root, "opt"]);
    const entries = childProcess.execFileSync("tar", ["-tf", archive], { encoding: "utf8" });
    assert.match(entries, /extension\/extension\.js/);
    assert.match(entries, /extension\/nested\/metadata\.json/);
  });
}

test("package permission restoration includes registered stage-hook outputs", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-package-stage-output-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "opt/rosterloom");
  const featuresRoot = path.join(root, "linux-features"), featureDir = path.join(featuresRoot, "fixture");
  const target = ".codex-linux/features/fixture/generated-tool";
  fs.mkdirSync(featureDir, { recursive: true });
  fs.writeFileSync(path.join(featureDir, "README.md"), "Fixture\n");
  fs.writeFileSync(path.join(featureDir, "stage.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(featureDir, "feature.json"), JSON.stringify({ id: "fixture", title: "Fixture",
    defaultEnabled: false, entrypoints: { stageHook: "stage.sh" }, stageOutputs: [{ target, mode: "0555" }] }));
  const featuresConfigPath = path.join(featuresRoot, "features.json");
  fs.writeFileSync(featuresConfigPath, JSON.stringify({ enabled: ["fixture"] }));
  const feature = require("./linux-features.js"), options = { featuresRoot, featuresConfigPath };
  feature.stageEnabledLinuxFeatureInstall(app, options);
  const output = path.join(app, target);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, "fixture\n", { mode: 0o555 });
  fs.chmodSync(output, 0o555);
  feature.registerLinuxFeatureStageOutputs(app, options);
  runPackageCommon([
    "PACKAGE_NAME=rosterloom",
    `normalize_package_payload_permissions ${JSON.stringify(root)}`,
    `restore_linux_feature_payload_permissions ${JSON.stringify(root)}`,
  ].join("\n"), app);
  assert.equal(fs.statSync(output).mode & 0o777, 0o555);
  assert.equal(fs.readFileSync(output, "utf8"), "fixture\n");
});

test("updater binary source recovers the Linux deleted-path marker", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-updater-deleted-path-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "minimal-update-builder");
  const updater = path.join(root, "rosterloom-update-manager");
  fs.mkdirSync(sourceRoot, { recursive: true });
  fs.writeFileSync(updater, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const output = runPackageCommon([
    `UPDATER_BINARY_SOURCE=${JSON.stringify(`${updater} (deleted)`)}`,
    "ensure_updater_binary",
    'printf "%s\\n" "$UPDATER_BINARY_SOURCE"',
  ].join("\n"), root, sourceRoot);

  assert.equal(output, `${updater}\n`);
});

test('prebuilt-only packaging accepts a current updater and refuses missing or stale inputs before Cargo', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prebuilt-updater-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const updater = path.join(root, 'updater'); fs.writeFileSync(updater, '#!/bin/sh\n', { mode: 0o755 });
  const check = stale => runPackageCommon([
    'PACKAGE_PREBUILT_ONLY=1', 'PACKAGE_WITH_UPDATER=1',
    `UPDATER_BINARY_SOURCE=${JSON.stringify(updater)}`,
    `updater_binary_is_stale() { return ${stale ? 0 : 1}; }`,
    'find_cargo_command() { echo CARGO_MUST_NOT_RUN >&2; exit 91; }',
    'ensure_updater_binary',
  ].join('\n'), root, root);
  assert.equal(check(false), '');
  assert.throws(() => check(true), error => /compilation is disabled/.test(error.stderr) && !/CARGO_MUST_NOT_RUN/.test(error.stderr));
  fs.unlinkSync(updater);
  assert.throws(() => check(false), error => /compilation is disabled/.test(error.stderr) && !/CARGO_MUST_NOT_RUN/.test(error.stderr));
});

test("package metadata is read from the staged official Linux control file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-package-common-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadataDir = path.join(root, ".codex-linux/upstream-package");
  fs.mkdirSync(metadataDir, { recursive: true });
  fs.writeFileSync(path.join(metadataDir, "control"), [
    "Package: chatgpt",
    "Architecture: arm64",
    "Depends: first (>= 1),",
    " second | third",
    "",
  ].join("\n"));

  assert.equal(runPackageCommon("upstream_linux_control_field Depends", root), "first (>= 1), second | third");
  assert.equal(runPackageCommon("official_payload_deb_architecture", root), "arm64\n");
});

test("package metadata rejects architectures without an official package", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-package-common-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadataDir = path.join(root, ".codex-linux/upstream-package");
  fs.mkdirSync(metadataDir, { recursive: true });
  fs.writeFileSync(path.join(metadataDir, "control"), "Architecture: armhf\n");

  const result = childProcess.spawnSync("bash", ["-c", [
    "set -euo pipefail",
    `REPO_DIR=${JSON.stringify(repoRoot)}`,
    `APP_DIR=${JSON.stringify(root)}`,
    `. ${JSON.stringify(path.join(repoRoot, "scripts/lib/package-common.sh"))}`,
    "official_payload_deb_architecture",
  ].join("\n")], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /expected amd64 or arm64/);
});

test("Debian package control inherits dependency fields from upstream", () => {
  const template = fs.readFileSync(path.join(repoRoot, "packaging/linux/control"), "utf8");
  const builder = fs.readFileSync(path.join(repoRoot, "scripts/build-deb.sh"), "utf8");
  assert.match(template, /^Depends: __UPSTREAM_DEPENDENCIES__/m);
  assert.match(template, /^Recommends: __UPSTREAM_RECOMMENDS__$/m);
  assert.match(template, /^Suggests: __UPSTREAM_SUGGESTS__$/m);
  for (const field of ["Depends", "Recommends", "Suggests"]) {
    assert.match(builder, new RegExp(`upstream_linux_control_field ${field}`));
  }
});

test("non-Debian package formats map the official runtime libraries", () => {
  const rpm = fs.readFileSync(path.join(repoRoot, "packaging/linux/codex-desktop.spec"), "utf8");
  const pacman = fs.readFileSync(path.join(repoRoot, "packaging/linux/PKGBUILD.template"), "utf8");
  const flake = fs.readFileSync(path.join(repoRoot, "flake.nix"), "utf8");

  for (const soname of [
    "libatspi.so.0",
    "libnotify.so.4",
    "libssl.so.3",
    "libtss2-esys.so.0",
    "libtss2-mu.so.0",
    "libtss2-tcti-device.so.0",
    "libusb-1.0.so.0",
    "libX11-xcb.so.1",
  ]) {
    assert.match(rpm, new RegExp(soname.replaceAll(".", "\\.")));
  }
  for (const packageName of ["libnotify", "libusb", "openssl", "systemd-libs", "tpm2-tss", "xz"]) {
    assert.match(pacman, new RegExp(`'${packageName}'`));
  }
  assert.match(rpm, /Requires:.*\bxz\b/);
  for (const packageName of ["graphite2", "libglvnd", "openssl", "tpm2-tss", "xz"]) {
    assert.match(flake, new RegExp(`\\b${packageName}\\b`));
  }
});

test("RPM updater selects the distro-specific GnuPG package", () => {
  const rpm = fs.readFileSync(path.join(repoRoot, "packaging/linux/codex-desktop.spec"), "utf8");
  assert.match(
    rpm,
    /%if __PACKAGE_WITH_UPDATER__\nRequires:\s+polkit, curl, dpkg, nodejs, xdg-utils\n%if 0%\{\?suse_version\}\nRequires:\s+gpg2\n%else\nRequires:\s+gnupg2\n%endif\n%else\nRequires:\s+xdg-utils\n%endif/,
  );
});

test("update-builder metadata distinguishes clean, dirty and unavailable Git state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-builder-git-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  const git = (...args) => childProcess.execFileSync("git", ["-C", source, ...args]);
  git("init", "--quiet");
  fs.writeFileSync(path.join(source, "tracked"), "original\n");
  git("add", "tracked");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
  const readState = (name, sourceRoot = source) => {
    const builder = path.join(root, name);
    fs.mkdirSync(builder);
    runPackageCommon(`stage_update_builder_source_info ${JSON.stringify(builder)}`, root, sourceRoot);
    return JSON.parse(fs.readFileSync(path.join(builder, ".codex-linux/source-info.json"))).dirty;
  };
  assert.equal(readState("clean"), false);
  fs.appendFileSync(path.join(source, "tracked"), "changed\n");
  assert.equal(readState("dirty"), true);
  const unavailable = path.join(root, "not-a-repository");
  fs.mkdirSync(unavailable);
  assert.equal(readState("unavailable", unavailable), null);
});

test("update-builder metadata preserves exact per-helper origins and rejects malformed rows", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-helper-origins-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = { sigchld: { sourceCommit: "a".repeat(40), sha256: "b".repeat(64) } };
  const builder = path.join(root, "builder");
  fs.mkdirSync(builder);
  runPackageCommon([
    `export CODEX_NATIVE_HELPER_SOURCES=${JSON.stringify(JSON.stringify(rows))}`,
    `stage_update_builder_source_info ${JSON.stringify(builder)}`,
  ].join("\n"), root);
  const info = JSON.parse(fs.readFileSync(path.join(builder, ".codex-linux/source-info.json")));
  assert.deepEqual(info.helperSources, rows);
  for (const invalid of [[], {}, { sigchld: { ...rows.sigchld, sourceCommit: "bad" } },
    { sigchld: { ...rows.sigchld, bypass: true } }]) {
    assert.throws(() => runPackageCommon([
      `export CODEX_NATIVE_HELPER_SOURCES=${JSON.stringify(JSON.stringify(invalid))}`,
      `stage_update_builder_source_info ${JSON.stringify(builder)}`,
    ].join("\n"), root), /BUILD_HELPER_PROVENANCE_INVALID/);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(builder, ".codex-linux/source-info.json"))).helperSources, rows);
});

test("update-builder metadata refuses a FIFO input without blocking", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "builder-info-fifo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source"), builder = path.join(root, "builder");
  fs.mkdirSync(path.join(source, ".codex-linux"), { recursive: true });
  fs.mkdirSync(builder);
  assert.equal(childProcess.spawnSync("/usr/bin/mkfifo", [path.join(source, ".codex-linux/source-info.json")]).status, 0);
  const script = ["set -euo pipefail", `REPO_DIR=${JSON.stringify(source)}`, `APP_DIR=${JSON.stringify(root)}`,
    `. ${JSON.stringify(path.join(repoRoot, "scripts/lib/package-common.sh"))}`,
    `stage_update_builder_source_info ${JSON.stringify(builder)}`].join("\n");
  const result = childProcess.spawnSync("/usr/bin/timeout", ["1s", "bash", "-c", script],
    { encoding: "utf8", timeout: 4000 });
  assert.notEqual(result.status, 124, "source-info capture blocked on a FIFO");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BUILD_SOURCE_INFO_UNSAFE/);
});

test("update-builder metadata never follows a destination symlink", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "builder-info-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const builder = path.join(root, "builder"), sentinel = path.join(root, "sentinel");
  fs.mkdirSync(path.join(builder, ".codex-linux"), { recursive: true });
  fs.writeFileSync(sentinel, "sentinel", { mode: 0o600 });
  fs.symlinkSync(sentinel, path.join(builder, ".codex-linux/source-info.json"));
  assert.throws(() => runPackageCommon(`stage_update_builder_source_info ${JSON.stringify(builder)}`, root),
    /BUILD_SOURCE_INFO_DESTINATION_UNSAFE/);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "sentinel");
});

test("update-builder metadata rejects a redirected parent and updates an existing regular file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "builder-info-parent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const builder = path.join(root, "builder"), outside = path.join(root, "outside");
  fs.mkdirSync(builder); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(builder, ".codex-linux"));
  assert.throws(() => runPackageCommon(`stage_update_builder_source_info ${JSON.stringify(builder)}`, root),
    /BUILD_SOURCE_INFO_DESTINATION_UNSAFE/);
  assert.equal(fs.existsSync(path.join(outside, "source-info.json")), false);
  fs.unlinkSync(path.join(builder, ".codex-linux"));
  fs.mkdirSync(path.join(builder, ".codex-linux"));
  fs.writeFileSync(path.join(builder, ".codex-linux/source-info.json"), "old\n");
  runPackageCommon(`stage_update_builder_source_info ${JSON.stringify(builder)}`, root);
  assert.equal(JSON.parse(fs.readFileSync(path.join(builder, ".codex-linux/source-info.json"), "utf8")).provenance,
    "packaged-update-builder");
  const relative = path.relative(process.cwd(), builder);
  runPackageCommon(`stage_update_builder_source_info ${JSON.stringify(relative)}`, root);
  assert.equal(JSON.parse(fs.readFileSync(path.join(builder, ".codex-linux/source-info.json"), "utf8")).provenance,
    "packaged-update-builder");
});

test("ACP scope-gate carry-forward copies matching helper bytes and the same source record", (t) => {
  const f = scopeGateFixture(t);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  const rows = { "acp-scope-gate": row };
  f.run(scopeGateScript(f, [
    `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
    `stage_update_builder_source_info ${JSON.stringify(f.builder)}`,
  ].join("\n"), rows));
  assert.deepEqual(fs.readFileSync(f.target), fs.readFileSync(f.helper));
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o755);
  const info = JSON.parse(fs.readFileSync(path.join(f.builder, ".codex-linux/source-info.json"), "utf8"));
  assert.deepEqual(info.helperSources, rows);
});

test("ACP updater carries the assignment peer verifier for compiler-free rebuilds", (t) => {
  const f = scopeGateFixture(t);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  f.run(scopeGateScript(f, `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": row }));
  const target = path.join(f.builder, "linux-features/acp-task-ui/agy-peercred/prebuilt/agy-peercred-verify");
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(f.peerVerifier));
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
});

test("ACP updater carries the pidfd signal helper when the installed app has one", (t) => {
  const f = scopeGateFixture(t);
  fs.mkdirSync(path.dirname(f.pidfdHelper), { recursive: true });
  fs.writeFileSync(f.pidfdHelper, "#!/bin/sh\nexit 0\n", { mode: 0o555 });
  f.run(scopeGateScript(f, `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) } }));
  const target = path.join(f.builder,
    "linux-features/acp-task-ui/acp-pidfd-signal/target/release/acp-pidfd-signal");
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(f.pidfdHelper));
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
});

test("task-list updater carries its peer verifier and refuses a missing verifier", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-list-builder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app"), builder = path.join(root, "builder");
  const verifier = path.join(app, ".codex-linux/features/live-task-list/task-list-peer-witness");
  const config = path.join(root, "features.json");
  fs.mkdirSync(path.dirname(verifier), { recursive: true });
  fs.writeFileSync(verifier, "#!/bin/sh\nexit 0\n", { mode: 0o555 });
  fs.writeFileSync(config, JSON.stringify({ enabled: ["live-task-list"] }));
  const run = () => runPackageCommon(`CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} ` +
    `stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`, app);
  run();
  const output = path.join(builder, "linux-features/live-task-list/prebuilt/task-list-peer-witness");
  assert.deepEqual(fs.readFileSync(output), fs.readFileSync(verifier));
  fs.unlinkSync(verifier);
  assert.throws(run, /Missing or unsafe staged task-list peer verifier/);
});

test("ACP scope-gate carry-forward preserves disabled behavior", (t) => {
  const f = scopeGateFixture(t, { enabled: [] });
  f.run(scopeGateScript(f, [
    `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`,
    `stage_update_builder_source_info ${JSON.stringify(f.builder)}`,
  ].join("\n")));
  assert.equal(fs.existsSync(f.target), false);
  const info = JSON.parse(fs.readFileSync(path.join(f.builder, ".codex-linux/source-info.json"), "utf8"));
  assert.equal(Object.hasOwn(info, "helperSources"), false);
});

test("disabled ACP does not retain an old scope-gate helper record", (t) => {
  const f = scopeGateFixture(t, { enabled: [] });
  const metadata = path.join(f.sourceRoot, ".codex-linux/source-info.json");
  fs.mkdirSync(path.dirname(metadata), { recursive: true });
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  fs.writeFileSync(metadata, JSON.stringify({ commit: "a".repeat(40), helperSources: {
    sigchld: { sourceCommit: "a".repeat(40), sha256: "c".repeat(64) }, "acp-scope-gate": row,
  } }));
  f.run(scopeGateScript(f, [
    `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`,
    `stage_update_builder_source_info ${JSON.stringify(f.builder)}`,
  ].join("\n")));
  const info = JSON.parse(fs.readFileSync(path.join(f.builder, ".codex-linux/source-info.json"), "utf8"));
  assert.equal(Object.hasOwn(info.helperSources, "acp-scope-gate"), false);
  assert.equal(info.helperSources.sigchld.sha256, "c".repeat(64));
});

test("update-builder does not treat failed feature discovery as disabled ACP", (t) => {
  const f = scopeGateFixture(t);
  fs.writeFileSync(path.join(f.sourceRoot, "scripts/lib/linux-features.js"), "process.exit(7);\n");
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`)), /feature discovery failed/);
  assert.equal(fs.existsSync(f.target), false);
});

test("update-builder refuses ACP changing between feature discovery and helper copy", (t) => {
  const f = scopeGateFixture(t), marker = path.join(f.root, 'discovery-seen');
  fs.writeFileSync(path.join(f.sourceRoot, 'scripts/lib/linux-features.js'),
    `const fs=require('node:fs'); const marker=${JSON.stringify(marker)};
     if (!fs.existsSync(marker)) { fs.writeFileSync(marker, 'seen'); console.log('acp-task-ui'); }\n`);
  const row = { sourceCommit: 'a'.repeat(40), sha256: fileSha256(f.helper) };
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_enabled_native_feature_artifacts ${JSON.stringify(f.builder)}`, { 'acp-scope-gate': row })),
  /ACP feature changed during helper staging/);
  assert.equal(fs.existsSync(f.target), false);
});

test("ACP scope-gate carry-forward requires the staged helper and its metadata", (t) => {
  const missingHelper = scopeGateFixture(t, { createHelper: false });
  const row = { sourceCommit: "a".repeat(40), sha256: "b".repeat(64) };
  assert.throws(() => missingHelper.run(scopeGateScript(missingHelper,
    `stage_enabled_native_feature_artifacts ${JSON.stringify(missingHelper.builder)}`,
    { "acp-scope-gate": row })), /missing or unsafe staged helper/);

  const missingMetadata = scopeGateFixture(t);
  assert.throws(() => missingMetadata.run(scopeGateScript(missingMetadata,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(missingMetadata.builder)}`)),
  /missing expected sha256 and sourceCommit metadata/);
});

test("ACP scope-gate carry-forward rejects swapped bytes and wrong source mode", (t) => {
  const swapped = scopeGateFixture(t);
  const row = { sourceCommit: "a".repeat(40), sha256: "b".repeat(64) };
  assert.throws(() => swapped.run(scopeGateScript(swapped,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(swapped.builder)}`,
    { "acp-scope-gate": row })), /staged helper SHA-256 does not match recorded metadata/);
  assert.equal(fs.existsSync(swapped.target), false);

  const wrongMode = scopeGateFixture(t, { helperMode: 0o644 });
  const modeRow = { sourceCommit: "a".repeat(40), sha256: fileSha256(wrongMode.helper) };
  assert.throws(() => wrongMode.run(scopeGateScript(wrongMode,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(wrongMode.builder)}`,
    { "acp-scope-gate": modeRow })), /must be executable/);
});

test("ACP scope-gate carry-forward rejects a writable staged helper", (t) => {
  for (const mode of [0o755, 0o775]) {
    const f = scopeGateFixture(t);
    fs.chmodSync(f.helper, mode);
    const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
    assert.throws(() => f.run(scopeGateScript(f,
      `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
      { "acp-scope-gate": row })), /unsafe staged helper mode/);
    assert.equal(fs.existsSync(f.target), false);
  }
});

test("ACP scope-gate carry-forward rejects a redirected source parent", (t) => {
  const f = scopeGateFixture(t, { createHelper: false });
  const outside = path.join(f.root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "host-scope-gate"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(path.dirname(f.helper)), { recursive: true });
  fs.symlinkSync(outside, path.dirname(f.helper));
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(path.join(outside, "host-scope-gate")) };
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": row })), /path traverses a symlink/);
});

test("ACP scope-gate carry-forward rejects a source parent replaced during its read", (t) => {
  const f = scopeGateFixture(t);
  const parent = path.dirname(f.helper), moved = `${parent}-moved`;
  const shim = path.join(f.root, "replace-parent.cjs");
  fs.writeFileSync(shim, `const fs = require('node:fs');
    const file = ${JSON.stringify(f.helper)}, parent = ${JSON.stringify(parent)}, moved = ${JSON.stringify(moved)};
    const open = fs.openSync, stat = fs.fstatSync; let held, done = false;
    fs.openSync = function(name, ...args) { const fd = open.call(this, name, ...args); if (name === file) held = fd; return fd; };
    fs.fstatSync = function(fd, ...args) {
      const value = stat.call(this, fd, ...args);
      if (fd === held && !done) { done = true; fs.renameSync(parent, moved); fs.symlinkSync(moved, parent, 'dir'); }
      return value;
    };\n`);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": row }), { ...process.env, NODE_OPTIONS: `--require=${shim}` }),
  /staged helper path changed/);
  assert.equal(fs.existsSync(f.target), false);
});

test("ACP scope-gate carry-forward rejects a redirected destination parent", (t) => {
  const f = scopeGateFixture(t);
  const outside = path.join(f.root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.builder, "linux-features"));
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": row })), /destination path contains a symlink|not a real directory/);
  assert.equal(fs.existsSync(path.join(outside, "acp-task-ui")), false);
});

test("ACP scope-gate carry-forward never follows an existing destination symlink", (t) => {
  const f = scopeGateFixture(t);
  const sentinel = path.join(f.root, "sentinel");
  fs.writeFileSync(sentinel, "sentinel\n");
  fs.mkdirSync(path.dirname(f.target), { recursive: true });
  fs.symlinkSync(sentinel, f.target);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
    { "acp-scope-gate": row })), /destination path contains a symlink|destination already exists/);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "sentinel\n");
});

test("ACP scope-gate carry-forward rejects a FIFO helper without blocking", (t) => {
  const f = scopeGateFixture(t, { createHelper: false });
  fs.mkdirSync(path.dirname(f.helper), { recursive: true });
  assert.equal(childProcess.spawnSync("/usr/bin/mkfifo", [f.helper]).status, 0);
  const row = { sourceCommit: "a".repeat(40), sha256: "b".repeat(64) };
  const script = [
    "set -euo pipefail",
    `REPO_DIR=${JSON.stringify(f.sourceRoot)}`,
    `APP_DIR=${JSON.stringify(f.app)}`,
    `. ${JSON.stringify(path.join(repoRoot, "scripts/lib/package-common.sh"))}`,
    scopeGateScript(f, `stage_update_builder_acp_scope_gate ${JSON.stringify(f.builder)}`,
      { "acp-scope-gate": row }),
  ].join("\n");
  const result = childProcess.spawnSync("/usr/bin/timeout", ["1s", "bash", "-c", script],
    { encoding: "utf8", timeout: 4000 });
  assert.notEqual(result.status, 124, "scope-gate carry-forward blocked on a FIFO");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be a single-link regular file|missing or unsafe staged helper/);
});

test("ACP scope-gate source-info rejects changed helper bytes and missing metadata", (t) => {
  const changed = scopeGateFixture(t);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(changed.helper) };
  changed.run(scopeGateScript(changed,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(changed.builder)}`,
    { "acp-scope-gate": row }));
  fs.writeFileSync(changed.target, "changed after carry-forward\n", { mode: 0o755 });
  assert.throws(() => changed.run(scopeGateScript(changed,
    `stage_update_builder_source_info ${JSON.stringify(changed.builder)}`,
    { "acp-scope-gate": row })), /BUILD_HELPER_PROVENANCE_INVALID/);

  const wrongMode = scopeGateFixture(t);
  const wrongModeRow = { sourceCommit: "a".repeat(40), sha256: fileSha256(wrongMode.helper) };
  wrongMode.run(scopeGateScript(wrongMode,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(wrongMode.builder)}`,
    { "acp-scope-gate": wrongModeRow }));
  fs.chmodSync(wrongMode.target, 0o644);
  assert.throws(() => wrongMode.run(scopeGateScript(wrongMode,
    `stage_update_builder_source_info ${JSON.stringify(wrongMode.builder)}`,
    { "acp-scope-gate": wrongModeRow })), /BUILD_HELPER_PROVENANCE_INVALID/);

  const missing = scopeGateFixture(t);
  const missingRow = { sourceCommit: "a".repeat(40), sha256: fileSha256(missing.helper) };
  missing.run(scopeGateScript(missing,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(missing.builder)}`,
    { "acp-scope-gate": missingRow }));
  assert.throws(() => missing.run(scopeGateScript(missing,
    `stage_update_builder_source_info ${JSON.stringify(missing.builder)}`)),
  /BUILD_HELPER_PROVENANCE_INVALID/);
});

test("ACP scope-gate source-info accepts retained metadata and rejects conflicts", (t) => {
  const retained = scopeGateFixture(t);
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(retained.helper) };
  fs.mkdirSync(path.join(retained.sourceRoot, ".codex-linux"), { recursive: true });
  fs.writeFileSync(path.join(retained.sourceRoot, ".codex-linux/source-info.json"),
    `${JSON.stringify({ commit: "a".repeat(40), helperSources: { "acp-scope-gate": row } })}\n`);
  retained.run(scopeGateScript(retained, [
    `stage_update_builder_acp_scope_gate ${JSON.stringify(retained.builder)}`,
    `stage_update_builder_source_info ${JSON.stringify(retained.builder)}`,
  ].join("\n")));
  const info = JSON.parse(fs.readFileSync(path.join(retained.builder, ".codex-linux/source-info.json"), "utf8"));
  assert.deepEqual(info.helperSources["acp-scope-gate"], row);

  const conflict = scopeGateFixture(t);
  const conflictRow = { sourceCommit: "a".repeat(40), sha256: fileSha256(conflict.helper) };
  fs.mkdirSync(path.join(conflict.sourceRoot, ".codex-linux"), { recursive: true });
  fs.writeFileSync(path.join(conflict.sourceRoot, ".codex-linux/source-info.json"),
    `${JSON.stringify({ commit: "a".repeat(40), helperSources: { "acp-scope-gate": conflictRow } })}\n`);
  assert.throws(() => conflict.run(scopeGateScript(conflict,
    `stage_update_builder_acp_scope_gate ${JSON.stringify(conflict.builder)}`,
    { "acp-scope-gate": { ...conflictRow, sha256: "f".repeat(64) } })), /conflicting metadata/);
});

test("ACP scope-gate source-info refuses a changed source record after helper copy", (t) => {
  const f = scopeGateFixture(t);
  const metadata = path.join(f.sourceRoot, ".codex-linux/source-info.json");
  fs.mkdirSync(path.dirname(metadata), { recursive: true });
  const row = { sourceCommit: "a".repeat(40), sha256: fileSha256(f.helper) };
  const replacement = path.join(f.root, "replacement-info.json");
  fs.writeFileSync(metadata, JSON.stringify({ commit: "a".repeat(40), helperSources: { "acp-scope-gate": row } }));
  fs.writeFileSync(replacement, JSON.stringify({ commit: "a".repeat(40),
    helperSources: { "acp-scope-gate": { ...row, sourceCommit: "b".repeat(40) } } }));
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  assert.throws(() => f.run(scopeGateScript(f, [
    `stage_update_builder_acp_scope_gate ${quote(f.builder)}`,
    `cp -- ${quote(replacement)} ${quote(metadata)}`,
    `stage_update_builder_source_info ${quote(f.builder)}`,
  ].join("\n"))), /BUILD_HELPER_PROVENANCE_INVALID/);
});

test("ACP scope-gate source-info rejects metadata without a staged helper", (t) => {
  const f = scopeGateFixture(t, { createHelper: false });
  const row = { sourceCommit: "a".repeat(40), sha256: "b".repeat(64) };
  fs.mkdirSync(path.join(f.sourceRoot, ".codex-linux"), { recursive: true });
  fs.writeFileSync(path.join(f.sourceRoot, ".codex-linux/source-info.json"),
    `${JSON.stringify({ commit: "a".repeat(40), helperSources: { "acp-scope-gate": row } })}\n`);
  assert.throws(() => f.run(scopeGateScript(f,
    `stage_update_builder_source_info ${JSON.stringify(f.builder)}`)),
  /BUILD_HELPER_PROVENANCE_INVALID/);
});

test("update-builder copies staged native feature artifacts without Cargo workspaces", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-artifact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source", "helper");
  const target = path.join(root, "builder", "target", "release", "helper");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  runPackageCommon(
    `stage_update_builder_native_artifact ${JSON.stringify(source)} ${JSON.stringify(target)} test-helper`,
    root,
  );

  assert.equal(fs.readFileSync(target, "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);

  const common = fs.readFileSync(path.join(repoRoot, "scripts/lib/package-common.sh"), "utf8");
  assert.doesNotMatch(common, /cp -a "\$REPO_DIR\/\$consumer"/);
  for (const artifact of [
    "codex-computer-use-linux",
    "codex-computer-use-cosmic",
    "codex-computer-use-indicator",
    "codex-global-dictation-linux",
    "codex-mcp-helper-reaper",
    "codex-pet-kwin",
    "codex-read-aloud-linux",
    "codex-record-replay-linux",
  ]) {
    assert.match(common, new RegExp(artifact));
  }
});

for (const selection of [["structured-user-decisions"], ["project-codex-skills-only"], ["structured-user-decisions", "project-codex-skills-only"]]) {
test(`update-builder carries composed CLI and patch inputs: ${selection.join(",")}`, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-structured-decisions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const app = path.join(root, "app");
  const binary = path.join(app, "resources/codex");
  const provenance = path.join(
    app,
    ".codex-linux/features/structured-user-decisions/source-provenance.json",
  );
  const builder = path.join(root, "builder");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: selection })}\n`);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.mkdirSync(path.dirname(provenance), { recursive: true });
  const sha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(binary)).digest("hex");
  const receipt = {schemaVersion:1, tag:"rust-v0.181.0-alpha.34", commit:"ca3330cf1adbff537f9e28969c3708981d73b88f",
    patchSha256:childProcess.execFileSync("bash", [path.join(repoRoot,"linux-features/structured-user-decisions/patch-digest.sh")],{encoding:"utf8"}).trim(), sha256};
  fs.writeFileSync(provenance, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });

  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}`,
    app,
  );
  for (const id of ["structured-user-decisions", "project-codex-skills-only"]) {
    assert.equal(fs.existsSync(path.join(builder, "linux-features", id, "codex-0.181.0-alpha.34.patch")), true);
  }
  const digest = childProcess.execFileSync("bash", [path.join(builder, "linux-features/structured-user-decisions/patch-digest.sh")], {encoding:"utf8"});
  assert.equal(digest, childProcess.execFileSync("bash", [path.join(repoRoot, "linux-features/structured-user-decisions/patch-digest.sh")], {encoding:"utf8"}));
  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256=${sha256} stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`,
    app,
  );

  const staged = path.join(
    builder,
    "linux-features/structured-user-decisions/target/release",
  );
  assert.equal(fs.readFileSync(path.join(staged, "codex"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(fs.statSync(path.join(staged, "codex")).mode & 0o777, 0o755);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(staged, "source-provenance.json"), "utf8")),
    receipt,
  );
  assert.equal(fs.statSync(path.join(staged, "source-provenance.json")).mode & 0o777, 0o600);

  assert.throws(
    () => runPackageCommon(
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_enabled_native_feature_artifacts ${JSON.stringify(path.join(root, "unbound"))}`,
      app,
    ),
    /requires the independently recorded candidate SHA-256/,
  );

  for (const id of ["structured-user-decisions", "project-codex-skills-only"]) {
    const patch = path.join(builder,"linux-features",id,"codex-0.181.0-alpha.34.patch");
    const original = fs.readFileSync(patch);
    fs.appendFileSync(patch,"\nchanged after CLI staging\n");
    assert.throws(() => runPackageCommon(
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256=${sha256} stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`, app),
      /provenance does not match pinned source and patch inputs/);
    fs.writeFileSync(patch,original);
  }
  fs.writeFileSync(provenance,JSON.stringify({sha256}));
  assert.throws(() => runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256=${sha256} stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`, app),
    /provenance does not match pinned source and patch inputs/);
  fs.writeFileSync(provenance,JSON.stringify(receipt));

  fs.writeFileSync(binary, "changed\n", { mode: 0o755 });
  assert.throws(
    () => runPackageCommon(
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256=${sha256} stage_enabled_native_feature_artifacts ${JSON.stringify(path.join(root, "mismatch"))}`,
      app,
    ),
    /Packaged structured-user-decisions binary does not match the independently recorded candidate SHA-256/,
  );
});

}

test("Mini packaging retains its helper independently of global shortcuts", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-pet-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json"), app = path.join(root, "app"), builder = path.join(root, "builder");
  const helper = path.join(app, "resources/native/codex-pet-kwin");
  fs.writeFileSync(config, JSON.stringify({ enabled: ["pet-overlay"] }));
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  runPackageCommon(`export CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)}; stage_update_builder_linux_features_tree ${JSON.stringify(builder)}; stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`, app);
  const retained = path.join(builder, "linux-features/pet-overlay/kwin-helper/target/release/codex-pet-kwin");
  assert.equal(fs.readFileSync(retained, "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(fs.statSync(retained).mode & 0o777, 0o755);
  const feature = path.join(builder, "linux-features/pet-overlay");
  for (const relative of ["kwin-helper/src", "kwin-helper/tests", "kwin-helper/Cargo.toml", "kwin-helper/Cargo.lock"])
    assert.equal(fs.existsSync(path.join(feature, relative)), false, relative);
  for (const relative of ["patch.js", "native-kwin.cjs", "kwin-bridge.cjs", "kwin-script.cjs", "stage.sh"])
    assert.equal(fs.existsSync(path.join(feature, relative)), true, relative);
});

test("Chronicle-only packaging retains the shared backend for updater rebuilds", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-chronicle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const backend = path.join(root, "app/resources/native/codex-record-replay-linux");
  const builder = path.join(root, "builder");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["chronicle-skysight"] })}\n`);
  fs.mkdirSync(path.dirname(backend), { recursive: true });
  fs.writeFileSync(backend, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}`,
    path.join(root, "app"),
  );

  const retainedBackend = path.join(builder, "target/release/codex-record-replay-linux");
  assert.equal(fs.readFileSync(retainedBackend, "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(fs.statSync(retainedBackend).mode & 0o777, 0o755);
});

const shortcutPatchIds = {
    "global-dictation": [
      "linux-global-dictation-main-process",
      "linux-global-dictation-hyprland-overlay",
      "linux-global-dictation-settings",
    ],
  "wayland-global-shortcuts": ["wayland-global-shortcuts-actions"],
};

for (const enabled of [[], ["global-dictation"], ["wayland-global-shortcuts"], ["global-dictation", "wayland-global-shortcuts"]]) {
  test(`shortcut helper packaging and build selection: ${enabled.join(",") || "disabled"}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-shortcuts-package-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const config = path.join(root, "features.json"), builder = path.join(root, "builder");
    const app = path.join(root, "app"), helper = path.join(app, "resources/native/codex-global-dictation-linux");
    const binDir = path.join(root, "bin"), cargoLog = path.join(root, "cargo.log");
    fs.writeFileSync(config, JSON.stringify({enabled}));
    fs.mkdirSync(path.dirname(helper), {recursive: true});
    fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", {mode: 0o755});
    runPackageCommon(
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_enabled_native_feature_artifacts ${JSON.stringify(builder)}\n` +
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}`,
      app,
    );
    const retained = path.join(builder, "global-dictation-linux/target/release/codex-global-dictation-linux");
    assert.equal(fs.existsSync(retained), enabled.length > 0);
    if (enabled.length) assert.equal(fs.statSync(retained).mode & 0o777, 0o755);
    fs.cpSync(path.join(repoRoot, "scripts/patches"), path.join(builder, "scripts/patches"), {recursive: true});
    for (const [id, expectedPatchIds] of Object.entries(shortcutPatchIds)) {
      const feature = path.join(builder, "linux-features", id);
      assert.equal(fs.existsSync(feature), enabled.includes(id));
      if (enabled.includes(id)) {
        const { descriptors } = require(path.join(feature, "patch.js"));
        assert.deepEqual(descriptors.map((descriptor) => descriptor.id), expectedPatchIds);
      }
    }
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "cargo"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CARGO_LOG"\n', {mode: 0o755});
    const result = childProcess.spawnSync("make", ["build-native-feature-helpers"], {
      cwd: repoRoot, encoding: "utf8", env: {...process.env, CODEX_LINUX_FEATURES_CONFIG: config,
        CARGO_LOG: cargoLog, PATH: `${binDir}:${process.env.PATH}`},
    });
    assert.equal(result.status, 0, result.stderr);
    const builds = fs.existsSync(cargoLog) ? fs.readFileSync(cargoLog, "utf8").trim().split("\n") : [];
    assert.equal(builds.length, enabled.length ? 1 : 0);
    if (builds.length) assert.match(builds[0], /--manifest-path global-dictation-linux\/Cargo.toml/);
    const common = fs.readFileSync(path.join(repoRoot, "scripts/lib/package-common.sh"), "utf8");
    assert.match(common, /\n\s+stage-global-shortcuts\.sh \\/);
  });
}

test("Chronicle-only native helper setup builds the shared backend", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-helper-chronicle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const binDir = path.join(root, "bin");
  const cargoLog = path.join(root, "cargo.log");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["chronicle-skysight"] })}\n`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "cargo"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CARGO_LOG\"\n",
    { mode: 0o755 },
  );

  const result = childProcess.spawnSync("make", ["build-native-feature-helpers"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CARGO_LOG: cargoLog,
      CODEX_LINUX_FEATURES_CONFIG: config,
      PATH: `${binDir}:${process.env.PATH}`,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(cargoLog), true);
  assert.match(fs.readFileSync(cargoLog, "utf8"), /build .*--release -p codex-record-replay-linux/);
});

test("native helper setup reuses complete prebuilt sources without invoking Cargo", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-helper-prebuilt-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const binDir = path.join(root, "bin");
  const cargoLog = path.join(root, "cargo.log");
  const helper = path.join(root, "helper");
  fs.writeFileSync(
    config,
    `${JSON.stringify({ enabled: ["computer-use-linux", "chronicle-skysight", "mcp-helper-reaper"] })}\n`,
  );
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "cargo"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CARGO_LOG\"\n",
    { mode: 0o755 },
  );
  fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const result = childProcess.spawnSync("make", ["build-native-feature-helpers"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CARGO_LOG: cargoLog,
      CODEX_LINUX_FEATURES_CONFIG: config,
      CODEX_COMPUTER_USE_BINARY_SOURCE: helper,
      CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE: helper,
      CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE: helper,
      CODEX_RECORD_REPLAY_LINUX_SOURCE: helper,
      CODEX_MCP_HELPER_REAPER_SOURCE: helper,
      PATH: `${binDir}:${process.env.PATH}`,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(cargoLog), false);
});

test("native helper setup rejects either missing Computer Use companion", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-helper-partial-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const helper = path.join(root, "helper");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["computer-use-linux"] })}\n`);
  fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  for (const missing of ["CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE", "CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE"]) {
    const result = childProcess.spawnSync("make", ["build-native-feature-helpers"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        CODEX_LINUX_FEATURES_CONFIG: config,
        CODEX_COMPUTER_USE_BINARY_SOURCE: helper,
        CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE: helper,
        CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE: helper,
        [missing]: "",
      },
    });

    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("Missing executable " + missing), result.stderr);
  }
});

test("native helper setup rejects a symlinked prebuilt helper", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-helper-symlink-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const helper = path.join(root, "helper");
  const linkedHelper = path.join(root, "linked-helper");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["chronicle-skysight"] })}\n`);
  fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.symlinkSync(helper, linkedHelper);

  const result = childProcess.spawnSync("make", ["build-native-feature-helpers"], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CODEX_LINUX_FEATURES_CONFIG: config,
      CODEX_RECORD_REPLAY_LINUX_SOURCE: linkedHelper,
    },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing executable CODEX_RECORD_REPLAY_LINUX_SOURCE/);
});

test("update-builder carries the shared feature compatibility registry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-features-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const builder = path.join(root, "builder");

  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(path.join(repoRoot, "linux-features/features.example.json"))} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}`,
    root,
  );

  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(builder, "linux-features/compatibility.json"), "utf8")),
    JSON.parse(fs.readFileSync(path.join(repoRoot, "linux-features/compatibility.json"), "utf8")),
  );
  copyFeatureHelpers(repoRoot, builder);
  assert.equal(
    childProcess.execFileSync(
      process.execPath,
      [path.join(builder, "scripts/lib/linux-features.js"), "--enabled"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_LINUX_FEATURES_CONFIG: path.join(builder, "linux-features/features.example.json"),
        },
      },
    ),
    "",
  );
});

test("update-builder carries ACP task-list storage without enabling its native UI", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-task-core-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const builder = path.join(root, "builder"), config = path.join(root, "features.json");
  fs.writeFileSync(config, JSON.stringify({ enabled: ["acp-task-ui"] }));
  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}`,
    root,
  );
  const target = path.join(builder, "linux-features/live-task-list");
  for (const name of ["coordinator.js", "store.js", "store-worker.js"]) {
    assert.deepEqual(fs.readFileSync(path.join(target, name)),
      fs.readFileSync(path.join(repoRoot, "linux-features/live-task-list", name)));
  }
  assert.equal(fs.existsSync(path.join(target, "feature.json")), false,
    "the disabled native UI is not implicitly enabled or copied");
});

test("update-builder preserves enabled local features for future rebuilds", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-local-feature-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  const featuresRoot = path.join(sourceRoot, "linux-features");
  const builder = path.join(root, "builder");
  copyFeatureHelpers(repoRoot, sourceRoot);
  fs.mkdirSync(path.join(featuresRoot, "local/selected-feature"), { recursive: true });
  fs.mkdirSync(path.join(featuresRoot, "local/disabled-feature"), { recursive: true });
  fs.mkdirSync(path.join(featuresRoot, "selected-feature"));
  for (const name of ["features.example.json", "compatibility.json"]) {
    fs.copyFileSync(path.join(repoRoot, "linux-features", name), path.join(featuresRoot, name));
  }
  for (const id of ["selected-feature", "disabled-feature"]) {
    const featureDir = path.join(featuresRoot, "local", id);
    fs.writeFileSync(path.join(featureDir, "feature.json"), `${JSON.stringify({ id, defaultEnabled: false })}\n`);
    fs.writeFileSync(path.join(featureDir, "README.md"), `${id}\n`);
  }
  fs.writeFileSync(path.join(featuresRoot, "local/selected-feature/patch.js"), "module.exports = [];\n");
  fs.writeFileSync(path.join(featuresRoot, "features.json"), '{"enabled":["selected-feature"]}\n');

  runPackageCommon(
    `stage_update_builder_linux_features_tree ${JSON.stringify(builder)}\n` +
      `stage_update_builder_linux_features_config ${JSON.stringify(builder)}`,
    root,
    sourceRoot,
  );

  assert.equal(fs.existsSync(path.join(builder, "linux-features/local/selected-feature/feature.json")), true);
  assert.equal(fs.existsSync(path.join(builder, "linux-features/local/selected-feature/patch.js")), true);
  assert.equal(fs.existsSync(path.join(builder, "linux-features/selected-feature")), false);
  assert.equal(fs.existsSync(path.join(builder, "linux-features/local/disabled-feature")), false);
  fs.mkdirSync(path.join(builder, "scripts/lib"), { recursive: true });
  copyFeatureHelpers(sourceRoot, builder);
  assert.equal(
    childProcess.execFileSync(
      process.execPath,
      [path.join(builder, "scripts/lib/linux-features.js"), "--enabled"],
      { encoding: "utf8" },
    ),
    "selected-feature\n",
  );

  fs.writeFileSync(path.join(featuresRoot, "features.json"), '{"enabled":["missing-feature"]}\n');
  assert.throws(
    () => runPackageCommon(
      `stage_update_builder_linux_features_tree ${JSON.stringify(path.join(root, "invalid-builder"))}`,
      root,
      sourceRoot,
    ),
    /Failed to discover enabled Linux features for the update-builder/,
  );
});

test("update-builder stages the attached CLI resource", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-attached-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["shared-app-server-socket"] })}\n`);

  // Staging copies follow the umask, and every native package then normalizes
  // its payload. Set the umask here so the caller's own cannot decide the result.
  for (const [umask, normalize] of [["022", false], ["077", true]]) {
    const builder = path.join(root, `builder-${umask}`);
    runPackageCommon(
      `umask ${umask}\nCODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}\n` +
        `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_config ${JSON.stringify(builder)}\n` +
        (normalize ? `normalize_package_payload_permissions ${JSON.stringify(builder)}` : ""),
      root,
    );

    const staged = path.join(
      builder,
      "linux-features/shared-app-server-socket/attached-cli.sh",
    );
    assert.equal(fs.lstatSync(staged).isFile(), true);
    assert.equal(fs.statSync(staged).mode & 0o777, 0o755, `umask ${umask}`);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(builder, "linux-features/features.json"), "utf8")),
      { enabled: ["shared-app-server-socket"] },
    );
  }
});

test("update-builder omits directory-watch acceptance-only evidence", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-watchbound-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  const builder = path.join(root, "builder");
  fs.writeFileSync(
    config,
    `${JSON.stringify({ enabled: ["directory-only-working-tree-watch"] })}\n`,
  );

  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_linux_features_tree ${JSON.stringify(builder)}`,
    root,
  );

  const stagedFeature = path.join(
    builder,
    "linux-features/directory-only-working-tree-watch",
  );
  for (const runtimeInput of [
    "feature.json",
    "patch.js",
    "watchbound-artifacts.json",
    "watchbound-package.js",
  ]) {
    assert.equal(fs.existsSync(path.join(stagedFeature, runtimeInput)), true);
  }
  assert.equal(fs.existsSync(path.join(stagedFeature, "acceptance")), false);
});

test("update-builder stages only plugin templates consumed by enabled feature hooks", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-plugins-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["acp-task-ui", "computer-use-linux", "read-aloud-mcp"] })}\n`);
  const builder = path.join(root, "builder");

  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} stage_update_builder_enabled_plugin_templates ${JSON.stringify(builder)}`,
    root,
  );

  for (const pluginId of ["acp-client", "computer-use", "read-aloud"]) {
    assert.equal(
      fs.existsSync(path.join(builder, "plugins/openai-bundled/plugins", pluginId, ".codex-plugin/plugin.json")),
      true,
    );
  }
  assert.deepEqual(
    fs.readdirSync(path.join(builder, "plugins/openai-bundled/plugins")).sort(),
    ["acp-client", "computer-use", "read-aloud"],
  );
  for (const relative of [
    "acp-client/skills/acp-client-orchestration/references/context-budget.md",
    "computer-use/skills/desktop-task-coordination/references/context-and-progress.md",
  ]) {
    assert.equal(fs.existsSync(path.join(builder, "plugins/openai-bundled/plugins", relative)), true);
  }
});

test("a staged plugin template's cache version follows its content", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-cache-version-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["acp-task-ui"] })}\n`);

  // The runtime keys ~/.codex/plugins/cache by this version, so an edited
  // skill that keeps its predecessor's version is installed and never read.
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "scripts"), { recursive: true });
  fs.symlinkSync(path.join(repoRoot, "scripts/lib"), path.join(source, "scripts/lib"));
  fs.cpSync(path.join(repoRoot, "plugins"), path.join(source, "plugins"), { recursive: true });
  const skill = path.join(
    source,
    "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md",
  );
  const manifest = path.join(source, "plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json");
  const declared = JSON.parse(fs.readFileSync(manifest, "utf8")).version;

  const stage = (builder) => {
    runPackageCommon(
      `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} ` +
        `stage_update_builder_enabled_plugin_templates ${JSON.stringify(builder)}`,
      root,
      source,
    );
    return JSON.parse(fs.readFileSync(
      path.join(builder, "plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json"),
      "utf8",
    )).version;
  };

  const before = stage(path.join(root, "before"));
  assert.match(before, new RegExp(`^${declared.replace(/[.\\-]/g, "\\$&")}\\.c[0-9a-f]{12}$`));
  assert.equal(stage(path.join(root, "again")), before, "identical content must stage an identical version");

  fs.appendFileSync(skill, "\nA rule the running agent has to actually receive.\n");
  const after = stage(path.join(root, "after"));
  assert.match(after, new RegExp(`^${declared.replace(/[.\\-]/g, "\\$&")}\\.c[0-9a-f]{12}$`));
  assert.notEqual(after, before, "editing a skill must change the plugin's cache version");
});

test("the installed plugin and the update-builder agree on one cache version", (t) => {
  // They stage by different routes and copy different subsets: the installer
  // writes the plugin into resources, the update-builder keeps the template
  // for rebuilding updates. If they disagreed, the same plugin would reach a
  // machine under two cache keys and one of them would serve stale skills.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-cache-agree-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, `${JSON.stringify({ enabled: ["acp-task-ui"] })}\n`);

  const builder = path.join(root, "builder");
  runPackageCommon(
    `CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)} ` +
      `stage_update_builder_enabled_plugin_templates ${JSON.stringify(builder)}`,
    root,
  );

  const install = path.join(root, "install");
  const marketplace = path.join(install, "resources/plugins/openai-bundled/.agents/plugins/marketplace.json");
  fs.mkdirSync(path.dirname(marketplace), { recursive: true });
  fs.writeFileSync(marketplace, `${JSON.stringify({ plugins: [] }, null, 2)}\n`);
  childProcess.execFileSync(
    process.execPath,
    [path.join(repoRoot, "linux-features/acp-task-ui/stage-plugin.js")],
    { env: { ...process.env, SCRIPT_DIR: repoRoot, INSTALL_DIR: install }, stdio: "pipe" },
  );

  const version = (manifest) => JSON.parse(fs.readFileSync(manifest, "utf8")).version;
  const staged = version(path.join(builder, "plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json"));
  const installed = version(path.join(install, "resources/plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json"));
  assert.match(installed, /\.c[0-9a-f]{12}$/, "the installed plugin is the copy the runtime caches");
  assert.equal(installed, staged);
  assert.notEqual(
    installed,
    version(path.join(repoRoot, "plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json")),
    "the shipped version must differ from the unstamped template",
  );
});

test("the staged update-builder can execute its own ACP plugin consumer", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-builder-plugin-consumer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, JSON.stringify({ enabled: ["acp-task-ui"] }));
  const staging = path.join(root, "package");
  runPackageCommon([
    `export CODEX_LINUX_FEATURES_CONFIG=${JSON.stringify(config)}`,
    "PACKAGE_NAME=rosterloom",
    // These independent native/core closures are covered by their own tests.
    "stage_enabled_native_feature_artifacts() { :; }",
    "stage_update_builder_sigchld_guard() { :; }",
    "stage_update_builder_acp_core_closure() { :; }",
    `stage_update_builder_bundle ${JSON.stringify(staging)}`,
  ].join("\n"), root);
  const builder = path.join(staging, "opt/rosterloom/update-builder");
  const helper = path.join(builder, "scripts/lib/stamp-plugin-cache-version.js");
  assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(path.join(repoRoot, "scripts/lib/stamp-plugin-cache-version.js")));
  const install = path.join(root, "install");
  const marketplace = path.join(install, "resources/plugins/openai-bundled/.agents/plugins/marketplace.json");
  fs.mkdirSync(path.dirname(marketplace), { recursive: true });
  fs.writeFileSync(marketplace, JSON.stringify({ plugins: [] }));
  const invoke = () => childProcess.execFileSync(process.execPath,
    [path.join(builder, "linux-features/acp-task-ui/stage-plugin.js")], {
      env: { ...process.env, SCRIPT_DIR: builder, INSTALL_DIR: install }, stdio: "pipe",
    });
  invoke();
  const installedManifest = JSON.parse(fs.readFileSync(path.join(install,
    "resources/plugins/openai-bundled/plugins/acp-client/.codex-plugin/plugin.json"), "utf8"));
  assert.match(installedManifest.version, /\.c[0-9a-f]{12}$/);
  fs.unlinkSync(helper);
  assert.throws(invoke, /Cannot find module.*stamp-plugin-cache-version/s);
});

test("update-builder omits test-only files without changing private features or sources", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-update-builder-test-files-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const guard = path.join(root, ".codex-linux/lib/libcodex-sigchld-guard.so");
  fs.mkdirSync(path.dirname(guard), { recursive: true });
  fs.writeFileSync(guard, "fixture guard\n");
  const source = path.join(root, "source");
  for (const relative of ["install.sh", "scripts", "launcher", "packaging/linux", "assets"]) {
    fs.cpSync(path.join(repoRoot, relative), path.join(source, relative), { recursive: true });
  }
  const features = path.join(source, "linux-features");
  fs.mkdirSync(features);
  for (const name of ["features.example.json", "compatibility.json"]) {
    fs.copyFileSync(path.join(repoRoot, "linux-features", name), path.join(features, name));
  }
  fs.writeFileSync(path.join(features, "features.json"), JSON.stringify({ enabled: ["public-fixture", "private-fixture"] }));
  const trees = ["linux-features/public-fixture", "linux-features/local/private-fixture", "scripts/patches/filter-fixture"];
  const omitted = ["test.js", "nested/example.test.js", "nested/example.test.mjs",
    "nested/example.test-helpers.js", "nested/example.test-helpers.mjs",
    "nested/example.fixture.js", "nested/example.fixture.mjs",
    "nested/example-bench.js", "nested/example-bench.mjs",
    "fixtures/input.json", "nested/fixtures/input.json"];
  const retained = ["patch.js", "nested/workbench.js", "nested/runtime.js", "fixtures.json", "nested/tests/runtime.js"];
  const original = new Map();
  for (const relative of trees) {
    const dir = path.join(source, relative);
    for (const name of [...omitted, ...retained]) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${relative}/${name}\n`, { mode: 0o640 });
      original.set(file, { bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 });
    }
  }
  for (const [relative, id] of [[trees[0], "public-fixture"], [trees[1], "private-fixture"]]) {
    fs.writeFileSync(path.join(source, relative, "feature.json"), JSON.stringify({ id, defaultEnabled: false }));
    fs.writeFileSync(path.join(source, relative, "README.md"), `${id}\n`);
  }
  const external = path.join(root, "external");
  fs.mkdirSync(path.join(external, "fixtures"), { recursive: true });
  fs.writeFileSync(path.join(external, "fixtures/test.js"), "external test data\n");
  for (const relative of trees) {
    fs.symlinkSync(external, path.join(source, relative, "linked-directory"));
    fs.symlinkSync(path.join(external, "fixtures/test.js"), path.join(source, relative, "linked.test.js"));
  }

  const packageRoot = path.join(root, "package");
  runPackageCommon([
    "unset CODEX_LINUX_FEATURES_ROOT CODEX_LINUX_FEATURES_CONFIG",
    "PACKAGE_NAME=rosterloom",
    `stage_update_builder_bundle ${JSON.stringify(packageRoot)}`,
  ].join("\n"), root, source);
  const builder = path.join(packageRoot, "opt/rosterloom/update-builder");
  for (const relative of trees) {
    const privateFeature = relative.startsWith("linux-features/local/");
    for (const name of omitted) {
      assert.equal(fs.existsSync(path.join(builder, relative, name)), privateFeature, `${relative}/${name}`);
    }
    for (const name of privateFeature ? [...omitted, ...retained] : retained) {
      const expected = original.get(path.join(source, relative, name));
      const staged = path.join(builder, relative, name);
      assert.deepEqual(fs.readFileSync(staged), expected.bytes, staged);
      assert.equal(fs.statSync(staged).mode & 0o777, expected.mode, staged);
    }
    assert.equal(fs.readlinkSync(path.join(builder, relative, "linked-directory")), external);
    assert.equal(fs.existsSync(path.join(builder, relative, "linked.test.js")), privateFeature);
  }
  for (const [file, expected] of original) {
    assert.deepEqual(fs.readFileSync(file), expected.bytes, file);
    assert.equal(fs.statSync(file).mode & 0o777, expected.mode, file);
  }
  assert.equal(fs.readFileSync(path.join(external, "fixtures/test.js"), "utf8"), "external test data\n");
  const inventory = fs.readFileSync(path.join(builder, ".codex-linux/update-builder-manifest.txt"), "utf8").split("\n");
  assert.equal(inventory.includes("linux-features/public-fixture/test.js"), false);
  assert.equal(inventory.includes("linux-features/local/private-fixture/test.js"), true);
  assert.equal(inventory.includes("scripts/patches/filter-fixture/nested/example.test.js"), false);
});

const readAloudPluginPath = "resources/plugins/openai-bundled/plugins/read-aloud";
const readAloudRunnerPaths = ["bin/kokoro-stdin", "bin/kokoro_stdin.py", "install-kokoro-runtime.sh"];
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function createReadAloudBuilderFixture(t, enabled, installer = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-aloud-builder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  for (const relative of [
    "install.sh", "launcher", "scripts/lib", "scripts/patches", "scripts/patch-linux-window-ui.js",
    "scripts/build-deb.sh", "scripts/build-rpm.sh", "scripts/build-pacman.sh", "packaging/linux", "assets",
    "linux-features/read-aloud", "linux-features/read-aloud-mcp",
    "linux-features/features.example.json", "linux-features/compatibility.json",
    "plugins/openai-bundled/plugins/read-aloud",
  ]) {
    fs.mkdirSync(path.dirname(path.join(source, relative)), { recursive: true });
    fs.cpSync(path.join(repoRoot, relative), path.join(source, relative), { recursive: true });
  }
  if (!installer) fs.unlinkSync(path.join(source, "linux-features/read-aloud/install-kokoro-runtime.sh"));
  fs.writeFileSync(path.join(source, "linux-features/features.json"), JSON.stringify({ enabled }));
  const marker = path.join(root, "executed");
  const inert = `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit 99\n`;
  const backend = path.join(source, "target/release/codex-read-aloud-linux");
  fs.mkdirSync(path.dirname(backend), { recursive: true });
  fs.writeFileSync(backend, inert, { mode: 0o755 });
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, "cargo"), inert, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    CODEX_LINUX_FEATURES_ROOT: "",
    CODEX_LINUX_FEATURES_CONFIG: "",
    CODEX_LINUX_READ_ALOUD_MCP_SOURCE: "",
  };
  const files = new Map(readAloudRunnerPaths.filter((relative) => installer || relative.startsWith("bin/")).map((relative) => {
    const file = path.join(source, "linux-features/read-aloud", relative);
    return [path.basename(relative), { bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 }];
  }));
  files.set("codex-read-aloud-linux", { bytes: Buffer.from(inert), mode: 0o755 });
  return { root, source, env, marker, files };
}

function assertReadAloudFile(file, expected) {
  assert.deepEqual(fs.readFileSync(file), expected.bytes, file);
  const mode = fs.statSync(file).mode & 0o777;
  // Packaging retains owner access and read/execute bits, while removing
  // group/other write access from executable hooks and runners.
  assert.equal(mode & 0o022, 0, `${file}: group/other write access`);
  assert.equal(mode, expected.mode & ~0o022, `${file}: packaged permissions`);
}

function stageReadAloudApp(source, app, env) {
  const helper = path.join(source, "scripts/lib/linux-features.js");
  const hooks = childProcess.execFileSync(process.execPath, [helper, "--stage-hooks"], { cwd: source, env, encoding: "utf8" });
  for (const line of hooks.trim().split("\n").filter(Boolean)) {
    const [, hook] = line.split("\t");
    childProcess.execFileSync("bash", [hook], {
      cwd: source, env: { ...env, SCRIPT_DIR: source, INSTALL_DIR: app, ICON_SOURCE: "" }, stdio: "pipe",
    });
  }
}

function stageReadAloudBuilder(source, app, packageRoot, env) {
  childProcess.execFileSync("bash", ["-euc", [
    `REPO_DIR=${shellQuote(source)}`,
    `APP_DIR=${shellQuote(app)}`,
    "PACKAGE_NAME=rosterloom",
    `. ${shellQuote(path.join(source, "scripts/lib/package-common.sh"))}`,
    // SIGCHLD staging has separate coverage; this fixture isolates Read Aloud.
    "stage_update_builder_sigchld_guard() { :; }",
    `stage_update_builder_bundle ${shellQuote(packageRoot)}`,
  ].join("\n")], { cwd: source, env, stdio: "pipe" });
  return path.join(packageRoot, "opt/rosterloom/update-builder");
}

for (const [label, enabled, alternate, rebuilds = 1] of [
  ["MCP-only", ["read-aloud-mcp"], null, 2],
  ["both features", ["read-aloud", "read-aloud-mcp"]],
  ["UI-only", ["read-aloud"]],
  ["disabled", []],
  ["MCP-only alternate feature root without sibling resources", ["read-aloud-mcp"], "missing"],
  ["MCP-only alternate feature root with different sibling resources", ["read-aloud-mcp"], "different"],
  ["both features with independently customized UI runners", ["read-aloud", "read-aloud-mcp"], "different", 2],
]) {
  test(`${label}: ${rebuilds} packaged rebuild(s) without original source or Cargo`, (t) => {
    const f = createReadAloudBuilderFixture(t, enabled);
    const alternateRoot = path.join(f.root, "alternate-features");
    if (alternate) {
      fs.mkdirSync(alternateRoot);
      for (const relative of [...enabled, "features.json", "features.example.json", "compatibility.json"]) {
        fs.cpSync(path.join(f.source, "linux-features", relative), path.join(alternateRoot, relative), { recursive: true });
      }
      if (alternate === "different") {
        for (const relative of readAloudRunnerPaths) {
          const file = path.join(alternateRoot, "read-aloud", relative);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, "alternate tree does not own MCP runners\n", { mode: 0o600 });
        }
      }
      f.env.CODEX_LINUX_FEATURES_ROOT = alternateRoot;
    }
    const mcp = enabled.includes("read-aloud-mcp");
    const ui = enabled.includes("read-aloud");
    let app = path.join(f.root, "app-0");
    stageReadAloudApp(f.source, app, f.env);
    let builder = stageReadAloudBuilder(f.source, app, path.join(f.root, "package-0"), f.env);
    fs.rmSync(f.source, { recursive: true });
    fs.rmSync(alternateRoot, { recursive: true, force: true });
    f.env.CODEX_LINUX_FEATURES_ROOT = "";

    for (let generation = 1; generation <= rebuilds; generation++) {
      const featuresRoot = path.join(builder, "linux-features");
      const helper = require(path.join(builder, "scripts/lib/linux-features.js"));
      const options = { featuresRoot };
      assert.deepEqual(helper.enabledLinuxFeaturesConfig(options).enabled.sort(), [...enabled].sort());
      assert.equal(fs.existsSync(path.join(featuresRoot, "read-aloud")), ui);

      app = path.join(f.root, `app-${generation}`);
      stageReadAloudApp(builder, app, f.env);
      if (mcp) {
        for (const [name, expected] of f.files) {
          const retained = name === "codex-read-aloud-linux" ? "target/release" : "plugins/openai-bundled/plugins/read-aloud/bin";
          assertReadAloudFile(path.join(builder, retained, name), expected);
          assertReadAloudFile(path.join(app, readAloudPluginPath, "bin", name), expected);
        }
      } else {
        assert.equal(fs.existsSync(path.join(builder, "target")), false);
        assert.equal(fs.existsSync(path.join(builder, "plugins")), false);
      }

      assert.equal(fs.existsSync(path.join(app, "resources/read-aloud")), ui);
      if (ui) {
        for (const name of ["kokoro-stdin", "kokoro_stdin.py"]) {
          const expected = { ...f.files.get(name) };
          if (alternate === "different") expected.bytes = Buffer.from("alternate tree does not own MCP runners\n");
          assertReadAloudFile(path.join(app, "resources/read-aloud", name), expected);
        }
      }
      assert.equal(fs.existsSync(path.join(app, readAloudPluginPath)), mcp);
      if (generation < rebuilds) {
        builder = stageReadAloudBuilder(builder, app, path.join(f.root, `package-${generation}`), f.env);
      }
      assert.equal(fs.existsSync(f.marker), false, "staging must not execute the backend or Cargo");
    }
  });
}

for (const relative of ["bin/kokoro-stdin", "bin/kokoro_stdin.py"]) {
  test(`MCP builder rejects a missing required ${relative} during packaging`, (t) => {
    const f = createReadAloudBuilderFixture(t, ["read-aloud-mcp"]);
    const app = path.join(f.root, "app");
    stageReadAloudApp(f.source, app, f.env);
    const missing = path.join(app, readAloudPluginPath, relative);
    fs.unlinkSync(missing);
    assert.throws(() => stageReadAloudBuilder(f.source, app, path.join(f.root, "package"), f.env),
      (error) => error.status !== 0 && error.stderr.toString().includes(`Missing Read Aloud MCP runner: ${missing}`));
    assert.equal(fs.existsSync(f.marker), false);
  });
}

test("MCP preserves source installer absence and removes a stale template installer", (t) => {
  const f = createReadAloudBuilderFixture(t, ["read-aloud-mcp"], false);
  const installer = "bin/install-kokoro-runtime.sh";
  const app = path.join(f.root, "app-0");
  stageReadAloudApp(f.source, app, f.env);
  assert.equal(fs.existsSync(path.join(app, readAloudPluginPath, installer)), false);
  fs.writeFileSync(path.join(f.source, "plugins/openai-bundled/plugins/read-aloud", installer), "stale installer\n");
  const builder = stageReadAloudBuilder(f.source, app, path.join(f.root, "package-0"), f.env);
  fs.rmSync(f.source, { recursive: true });
  const rebuiltApp = path.join(f.root, "app-1");
  stageReadAloudApp(builder, rebuiltApp, f.env);
  assert.equal(fs.existsSync(path.join(builder, "plugins/openai-bundled/plugins/read-aloud", installer)), false);
  assert.equal(fs.existsSync(path.join(rebuiltApp, readAloudPluginPath, installer)), false);
  assert.equal(fs.existsSync(f.marker), false);
});

test("update-builder carries the packaged ACP project-tools bundle", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-project-tools-carry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app"), builder = path.join(root, "builder");
  const stagedCore = path.join(app, ".codex-linux/features/acp-task-ui/acp");
  const manifest = fs.readFileSync(path.join(repoRoot, "linux-features/acp-task-ui/acp-core-files.txt"), "utf8");
  for (const relative of manifest.split("\n").filter(Boolean)) {
    const target = path.join(stagedCore, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, "scripts/acp", relative), target);
  }
  const bundle = path.join(app, ".codex-linux/features/acp-task-ui/project-tools-bundle.tar");
  fs.writeFileSync(bundle, "test bundle");
  const command = `linux_feature_enabled() { return 0; }\nstage_update_builder_acp_core_closure ${JSON.stringify(builder)}`;
  runPackageCommon(command, app);
  assert.equal(fs.readFileSync(path.join(builder, "linux-features/acp-task-ui/project-tools-bundle.tar"), "utf8"), "test bundle");
  fs.unlinkSync(bundle);
  assert.throws(() => runPackageCommon(command, app), /ACP project-tools bundle is missing or unsafe/);
});
