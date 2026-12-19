import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { createPolicySnapshot, digest, isolatedActivation, loadContract, overlayStatus } from "./host-council-policy.mjs";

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
