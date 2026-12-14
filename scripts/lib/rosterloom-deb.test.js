"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { enabledLinuxFeaturesConfig, linuxFeaturesConfigDigest } = require("./linux-features.js");
const { verifyDebLayout } = require("./verify-rosterloom-deb.js");

const repo = path.resolve(__dirname, "../..");
const emptyConfig = { featuresConfigPath: path.join(repo, "linux-features/features.example.json") };
const templates = path.join(repo, "packaging/linux");

function writeSignedLayoutFixture(app) {
  const receipt = { patches: [] };
  const resources = path.join(app, "resources");
  for (const [name, key] of [["app.asar", "AppAsar"], ["webview.asar", "WebviewAsar"]]) {
    const asset = Buffer.from("fixture " + name);
    const header = Buffer.from(JSON.stringify({ files: { "native.node": { unpacked: true, size: asset.length } } }));
    const archive = Buffer.alloc(16 + Math.ceil(header.length / 4) * 4);
    archive.writeUInt32LE(4, 0);
    archive.writeUInt32LE(archive.length - 8, 4);
    archive.writeUInt32LE(archive.length - 12, 8);
    archive.writeUInt32LE(header.length, 12);
    header.copy(archive, 16);
    fs.writeFileSync(path.join(resources, name), archive);
    const sidecar = path.join(resources, name + ".unpacked");
    fs.mkdirSync(sidecar);
    fs.writeFileSync(path.join(sidecar, "native.node"), asset);
    const sha256 = createHash("sha256").update(archive).digest("hex");
    receipt["upstream" + key] = { sha256, preservedByteForByte: true };
    receipt["output" + key] = { sha256 };
  }
  fs.writeFileSync(path.join(app, ".codex-linux/patch-report.json"), JSON.stringify(receipt));
}

