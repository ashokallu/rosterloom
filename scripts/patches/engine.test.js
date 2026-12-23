"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("main-process chunks reject ambiguous active patch order", () => {
  const descriptors = [
    { id: "first", phase: "main-bundle", order: 1 },
    { id: "second", phase: "main-bundle", order: 1 },
  ];
  assert.throws(() => applyMainProcessChunkPatchDescriptors([], descriptors, {}, {}),
    /Patch descriptors share an order/);
});
const { applyMainBundlePatchDescriptors, applyMainProcessChunkPatchDescriptors, applyWebviewAssetPatchDescriptors,
  applyExtractedAppPatchDescriptors, normalizePatchDescriptors, descriptorEnabled, patchOrderCollisions,
  discoverCorePatchDescriptors, webviewOverlapsFor } = require("./engine.js");
const { recordStrategy } = require("./strategy-telemetry.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../lib/patch-report.js");
const { enabledLinuxFeatureIds, loadLinuxFeaturePatchDescriptors } = require("../lib/linux-features.js");

// The committed example configuration, so these invariants do not depend on
// the maintainer's ignored local feature configuration.
const COMMITTED_FEATURES_CONFIG = path.resolve(__dirname, "..", "..", "linux-features", "features.example.json");

for (const phase of ["main-bundle", "webview-asset", "extracted-app:pre-webview"]) {
  test(`${phase}: unchanged enabled patches require explicit match proof`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-proof-"));
    try {
      const assets = path.join(root, "webview/assets"), file = path.join(assets, "app-current.js");
      fs.mkdirSync(assets, { recursive: true });
      const run = ({ strategies = [], changed = false, enforceWhenEnabled = true, sourceKind = "feature",
        ciPolicy = "optional", explicitStatus = false } = {}) => {
        fs.writeFileSync(file, "/* marker alone is not proof */");
        const selected = normalizePatchDescriptors([{
          id: "proof", phase, sourceKind, featureId: "fixture", ciPolicy, enforceWhenEnabled,
          pattern: /^app-current\.js$/,
          apply: input => {
            for (const strategy of strategies) recordStrategy("proof", strategy);
            return phase.startsWith("extracted-app:") ? { changed } : changed ? input + ";" : input;
          },
          ...(explicitStatus ? { status: () => explicitStatus } : {}),
        }]);
        const report = createPatchReport();
        report.enabledFeatures = ["fixture"];
        if (phase === "main-bundle") applyMainBundlePatchDescriptors("/* marker alone is not proof */", selected, {}, report);
        else if (phase === "webview-asset") applyWebviewAssetPatchDescriptors(root, selected, {}, report);
        else applyExtractedAppPatchDescriptors(root, selected, {}, report, phase);
        return report;
      };
      for (const explicitStatus of [false, "already-applied", "applied"]) {
        const unproven = run({ explicitStatus });
        assert.equal(unproven.patches[0].status, "skipped-optional");
        assert.match(unproven.patches[0].reason, /no verified match strategy/);
        assert.equal(enabledFeatureFailuresFromReport(unproven).length, 1);
      }
      for (const strategy of ["already-applied", "upstream", "upstream-native"]) {
        const proven = run({ strategies: [strategy] });
        assert.equal(proven.patches[0].status, "already-applied");
        assert.equal(enabledFeatureFailuresFromReport(proven).length, 0);
      }
      for (const changed of [false, true]) {
        for (const strategies of [["none"], ["upstream", "none"]]) {
          const drifted = run({ strategies, changed });
          assert.equal(enabledFeatureFailuresFromReport(drifted).length, 1);
          assert.match(drifted.patches[0].reason, /reported drift/);
        }
      }
      assert.equal(run({ changed: true }).patches[0].status, "applied");
      assert.equal(run({ enforceWhenEnabled: false }).patches[0].status, "already-applied");
      assert.equal(run({ sourceKind: "core", ciPolicy: "required-upstream" }).patches[0].status, "failed-required");
      assert.equal(run({ sourceKind: "core", ciPolicy: "required-upstream", strategies: ["already-applied"] }).patches[0].status, "already-applied");
      assert.equal(run({ strategies: ["unrecognized"] }).patches[0].status, "skipped-optional");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test("match proof is scoped to the descriptor that recorded it", () => {
  const report = createPatchReport();
  report.enabledFeatures = ["fixture"];
  const selected = normalizePatchDescriptors(["first", "second"].map(id => ({
    id, phase: "main-bundle", sourceKind: "feature", featureId: "fixture",
    apply: source => { if (id === "first") recordStrategy(id, "already-applied"); return source; },
  })));
  applyMainBundlePatchDescriptors("unchanged", selected, {}, report);
  assert.deepEqual(report.patches.map(entry => entry.status), ["already-applied", "skipped-optional"]);
});

test("main-process chunks retain verified no-op proof without accepting an unmatched chunk", () => {
  const chunks = [
    { name: "entry.js", source: "unrelated" },
    { name: "target.js", source: "verified patch" },
  ];
  const run = (targetStrategies) => {
    const report = createPatchReport();
    report.enabledFeatures = ["fixture"];
    const descriptors = normalizePatchDescriptors([{
      id: "proof", phase: "main-bundle", sourceKind: "feature", featureId: "fixture",
      apply(source) {
        for (const strategy of source === "verified patch" ? targetStrategies : ["none"]) {
          recordStrategy("proof", strategy);
        }
        return source;
      },
    }]);
    applyMainProcessChunkPatchDescriptors(chunks, descriptors, {}, report);
    return report;
  };
  const proven = run(["already-applied"]);
  assert.equal(proven.patches[0].status, "already-applied");
  assert.deepEqual(proven.patches[0].strategies, [{ group: "proof", strategy: "already-applied" }]);
  assert.equal(enabledFeatureFailuresFromReport(proven).length, 0);
  assert.equal(enabledFeatureFailuresFromReport(run([])).length, 1);
  assert.equal(enabledFeatureFailuresFromReport(run(["already-applied", "none"])).length, 1);
});

// The Linux feature configuration is generated and gitignored, so CI cannot
// read the maintainer's enabled set. This list is the committed anchor for the
// shipped feature portfolio; the local configuration is checked on top of it.
const PROOF_COMPLETE_FEATURES = Object.freeze([
  "acp-task-ui",
  "api-key-model-visibility",
  "api-key-service-tier",
  "appshots",
  "attention-alerts",
  "authored-message-visibility",
  "automation-extensions",
  "chronicle-skysight",
  "composer-stats-bar",
  "computer-use-linux",
  "desktop-custom-providers",
  "mcp-helper-reaper",
  "multi-terminal-tools-linux",
  "node-repl-reaper",
  "project-codex-skills-only",
  "remote-control-ui",
  "remote-mobile-control",
  "shallow-repository-watches",
  "structured-user-decisions",
  "thread-tools-linux",
  "tray-usage",
  "ui-tweaks",
]);

// The features the shipped portfolio already conflicts with. They cannot be
// enabled next to it at all, so a combination that contains one of them is
// not a supported combination to check.
const PORTFOLIO_CONFLICTING_FEATURES = Object.freeze([
  "community-profile-isolation",
  "directory-only-working-tree-watch",
  "shared-app-server-socket",
]);

function describeCollision(collision) {
  return `${collision.first.id} and ${collision.second.id} ` +
    `(phase '${collision.phase}', order ${collision.order}, target '${collision.scope}')`;
}

// Every group name a patch implementation can hand to the engine.
function strategyGroupsInRepo(repoRoot) {
  const groups = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(filePath);
        continue;
      }
      if (!entry.name.endsWith(".js")) continue;
      const source = fs.readFileSync(filePath, "utf8");
      const constants = new Map();
      for (const match of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*"([^"]+)"/g)) {
        constants.set(match[1], match[2]);
      }
      for (const match of source.matchAll(/recordStrategy\(\s*"([^"]+)"/g)) {
        groups.add(match[1]);
      }
      for (const match of source.matchAll(/recordStrategy\(\s*([A-Za-z_$][\w$]*)\s*,/g)) {
        if (constants.has(match[1])) groups.add(constants.get(match[1]));
      }
    }
  };
  walk(path.join(repoRoot, "linux-features"));
  walk(path.join(repoRoot, "scripts", "patches"));
  return groups;
}

