import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CREDENTIAL_EXPIRY_ROUTES, earliestCredentialExpiry, nativeTokenCredentialExpiry, readRouteCredentialExpiry }
  from "./host-credential-expiry.mjs";

const NOW = Date.parse("2026-09-18T06:00:00.000Z");
test('native token deadline reads bounded JWT expiry without claiming token authentication', () => {
  const token = payload => 'e30.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.c2ln';
  assert.equal(nativeTokenCredentialExpiry({ access_token: token({ exp: NOW / 1000 + 600 }),
    id_token: token({ exp: NOW / 1000 + 300 }) }), NOW + 600000);
  assert.equal(nativeTokenCredentialExpiry({ expires_at: NOW + 1000, access_token: token({ exp: NOW / 1000 + 600 }) }), NOW + 1000);
  for (const value of [{}, { access_token: 'not a jwt' }, { id_token: token({ exp: NOW / 1000 + 600 }) },
    { expires_at: NOW + 1000 }, { access_token: token({ exp: '1' }) },
    { access_token: token({ exp: 0 }) }, { access_token: 'x'.repeat(65537) }])
    assert.equal(nativeTokenCredentialExpiry(value), null);
});
test('expired or malformed identity tokens do not shorten valid API access', () => {
  const token = exp => 'e30.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.c2ln';
  for (const id_token of [token(NOW / 1000 - 3600), 'not a jwt', null])
    assert.equal(nativeTokenCredentialExpiry({ access_token: token(NOW / 1000 + 600), id_token }), NOW + 600000);
  assert.equal(nativeTokenCredentialExpiry({ access_token: token(NOW / 1000 - 60),
    id_token: token(NOW / 1000 + 600) }), NOW - 60000);
  assert.equal(nativeTokenCredentialExpiry({ access_token: 'not a jwt',
    id_token: token(NOW / 1000 + 600) }), null);
});

