import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGlobalCouncilPolicy, createPolicySnapshot, digest, isolatedActivation, loadContract, loadProductionActivation,
  mergePolicySnapshotIntoBase, overlayStatus } from "./host-council-policy.mjs";

const clean = { ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } };

test("rules stay off without an activation made in this process", () => {
  for (const activation of [undefined, null, "enforce", { mode: "enforce", boundaries: ["B02"] }, isolatedActivation({ mode: "on" })]) {
    const policy = createPolicySnapshot({ lookup: clean, activation });
    assert.deepEqual([policy.mode, policy.modeAt("B02"), policy.modes.length, policy.capability.active], ["off", "off", 0, false]);
  }
  const partial = createPolicySnapshot({ lookup: clean, activation: isolatedActivation({ mode: "enforce", boundaries: ["B02"] }) });
  assert.deepEqual([partial.modeAt("B02"), partial.modeAt("B04")], ["enforce", "off"]);
  assert.equal(partial.modes.length, loadContract().subObligations.length);
});

test("no production module can activate a rule", () => {
  const folder = new URL("./", import.meta.url);
  const production = readdirSync(folder).filter(name => /\.(?:mjs|js|cjs)$/u.test(name) && !/(?:^|\.)test\./u.test(name) && name !== "host-council-policy.mjs");
  assert.ok(production.length > 0);
  assert.deepEqual(production.filter(name => readFileSync(new URL(name, folder), "utf8").includes("isolatedActivation")), []);
});

test("an unreadable or unsupported overlay never becomes baseline", () => {
  const overlay = { scope: ["src"] };
  for (const [lookup, targets, status, qualified] of [
    [clean, undefined, "none", true],
    [{ ...clean, acceptance: undefined }, undefined, "none", false],
    [{ ...clean, acceptance: { known: true, accepted: true } }, undefined, "unavailable", true],
    [undefined, undefined, "unavailable", true],
    [{ ok: false }, undefined, "unavailable", true],
    [{ ...clean, overlay: undefined }, undefined, "unavailable", true],
    [{ ...clean, trusted: undefined }, undefined, "unavailable", true],
    [{ ok: true, projectless: true }, undefined, "not_applicable", true],
    [{ ...clean, trusted: false, overlay }, undefined, "not_applicable", true],
    [{ ...clean, overlay }, ["src/a"], "unsupported", true],
    [{ ...clean, overlay }, undefined, "unsupported", true],
    [{ ...clean, overlay: {} }, ["docs"], "unsupported", true],
    [{ ...clean, overlay }, ["docs"], "none", true],
  ]) assert.deepEqual(overlayStatus({ lookup, targets }), { status, qualified });
  const held = createPolicySnapshot({ lookup: { ...clean, overlay } });
  assert.deepEqual([held.overlays.state, held.unsupported], ["unreadable", ["P06.a"]]);
  assert.equal(createPolicySnapshot({ lookup: { ...clean, trusted: false } }).overlays.state, "untrusted");
});

test("a target is outside an overlay only when every path can be compared and is apart", () => {
  const status = (scope, targets) => overlayStatus({ lookup: { ...clean, overlay: { scope } }, targets }).status;
  for (const [scope, target] of [
    ["/repo/sub/", "/repo/sub/file.js"], ["/repo/sub", "/repo/sub/"], ["/repo//sub", "/repo/sub/file.js"], ["/repo/./sub", "/repo/sub/file.js"],
    ["/repo/sub/file.js", "/repo/sub/"], ["./src/", "src/a"], ["/", "/repo/file.js"], [".", "src/a"],
    // These cannot be compared, so they hold.
    ["/repo/other/../sub", "/repo/sub/file.js"], ["/repo/sub", "/repo/other/../sub/file.js"], ["../src", "docs"], ["/repo/src", "docs"],
    ["src/**", "src/a"], ["", "docs"], [" ", "docs"], ["src", ""], [null, "docs"], ["src", null],
  ]) assert.equal(status([scope], [target]), "unsupported", `${scope} and ${target}`);
  assert.equal(status(["docs", "/repo/sub/"], ["docs-old/a"]), "unsupported", "one unclear entry is enough");
  assert.equal(status(["src/"], ["docs", "src/a"]), "unsupported", "one covered target is enough");
  for (const [scope, target] of [["/repo/sub/", "/repo/subway/file.js"], ["/repo/sub/", "/repo/other/"], ["./src/", "docs//a"], ["src", "pages/[id].js"]])
    assert.equal(status([scope], [target]), "none", `${scope} and ${target}`);
});