function localDescriptorId(descriptor) {
  const prefix = `feature:${descriptor.featureId}:`;
  return descriptor.id.startsWith(prefix) ? descriptor.id.slice(prefix.length) : descriptor.id;
}

test("every enforced descriptor records a match strategy", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const groups = strategyGroupsInRepo(repoRoot);

  // Required core patches are enforced in every build, enabled or not.
  const missingCore = discoverCorePatchDescriptors()
    .filter((descriptor) => descriptor.ciPolicy === "required-upstream")
    .map((descriptor) => descriptor.id)
    .filter((id) => !groups.has(id));
  assert.deepEqual(missingCore, [],
    "required core patches must record a match strategy so an unchanged result is provable");

  const featureIds = [...new Set([...PROOF_COMPLETE_FEATURES, ...enabledLinuxFeatureIds({ featuresConfigPath: COMMITTED_FEATURES_CONFIG })])];
  const descriptors = loadLinuxFeaturePatchDescriptors({ enabledFeatureIds: featureIds, featuresConfigPath: COMMITTED_FEATURES_CONFIG });
  const missingFeatures = descriptors
    .map((descriptor) => ({ featureId: descriptor.featureId, id: localDescriptorId(descriptor) }))
    .filter(({ id }) => !groups.has(id))
    .map(({ featureId, id }) => `${featureId}:${id}`);
  assert.deepEqual(missingFeatures, [],
    "enabled feature patches must record a match strategy so drift is distinguishable from a no-op");
  assert.ok(descriptors.length > 0, "the invariant must cover at least one feature descriptor");
});