async function credentialHome(t, files) {
  const home = await mkdtemp(path.join(tmpdir(), "acp-expiry-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(home, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return home;
}

test("a route with no expiry to report has no deadline row at all", async () => {
  assert.equal(await readRouteCredentialExpiry("agy", { home: "/nonexistent", now: NOW }), null);
  assert.equal(await readRouteCredentialExpiry("not-a-route", { home: "/nonexistent", now: NOW }), null);
  assert.deepEqual(Object.keys(CREDENTIAL_EXPIRY_ROUTES).sort(),
    ["claude-code", "codex-acp", "grok-build", "mcode", "opencode", "pi"]);
});

test("a retired route reports no deadline while its old credential file remains", async (t) => {
  // The Cursor adapter was retired with its route table entry. A leftover
  // credential file must not resurrect a deadline row or its token.
  const home = await credentialHome(t, { ".config/cursor/auth.json": { accessToken: "must-not-be-read",
    expiresAt: NOW + 30 * 60_000 } });
  assert.equal(await readRouteCredentialExpiry("cursor", { home, now: NOW }), null);
  assert.equal("cursor" in CREDENTIAL_EXPIRY_ROUTES, false);
  assert.equal(Object.values(CREDENTIAL_EXPIRY_ROUTES).some((route) => route.file.includes("cursor")), false);
});

test('MiniMax deadline comes from auth-state metadata without loading credential secrets', async (t) => {
  const home = await credentialHome(t, { '.minimax/auth/prod/en/mcode-public/auth-state.json': {
    schemaVersion: 2, status: 'authenticated', expiresAtMs: NOW + 45 * 60_000,
  } });
  const row = await readRouteCredentialExpiry('mcode', { home, now: NOW });
  assert.equal(row.minutesLeft, 45); assert.equal(row.reauth, 'mcode, then sign in');
  assert.equal(row.expiresAt, new Date(NOW + 45 * 60_000).toISOString());
});

test("Claude's deadline is read from its OAuth scope in milliseconds", async (t) => {
  const home = await credentialHome(t, {
    ".claude/.credentials.json": { claudeAiOauth: { accessToken: "must-not-be-read",
      expiresAt: NOW + 90 * 60_000 }, other: { expiresAt: NOW + 60_000 } },
  });
  const row = await readRouteCredentialExpiry("claude-code", { home, now: NOW });
  assert.equal(row.expiresAt, new Date(NOW + 90 * 60_000).toISOString());
  assert.equal(row.minutesLeft, 90);
  assert.equal(row.reauth, "claude, then /login");
  assert.equal(row.file, "~/.claude/.credentials.json");
  assert.deepEqual(row.entries.map((entry) => entry.label), ["claude-code"]);
  assert.equal(JSON.stringify(row).includes("must-not-be-read"), false);
});

test("Grok's deadline is read from an ISO string and seconds are normalized", async (t) => {
  const home = await credentialHome(t, {
    ".grok/auth.json": { "https://auth.x.ai::fixture": { auth_mode: "oidc",
      refresh_token: "must-not-be-read", expires_at: new Date(NOW + 5 * 60_000).toISOString() } },
  });
  const iso = await readRouteCredentialExpiry("grok-build", { home, now: NOW });
  assert.equal(iso.minutesLeft, 5);
  assert.equal(JSON.stringify(iso).includes("must-not-be-read"), false);

  const seconds = await credentialHome(t, {
    ".grok/auth.json": { entry: { expires: Math.floor((NOW + 120 * 60_000) / 1000) } },
  });
  assert.equal((await readRouteCredentialExpiry("grok-build", { home: seconds, now: NOW })).minutesLeft, 120);
});

test("a renewable Claude access token is not reported as a login deadline", async (t) => {
  const past = NOW - 60 * 60_000, future = NOW + 24 * 60 * 60_000, iso = (at) => new Date(at).toISOString();
  const refreshToken = "must-not-be-read";
  for (const [name, oauth, expiresAt, accessExpiresAt, reason] of [
    ["login deadline ahead", { refreshToken, expiresAt: past, refreshTokenExpiresAt: future }, iso(future), iso(past), null],
    ["login deadline passed", { refreshToken, expiresAt: past, refreshTokenExpiresAt: past }, iso(past), iso(past), null],
    ["no login deadline", { refreshToken, expiresAt: past }, null, iso(past), "no login deadline recorded"],
    ["unusable login deadline", { refreshToken, expiresAt: past, refreshTokenExpiresAt: null },
      null, iso(past), "no login deadline recorded"],
    ["no refresh token", { expiresAt: past }, iso(past), undefined, null],
    ["blank refresh token", { refreshToken: " ", expiresAt: past }, iso(past), undefined, null],
  ]) {
    const home = await credentialHome(t, { ".claude/.credentials.json": {
      claudeAiOauth: { accessToken: "must-not-be-read", ...oauth } } });
    const row = await readRouteCredentialExpiry("claude-code", { home, now: NOW });
    assert.equal(row.expiresAt, expiresAt, name);
    assert.equal(row.accessExpiresAt, accessExpiresAt, name);
    assert.equal(row.reason, reason, name);
    assert.equal(row.entries.length, expiresAt === null ? 0 : 1, name);
    assert.equal(JSON.stringify(row).includes("must-not-be-read"), false, name);
  }
});

test("another sign-in in Claude's credential file is not the Claude login deadline", async (t) => {
  const home = await credentialHome(t, { ".claude/.credentials.json": { mcpOAuth: { server: { expiresAt: NOW - 1000 } } } });
  const row = await readRouteCredentialExpiry("claude-code", { home, now: NOW });
  assert.equal(row.expiresAt, null);
  assert.equal(row.reason, "no expiry recorded");
});

test("Pi reports one deadline per provider, soonest first", async (t) => {
  const home = await credentialHome(t, {
    ".pi/agent/auth.json": {
      xai: { type: "oauth", access_token: "must-not-be-read", expires_at: NOW + 30 * 60_000 },
      "openai-codex": { type: "oauth", expires_at: NOW + 3 * 24 * 60 * 60_000 },
      deepseek: { type: "api_key", key: "must-not-be-read" },
    },
  });
  const row = await readRouteCredentialExpiry("pi", { home, now: NOW });
  assert.deepEqual(row.entries.map((entry) => entry.label), ["xai", "openai-codex"]);
  assert.equal(row.minutesLeft, 30);
  assert.equal(JSON.stringify(row).includes("must-not-be-read"), false);
});

test("OpenCode reads only active provider rows and their expiry", async (t) => {
  const home = await credentialHome(t, { ".local/share/opencode/opencode.db": "fixture" });
  const queries = [];
  const row = await readRouteCredentialExpiry("opencode", { home, now: NOW,
    sqlite: "/usr/bin/sqlite3",
    run: async (command, args) => {
      queries.push({ command, args });
      return JSON.stringify([
        { provider: "xai", active: 1, expires: NOW + 45 * 60_000 },
        { provider: "openai", active: 1, expires: NOW + 9 * 24 * 60 * 60_000 },
        { provider: "meta", active: 1, expires: null },
        { provider: "../escape", active: 1, expires: NOW + 60_000 },
      ]);
    } });
  assert.deepEqual(row.entries.map((entry) => entry.label), ["xai", "openai"]);
  assert.equal(row.minutesLeft, 45);
  assert.equal(row.reauth, "opencode auth login");
  // Only provider, active flag and expiry may leave the database.
  assert.match(queries[0].args.at(-1), /^select integration_id as provider, active, json_extract\(value,'\$\.expires'\) as expires from credential where active=1 order by integration_id;$/);
  assert.equal(queries[0].args.includes("-readonly"), true);
});

test("an absent, unreadable or expiry-free credential reports a reason, never a failure", async (t) => {
  const empty = await credentialHome(t, {});
  const missing = await readRouteCredentialExpiry("grok-build", { home: empty, now: NOW });
  assert.equal(missing.expiresAt, null);
  assert.equal(missing.reason, "no credential file yet");

  const malformed = await credentialHome(t, { ".codex/auth.json": "{ not json" });
  assert.equal((await readRouteCredentialExpiry("codex-acp", { home: malformed, now: NOW })).reason,
    "expiry unavailable");

  const silent = await credentialHome(t, { ".codex/auth.json": { accessToken: "must-not-be-read" } });
  const quiet = await readRouteCredentialExpiry("codex-acp", { home: silent, now: NOW });
  assert.equal(quiet.expiresAt, null);
  assert.equal(quiet.entries.length, 0);
  assert.equal(quiet.reason, "no expiry recorded");
  assert.equal(JSON.stringify(quiet).includes("must-not-be-read"), false);

  const directory = await credentialHome(t, { ".grok/auth.json/inner": "not a file" });
  assert.equal((await readRouteCredentialExpiry("grok-build", { home: directory, now: NOW })).reason,
    "expiry unavailable");
});

test("only timestamp-shaped values under expiry keys are considered", () => {
  assert.equal(earliestCredentialExpiry({ expires_at: 0 }), null);
  assert.equal(earliestCredentialExpiry({ expires_at: "" }), null);
  assert.equal(earliestCredentialExpiry({ expires_at: "soon" }), null);
  assert.equal(earliestCredentialExpiry({ token: NOW + 1000 }), null);
  assert.equal(earliestCredentialExpiry({ nested: { deep: { expiresAt: NOW } } }), NOW);
});
