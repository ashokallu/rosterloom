"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { enabledLinuxFeaturesConfig, linuxFeaturesConfigDigest } = require("./linux-features.js");
const { fileSha256, verifyToolchain, verifyUnpackedFiles } = require("./verify-managed-asar.js");

// Check the staged or extracted filesystem. Both callers already know which
// package variant they requested. Never infer that from a missing binary.
function verifyDebLayout(root, withUpdater, featureOptions = {}) {
  const app = "opt/rosterloom";
  const desktop = "usr/share/applications/rosterloom.desktop";
  const service = "usr/lib/systemd/user/rosterloom-update-manager.service";
  const policy = "usr/share/polkit-1/actions/io.github.ashokallu.rosterloom.update.policy";
  const expected = new Set([
    "usr/bin/rosterloom", desktop, "usr/share/icons/hicolor/256x256/apps/rosterloom.png",
    "etc/apparmor.d/rosterloom",
  ]);
  const updaterFiles = ["usr/bin/rosterloom-update-manager", service, policy];
  const stat = (file) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
  const requireFile = (file) => {
    const entry = stat(file);
    if (!entry?.isFile()) throw Error("Expected packaged file: " + file);
    return entry;
  };
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  for (const dir of ["opt", app, app + "/.codex-linux", app + "/resources"]) {
    if (!stat(dir)?.isDirectory()) throw Error("Expected packaged directory: " + dir);
  }
  requireFile(app + "/.codex-linux/build-info.json");
  const info = JSON.parse(read(app + "/.codex-linux/build-info.json"));
  if (info.appIdentity?.id !== "rosterloom" || !Array.isArray(info.linuxFeatures?.enabled)) {
    throw Error("Expected Rosterloom build metadata");
  }
  const featureConfig = enabledLinuxFeaturesConfig({ ...featureOptions, strictConfig: true });
  if (info.linuxFeatures.configSha256 !== linuxFeaturesConfigDigest(featureConfig) ||
      JSON.stringify(info.linuxFeatures.enabled) !== JSON.stringify(featureConfig.enabled)) {
    throw Error(
      "Staged Rosterloom app does not match the expected feature configuration. " +
      "Rebuild the app with the current profile before packaging.",
    );
  }
  if (withUpdater) {
    for (const file of updaterFiles) expected.add(file);
  }
  for (const file of expected) {
    requireFile(file);
  }
  for (const file of ["usr/bin/rosterloom", app + "/start.sh", app + "/ChatGPT",
    ...["codex", "codex-code-mode-host", "rg"].map(name => app + "/resources/" + name)]) {
    if (!(requireFile(file).mode & 0o111)) throw Error("Expected executable packaged file: " + file);
  }
  const receiptFile = app + "/.codex-linux/patch-report.json";
  requireFile(receiptFile);
  const receipt = JSON.parse(read(receiptFile));
  if (!Array.isArray(receipt?.patches)) throw Error("Expected Rosterloom patch report");
  for (const [name, key] of [["app.asar", "AppAsar"], ["webview.asar", "WebviewAsar"]]) {
    const file = app + "/resources/" + name;
    requireFile(file);
    const archive = path.join(root, file);
    const upstreamSha = receipt["upstream" + key]?.sha256;
    if (typeof upstreamSha !== "string" || !/^[a-f0-9]{64}$/.test(upstreamSha) ||
        receipt["output" + key]?.sha256 !== fileSha256(archive)) {
      throw Error("Packaged " + name + " differs from the patch report");
    }
    verifyUnpackedFiles(archive);
  }
  const builder = fs.lstatSync(path.join(root, app, "update-builder"), { throwIfNoEntry: false });
  if (withUpdater ? !builder?.isDirectory() : Boolean(builder)) {
    throw Error("Update-builder does not match Debian package variant");
  }
  if (withUpdater) {
    const bundledNode = fs.lstatSync(path.join(root, app, "resources/cua_node/bin/node"),
      { throwIfNoEntry: false });
    if (!bundledNode?.isFile() || !(bundledNode.mode & 0o111)) {
      throw Error("Expected executable bundled Node for managed rebuilds");
    }
    verifyToolchain(path.join(root, app, "update-builder/asar-toolchain"));
  }
  const check = (file, needle) => {
    if (!read(file).includes(needle)) throw Error("Wrong installed identity in " + file);
  };
  check("usr/bin/rosterloom", "/opt/rosterloom/start.sh");
  const desktopEntry = read(desktop).split(/^\[/m)[1]?.split(/\r?\n/) ?? [];
  const requiredDesktopFields = [
    "Desktop Entry]", "Name=Rosterloom", "Icon=rosterloom",
    "Comment=Rosterloom for OpenAI ChatGPT on Linux",
    "StartupWMClass=rosterloom", "X-GNOME-WMClass=rosterloom",
  ];
  if (!requiredDesktopFields.every((line) => desktopEntry.includes(line)) ||
      !desktopEntry.some((line) => line.startsWith("Exec=") && line.endsWith("/usr/bin/rosterloom %u"))) {
    throw Error("Wrong installed identity in " + desktop);
  }
  check("etc/apparmor.d/rosterloom", '"/opt/rosterloom/ChatGPT"');
  if (withUpdater) {
    check(desktop, "/usr/bin/rosterloom-update-manager check-now");
    check(service, "Description=Rosterloom Update Manager\n");
    check(service, "ExecStart=/usr/bin/rosterloom-update-manager daemon");
    check(policy, ">/usr/bin/rosterloom-update-manager<");
  } else if (read(desktop).includes("rosterloom-update-manager")) {
    throw Error("Manual-update desktop entry contains updater actions");
  }

  // A default package owns exactly the public files above outside its app
  // directory. Optional features may declare additional system resources.
  function checkDirectory(relative) {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const file = path.join(relative, entry.name);
      if (file === app || file === "DEBIAN") continue;
      if (/^(codex-desktop|codex-update-manager)([.-]|$)/.test(entry.name) ||
          entry.name.startsWith("com.github.ilysenko.codex-desktop-linux.update.") ||
          (!withUpdater && updaterFiles.includes(file))) {
        throw Error("Unexpected installed path: " + file);
      }
      if (entry.isDirectory()) checkDirectory(file);
      else if (!info.linuxFeatures.enabled.length && !expected.has(file)) {
        throw Error("Unexpected file in the default Debian package: " + file);
      }
    }
  }
  checkDirectory("");
}

module.exports = { verifyDebLayout };
if (require.main === module) {
  const [root, variant] = process.argv.slice(2);
  if (!root || !["managed", "manual"].includes(variant)) throw Error("Expected ROOT managed|manual");
  verifyDebLayout(root, variant === "managed");
}