// Two descriptors that share a phase and an order are applied in an order the
// engine derives from a file name rather than from the authors' intent. That
// only matters when both can write the same target, so the guard compares the
// target each one owns and refuses the rest.
function collisionFixture(overrides = {}) {
  return normalizePatchDescriptors([
    { id: "first-owner", phase: "main-bundle", order: 20_100, apply: (input) => input, ...overrides },
    { id: "second-owner", phase: "main-bundle", order: 20_100, apply: (input) => input, ...overrides },
  ]);
}

test("descriptors that share an order and can write the same target are refused", () => {
  const descriptors = collisionFixture();
  assert.throws(
    () => applyMainBundlePatchDescriptors("source", descriptors, {}, createPatchReport()),
    /share an order and can write the same target/,
  );
});

test("descriptors that own different targets may share an order", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "computer-use-settings",
      phase: "webview-asset",
      order: 20_140,
      patchScope: "webview:computer-use-settings",
      assetNeedles: ["settings.computerUse.subtitle"],
      apply: (input) => input,
    },
    {
      id: "remote-connections-settings",
      phase: "webview-asset",
      order: 20_140,
      patchScope: "webview:remote-connections-settings",
      assetNeedles: ['"settings.remoteConnections.refresh"'],
      apply: (input) => input,
    },
  ]);
  assert.deepEqual(patchOrderCollisions(descriptors), [],
    "descriptors that own different asset families are independent targets");
});

test("two webview descriptors that select the same assets are refused", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "first-owner",
      phase: "webview-asset",
      order: 20_140,
      assetNeedles: ["settings.computerUse.subtitle"],
      apply: (input) => input,
    },
    {
      id: "second-owner",
      phase: "webview-asset",
      order: 20_140,
      assetNeedles: ["settings.computerUse.subtitle"],
      apply: (input) => input,
    },
  ]);
  assert.equal(patchOrderCollisions(descriptors).length, 1,
    "the same selector means the same asset family");
});

// Two differently written selectors can reach the same asset. The shared
// order would then decide which descriptor writes it, so the guard has to
// decide on the assets the selectors reach, not on the selector text.
test("webview descriptors that reach a common asset are refused even when their selectors differ", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-webview-order-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-current.js"), "alpha beta");
    const descriptors = normalizePatchDescriptors([
      {
        id: "narrow-owner",
        phase: "webview-asset",
        order: 20_140,
        assetNeedles: ["alpha"],
        apply: (input) => input,
      },
      {
        id: "wide-owner",
        phase: "webview-asset",
        order: 20_140,
        assetNeedles: ["alpha", "beta"],
        apply: (input) => input,
      },
    ]);
    assert.throws(
      () => applyWebviewAssetPatchDescriptors(root, descriptors, {}, createPatchReport()),
      /share an order and can write the same target/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("webview descriptors that reach different assets may share an order", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-webview-order-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-current.js"), "alpha only");
    fs.writeFileSync(path.join(assets, "app-other.js"), "beta only");
    const descriptors = normalizePatchDescriptors([
      {
        id: "alpha-owner",
        phase: "webview-asset",
        order: 20_140,
        assetNeedles: ["alpha"],
        apply: (input) => input,
      },
      {
        id: "beta-owner",
        phase: "webview-asset",
        order: 20_140,
        assetNeedles: ["beta"],
        apply: (input) => input,
      },
    ]);
    const report = createPatchReport();
    report.enabledFeatures = ["fixture"];
    applyWebviewAssetPatchDescriptors(root, descriptors, {}, report);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a descriptor that does not run cannot collide with the one it shares an order with", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "enabled",
      phase: "main-bundle",
      order: 20_100,
      apply: (input) => input,
    },
    {
      id: "disabled",
      phase: "main-bundle",
      order: 20_100,
      enabled: () => false,
      apply: (input) => input,
    },
  ]);
  const running = descriptors.filter((descriptor) => descriptorEnabled(descriptor, {}));
  assert.deepEqual(patchOrderCollisions(running), [],
    "a disabled descriptor is not part of the sequence");
});

