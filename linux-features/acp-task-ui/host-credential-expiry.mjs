// Reports only *when* each ACP route's credential expires, so the owner can
// see a deadline in the panel instead of reauthenticating blind. Nothing else
// leaves these files: no token, key, refresh token, account id, or email. A
// missing, oversized, or malformed credential is reported as an unknown
// deadline, never as an error that could hide an admitted route.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const MAX_CREDENTIAL_BYTES = 1024 * 1024;
const OPENCODE_PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// One entry per route that records an expiry, with the exact owner command
// that renews it. A route absent from this table reports no deadline at all
// rather than an invented one.
export const CREDENTIAL_EXPIRY_ROUTES = Object.freeze({
  "claude-code": Object.freeze({ file: ".claude/.credentials.json", source: "claude-oauth",
    reauth: "claude, then /login" }),
  "grok-build": Object.freeze({ file: ".grok/auth.json", source: "json",
    reauth: "grok, then sign in" }),
  mcode: Object.freeze({ file: ".minimax/auth/prod/en/mcode-public/auth-state.json", source: "json",
    reauth: "mcode, then sign in" }),
  pi: Object.freeze({ file: ".pi/agent/auth.json", source: "json-providers",
    reauth: "pi, then the provider login" }),
  opencode: Object.freeze({ file: ".local/share/opencode/opencode.db", source: "opencode-db",
    reauth: "opencode auth login" }),
  "codex-acp": Object.freeze({ file: ".codex/auth.json", source: "json",
    reauth: "codex login" }),
});

function expiryMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Both seconds and milliseconds appear across these harnesses.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value))) {
    return Date.parse(value);
  }
  return null;
}

// Walks a parsed credential object and returns the earliest expiry it finds
// under any key that looks like one. Only timestamps are ever inspected.
export function earliestCredentialExpiry(value) {
  let earliest = null;
  const visit = (node, key) => {
    if (node === null || typeof node !== "object") {
      if (!/expir/i.test(key ?? "")) return;
      const ms = expiryMs(node);
      if (ms !== null && (earliest === null || ms < earliest)) earliest = ms;
      return;
    }
    for (const [childKey, childValue] of Object.entries(node)) visit(childValue, childKey);
  };
  visit(value, null);
  return earliest;
}
// Codex API calls use the access token. The identity token's shorter expiry
// does not end that access; the CLI, not this parser, authenticates the token.
export function nativeTokenCredentialExpiry(value) {
  const deadlines = [earliestCredentialExpiry(value)].filter(Number.isSafeInteger);
  const token = value?.access_token;
  if (typeof token !== 'string' || token.length > 65536) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url'));
    if (!Number.isSafeInteger(payload.exp) || payload.exp <= 0 || !Number.isSafeInteger(payload.exp * 1000)) return null;
    deadlines.push(payload.exp * 1000);
  } catch { return null; }
  return Math.min(...deadlines);
}

async function readBoundedJson(file) {
  const info = await stat(file);
  if (!info.isFile()) throw new Error("not a regular file");
  if (info.size > MAX_CREDENTIAL_BYTES) throw new Error("credential file is too large to inspect");
  return JSON.parse(await readFile(file, "utf8"));
}

function entryFor(label, value) {
  const at = earliestCredentialExpiry(value);
  return at === null ? null : { label, expiresAt: new Date(at).toISOString() };
}

// Claude Code normally replaces its short-lived access token on its next call
// when a refresh token is saved, so only the refresh token's own expiry is a
// login deadline. The access expiry is reported separately: it moving forward
// shows a renewal, but it passing does not mean the login ended. Other blocks in
// this file, such as MCP server sign-ins, say nothing about the Claude login.
function claudeDeadline(parsed) {
  const oauth = parsed?.claudeAiOauth;
  if (oauth === null || typeof oauth !== "object") return { entries: [] };
  const renewable = typeof oauth.refreshToken === "string" && oauth.refreshToken.trim() !== "";
  const entry = entryFor("claude-code", renewable ? { expiresAt: oauth.refreshTokenExpiresAt } : oauth);
  const access = renewable ? expiryMs(oauth.expiresAt) : null;
  return {
    entries: entry === null ? [] : [entry],
    ...(access === null ? {} : { accessExpiresAt: new Date(access).toISOString() }),
    ...(renewable ? { emptyReason: "no login deadline recorded" } : {}),
  };
}