for (const withUpdater of [true, false]) {
  test(`Rosterloom Debian ownership with updater ${withUpdater ? "enabled" : "omitted"}`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosterloom-layout-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = path.join(dir, "app");
    const root = path.join(dir, "root");
    for (const file of ["start.sh", "ChatGPT", "resources/codex",
      "resources/codex-code-mode-host", "resources/rg"]) {
      const dest = path.join(app, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, "fixture", { mode: 0o755 });
    }
    fs.mkdirSync(path.join(app, ".codex-linux/lib"), { recursive: true });
    fs.writeFileSync(path.join(app, ".codex-linux/lib/libcodex-sigchld-guard.so"), "fixture");
    writeSignedLayoutFixture(app);
  execFileSync(process.execPath, [
      path.join(repo, "scripts/lib/build-info.js"), dir, app, path.join(app, "ChatGPT"),
      path.join(dir, "metadata.json"), "rosterloom", "Rosterloom",
    ], { env: { ...process.env, CODEX_LINUX_FEATURES_CONFIG: emptyConfig.featuresConfigPath } });
    // Only stage wrapper files. No package archive, updater compilation, or service actions.
    execFileSync("bash", ["-eu", "-c", `
      (
        unset CODEX_APP_ID
        CODEX_INSTALLER_SOURCE_ONLY=1
        CODEX_INSTALL_DIR="$APP_DIR"
        source "$REPO_DIR/install.sh"
        create_start_script
        stage_community_branding
      )
      source "$REPO_DIR/scripts/lib/package-common.sh"
      stage_common_package_files "$ROOT"
      stage_optional_update_builder_bundle "$ROOT"
      write_launcher_stub "$ROOT"
      mkdir -p "$ROOT/DEBIAN"
      if package_with_updater_enabled; then
        stage_deb_maintainer_scripts "$ROOT" "$PACKAGE_NAME" \\
          "$TEMPLATES/codex-update-manager.postinst" "$TEMPLATES/codex-update-manager.prerm" "$TEMPLATES/codex-update-manager.postrm"
      else
        write_no_updater_deb_postinst "$ROOT/DEBIAN/postinst"
      fi
    `], { env: {
      ...process.env, TMPDIR: dir, REPO_DIR: repo, APP_DIR: app, ROOT: root, TEMPLATES: templates,
      PACKAGE_NAME: "rosterloom", PACKAGE_WITH_UPDATER: withUpdater ? "1" : "0",
      CODEX_LINUX_FEATURES_CONFIG: emptyConfig.featuresConfigPath,
      ICON_SOURCE: path.join(repo, "assets/rosterloom.png"),
      UPDATER_BINARY_SOURCE: path.join(app, "ChatGPT"),
      UPDATER_SERVICE_SOURCE: path.join(templates, "codex-update-manager.service"),
      DESKTOP_TEMPLATE: path.join(templates, "codex-desktop.desktop"),
      PACKAGED_RUNTIME_SOURCE: path.join(templates, "codex-packaged-runtime.sh"),
    } });
    if (withUpdater) {
    const { recordToolchain } = require("./verify-managed-asar.js");
    const stagedApp = path.join(root, "opt", "rosterloom");
    const bundledNode = path.join(stagedApp, "resources", "cua_node", "bin", "node");
    const toolchain = path.join(stagedApp, "update-builder", "asar-toolchain");
    const launcher = path.join(toolchain, "asar");
    const executableFixture = "#!/bin/sh\nexit 0\n";
    assert.throws(() => verifyDebLayout(root, true, emptyConfig), /Expected executable bundled Node/);
    fs.mkdirSync(path.dirname(bundledNode), { recursive: true });
    fs.writeFileSync(bundledNode, executableFixture, { mode: 0o755 });
    assert.throws(() => verifyDebLayout(root, true, emptyConfig), /ENOENT|ASAR toolchain directory/);
    fs.mkdirSync(toolchain);
    fs.writeFileSync(launcher, executableFixture, { mode: 0o755 });
    for (const filename of ["package.json", "package-lock.json"]) {
      fs.copyFileSync(path.join(__dirname, "managed-asar-" + filename), path.join(toolchain, filename));
    }
    recordToolchain(toolchain);
    fs.appendFileSync(launcher, "# changed\n");
    assert.throws(() => verifyDebLayout(root, true, emptyConfig), /ASAR toolchain integrity check failed/);
    fs.writeFileSync(launcher, executableFixture);
  }
  verifyDebLayout(root, withUpdater, emptyConfig);
  const check = () => verifyDebLayout(root, withUpdater, emptyConfig);
  for (const relative of ["usr/bin/rosterloom", "opt/rosterloom/start.sh",
    "opt/rosterloom/ChatGPT", "opt/rosterloom/resources/codex",
    "opt/rosterloom/resources/codex-code-mode-host", "opt/rosterloom/resources/rg"]) {
    const file = path.join(root, relative);
    const saved = file + ".saved";
    const mode = fs.statSync(file).mode & 0o777;
    fs.renameSync(file, saved);
    assert.throws(check, /Expected packaged file/);
    fs.symlinkSync(path.basename(saved), file);
    assert.throws(check, /Expected packaged file/);
    fs.unlinkSync(file);
    fs.renameSync(saved, file);
    fs.chmodSync(file, 0o644);
    assert.throws(check, /Expected executable packaged file/);
    fs.chmodSync(file, mode);
  }
  const resources = path.join(root, "opt/rosterloom/resources");
  for (const name of ["app.asar", "webview.asar"]) {
    const archive = path.join(resources, name);
    const original = fs.readFileSync(archive);
    fs.unlinkSync(archive);
    assert.throws(check, /Expected packaged file/);
    fs.writeFileSync(archive, Buffer.concat([original, Buffer.from("drift")]));
    assert.throws(check, /differs from the patch report/);
    fs.writeFileSync(archive, original);
    const unpacked = path.join(resources, name + ".unpacked", "native.node");
    const asset = fs.readFileSync(unpacked);
    fs.unlinkSync(unpacked);
    assert.throws(check, /Missing or incorrect unpacked ASAR file/);
    fs.writeFileSync(unpacked, asset);
  }

  const receiptPath = path.join(root, "opt/rosterloom/.codex-linux/patch-report.json");
  const receipt = fs.readFileSync(receiptPath);
  fs.unlinkSync(receiptPath);
  assert.throws(check, /Expected packaged file/);
  fs.writeFileSync(receiptPath, JSON.stringify({ ...JSON.parse(receipt), upstreamWebviewAsar: {} }));
  assert.throws(check, /Packaged webview\.asar differs from the patch report/);
  fs.writeFileSync(receiptPath, receipt);

  const explicitConfig = path.join(dir, "explicit-features.json");
  const checkCli = () => spawnSync(process.execPath, [
    path.join(repo, "scripts/lib/verify-rosterloom-deb.js"), root, withUpdater ? "managed" : "manual",
  ], { encoding: "utf8", env: { ...process.env, CODEX_LINUX_FEATURES_CONFIG: explicitConfig } });
  const missing = checkCli();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Could not read Linux features config.*file does not exist/);
  fs.writeFileSync(explicitConfig, "{");
  const malformed = checkCli();
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Could not read Linux features config/);
  fs.writeFileSync(explicitConfig, '{"enabled":[]}\n');
  assert.equal(checkCli().status, 0);
    const releaseConfig = { featuresConfigPath: path.join(repo, "linux-features/features.release.json") };
    assert.throws(() => verifyDebLayout(root, withUpdater, releaseConfig), /expected feature configuration/);
    const release = enabledLinuxFeaturesConfig(releaseConfig);
    assert.equal(release.enabled.length, 27);
    const infoPath = path.join(root, "opt/rosterloom/.codex-linux/build-info.json");
    const emptyInfo = fs.readFileSync(infoPath);
    const writeFeatureInfo = (config) => fs.writeFileSync(infoPath, JSON.stringify({
      appIdentity: { id: "rosterloom" },
      linuxFeatures: { enabled: config.enabled, configSha256: linuxFeaturesConfigDigest(config) },
    }));
    writeFeatureInfo(release);
    verifyDebLayout(root, withUpdater, releaseConfig);
    const changedSettings = structuredClone(release);
    changedSettings.settings["ui-tweaks"].tweaks.home.suggestedPrompts.enabled = false;
    writeFeatureInfo(changedSettings);
    assert.throws(() => verifyDebLayout(root, withUpdater, releaseConfig), /expected feature configuration/);
    fs.writeFileSync(infoPath, emptyInfo);

    const desktopPath = path.join(root, "usr/share/applications/rosterloom.desktop");
    const desktop = fs.readFileSync(desktopPath, "utf8");
    fs.writeFileSync(desktopPath, desktop.replace("Name=Rosterloom", "Name=ChatGPT Community"));
    assert.throws(() => verifyDebLayout(root, withUpdater, emptyConfig), /Wrong installed identity/);
    fs.writeFileSync(desktopPath, desktop);

    const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
    assert.match(read("opt/rosterloom/start.sh"), /^CODEX_LINUX_APP_ID="rosterloom"$/m);
    assert.equal(read("opt/rosterloom/ChatGPT"), "fixture");
  for (const name of ["app.asar", "webview.asar"]) {
    assert.deepEqual(fs.readFileSync(path.join(root, "opt/rosterloom/resources", name)),
      fs.readFileSync(path.join(app, "resources", name)));
  }
    assert.match(read("DEBIAN/postinst"), /\/opt\/rosterloom\//);
    assert.doesNotMatch(read("DEBIAN/postinst"), /\/opt\/codex-desktop\//);
    if (withUpdater) {
      const bundle = "opt/rosterloom/update-builder/";
      assert.equal(read(bundle + "scripts/lib/verify-rosterloom-deb.js"),
        fs.readFileSync(path.join(repo, "scripts/lib/verify-rosterloom-deb.js"), "utf8"));
      assert.match(read(bundle + "scripts/build-deb.sh"), /^PACKAGE_NAME="rosterloom"$/m);
      for (const hook of ["prerm", "postrm"]) {
        assert.match(read("DEBIAN/" + hook), /SERVICE_NAME="rosterloom-update-manager\.service"/);
      }
    } else {
      assert.match(read("opt/rosterloom/.codex-linux/codex-no-updater-transition-cleanup.sh"),
        /SERVICE_NAME="rosterloom-update-manager\.service"/);
    }
    fs.writeFileSync(path.join(root, "usr/bin/codex-desktop"), "collision");
    assert.throws(() => verifyDebLayout(root, withUpdater, emptyConfig), /Unexpected installed path/);
  });
}