// A descriptor that does not author an order is placed by the feature loader
// at 20_000 + featureIndex * 100 + index * 10. That slot depends on where the
// feature lands in the enabled list, so it moves with the configuration and
// can land on a slot another descriptor authored. Every feature descriptor
// therefore names its own order, which is what makes the applied sequence
// independent of the enabled set.
test("every feature descriptor authors its own order", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const featuresRoot = path.join(repoRoot, "linux-features");
  const missing = [];
  for (const name of fs.readdirSync(featuresRoot).sort()) {
    const manifestPath = path.join(featuresRoot, name, "feature.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entrypoint = manifest?.entrypoints?.patchDescriptors;
    // A feature without a patch descriptor entrypoint contributes no
    // descriptor, so there is no order for it to name.
    if (typeof entrypoint !== "string") continue;
    const exported = require(path.resolve(featuresRoot, name, entrypoint));
    const listed = exported?.descriptors ?? exported;
    for (const descriptor of Array.isArray(listed) ? listed : [listed]) {
      if (descriptor == null || typeof descriptor !== "object") continue;
      if (typeof descriptor.order !== "number") {
        missing.push(`${name}:${descriptor.id ?? descriptor.name ?? "?"}`);
      }
    }
  }
  assert.deepEqual(missing, [],
    "a feature descriptor must author its order so the applied sequence does not depend on the enabled set");
});

test("the shipped feature portfolio has no same-target order collision", () => {
  const featureIds = [...new Set([...PROOF_COMPLETE_FEATURES, ...enabledLinuxFeatureIds({ featuresConfigPath: COMMITTED_FEATURES_CONFIG })])];
  const descriptors = normalizePatchDescriptors(
    loadLinuxFeaturePatchDescriptors({ enabledFeatureIds: featureIds, featuresConfigPath: COMMITTED_FEATURES_CONFIG }),
  );
  assert.ok(descriptors.length > 0, "the invariant must cover at least one feature descriptor");
  const collisions = patchOrderCollisions(descriptors).map(describeCollision);
  assert.deepEqual(collisions, [],
    "the shipped features must not leave an order collision on one target");
});

// A feature that is not enabled today must still be usable together with the
// shipped portfolio. The portfolio ships disabled features only, so a tie in
// the order space that a disabled feature would introduce has to be resolved
// before that feature can be enabled, not at that moment.
test("every disabled feature can join the shipped portfolio without an order collision", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const featuresRoot = path.join(repoRoot, "linux-features");
  // The committed anchor, so the result does not depend on the maintainer's
  // local configuration.
  const portfolio = [...PROOF_COMPLETE_FEATURES];
  const candidates = fs.readdirSync(featuresRoot)
    .filter((name) => fs.existsSync(path.join(featuresRoot, name, "feature.json")))
    .filter((name) => !portfolio.includes(name))
    .sort();
  assert.ok(candidates.length > 0, "the invariant must cover at least one disabled feature");
  let checked = 0;
  const unsupported = [];
  for (const candidate of candidates) {
    let descriptors;
    try {
      descriptors = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({
        enabledFeatureIds: [...portfolio, candidate],
        internalFeatureIds: [candidate],
        featuresConfigPath: COMMITTED_FEATURES_CONFIG,
      }));
    } catch (error) {
      // A feature that conflicts with the portfolio cannot be enabled with it
      // at all, so it is not a supported combination to check.
      if (/conflicts with/u.test(String(error?.message))) {
        unsupported.push(candidate);
        continue;
      }
      throw error;
    }
    const collisions = patchOrderCollisions(descriptors).map(describeCollision);
    assert.deepEqual(collisions, [],
      `enabling '${candidate}' with the shipped portfolio must not leave an order collision on one target`);
    checked += 1;
  }
  assert.ok(checked > 0, "at least one disabled feature must be a supported combination");
  assert.deepEqual(unsupported.sort(), [...PORTFOLIO_CONFLICTING_FEATURES],
    "only features the portfolio already conflicts with may be left unchecked");
});

