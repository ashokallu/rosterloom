"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { enabledLinuxFeaturesConfig, linuxFeaturesConfigDigest } = require("./linux-features.js");
const { verifyDebLayout } = require("./verify-rosterloom-deb.js");

// Two Chromium Pickles with a small ASAR JSON header and no packed data.
function unpackedAsar(filename) {
  const json = Buffer.from(JSON.stringify({ files: { [filename]: { size: 1, unpacked: true } } }));
  const aligned = Math.ceil(json.length / 4) * 4;
  const archive = Buffer.alloc(16 + aligned);
  archive.writeUInt32LE(4, 0);
  archive.writeUInt32LE(8 + aligned, 4);
  archive.writeUInt32LE(4 + aligned, 8);
  archive.writeUInt32LE(json.length, 12);
  json.copy(archive, 16);
  return archive;
}

test("Debian verification requires both archive digests and generated sidecar parity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-verify-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const generated = path.join(root, "generated");
  const packaged = path.join(root, "payload", "opt", "rosterloom");
  const artifact = path.join(root, "fixture.deb");
  const shim = path.join(root, "dpkg-deb");
  fs.writeFileSync(artifact, "fixture");
  // Exercise the actual verifier without creating an installable package.
  fs.writeFileSync(shim, `#!/bin/bash
set -eu
case "$1:$3" in
  -f:Package) echo "$FIXTURE_PACKAGE" ;;
  -f:Version) echo fixture ;;
  -f:Architecture) echo amd64 ;;
  -x:*) mkdir -p "$3"; cp -a "$FIXTURE_PAYLOAD/." "$3/" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const sha256 = value => createHash("sha256").update(value).digest("hex");
  const mainAsar = unpackedAsar("main.node");
  const rendererAsar = unpackedAsar("renderer.node");
  const main = sha256(mainAsar), renderer = sha256(rendererAsar);
  const resources = path.join(packaged, "resources");
  const sidecars = path.join(resources, "webview.asar.unpacked");
  const mainSidecars = path.join(resources, "app.asar.unpacked");
  const metadata = path.join(packaged, ".codex-linux");
  const report = path.join(metadata, "patch-report.json");
  fs.mkdirSync(sidecars, { recursive: true });
  fs.mkdirSync(mainSidecars);
  fs.mkdirSync(metadata);
  fs.writeFileSync(path.join(resources, "app.asar"), mainAsar);
  fs.writeFileSync(path.join(resources, "webview.asar"), rendererAsar);
  const rendererFile = path.join(sidecars, "renderer.node");
  const mainFile = path.join(mainSidecars, "main.node");
  fs.writeFileSync(rendererFile, "a");
  fs.writeFileSync(mainFile, "b");
  fs.writeFileSync(path.join(metadata, "build-info.json"),
    JSON.stringify({ appIdentity: { id: "rosterloom" }, source: { dirty: false }, linuxFeatures: { enabled: [] } }));
  const mainReport = { patches: [], upstreamAppAsar: { sha256: main }, outputAppAsar: { sha256: main } };
  fs.writeFileSync(report, JSON.stringify({ ...mainReport,
    upstreamWebviewAsar: { sha256: renderer }, outputWebviewAsar: { sha256: renderer },
  }));
  fs.cpSync(packaged, generated, { recursive: true });
  let packageName;
  const verifier = path.resolve(__dirname, "../../.codex/skills/codex-desktop-custom-build/scripts/verify-package.sh");
  const verify = (...args) => spawnSync("bash", [verifier, artifact, ...args], {
    encoding: "utf8", env: { ...process.env, FIXTURE_PACKAGE: packageName, PATH: root + path.delimiter + process.env.PATH,
      FIXTURE_PAYLOAD: path.join(root, "payload"), TMPDIR: root },
  });
  packageName = "unrelated";
  assert.match(verify().stderr, /Not a rosterloom package/);
  packageName = "rosterloom";
  const intact = verify(generated);
  assert.equal(intact.status, 0);
  assert.equal(JSON.parse(intact.stdout).package, "rosterloom");
  assert.equal(JSON.parse(intact.stdout).generated_asar_matches, true);
  assert.equal(verify().status, 0);

  for (const file of [mainFile, rendererFile]) {
    const content = fs.readFileSync(file);
    fs.unlinkSync(file);
    const missing = verify();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Missing or incorrect unpacked ASAR file/);
    fs.writeFileSync(file, content);
  }
  fs.writeFileSync(rendererFile, "c");
  assert.match(verify(generated).stderr, /webview\.asar\.unpacked differs/);
  fs.writeFileSync(path.join(resources, "webview.asar"), "stale");
  assert.match(verify().stderr, /webview\.asar differs from the patch report/);
  fs.unlinkSync(path.join(resources, "webview.asar"));
  assert.match(verify().stderr, /Packaged webview\.asar missing/);
  fs.rmSync(sidecars, { recursive: true });
  fs.writeFileSync(report, JSON.stringify(mainReport));
  assert.match(verify(generated).stderr, /Packaged webview\.asar missing/);
  assert.equal(verify().status, 0);
});

test("Debian layout requires every bundled executable", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "package-layout-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const featuresConfigPath = path.join(root, "features.json");
  fs.writeFileSync(featuresConfigPath, '{"enabled":[]}');
  const options = { featuresConfigPath, strictConfig: true };
  const config = enabledLinuxFeaturesConfig(options);
  const write = (file, text = "") => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, { mode: 0o755 });
  };
  const bundled = ["codex", "codex-code-mode-host", "rg"].map(name => "opt/rosterloom/resources/" + name);
  for (const file of ["usr/bin/rosterloom", "usr/share/applications/rosterloom.desktop",
    "usr/share/icons/hicolor/256x256/apps/rosterloom.png", "etc/apparmor.d/rosterloom",
    "opt/rosterloom/start.sh", "opt/rosterloom/ChatGPT", ...bundled]) write(file);
  write("opt/rosterloom/.codex-linux/build-info.json", JSON.stringify({ appIdentity: { id: "rosterloom" },
    linuxFeatures: { enabled: config.enabled, configSha256: linuxFeaturesConfigDigest(config) } }));
  const layout = () => verifyDebLayout(root, false, options);
  // With every executable present, the next missing input is the patch report.
  assert.throws(layout, /Expected packaged file: .*patch-report\.json/);
  for (const file of bundled) {
    fs.chmodSync(path.join(root, file), 0o644);
    assert.throws(layout, error => error.message === "Expected executable packaged file: " + file);
    fs.unlinkSync(path.join(root, file));
    assert.throws(layout, error => error.message === "Expected packaged file: " + file);
    write(file);
  }
});