test("the digest ignores key order and changes with policy", () => {
  assert.equal(digest({ a: 1, b: { c: 2, d: 3 } }), digest({ b: { d: 3, c: 2 }, a: 1 }));
  const before = createPolicySnapshot({ lookup: clean }).digest;
  assert.equal(createPolicySnapshot({ lookup: clean }).digest, before);
  assert.notEqual(createPolicySnapshot({ lookup: { ok: false } }).digest, before);
  assert.notEqual(createPolicySnapshot({ lookup: clean, activation: isolatedActivation({ mode: "observe" }) }).digest, before);
});

async function productionRoot(t, config) {
  const rootDir = mkdtempSync(join(tmpdir(), "council-policy-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  mkdirSync(join(rootDir, "council-production"), { mode: 0o700 });
  if (config !== null) writeFileSync(join(rootDir, "council-production", "config.json"), config, { mode: 0o600 });
  return rootDir;
}

test("the production config asks for one application-wide mode", async t => {
  for (const [config, status] of [[null, "off"], ['{"version":1,"mode":"off"}', "off"], ['{"version":1,"mode":"observe"}', "observe"],
    ['{"version":1,"mode":"enforce"}', "enforce"], ['{"version":1,"mode":"observe","boundaries":["B02"]}', "invalid"]]) {
    const loaded = loadProductionActivation({ rootDir: await productionRoot(t, config) });
    assert.equal(loaded.status, status, `config ${config}`);
    assert.equal(createPolicySnapshot({ lookup: clean, activation: loaded.activation }).mode,
      ["observe", "enforce"].includes(status) ? status : "off");
  }
  const rootDir = await productionRoot(t, null);
  writeFileSync(join(rootDir, "target.json"), '{"version":1,"mode":"observe"}', { mode: 0o600 });
  symlinkSync(join(rootDir, "target.json"), join(rootDir, "council-production", "config.json"));
  assert.equal(loadProductionActivation({ rootDir }).status, "invalid");
});

test("the global policy applies to every request and trusts no project", () => {
  const global = createGlobalCouncilPolicy();
  const claims = { trusted: true, trustState: "trusted", overlay: {}, workingTreeOverlayText: "{}", activation: { mode: "enforce" } };
  for (const [request, overlay] of [
    [{ projectRoot: null }, "baseline_only"],
    [{ projectRoot: "/synthetic/project" }, "untrusted"],
    [{ projectRoot: "/synthetic/project", ...claims }, "untrusted"],
    [{}, "untrusted"],
  ]) {
    const merged = mergePolicySnapshotIntoBase(createPolicySnapshot({ lookup: global.lookup(request) }), global.policyProvider(request));
    assert.deepEqual([merged.mode, merged.overlay.status, merged.overlay.qualified, merged.overlays.state, merged.unsupported],
      ["off", "not_applicable", true, overlay, []]);
    assert.ok(merged.effectivePolicy.projectPolicies.every(policy => policy.overlayStatus === "not_applicable"));
  }
  assert.deepEqual([global.lookup(null), global.policyProvider(null)], [{ ok: false }, null]);
});

test("a version 2 request pins one protocol and leaves version 1 as it was", async t => {
  const protocolDigest = "a".repeat(64);
  const load = async config => loadProductionActivation({ rootDir: await productionRoot(t, JSON.stringify(config)) });
  const pinned = await load({ version: 2, mode: "observe", protocolDigest });
  assert.equal(pinned.status, "observe");
  assert.equal(pinned.version, 2);
  assert.equal(pinned.protocolDigest, protocolDigest);
  assert.equal((await load({ version: 1, mode: "observe" })).protocolDigest, undefined);
  assert.equal((await load({ version: 2, mode: "off" })).status, "off");
  for (const config of [{ version: 2, mode: "observe" }, { version: 2, mode: "observe", protocolDigest: "short" },
    { version: 1, mode: "observe", protocolDigest },
    { version: 3, mode: "observe", protocolDigest }, { version: 2, mode: "observe", protocolDigest, extra: true }])
    assert.equal((await load(config)).status, "invalid");
  const enforced = await load({ version: 2, mode: "enforce", protocolDigest });
  assert.equal(enforced.status, "enforce");
  assert.equal(enforced.version, 2);
  assert.equal(enforced.protocolDigest, protocolDigest);
});