// Two features that are not enabled today must also be usable together. The
// one-at-a-time check above cannot see that combination: neither feature is in
// the portfolio, so the pair is never loaded.
//
// The pair is checked twice. A feature that does not author an order is placed
// by the feature loader at 20_000 + featureIndex * 100 + index * 10, and that
// slot depends on where the feature lands in the enabled list, so the same two
// features can occupy different slots in different configurations. The bare
// pair is the position-sensitive case, and the pair on top of the portfolio is
// the position a user actually gets.
test("every pair of features can be enabled together without an order collision", () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const featuresRoot = path.join(repoRoot, "linux-features");
  const features = fs.readdirSync(featuresRoot)
    .filter((name) => fs.existsSync(path.join(featuresRoot, name, "feature.json")))
    .sort();
  assert.ok(features.length > 1, "the invariant must cover at least two features");

  // Returns null for a combination that cannot be enabled at all.
  const load = (featureIds) => {
    try {
      return normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({
        enabledFeatureIds: featureIds,
        internalFeatureIds: featureIds,
        featuresConfigPath: COMMITTED_FEATURES_CONFIG,
      }));
    } catch (error) {
      if (/conflicts with/u.test(String(error?.message))) return null;
      throw error;
    }
  };

  const unsupportedPairs = [];
  const unsupportedWithPortfolio = [];
  let checkedPairs = 0;
  for (let index = 0; index < features.length; index += 1) {
    for (let other = index + 1; other < features.length; other += 1) {
      const pair = [features[index], features[other]];
      const label = pair.join("' and '");
      const bare = load(pair);
      if (bare == null) {
        // The two features conflict with each other, so they are not a
        // supported combination at all.
        unsupportedPairs.push(label);
        continue;
      }
      assert.deepEqual(patchOrderCollisions(bare, { overlaps: webviewOverlapsForDescriptors(bare) }).map(describeCollision), [],
        `enabling '${label}' together must not leave an order collision on one target`);
      checkedPairs += 1;

      const withPortfolio = load([...PROOF_COMPLETE_FEATURES, ...pair]);
      if (withPortfolio == null) {
        // One of the two conflicts with a feature the portfolio already
        // enables, so the pair cannot join the portfolio.
        unsupportedWithPortfolio.push(label);
        continue;
      }
      assert.deepEqual(patchOrderCollisions(withPortfolio, { overlaps: webviewOverlapsForDescriptors(withPortfolio) }).map(describeCollision), [],
        `enabling '${label}' with the shipped portfolio must not leave an order collision on one target`);
    }
  }
  assert.ok(checkedPairs > 0, "at least one feature pair must be a supported combination");
  assert.deepEqual(unsupportedPairs.sort(), [
    "account-switcher' and 'shared-app-server-socket",
    "app-server-main-process' and 'shared-app-server-socket",
    "community-profile-isolation' and 'desktop-custom-providers",
    "community-profile-isolation' and 'shared-app-server-socket",
    "desktop-custom-providers' and 'shared-app-server-socket",
    "directory-only-working-tree-watch' and 'shallow-repository-watches",
  ], "only feature pairs that conflict with each other may be left unchecked");
  assert.deepEqual(unsupportedWithPortfolio.sort(),
    features.flatMap((feature, index) => features.slice(index + 1)
      .filter((other) => PORTFOLIO_CONFLICTING_FEATURES.includes(feature) ||
        PORTFOLIO_CONFLICTING_FEATURES.includes(other))
      .map((other) => `${feature}' and '${other}`))
      // A pair that conflicts with itself was already left unchecked above.
      .filter((label) => !unsupportedPairs.includes(label)).sort(),
    "only feature pairs the portfolio already conflicts with may be left unchecked");
});

