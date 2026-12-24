import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { describeClaudeCandidate } from "./host-claude-candidate.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { CLI_VERSION } from "./host-grok-runtime.mjs";
import { describeGrokCandidate } from "./host-grok-candidate.mjs";
import { describePiCandidate } from "./host-pi-candidate.mjs";
import { inspectSystemPi } from "./host-pi-system.mjs";

async function fixture(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "acp-cli-version-policy-"));
  try { await fn(home); }
  finally { await rm(home, { recursive: true }); }
}

test("Claude candidate follows the system adapter and CLI upgrades without a private runtime", async () => {
  const tested = TESTED_ACP_VERSIONS['claude-code'];
  const updatedAdapter = tested.adapter + '-updated';
  await fixture(async (home) => {
    const binDir = path.join(home, 'bin');
    const adapterDir = path.join(home, 'lib/node_modules/@agentclientprotocol/claude-agent-acp');
    await Promise.all([mkdir(binDir, { recursive: true }), mkdir(path.join(adapterDir, 'dist'), { recursive: true })]);
    const adapter = path.join(adapterDir, 'dist/index.js');
    const nativeDir = path.join(home, '.local/share/claude/versions');
    await mkdir(nativeDir, { recursive: true });
    const nativeCli = path.join(nativeDir, tested.cli);
    await Promise.all([
      writeFile(adapter, '#!/bin/sh\nexit 0\n', { mode: 0o755 }),
      writeFile(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/claude-agent-acp', version: tested.adapter })),
      writeFile(nativeCli, '#!/bin/sh\nexit 42\n', { mode: 0o755 }),
      ...['node', 'bwrap', 'socat'].map(name => writeFile(path.join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 })),
    ]);
    await symlink(adapter, path.join(binDir, 'claude-agent-acp'));
    await symlink(nativeCli, path.join(binDir, 'claude'));
    const candidate = await describeClaudeCandidate({ home, env: { PATH: binDir } });
    assert.equal(candidate.status, "not-ready");
    assert.equal(candidate.installedVersion, tested.adapter);
    assert.equal(candidate.cliInstalledVersion, tested.cli);
    assert.equal(candidate.components.cli.expectedVersion, tested.cli);
    assert.doesNotMatch(candidate.reason, /differs from the tested version/);
    assert.equal(candidate.eligible, false);
    await writeFile(path.join(adapterDir, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/claude-agent-acp', version: updatedAdapter }));
    const updatedCli = path.join(nativeDir, tested.cli);
    await writeFile(updatedCli, '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    await rm(path.join(binDir, 'claude')); await symlink(updatedCli, path.join(binDir, 'claude'));
    const updated = await describeClaudeCandidate({ home, env: { PATH: binDir } });
    assert.equal(updated.installedVersion, updatedAdapter);
    assert.equal(updated.cliInstalledVersion, tested.cli);
    assert.match(updated.reason, /differs from the tested version/);
  });
});

test("Grok candidate finds the system launcher without a private runtime", async () => {
  await fixture(async (home) => {
    const downloadDir = path.join(home, ".grok/downloads");
    const binDir = path.join(home, ".grok/bin");
    await Promise.all([mkdir(downloadDir, { recursive: true }), mkdir(binDir, { recursive: true })]);
    const cli = path.join(downloadDir, "grok-1.0.99-linux-x86_64");
    await writeFile(cli, "fixture", { mode: 0o700 });
    await symlink(cli, path.join(binDir, "grok"));
    const candidate = await describeGrokCandidate({ home, env: { PATH: binDir } });
    assert.equal(candidate.status, "not-ready");
    assert.equal(candidate.cliInstalledVersion, "1.0.99");
    assert.equal(candidate.components.cli.expectedVersion, CLI_VERSION);
    assert.equal(candidate.eligible, false);
  });
});

test("Grok candidate observes system launcher updates", async () => {
  await fixture(async (home) => {
    const downloadDir = path.join(home, ".grok/downloads");
    const binDir = path.join(home, ".grok/bin");
    await Promise.all([mkdir(downloadDir, { recursive: true }), mkdir(binDir, { recursive: true })]);
    const current = path.join(downloadDir, "grok-1.0.46-linux-x86_64");
    const next = path.join(downloadDir, "grok-1.0.99-linux-x86_64");
    await Promise.all([writeFile(current, "current fixture", { mode: 0o700 }),
      writeFile(next, "updated fixture", { mode: 0o700 })]);
    const link = path.join(binDir, "grok");
    await symlink(current, link);
    const candidate = await describeGrokCandidate({ home, env: { PATH: binDir } });
    assert.equal(candidate.status, "not-ready");
    assert.equal(candidate.cliInstalledVersion, "1.0.46");
    assert.equal(candidate.components.cli.expectedVersion, CLI_VERSION);
    await rm(link); await symlink(next, link);
    const updated = await describeGrokCandidate({ home, env: { PATH: binDir } });
    assert.equal(updated.status, "not-ready");
    assert.equal(updated.cliInstalledVersion, "1.0.99");
  });
});

// Synthetic system packages exercise discovery without private Desktop trees.
async function piSystemFixture(home, cliVersion, adapterVersion) {
  const bin = path.join(home, 'bin');
  const cliRoot = path.join(home, 'lib/node_modules/@earendil-works/pi-coding-agent');
  const adapterRoot = path.join(home, 'lib/node_modules/pi-acp');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(path.join(cliRoot, 'dist/bundle'), { recursive: true }),
    mkdir(path.join(adapterRoot, 'dist'), { recursive: true })]);
  const cli = path.join(cliRoot, 'dist/bundle/cli.js');
  const adapter = path.join(adapterRoot, 'dist/index.js');
  await Promise.all([
    writeFile(path.join(cliRoot, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: cliVersion })),
    writeFile(path.join(adapterRoot, 'package.json'), JSON.stringify({ name: 'pi-acp', version: adapterVersion })),
    writeFile(cli, '#!/usr/bin/env node\n', { mode: 0o755 }),
    writeFile(adapter, '#!/usr/bin/env node\n', { mode: 0o755 }),
    writeFile(path.join(bin, 'bwrap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }),
    writeFile(path.join(bin, 'socat'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }),
  ]);
  await Promise.all([symlink(cli, path.join(bin, 'pi')), symlink(adapter, path.join(bin, 'pi-acp')),
    symlink(process.execPath, path.join(bin, 'node'))]);
  return { bin, adapterRoot };
}

import { PI_TESTED_CLI_VERSION, PI_TESTED_ADAPTER_VERSION } from './host-pi-system.mjs';
for (const [cliVersion, adapterVersion] of [[PI_TESTED_CLI_VERSION, PI_TESTED_ADAPTER_VERSION], ['1.5.1', '0.0.34'], ['9.4.0', '0.0.40']]) {
  test(`Pi candidate observes system versions ${cliVersion} and ${adapterVersion} without blocking drift`, async () => {
    await fixture(async home => {
      const { bin } = await piSystemFixture(home, cliVersion, adapterVersion);
      const candidate = await describePiCandidate({ home, env: { PATH: bin } });
      assert.equal(candidate.status, 'not-ready', candidate.reason);
      assert.equal(candidate.cliInstalledVersion, cliVersion);
      assert.equal(candidate.installedVersion, adapterVersion);
      assert.equal(candidate.eligible, false);
    if (cliVersion !== PI_TESTED_CLI_VERSION || adapterVersion !== PI_TESTED_ADAPTER_VERSION) assert.match(candidate.reason, /differs from the tested version/);
      else assert.doesNotMatch(candidate.reason, /differs from the tested version/);
    });
  });
}

test('Pi candidate reports a broken system adapter layout instead of consulting a private tree', async () => {
  await fixture(async home => {
    const { bin, adapterRoot } = await piSystemFixture(home, '1.5.0', '0.0.34');
    await rm(path.join(adapterRoot, 'package.json'));
    const candidate = await describePiCandidate({ home, env: { PATH: bin } });
    assert.equal(candidate.status, 'adapter-missing');
    assert.match(candidate.reason, /system adapter layout is unsupported/);
    assert.equal(candidate.cliInstalledVersion, null);
  });
});

test('Pi resolves an explicit mise wrapper to its selected system Node and CLI', async () => {
  await fixture(async home => {
    const { bin } = await piSystemFixture(home, '1.5.0', '0.0.34');
    const miseBin = path.join(home, '.local/bin');
    const selectedBin = path.join(home, '.local/share/mise/installs/node/99.1.0/bin');
    await Promise.all([mkdir(miseBin, { recursive: true }), mkdir(selectedBin, { recursive: true })]);
    const selectedNode = path.join(selectedBin, 'node');
    await writeFile(selectedNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(path.join(miseBin, 'mise'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await symlink(path.join(home, 'lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'),
      path.join(selectedBin, 'pi'));
    await rm(path.join(bin, 'pi'));
    const wrapper = path.join(bin, 'pi');
    const wrapperText = version => `#!/bin/sh\nexec "$HOME/.local/bin/mise" exec node@${version} -- "$HOME/.local/share/mise/installs/node/99.1.0/bin/pi" "$@"\n`;
    await writeFile(wrapper, wrapperText('99.1.0'), { mode: 0o755 });
    const selected = await inspectSystemPi({ home, env: { PATH: bin } });
    assert.equal(selected.node, selectedNode);
    assert.equal(selected.cliVersion, '1.5.0');
    await writeFile(wrapper, wrapperText('98.0.0'));
    await assert.rejects(inspectSystemPi({ home, env: { PATH: bin } }), /wrapper layout is unsupported/);
  });
});
