import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGY_CONNECT_OWNER_ACTION, AGY_ROLE_ID, agyBridgeParent, agySessionHomePath, agySessionHomesRoot,
  agyWriteTargetArgs, agyCredentialHome,
  createAgyBridgeRoot, createAgySupervisedConnectSandboxArgs,
  createAgyConnectSandboxArgs, createAgySandboxArgs,
  createAgy111CandidateRuntime, ensureAgyCredentialHome, requireAgyPersonalOAuthMethod,
  validAgyApprovedAuthorities, verifyAgyConnectBridgeRoot,
  verifyAgyCredentialHome, prepareAgySessionHome, prepareAgySessionHomeAt,
  pruneAgyCredentialCopies } from "./host-agy-runtime.mjs";
import { AGY_PERSONAL_OAUTH_AUTHORITIES } from "./host-agy-connect-guard.mjs";
import { describeAgyCandidate, AGY_TESTED_SERVER_VERSION } from "./host-agy-candidate.mjs";

test("AGY sandbox mounts one writable login profile and keeps session files separate", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-mount-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const parent = path.join(root, "bridges");
  await mkdir(home, { mode: 0o700 });
  await mkdir(parent, { mode: 0o700 });
  const trustedHome = await ensureAgyCredentialHome(home);
  const isolatedHome = await ensureAgyCredentialHome(home, "sandbox");
  const profile = path.join(isolatedHome, "gemini", "antigravity-acp");
  await mkdir(profile, { mode: 0o700, recursive: true });
  const token = path.join(profile, "antigravity-oauth-token");
  await writeFile(token, "fixture", { mode: 0o600 });
  const bridge = await createAgyBridgeRoot(parent);
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const options = { cliPath: process.execPath, legacyAvailable: false };
  const prepare = credentialHome => createAgySupervisedConnectSandboxArgs(
    root, "/etc/group", featureDir, credentialHome, bridge, home, parent, options);

  await assert.rejects(prepare(trustedHome), /outside its exact private scope/);
  const args = await prepare(isolatedHome);
  const storageFlag = args.indexOf("AGY_CLI_FORCE_FILE_TOKEN_STORAGE");
  assert.ok(storageFlag > 0);
  assert.deepEqual(args.slice(storageFlag - 1, storageFlag + 2), ["--setenv", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1"]);
  const guestProfile = "/sandbox-home/gemini/antigravity-acp";
  const mountAt = args.indexOf(guestProfile);
  assert.equal(mountAt >= 2, true);
  assert.deepEqual(args.slice(mountAt - 2, mountAt + 1), ["--bind", profile, guestProfile]);
  const childProfile = path.join(bridge, "session-home", "gemini", "antigravity-acp");
  for (const name of ["brain", "conversations", "log"]) {
    const at = args.indexOf(guestProfile + "/" + name);
    assert.deepEqual(args.slice(at - 2, at + 1), ["--bind", path.join(childProfile, name), guestProfile + "/" + name]);
  }
  await assert.rejects(lstat(path.join(childProfile, path.basename(token))), { code: "ENOENT" });
  assert.equal(await pruneAgyCredentialCopies(path.join(bridge, "session-home")), true);
  assert.equal(await readFile(token, "utf8"), "fixture");
  const { spawnSync } = await import("node:child_process");
  const bwrapProbe = spawnSync("bwrap", ["--unshare-user", "--ro-bind", "/", "/", "--", "/bin/true"],
    { stdio: "ignore", timeout: 5000 });
  if (bwrapProbe.status === 0) {
    const run = spawnSync("bwrap", [...args.slice(0, args.indexOf("--") + 1), "/bin/sh", "-ec",
      'test ! -e /home; profile=/sandbox-home/gemini/antigravity-acp; ' +
      'printf refreshed > "$profile/token-new"; mv "$profile/token-new" "$profile/antigravity-oauth-token"; ' +
      'printf private > "$profile/conversations/probe"'], { stdio: "ignore", timeout: 5000 });
    assert.equal(run.status, 0);
    assert.equal(await readFile(token, "utf8"), "refreshed");
    assert.equal(await readFile(path.join(childProfile, "conversations/probe"), "utf8"), "private");
    await assert.rejects(lstat(path.join(profile, "conversations/probe")), { code: "ENOENT" });
  }
  await rm(token);
  await symlink("/etc/passwd", token);
  await assert.rejects(prepare(isolatedHome), /owner-only and private/);
});

const REVISION = "c".repeat(64);

test("AGY credential cleanup preserves sessions and refuses redirected directories", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), payload = path.join(home, 'gemini/antigravity-acp');
  const outside = path.join(root, 'outside');
  await mkdir(payload, { recursive: true }); await mkdir(outside);
  await writeFile(path.join(payload, 'acp_token.json'), 'fixture');
  await writeFile(path.join(payload, 'settings.json'), 'fixture');
  await writeFile(path.join(payload, 'antigravity-oauth-token'), 'fixture');
  await writeFile(path.join(payload, 'transcript'), 'keep');
  assert.equal(await pruneAgyCredentialCopies(home), true);
  await assert.rejects(lstat(path.join(payload, 'acp_token.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(payload, 'antigravity-oauth-token')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(payload, 'transcript'), 'utf8'), 'keep');
  await writeFile(path.join(outside, 'acp_token.json'), 'outside');
  await rm(path.join(home, 'gemini'), { recursive: true });
  await symlink(outside, path.join(home, 'gemini'));
  assert.equal(await pruneAgyCredentialCopies(home), false);
  assert.equal(await readFile(path.join(outside, 'acp_token.json'), 'utf8'), 'outside');
});

test('AGY inventory finds a CLI without executing it', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-global-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, '.local/bin'), { recursive: true });
  const marker = path.join(home, 'unexpected-execution');
  await writeFile(path.join(home, '.local/bin/agy'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const candidate = await describeAgyCandidate({ home, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(candidate.status, 'not-ready');
  assert.equal(candidate.cliPath, path.join(home, '.local/bin/agy'));
  assert.equal(candidate.cliInstalledVersion, null);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
});

test('AGY detects CLI ACP support and signs in the exact CLI profile for each access mode', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-cli-only-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local/bin');
  await mkdir(bin, { recursive: true });
  const cli = path.join(bin, 'agy');
  await writeFile(cli, '#!/bin/sh\nif [ "$1" = acp ]; then printf "Usage: terminal-agy acp [flags]\\n --stdio\\n" >&2; else printf "1.5.8\\n"; fi\n', { mode: 0o755 });
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createAgy111CandidateRuntime({ featureDir,
    coreDir: path.resolve(featureDir, '../../scripts/acp'), home, env: { PATH: '/usr/bin:/bin' } });
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.runtimeIdentityVerified, true, proof.reason);
    assert.equal(proof.confinementVerified, true);
    assert.equal(proof.cliPath, cli);
    assert.equal(proof.legacyAvailable, false);
    assert.equal(proof.eligible, false, 'CLI presence alone does not imply a saved login');
    const credentialDir = path.join(home, '.gemini/antigravity-cli');
    await mkdir(credentialDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(credentialDir, 'antigravity-oauth-token'), 'synthetic', { mode: 0o600 });
    const normalOnly = await runtime.verifyRuntime({ fresh: true });
    assert.equal(normalOnly.eligible, false);
    const sandboxProfile = path.join(await ensureAgyCredentialHome(home, "sandbox"), "gemini", "antigravity-acp");
    await mkdir(sandboxProfile, { mode: 0o700, recursive: true });
    await writeFile(path.join(sandboxProfile, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    const ready = await runtime.verifyRuntime({ fresh: true });
    assert.equal(ready.eligible, true, ready.reason);
    assert.equal(ready.trustedHostReady, false);
    assert.equal(ready.egressVerified, true);
    const unavailable = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.reason, /--terminal-login --trusted-host/);
    const trustedHost = { trustedHost: true };
    const trusted = await runtime.ownerTerminalLoginCommand(AGY_CONNECT_OWNER_ACTION, trustedHost);
    const sandbox = await runtime.ownerTerminalLoginCommand(AGY_CONNECT_OWNER_ACTION);
    assert.equal(trusted.command, cli);
    assert.equal(trusted.env.HOME, agyCredentialHome(home, "trusted-host"));
    assert.equal(sandbox.env.HOME, agyCredentialHome(home, "sandbox"));
    assert.deepEqual(trusted.args.slice(0, 2), ["acp", "--login"]);
    assert.equal(trusted.args.at(-1), path.join(trusted.env.HOME, "gemini"));
    await assert.rejects(runtime.verifyOwnerTerminalLogin(AGY_CONNECT_OWNER_ACTION, trustedHost));
    await writeFile(path.join(trusted.env.GEMINI_HOME, "antigravity-acp", "antigravity-oauth-token"),
      "fixture", { mode: 0o600 });
    await runtime.verifyOwnerTerminalLogin(AGY_CONNECT_OWNER_ACTION, trustedHost);
    await rm(path.join(sandboxProfile, "antigravity-oauth-token"));
    const trustedOnly = await runtime.verifyRuntime({ fresh: true });
    assert.equal(trustedOnly.eligible, true, trustedOnly.reason);
    assert.equal(trustedOnly.trustedHostReady, true);
    assert.equal(trustedOnly.credentialHomeReady, false);
    assert.equal(trustedOnly.egressVerified, false);
    assert.deepEqual(trustedOnly.approvedAuthorities, []);
    const descriptor = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(descriptor.ok, true, descriptor.reason);
    assert.equal(descriptor.descriptor.command, cli);
    assert.equal(descriptor.descriptor.env.HOME, trusted.env.HOME);
    const identity = await runtime.nativeRuntimeIdentity();
    assert.equal(identity.external.cli, cli);
    assert.equal(identity.external.server, undefined);
    assert.equal(identity.runtimeRevision, ready.runtimeRevision);
    await writeFile(cli, '#!/bin/sh\nif [ "$1" = acp ]; then printf "Usage: terminal-agy acp [flags]\\n --stdio\\n" >&2; else printf "1.5.9\\n"; fi\n', { mode: 0o755 });
    const updated = await runtime.nativeRuntimeIdentity();
    assert.notEqual(updated.runtimeRevision, identity.runtimeRevision, 'changing the CLI changes the bound runtime identity');
    const followed = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
    assert.equal(followed.ok, true, followed.reason);
    assert.notEqual(followed.descriptor.runtimeDigest, descriptor.descriptor.runtimeDigest);
    assert.match(followed.descriptor.updateAnchor, /^[a-f0-9]{64}$/);
    assert.equal(followed.descriptor.updateAnchor, descriptor.descriptor.updateAnchor, 'a CLI-only rewrite keeps the update identity');
  } finally { await runtime.shutdown(); }
});

test('AGY host catalog calls only the official models command with the owner profile', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-host-models-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local/bin');
  const profile = path.join(home, '.gemini/antigravity-cli');
  await mkdir(bin, { recursive: true });
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profile, 'antigravity-oauth-token'), 'synthetic fixture', { mode: 0o600 });
  await writeFile(path.join(bin, 'agy'), [
    '#!/bin/sh',
    'case "$1" in',
    '  acp) test "$2" = --help || exit 8; printf "Usage: agy acp [flags]\\n --stdio\\n" ;;',
    '  --version) printf "1.5.8\\n" ;;',
    '  models)',
    '    test "$#" = 1 && test -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" || exit 9',
    '    test -z "$GEMINI_API_KEY" && test "$BROWSER" = /bin/false || exit 10',
    '    if test -e "$HOME/catalog-denied"; then echo "fixture account diagnostic" >&2; exit 1; fi',
    '    printf "gemini-4-argon-high  Gemini 4 Argon (High)\\n" ;;',
    '  *) exit 11 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createAgy111CandidateRuntime({ featureDir,
    coreDir: path.resolve(featureDir, '../../scripts/acp'), home,
    env: { PATH: '/usr/bin:/bin', GEMINI_API_KEY: 'fixture-value' } });
  t.after(() => runtime.shutdown());
  const { stdout, runtimeRevision } = await runtime.listHostModels();
  assert.equal(stdout.trim(), 'gemini-4-argon-high  Gemini 4 Argon (High)');
  assert.match(runtimeRevision, /^[a-f0-9]{64}$/);
  await writeFile(path.join(home, 'catalog-denied'), '');
  await assert.rejects(runtime.listHostModels(), {
    message: "Antigravity host model listing failed. Check the owner's agy sign-in and retry.",
  });
});