// The guard trusts a declared patchScope: it is the author's statement of the
// target a descriptor owns. The trust is deliberate and it is bounded.
test("a declared target separates two descriptors that share an order", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "narrow-owner",
      phase: "main-bundle",
      order: 20_100,
      patchScope: "main-bundle:avatar-cursor",
      apply: (input) => input,
    },
    {
      id: "other-owner",
      phase: "main-bundle",
      order: 20_100,
      patchScope: "main-bundle:device-key",
      apply: (input) => input,
    },
  ]);
  assert.deepEqual(patchOrderCollisions(descriptors), [],
    "a declared target is the evidence that the two descriptors own different targets");
});

test("two descriptors that declare the same target collide", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "first-claimant",
      phase: "main-bundle",
      order: 20_100,
      patchScope: "main-bundle:shared",
      apply: (input) => input,
    },
    {
      id: "second-claimant",
      phase: "main-bundle",
      order: 20_100,
      patchScope: "main-bundle:shared",
      apply: (input) => input,
    },
  ]);
  assert.equal(patchOrderCollisions(descriptors).length, 1,
    "the same declared target is the same target");
});

test("a declared target cannot hide two webview descriptors that select the same assets", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "first-selector",
      phase: "webview-asset",
      order: 20_140,
      patchScope: "webview:first-family",
      assetNeedles: ["settings.computerUse.subtitle"],
      apply: (input) => input,
    },
    {
      id: "second-selector",
      phase: "webview-asset",
      order: 20_140,
      patchScope: "webview:second-family",
      assetNeedles: ["settings.computerUse.subtitle"],
      apply: (input) => input,
    },
  ]);
  assert.equal(patchOrderCollisions(descriptors).length, 1,
    "the selector is the evidence for what a webview descriptor writes");
});

test("descriptors that share an order are sequenced by code unit, not by locale", () => {
  const { sortPatchDescriptors } = require("./engine.js");
  const rows = [
    { id: "x", phase: "main-bundle", order: 1, sourcePath: "a" },
    { id: "y", phase: "main-bundle", order: 1, sourcePath: "B" },
  ];
  // "B:y" sorts before "a:x" by code unit. A locale-sensitive comparison
  // orders them the other way, so the sequence would depend on the machine.
  assert.deepEqual(sortPatchDescriptors(rows).map((row) => row.id), ["y", "x"]);
});