// A provider map: one deadline per provider entry, so the shortest one is
// visible next to the provider that owns it.
function providerEntries(parsed, disabledProviders) {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  return Object.entries(parsed)
    .flatMap(([label, value]) => {
      if (disabledProviders.includes(label)) return [];
      const entry = entryFor(label, value);
      return entry === null ? [] : [entry];
    });
}

async function openCodeEntries(dbPath, { sqlitePath, run, disabledProviders }) {
  const rows = await run(sqlitePath, ["-readonly", "-json", dbPath,
    "select integration_id as provider, active, json_extract(value,'$.expires') as expires " +
    "from credential where active=1 order by integration_id;"]);
  let parsed;
  try { parsed = JSON.parse(rows.trim() === "" ? "[]" : rows); }
  catch { throw new Error("credential table is not readable as JSON"); }
  if (!Array.isArray(parsed) || parsed.length > 64) throw new Error("credential table is not a bounded row set");
  return parsed.flatMap((row) => {
    if (disabledProviders.includes(row?.provider)) return [];
    const label = typeof row?.provider === "string" && OPENCODE_PROVIDER.test(row.provider)
      ? row.provider : null;
    const at = expiryMs(row?.expires);
    return label === null || at === null ? [] : [{ label, expiresAt: new Date(at).toISOString() }];
  });
}

export async function readRouteCredentialExpiry(kind, {
  home = os.homedir(),
  featureDir = null,
  now = Date.now(),
  run = async (command, args) => (await execFileAsync(command, args,
    { timeout: 5_000, maxBuffer: 64 * 1024, env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } })).stdout,
  sqlite = null,
  disabledProviders = [],
} = {}) {
  const route = CREDENTIAL_EXPIRY_ROUTES[kind];
  if (route == null) return null;
  const file = path.join(home, route.file);
  const display = `~/${route.file}`;
  const base = { kind, file: display, reauth: route.reauth, observedAt: new Date(now).toISOString() };
  let entries, accessExpiresAt, emptyReason = "no expiry recorded";
  try {
    if (route.source === "claude-oauth") {
      ({ entries, accessExpiresAt, emptyReason = emptyReason } = claudeDeadline(await readBoundedJson(file)));
    } else if (route.source === "opencode-db") {
      const sqlitePath = sqlite ?? await (async () => {
        const store = await import(pathToFileURL(path.join(featureDir ?? path.dirname(new URL(import.meta.url).pathname),
          "host-opencode-oauth-credential-store.mjs")).href);
        return await store.resolveTrustedOpenCodeSqlite();
      })();
      entries = await openCodeEntries(file, { sqlitePath, run, disabledProviders });
    } else if (route.source === "json-providers") {
      entries = providerEntries(await readBoundedJson(file), disabledProviders);
    } else {
      const single = entryFor(kind, await readBoundedJson(file));
      entries = single === null ? [] : [single];
    }
  } catch (error) {
    return { ...base, expiresAt: null, minutesLeft: null, entries: [],
      reason: error?.code === "ENOENT" ? "no credential file yet" : "expiry unavailable" };
  }
  const withMinutes = entries
    .map((entry) => ({ ...entry, minutesLeft: Math.round((Date.parse(entry.expiresAt) - now) / 60_000) }))
    .sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt));
  const earliest = withMinutes[0] ?? null;
  return { ...base,
    expiresAt: earliest?.expiresAt ?? null,
    minutesLeft: earliest?.minutesLeft ?? null,
    entries: withMinutes,
    ...(accessExpiresAt === undefined ? {} : { accessExpiresAt }),
    reason: earliest === null ? emptyReason : null };
}