test("Debian configuration loads AppArmor before services only where policy is writable", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosterloom-postinst-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const postinst = path.join(dir, "postinst");
  const policy = path.join(dir, "policy");
  const marker = path.join(dir, "updater-start");
  fs.writeFileSync(postinst, '#!/bin/sh\nset -e\ntouch "$UPDATER_START_MARKER"\nexit 0\n');
  execFileSync("bash", ["-eu", "-c",
    'source "$1"; PACKAGE_NAME=rosterloom; prepend_deb_apparmor_postinst "$2"',
    "bash", path.join(repo, "scripts/lib/package-common.sh"), postinst]);
  // Map only the test script's kernel path to our fixture.
  fs.writeFileSync(postinst, fs.readFileSync(postinst, "utf8")
    .replace("/sys/kernel/security/apparmor/.replace", policy));
  fs.writeFileSync(path.join(dir, "grep"), '#!/bin/sh\ntest "$APPARMOR_ENABLED" = 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "aa-enabled"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "touch"), '#!/bin/sh\n: > "$1"\n', { mode: 0o755 });
  const parser = path.join(dir, "apparmor_parser");
  const run = (enabled) => {
    fs.rmSync(marker, { force: true });
    const result = spawnSync("/bin/sh", [postinst, "configure"], {
      env: { ...process.env, PATH: dir, APPARMOR_ENABLED: enabled, UPDATER_START_MARKER: marker },
      encoding: "utf8",
    });
    return { ...result, startedUpdater: fs.existsSync(marker) };
  };

  const inactive = run("0");
  assert.equal(inactive.status, 0);
  assert.equal(inactive.startedUpdater, true);
  const container = run("1");
  assert.equal(container.status, 0);
  assert.equal(container.startedUpdater, true);
  assert.match(container.stderr, /managed outside this environment/);

  fs.writeFileSync(policy, "");
  const missingParser = run("1");
  assert.equal(missingParser.status, 1);
  assert.equal(missingParser.startedUpdater, false);
  assert.match(missingParser.stderr, /Install the apparmor package/);

  fs.writeFileSync(parser,
    '#!/bin/sh\ntest "$*" = "-r -W -T /etc/apparmor.d/rosterloom" || exit 2\necho "fixture parser error" >&2\nexit 1\n',
    { mode: 0o755 });
  const rejected = run("1");
  assert.equal(rejected.status, 1);
  assert.equal(rejected.startedUpdater, false);
  assert.match(rejected.stderr, /fixture parser error/);

  fs.writeFileSync(parser, "#!/bin/sh\nexit 0\n");
  const accepted = run("1");
  assert.equal(accepted.status, 0);
  assert.equal(accepted.startedUpdater, true);
});