test("a webview write that introduces another same-order descriptor's needle is refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-webview-introduced-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-current.js"), 'window.app = "alpha";');
    const descriptors = normalizePatchDescriptors([
      {
        id: "a-introducer",
        phase: "webview-asset",
        order: 20_150,
        assetNeedles: ["alpha"],
        apply: (input) => input.replace('"alpha"', '"alpha gamma"'),
      },
      {
        id: "b-follower",
        phase: "webview-asset",
        order: 20_150,
        assetNeedles: ["gamma"],
        apply: (input) => input.replace("gamma", "gamma delta"),
      },
    ]);
    assert.throws(
      () => applyWebviewAssetPatchDescriptors(root, descriptors, {}, createPatchReport()),
      /share an order and can write the same target/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The pair checks decide webview overlaps through the resolver the apply path
// uses. Each descriptor that declares needles gets one synthetic asset that holds
// them, so two descriptors overlap here only when the shipped resolver says so.
function webviewOverlapsForDescriptors(descriptors) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-pair-overlaps-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    descriptors.forEach((descriptor, position) => {
      if (!Array.isArray(descriptor.assetNeedles)) return;
      fs.writeFileSync(path.join(assets, `asset-${position}.js`), descriptor.assetNeedles.join("\n"));
    });
    return webviewOverlapsFor(descriptors, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A declared target separates two extracted-app descriptors only while they
// change different files. Two declared targets that rewrite one file would leave
// the shared order to decide what the file keeps, so the engine refuses it.
test("extracted-app descriptors with different declared targets cannot change the same file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-extracted-scope-"));
  try {
    fs.writeFileSync(path.join(root, "shared.js"), "original");
    const descriptors = normalizePatchDescriptors([
      {
        id: "first-target",
        phase: "extracted-app:post-webview",
        order: 20_160,
        patchScope: "extracted-app:first",
        apply: (dir) => {
          fs.writeFileSync(path.join(dir, "shared.js"), "first");
          return { changed: true };
        },
      },
      {
        id: "second-target",
        phase: "extracted-app:post-webview",
        order: 20_160,
        patchScope: "extracted-app:second",
        apply: (dir) => {
          fs.writeFileSync(path.join(dir, "shared.js"), "second");
          return { changed: true };
        },
      },
    ]);
    assert.throws(
      () => applyExtractedAppPatchDescriptors(root, descriptors, {}, createPatchReport(), "extracted-app:post-webview"),
      (error) => error.code === "PATCH_INTEGRITY_FAILURE" &&
        /Patch 'second-target' changed 'shared\.js'/.test(error.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("extracted-app descriptors with different declared targets may share an order when they change different files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-extracted-disjoint-"));
  try {
    fs.writeFileSync(path.join(root, "first.js"), "first");
    fs.writeFileSync(path.join(root, "second.js"), "second");
    const descriptors = normalizePatchDescriptors([
      {
        id: "first-target",
        phase: "extracted-app:post-webview",
        order: 20_161,
        patchScope: "extracted-app:first",
        apply: (dir) => {
          fs.writeFileSync(path.join(dir, "first.js"), "first changed");
          return { changed: true };
        },
      },
      {
        id: "second-target",
        phase: "extracted-app:post-webview",
        order: 20_161,
        patchScope: "extracted-app:second",
        apply: (dir) => {
          fs.writeFileSync(path.join(dir, "second.js"), "second changed");
          return { changed: true };
        },
      },
    ]);
    assert.doesNotThrow(() =>
      applyExtractedAppPatchDescriptors(root, descriptors, {}, createPatchReport(), "extracted-app:post-webview"));
    assert.equal(fs.readFileSync(path.join(root, "first.js"), "utf8"), "first changed");
    assert.equal(fs.readFileSync(path.join(root, "second.js"), "utf8"), "second changed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A declared webview scope claims the assets its selector reaches. The engine
// measures what the write changed, so a side effect outside those assets is caught.
test("a declared webview scope refuses a write outside the assets its selector reaches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-webview-scope-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-current.js"), 'window.app = "alpha";');
    fs.writeFileSync(path.join(assets, "app-other.js"), 'window.other = "beta";');
    const descriptors = normalizePatchDescriptors([
      {
        id: "scoped-writer",
        phase: "webview-asset",
        order: 20_170,
        patchScope: "webview:alpha-family",
        assetNeedles: ['"alpha"'],
        apply: (input) => {
          fs.writeFileSync(path.join(assets, "app-other.js"), 'window.other = "changed";');
          return input.replace('"alpha"', '"alpha!"');
        },
      },
    ]);
    assert.throws(
      () => applyWebviewAssetPatchDescriptors(root, descriptors, {}, createPatchReport()),
      (error) => error.code === "PATCH_INTEGRITY_FAILURE" &&
        /Patch 'scoped-writer' declares patchScope 'webview:alpha-family' but changed 'webview\/assets\/app-other\.js'/.test(error.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a declared webview scope may change the assets its selector reaches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-webview-in-scope-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "app-current.js"), 'window.app = "alpha";');
    const descriptors = normalizePatchDescriptors([
      {
        id: "scoped-owner",
        phase: "webview-asset",
        order: 20_171,
        patchScope: "webview:alpha-family",
        assetNeedles: ['"alpha"'],
        apply: (input) => input.replace('"alpha"', '"alpha!"'),
      },
    ]);
    assert.doesNotThrow(() => applyWebviewAssetPatchDescriptors(root, descriptors, {}, createPatchReport()));
    assert.equal(fs.readFileSync(path.join(assets, "app-current.js"), "utf8"), 'window.app = "alpha!";');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A declared main-bundle scope is a claim about the text a descriptor owns. The
// claim is checked against what the descriptor actually rewrote: a descriptor
// that rewrites the region an earlier descriptor under a different declared
// scope rewrote has proved the two claims false, and the shared order would
// then decide which edit the text keeps.
test("a main-bundle descriptor that rewrites another declared scope's region is refused", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "first-owner",
      phase: "main-bundle",
      order: 20_180,
      patchScope: "main-bundle:first-owner",
      apply: (source) => source.replace("ALPHA", "BETA"),
    },
    {
      id: "second-intruder",
      phase: "main-bundle",
      order: 20_180,
      patchScope: "main-bundle:second-intruder",
      apply: (source) => source.replace("BETA", "GAMMA"),
    },
  ]);
  assert.throws(
    () => applyMainBundlePatchDescriptors("ALPHA", descriptors, {}, createPatchReport()),
    (error) => error.code === "PATCH_INTEGRITY_FAILURE" &&
      /Patch 'second-intruder' declares patchScope 'main-bundle:second-intruder' but rewrote the region that patch 'first-owner' changed under scope 'main-bundle:first-owner'/.test(error.message),
  );
});