test('AGY discovers an installed server and notices a companion upgrade', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-system-server-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  const server = path.join(bin, 'agy_acp_server.par');
  const helper = path.join(bin, 'localharness_external');
  await writeFile(server, '#!/bin/sh\nprintf "Build label: 1.4.5\\n"\n', { mode: 0o755 });
  await writeFile(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const cli = path.join(bin, 'agy'), marker = path.join(home, 'outside-marker');
  await writeFile(cli, `#!/bin/sh\ntouch '${marker}' 2>/dev/null || :\nprintf '1.5.6\\n'\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  const candidate = await describeAgyCandidate({ home, env });
  assert.equal(candidate.status, 'not-ready');
  assert.equal(candidate.serverPath, server);
  assert.equal(candidate.components.server.expectedVersion, AGY_TESTED_SERVER_VERSION);
  assert.equal(candidate.components.cli.installedVersion, null);
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createAgy111CandidateRuntime({ featureDir,
    coreDir: path.resolve(featureDir, '../../scripts/acp'), home, env });
  const before = await runtime.verifyRuntime({ fresh: true });
  assert.equal(before.runtimeIdentityVerified, true, before.reason);
  assert.equal(before.confinementVerified, true, before.reason);
  assert.equal(before.eligible, false, 'an installation alone is not sign-in');
  assert.equal(before.serverVersion, '1.4.5');
  assert.equal(before.cliVersion, '1.5.6');
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await writeFile(cli, '#!/bin/sh\nprintf "1.5.7\\n"\n');
  const upgradedCli = await runtime.verifyRuntime({ fresh: true });
  assert.equal(upgradedCli.cliVersion, '1.5.7');
  assert.equal(upgradedCli.runtimeRevision, before.runtimeRevision, 'terminal CLI is not the ACP server identity');
  await writeFile(helper, '#!/bin/sh\nexit 1\n');
  const after = await runtime.verifyRuntime({ fresh: true });
  assert.equal(after.runtimeIdentityVerified, true, after.reason);
  assert.notEqual(after.runtimeRevision, before.runtimeRevision);
  assert.equal((await runtime.shutdown()).confirmedEmpty, true);
});

test("AGY write target composition binds only the exact active recorded clone", () => {
  assert.deepEqual(agyWriteTargetArgs(), []);
  const target = "/evidence/worktrees/child-1";
  assert.deepEqual(agyWriteTargetArgs({ targetMode: "isolated-worktree", target,
    worktree: { path: target, lifecycleState: "active" } }),
  ["--bind", target, "/workspace", "--ro-bind", target + "/.git", "/workspace/.git"]);
  assert.throws(() => agyWriteTargetArgs({ targetMode: "current-branch", target,
    worktree: { path: target, lifecycleState: "active" } }), /CURRENT_CHECKOUT_TARGET_INVALID/);
  assert.throws(() => agyWriteTargetArgs({ targetMode: "isolated-worktree", target,
    worktree: { path: target, lifecycleState: "invalid" } }), /not active/);
  assert.throws(() => agyWriteTargetArgs({ targetMode: "isolated-worktree", target,
    worktree: { path: "/other", lifecycleState: "active" } }), /does not match/);
});

test('AGY real namespace runs development subprocesses and protects .git, host and system files', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-shell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = path.join(root, 'server'), clone = path.join(root, 'clone');
  await mkdir(server); await mkdir(path.join(clone, '.git'), { recursive: true });
  await writeFile(path.join(server, 'agy_acp_server.par'), 'fixture');
  await writeFile(path.join(server, 'localharness_external'), 'fixture');
  await writeFile(path.join(server, 'unrelated-private-file'), 'must not be mounted');
  await writeFile(path.join(clone, '.git/config'), 'protected\n');
  const source = path.join(root, 'source.txt'), group = path.join(root, 'group');
  await writeFile(source, 'source unchanged\n'); await writeFile(group, 'nobody:x:65534:\n');
  const script = `const fs=require('node:fs'),assert=require('node:assert/strict'),cp=require('node:child_process');
    fs.writeFileSync('/workspace/edited.txt','edited\\n');
    const result=cp.spawnSync('/usr/bin/python3',['-c',"from pathlib import Path; p=Path('/workspace/edited.txt'); assert p.read_text()=='edited\\\\n'; Path('/workspace/validated.txt').write_text(p.read_text())"],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    for(const p of ['/workspace/.git/config','/etc/acp-agy-shell-denied.txt'])assert.throws(()=>fs.writeFileSync(p,'denied'),e=>e.code==='EROFS');
    assert.equal(fs.existsSync(${JSON.stringify(source)}),false);
    assert.equal(fs.existsSync('/home'),false);
    assert.equal(fs.existsSync('/opt/agy/unrelated-private-file'),false);
    assert.match(fs.readFileSync('/proc/self/status','utf8'),/CapEff:\\s+0+\\b/);
    process.stdout.write('AGY_SHELL_CONFINED');`;
  const args = createAgySandboxArgs(server, group, ['/usr/bin/node', '-e', script]);
  args.splice(args.indexOf('--chdir'), 0, ...agyWriteTargetArgs({ targetMode: 'isolated-worktree', target: clone,
    worktree: { path: clone, lifecycleState: 'active' } }));
  const { stdout } = await promisify(execFile)('/usr/bin/bwrap', args,
    { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 8000, maxBuffer: 8192 });
  assert.equal(stdout, 'AGY_SHELL_CONFINED');
  assert.equal(await readFile(path.join(clone, 'validated.txt'), 'utf8'), 'edited\n');
  assert.equal(await readFile(path.join(clone, '.git/config'), 'utf8'), 'protected\n');
  assert.equal(await readFile(source, 'utf8'), 'source unchanged\n');
});

function record(overrides = {}) {
  return {
    schemaVersion: 1, roleId: AGY_ROLE_ID, admitted: true, runtimeRevision: REVISION,
    ownerOAuthCompletedVerified: true, credentialHomePrivateVerified: true,
    defaultModeSelected: true, toolPermissionDenialVerified: true,
    sandboxWorkspaceEmptyVerified: true, providerPromptVerified: true,
    sameSessionFollowUpVerified: true, activeCancellationVerified: true,
    processCleanupVerified: true, networkCleanupVerified: true,
    confinedEgressVerified: true, deniedAuthorityTelemetryVerified: true,
    bridgeBindingVerified: true, connectSniConsistencyVerified: true,
    usageReportingObserved: false, paidPlanSpendAccepted: false,
    approvedAuthorities: ["oauth2.googleapis.com:443", "daily-cloudcode-pa.googleapis.com:443"],
    admittedBy: "repository owner, 2026-09-17", evidence: "live ladder",
    ...overrides,
  };
}

test("AGY owner Connect transport rejects model refresh before runtime or credential access", async () => {
  const runtime = createAgy111CandidateRuntime({ featureDir: "/missing-agy-feature" });
  await assert.rejects(runtime.createOwnerConnectTransport({ ownerAction: "refresh-models",
    approvedAuthorities: ["oauth2.googleapis.com:443"] }), /explicit owner action/);
  await assert.rejects(runtime.ownerTerminalLoginCommand("refresh-models"), /explicit owner action/);
  await assert.rejects(runtime.createLeasedTransport({ observationAuthorities: ["oauth2.googleapis.com:443"] }),
    /only valid for a diagnostic observation run/);
  await assert.rejects(runtime.createLeasedTransport({ diagnosticOnly: true,
    observationAuthorities: ["evil.example:443"] }), /exact source-derived Google API hosts/);
  assert.equal(runtime.prerequisite.roleId, AGY_ROLE_ID);
});

test("AGY sandbox suppresses implicit browser launch while retaining network isolation", () => {
  const args = createAgySandboxArgs("/private/agy", "/private/group", ["/opt/agy/agy_acp_server.par"]);
  assert.ok(args.includes("--unshare-net"));
  const browser = args.indexOf("BROWSER");
  assert.ok(browser > 0);
  assert.deepEqual(args.slice(browser - 1, browser + 2), ["--setenv", "BROWSER", "/bin/true"]);
  assert.deepEqual(args.slice(-2), ["--", "/opt/agy/agy_acp_server.par"]);
  // The provider-free probe never carries a proxy: it has no egress at all.
  assert.equal(args.includes("HTTPS_PROXY"), false);
});

test("AGY Connect launch shape binds only a verified private GEMINI_HOME", async () => {
  const fixtureHome = await mkdtemp(path.join(os.tmpdir(), "agy-private-home-test-"));
  const credentialHome = path.join(fixtureHome, ".local", "share", "codex-desktop",
    "acp-agents", "antigravity-acp", "credentials");
  try {
    await mkdir(credentialHome, { recursive: true, mode: 0o700 });
    await chmod(credentialHome, 0o700);
    assert.equal(await verifyAgyCredentialHome(credentialHome, fixtureHome), credentialHome);
    const args = await createAgyConnectSandboxArgs("/private/agy", "/private/group",
      ["/opt/agy/agy_acp_server.par", "--uid="], credentialHome, fixtureHome);
    assert.ok(args.includes("--unshare-net"));
    assert.deepEqual(args.slice(args.indexOf("--bind"), args.indexOf("--bind") + 3),
      ["--bind", credentialHome, "/sandbox-home"]);
    assert.deepEqual(args.slice(args.indexOf("GEMINI_HOME") - 1, args.indexOf("GEMINI_HOME") + 2),
      ["--setenv", "GEMINI_HOME", "/sandbox-home/gemini"]);
    assert.deepEqual(args.slice(args.indexOf("AGY_ACP_FORCE_FILE_STORAGE") - 1,
      args.indexOf("AGY_ACP_FORCE_FILE_STORAGE") + 2),
    ["--setenv", "AGY_ACP_FORCE_FILE_STORAGE", "1"]);
    assert.deepEqual(args.slice(args.indexOf("BROWSER") - 1, args.indexOf("BROWSER") + 2),
      ["--setenv", "BROWSER", "/bin/true"]);
    assert.equal(args.some((item, index) => item === "--dir" && args[index + 1] === "/sandbox-home"), false);
    await chmod(credentialHome, 0o755);
    await assert.rejects(verifyAgyCredentialHome(credentialHome, fixtureHome), /mode check/);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});

test("AGY Connect rejects a symlinked or out-of-scope credential home", async () => {
  const fixtureHome = await mkdtemp(path.join(os.tmpdir(), "agy-private-home-test-"));
  const credentialHome = path.join(fixtureHome, ".local", "share", "codex-desktop",
    "acp-agents", "antigravity-acp", "credentials");
  try {
    await mkdir(path.dirname(credentialHome), { recursive: true });
    await mkdir(path.join(fixtureHome, "other"), { mode: 0o700 });
    await symlink(path.join(fixtureHome, "other"), credentialHome);
    await assert.rejects(verifyAgyCredentialHome(credentialHome, fixtureHome), /mode check/);
    await assert.rejects(verifyAgyCredentialHome(path.join(fixtureHome, "other"), fixtureHome),
      /outside its exact private scope/);
    await assert.rejects(createAgyConnectSandboxArgs("/private/agy", "/private/group",
      ["/opt/agy/agy_acp_server.par"], "relative", fixtureHome), /absolute private credential home/);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});

test("AGY credential home is created once at mode 0700 and never repaired silently", async () => {
  const fixtureHome = await mkdtemp(path.join(os.tmpdir(), "agy-private-home-test-"));
  try {
    const created = await ensureAgyCredentialHome(fixtureHome);
    assert.equal((await lstat(created)).mode & 0o777, 0o700);
    assert.equal(await ensureAgyCredentialHome(fixtureHome), created);
    await chmod(created, 0o750);
    await assert.rejects(ensureAgyCredentialHome(fixtureHome), /mode check/);
  } finally {
    await rm(fixtureHome, { recursive: true, force: true });
  }
});

test("AGY bridge roots are fresh, private, short enough for a socket, and inside their parent", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "agb-"));
  const bridgeParent = path.join(fixture, "run");
  try {
    const first = await createAgyBridgeRoot(bridgeParent);
    const second = await createAgyBridgeRoot(bridgeParent);
    assert.notEqual(first, second);
    assert.equal((await lstat(bridgeParent)).mode & 0o777, 0o700);
    assert.equal((await lstat(first)).mode & 0o777, 0o700);
    assert.equal(await verifyAgyConnectBridgeRoot(first, bridgeParent), first);
    assert.match(path.basename(first), /^lease-[0-9a-f]{16}$/);
    assert.ok(Buffer.byteLength(path.join(first, "agy-connect.sock")) <= 107);
    // The default parent prefers the per-user runtime directory and falls
    // back to the temporary directory; both stay far below the socket cap.
    assert.equal(agyBridgeParent({ runtimeDir: "/run/user/1000" }), "/run/user/1000/codex-desktop-agy-bridges");
    // `undefined` would fall back to the process environment; an explicit
    // null models an unset XDG_RUNTIME_DIR.
    assert.equal(agyBridgeParent({ runtimeDir: null, tmpDir: "/tmp", uid: 1000 }),
      "/tmp/codex-desktop-agy-bridges-1000");
    assert.equal(agyBridgeParent({ runtimeDir: "relative", tmpDir: "/tmp", uid: 7 }),
      "/tmp/codex-desktop-agy-bridges-7");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("AGY approved authorities are an exact non-empty subset of the source-derived set", () => {
  assert.equal(validAgyApprovedAuthorities([...AGY_PERSONAL_OAUTH_AUTHORITIES]), true);
  assert.equal(validAgyApprovedAuthorities(["oauth2.googleapis.com:443"]), true);
  for (const bad of [[], null, "oauth2.googleapis.com:443", ["accounts.google.com:443"],
    ["*.googleapis.com:443"], ["oauth2.googleapis.com:443", "oauth2.googleapis.com:443"],
    ["other.googleapis.com:443"]]) {
    assert.equal(validAgyApprovedAuthorities(bad), false);
  }
});





test("AGY accepts exactly one agent-managed personal OAuth method", () => {
  const advertised = [
    { id: "other", type: "agent", name: "Other" },
    { id: "oauth-personal", type: "agent", name: "Personal OAuth" },
  ];
  const method = requireAgyPersonalOAuthMethod(advertised);
  assert.deepEqual(method, {
    id: "oauth-personal", type: "agent", name: "Personal OAuth",
  });
  assert.equal(Object.isFrozen(method), true);

  assert.deepEqual(requireAgyPersonalOAuthMethod([
    { id: "oauth-personal", name: "Personal OAuth" },
  ]), method);
});

test("AGY rejects missing or duplicate personal OAuth methods", () => {
  for (const methods of [
    undefined,
    null,
    {},
    [],
    [{ id: "oauth-enterprise", type: "agent", name: "Enterprise OAuth" }],
    [
      { id: "oauth-personal", type: "agent", name: "Personal OAuth" },
      { id: "oauth-personal", type: "agent", name: "Duplicate" },
    ],
  ]) {
    assert.throws(() => requireAgyPersonalOAuthMethod(methods), /AGY ACP did not advertise/);
  }
});

test("AGY failures are never cached but concurrent checks share one verification", async () => {
  const runtime = createAgy111CandidateRuntime({ featureDir: "/missing-agy-feature" });
  const first = await runtime.verifyRuntime();
  assert.equal(first.eligible, false);
  const second = await runtime.verifyRuntime();
  assert.notEqual(first, second, "a failed proof must re-verify, never serve a cached failure");
  const [a, b] = await Promise.all([runtime.verifyRuntime(), runtime.verifyRuntime()]);
  assert.equal(a, b, "concurrent checks must share one in-flight verification");
});

test("AGY rejects malformed or client-managed personal OAuth methods", () => {
  for (const malformed of [
    null,
    "oauth-personal",
    { id: "oauth-personal" },
    { id: "oauth-personal", type: "client", name: "Personal OAuth" },
    { id: "oauth-personal", type: null, name: "Personal OAuth" },
    { id: "oauth-personal", type: "agent", name: "" },
    { id: "oauth-personal", type: "agent", name: "   " },
    { id: "oauth-personal", type: "agent", name: 42 },
  ]) {
    assert.throws(() => requireAgyPersonalOAuthMethod([malformed]),
      /AGY ACP did not advertise exactly one agent-managed personal OAuth method/);
  }
});
test("AGY durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(agySessionHomesRoot(home, { XDG_STATE_HOME: '/private-state' }),
    '/private-state/codex-desktop/acp-child-tasks/session-homes');
  assert.equal(agySessionHomesRoot(home, { CODEX_LINUX_ACP_CHILD_TASK_ROOT: '/private-root', XDG_STATE_HOME: '/ignored' }),
    '/private-root/session-homes');
  assert.equal(
    agySessionHomesRoot(home, {}),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    agySessionHomePath(home, "ct_abc123", {}),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  assert.equal(
    agySessionHomePath(home, "resume-source", {}),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/resume-source"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => agySessionHomePath(home, bad, {}), /AGY_SESSION_HOME_INVALID/);
  }
});