test("AppImage staging gives the launcher, icon and desktop entry one Rosterloom identity", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosterloom-appimage-layout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, "fixture");
  const appDir = path.join(dir, "staged");
  const dist = path.join(dir, "dist");
  const write = (file, contents, mode = 0o644) => {
    const target = path.join(app, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents, { mode });
  };
  for (const file of ["start.sh", "ChatGPT", "resources/codex", "resources/app.asar"]) {
    write(file, "fixture", 0o755);
  }
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  write(".codex-linux/upstream-package/control", "Architecture: " + arch + "\n");
  write(".codex-linux/build-info.json", JSON.stringify({ linuxFeatures: { enabled: [] } }));

  const env = {
    ...process.env, TMPDIR: dir, APP_DIR_OVERRIDE: app, APPIMAGE_APPDIR_OVERRIDE: appDir,
    DIST_DIR_OVERRIDE: dist, APPIMAGE_STAGE_ONLY: "1", PACKAGE_VERSION: "fixture",
    CODEX_LINUX_FEATURES_CONFIG: emptyConfig.featuresConfigPath,
  };
  for (const key of ["PACKAGE_NAME", "PACKAGE_DISPLAY_NAME", "PACKAGE_ICON_SOURCE"]) delete env[key];
  execFileSync("bash", [path.join(repo, "scripts/build-appimage.sh")], { env, stdio: "pipe" });
  const read = (file) => fs.readFileSync(path.join(appDir, file), "utf8");
  const desktop = read("rosterloom.desktop");
  for (const line of ["Name=Rosterloom", "Icon=rosterloom", "StartupWMClass=rosterloom", "X-GNOME-WMClass=rosterloom"]) {
    assert.ok(desktop.split("\n").includes(line));
  }
  assert.equal(read("usr/share/applications/rosterloom.desktop"), desktop);
  assert.ok(read("AppRun").includes('/opt/rosterloom/start.sh'));
  assert.equal(read("opt/rosterloom/resources/codex"), "fixture");
  assert.ok(fs.readFileSync(path.join(appDir, "rosterloom.png"))
    .equals(fs.readFileSync(path.join(repo, "assets/rosterloom.png"))));
  assert.equal(fs.existsSync(dist), false);
});