test("main-bundle descriptors with different declared scopes may share an order when they rewrite different regions", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "region-owner",
      phase: "main-bundle",
      order: 20_182,
      patchScope: "main-bundle:region-owner",
      apply: (source) => source.replace("LEFT", "left"),
    },
    {
      id: "other-region-owner",
      phase: "main-bundle",
      order: 20_182,
      patchScope: "main-bundle:other-region-owner",
      apply: (source) => source.replace("RIGHT", "right"),
    },
  ]);
  assert.doesNotThrow(() => applyMainBundlePatchDescriptors("LEFT RIGHT", descriptors, {}, createPatchReport()));
});

// The chunk path is the shipped main-process route. Each chunk is its own text,
// so a declared scope is checked against what the write changed in that chunk.
test("a chunk descriptor that rewrites another declared scope's region is refused", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "chunk-first-owner",
      phase: "main-bundle",
      order: 20_183,
      patchScope: "main-bundle:chunk-first-owner",
      apply: (source) => source.replace("ALPHA", "BETA"),
    },
    {
      id: "chunk-second-intruder",
      phase: "main-bundle",
      order: 20_183,
      patchScope: "main-bundle:chunk-second-intruder",
      apply: (source) => source.replace("BETA", "GAMMA"),
    },
  ]);
  assert.throws(
    () => applyMainProcessChunkPatchDescriptors([{ name: "early-bootstrap.js", source: "ALPHA" }], descriptors, {}, createPatchReport()),
    (error) => error.code === "PATCH_INTEGRITY_FAILURE" &&
      /Patch 'chunk-second-intruder' declares patchScope 'main-bundle:chunk-second-intruder' but rewrote the region that patch 'chunk-first-owner' changed under scope 'main-bundle:chunk-first-owner'/.test(error.message),
  );
});

test("chunk descriptors with different declared scopes may share an order when they change different chunks", () => {
  const descriptors = normalizePatchDescriptors([
    {
      id: "chunk-left-owner",
      phase: "main-bundle",
      order: 20_184,
      patchScope: "main-bundle:chunk-left-owner",
      apply: (source) => source.replace("LEFT", "left"),
    },
    {
      id: "chunk-right-owner",
      phase: "main-bundle",
      order: 20_184,
      patchScope: "main-bundle:chunk-right-owner",
      apply: (source) => source.replace("RIGHT", "right"),
    },
  ]);
  const patched = applyMainProcessChunkPatchDescriptors([
    { name: "early-bootstrap.js", source: "LEFT" },
    { name: "early-bootstrap-1-a.js", source: "RIGHT" },
  ], descriptors, {}, createPatchReport());
  assert.deepEqual(patched.map((chunk) => chunk.source), ["left", "right"]);
});

test('an opted-in webview descriptor patches every matching bundle', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-multiple-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'webview', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  for (const name of ['one.js', 'two.js']) fs.writeFileSync(path.join(assets, name), 'const selected = "before";');
  fs.writeFileSync(path.join(assets, 'other.js'), 'const unrelated = "before";');
  const descriptor = {
    id: 'multi-bundle-test', phase: 'webview-asset', order: 1, ciPolicy: 'optional',
    pattern: /\.js$/, assetNeedles: ['selected'], allowMultipleAssets: true,
    assetMatch: source => source.includes('selected'),
    apply: source => source.replace('before', 'after'),
  };
  applyWebviewAssetPatchDescriptors(root, [descriptor], {}, createPatchReport());
  assert.match(fs.readFileSync(path.join(assets, 'one.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'two.js'), 'utf8'), /after/);
  assert.match(fs.readFileSync(path.join(assets, 'other.js'), 'utf8'), /before/);
});
