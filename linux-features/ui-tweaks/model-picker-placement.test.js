"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  PLACEMENT_MARKER,
  OVERLAY_PRECEDENCE_MARKER,
  SHARED_SIDE_MARKER,
  applyPlacementPatch,
  applyOverlayPrecedencePatch,
  applySharedOwnerPatch,
  descriptors,
  placementState,
  overlayPrecedenceState,
  sharedOwnerState,
} = require("./patches/model-picker-placement.js");
const { applyWebviewAssetPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport } = require("../../scripts/lib/patch-report.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

// The current signed upstream composer keeps one copy of this dropdown owner
// in each product-surface chunk. The identifiers differ per build; the property
// contract is the stable part and is the patch's only anchor.
function composerPickerOwner({ jsx = "t", design = "g", side = "W" } = {}) {
  return `(0,${jsx}.jsx)(${design}.v,{portalContainer:ey,submenuLabel:R,submenuTriggerRef:eP,` +
    `guide:tp,` +
    `align:q,alignOffset:F,contentClassName:N,contentRef:V,disabled:G,onCloseAutoFocus:es,` +
    `onEscapeKeyDown:eu,onOpenChange:e9,open:eb,side:${side},sideOffset:B,triggerButton:eL,` +
    `children:(0,${jsx}.jsx)(w.e,{active:!0===eb,openTiming:!1===eb?void 0:eW,menuView:le,` +
    `modelListConfig:e6,onCommitPower:e5,onDismissPersistent:e1,onToggleMenuView:eM})})`;
}

const CURRENT_SIGNED_OWNER = composerPickerOwner();
// Two other product surfaces carry the same contract under different locals.
const OTHER_SURFACE_OWNERS = [
  composerPickerOwner({ jsx: "s", design: "m", side: "q" }),
  composerPickerOwner({ jsx: "r", design: "p", side: "K" }),
];
// The composer does not use the per-surface owners above. It renders the
// shared model picker owner, which lives in one chunk and is used by every
// surface. That owner has no side property at all, so the design system fell
// back to its own default and the composer picker opened downwards.
const SHARED_MODEL_PICKER_OWNER =
  '(0,l.jsx)(d.v,{submenuLabel:g,submenuAriaLabel:eE,' +
  "submenuTriggerRef:ef.triggerRef,guide:tp,align:ep,contentClassName:m.A.ModelPickerDropdownContent," +
  "contentRef:S,portalContainer:P,contentStyle:b,disabled:D,open:et,triggerButton:x," +
  "onCloseAutoFocus:y,onEscapeKeyDown:U,onInteractOutside:G,onOpenChange:eD,children:L})";
// An unrelated design-system dropdown. It carries neither the per-surface
// contract nor the shared model picker contract and must stay untouched.
const PLAIN_DROPDOWN =
  '(0,l.jsx)(d.yl,{align:"end",contentWidth:"menu",open:et,onOpenChange:eD,' +
  "triggerButton:x,children:L})";

// The shared design-system bundle resolves a dropdown's side from three
// sources in this order: the side the surrounding overlay surface asks for,
// the side the last measurement produced, and the `side` prop the caller
// passed. The identifiers differ per build; the shape is the contract.
function designSystemDropdown({ target = "ts", overlay = "e9", measured = "e4", explicit = "eu",
                                 callee = "(0,I.tk)", trigger = "e" } = {}) {
  return `let ${target}=${overlay}??${measured}?.side??${explicit},` +
    `return ${callee}(${trigger},${overlay}??${explicit}??"bottom",e=>{let t=0;return t})`;
}

test("the current signed composer picker owner is patched once per bundle", () => {
  for (const owner of [CURRENT_SIGNED_OWNER, ...OTHER_SURFACE_OWNERS]) {
    const source = `var before=1;${owner},after=2;`;
    assert.equal(placementState(source).kind, "current");
    drainStrategies();
    const patched = applyPlacementPatch(source);
    assert.equal(placementState(patched).kind, "applied");
    assert.ok(patched.includes(`side:/*${PLACEMENT_MARKER}*/W??"top",`) ||
      patched.includes(`side:/*${PLACEMENT_MARKER}*/q??"top",`) ||
      patched.includes(`side:/*${PLACEMENT_MARKER}*/K??"top",`));
    assert.equal(patchBreaksJavaScriptSyntax(source, patched), false);
    assert.deepEqual(drainStrategies(),
      [{ group: "model-picker-prefer-upward-placement", strategy: "upstream" }]);
    // Only the side expression changes.
    assert.equal(patched.replace(/side:\/\*[^*]+\*\/[A-Za-z_$][\w$]*\?\?"top",/, `side:${owner.match(/side:([A-Za-z_$][\w$]*),/)[1]},`), source);
  }
});

test("an already patched bundle is unchanged and reported as applied", () => {
  const patched = applyPlacementPatch(CURRENT_SIGNED_OWNER);
  drainStrategies();
  assert.equal(applyPlacementPatch(patched), patched);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-prefer-upward-placement", strategy: "already-applied" }]);
});

test("the preferred side keeps an explicit caller side", () => {
  const patched = applyPlacementPatch(CURRENT_SIGNED_OWNER);
  const sideExpression = patched.match(
    new RegExp(`side:/\\*${PLACEMENT_MARKER}\\*/(${"[A-Za-z_$][\\w$]*"})\\?\\?"top",`),
  )[1];
  const resolve = new Function("W", `return ${sideExpression}??"top"`);
  assert.equal(resolve(undefined), "top");
  assert.equal(resolve("bottom"), "bottom");
  assert.equal(resolve("top"), "top");
});

test("drifted, ambiguous, and partially patched owners are declined", () => {
  const drifted = CURRENT_SIGNED_OWNER.replace("submenuTriggerRef:", "submenuAnchorRef:");
  drainStrategies();
  assert.equal(placementState(drifted).kind, "missing");
  assert.equal(applyPlacementPatch(drifted), drifted);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-prefer-upward-placement", strategy: "none" }]);

  const ambiguous = CURRENT_SIGNED_OWNER + OTHER_SURFACE_OWNERS[0];
  assert.equal(placementState(ambiguous).kind, "invalid");
  assert.throws(() => descriptors[0].assetMatch(ambiguous), /Ambiguous composer model picker placement owners/);
  assert.equal(applyPlacementPatch(ambiguous), ambiguous);

  const partial = CURRENT_SIGNED_OWNER.replace("side:W,", `side:/*${PLACEMENT_MARKER}*/X,`);
  assert.equal(placementState(partial).kind, "invalid");
  assert.throws(() => descriptors[0].assetMatch(partial), /Ambiguous composer model picker placement owners/);
});

test("non-picker dropdowns are not modified", () => {
  assert.equal(placementState(SHARED_MODEL_PICKER_OWNER).kind, "missing");
  assert.equal(descriptors[0].assetMatch(SHARED_MODEL_PICKER_OWNER), false);
  drainStrategies();
  assert.equal(applyPlacementPatch(SHARED_MODEL_PICKER_OWNER), SHARED_MODEL_PICKER_OWNER);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-prefer-upward-placement", strategy: "none" }]);
});

test("the descriptor patches every product-surface bundle and leaves other bundles alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-picker-placement-"));
  try {
    const assetsDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assetsDir, { recursive: true });
    const owners = [CURRENT_SIGNED_OWNER, ...OTHER_SURFACE_OWNERS];
    const names = owners.map((owner, index) => {
      const name = `async/${111111 + index}.0000000${index}.js`;
      fs.writeFileSync(path.join(root, "webview", "assets", name), `/* chunk */var x=${index};${owner};`);
      return name;
    });
    const unrelatedName = "async/999999.99999999.js";
    fs.writeFileSync(path.join(root, "webview", "assets", unrelatedName), PLAIN_DROPDOWN);

    const report = createPatchReport();
    report.enabledFeatures = ["ui-tweaks"];
    const descriptor = descriptors[0];
    applyWebviewAssetPatchDescriptors(
      root,
      normalizePatchDescriptors([{ ...descriptor, sourceKind: "feature", featureId: "ui-tweaks" }]),
      {},
      report,
    );

    const entry = report.patches[0];
    assert.equal(entry.status, "applied");
    assert.deepEqual(entry.strategies,
      [{ group: "model-picker-prefer-upward-placement", strategy: "upstream" }]);
    for (const name of names) {
      const source = fs.readFileSync(path.join(root, "webview", "assets", name), "utf8");
      assert.equal(placementState(source).kind, "applied");
    }
    assert.equal(fs.readFileSync(path.join(root, "webview", "assets", unrelatedName), "utf8"),
      PLAIN_DROPDOWN);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the overlay surface no longer outranks the caller's side", () => {
  const source = `var before=1;${designSystemDropdown()},after=2;`;
  assert.equal(overlayPrecedenceState(source).kind, "current");
  drainStrategies();
  const patched = applyOverlayPrecedencePatch(source);
  assert.equal(overlayPrecedenceState(patched).kind, "applied");
  assert.equal(patchBreaksJavaScriptSyntax(source, patched), false);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-explicit-side-precedence", strategy: "upstream" }]);
  // Only the two side resolutions change.
  assert.equal(patched.replace(new RegExp(`/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/`, "g"), ""),
    source.replace("ts=e9??e4?.side??eu", "ts=eu??e9??e4?.side")
      .replace("(0,I.tk)(e,e9??eu??\"bottom\",", "(0,I.tk)(e,eu??e9??\"bottom\","));
});

test("an already precedence-patched bundle is unchanged and reported as applied", () => {
  const patched = applyOverlayPrecedencePatch(designSystemDropdown());
  drainStrategies();
  assert.equal(applyOverlayPrecedencePatch(patched), patched);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-explicit-side-precedence", strategy: "already-applied" }]);
});

test("the picker's preferred side survives the composer's overlay surface", () => {
  const picker = applyPlacementPatch(CURRENT_SIGNED_OWNER);
  const system = applyOverlayPrecedencePatch(designSystemDropdown());
  // The picker asks for "top"; the composer's overlay surface asks for
  // "bottom". Before the precedence patch the overlay surface decided, and
  // the picker opened downwards.
  const asked = picker.match(
    new RegExp(`side:/\\*${PLACEMENT_MARKER}\\*/([A-Za-z_$][\\w$]*)\\?\\?"top"`),
  )[1];
  const resolved = system.match(
    new RegExp(`([A-Za-z_$][\\w$]*)=/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/` +
      `([A-Za-z_$][\\w$]*)\\?\\?([A-Za-z_$][\\w$]*)\\?\\?([A-Za-z_$][\\w$]*)\\?\\.side`),
  );
  const [, , explicit, overlay, measured] = resolved;
  const pick = new Function(asked, explicit, overlay, measured,
    `return ${asked}??"top";`);
  const choose = new Function(explicit, overlay, measured,
    `return ${explicit}??${overlay}??${measured}?.side;`);
  assert.equal(pick(undefined, "top", "bottom", undefined), "top",
    "the picker asks for the top side");
  assert.equal(choose("top", "bottom", undefined), "top",
    "the caller's side wins over the overlay surface");
  assert.equal(choose(undefined, "bottom", undefined), "bottom",
    "a dropdown without a caller side still follows the overlay surface");
  assert.equal(choose(undefined, undefined, { side: "bottom" }), "bottom",
    "a dropdown without either still follows the last measurement");
});

test("drifted and partially patched precedence owners are declined", () => {
  const drifted = designSystemDropdown().replace("??e4?.side??", "??e4?.placement??");
  drainStrategies();
  // The offset owner is still there, so the bundle carries half a contract.
  assert.equal(overlayPrecedenceState(drifted).kind, "invalid");
  assert.throws(() => descriptors[1].assetMatch(drifted),
    /Ambiguous composer dropdown overlay side precedence owners/);
  assert.equal(applyOverlayPrecedencePatch(drifted), drifted);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-explicit-side-precedence", strategy: "none" }]);

  const absent = "var x=1;";
  assert.equal(overlayPrecedenceState(absent).kind, "missing");
  assert.equal(descriptors[1].assetMatch(absent), false);
  drainStrategies();
  assert.equal(applyOverlayPrecedencePatch(absent), absent);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-explicit-side-precedence", strategy: "none" }]);

  const ambiguous = designSystemDropdown() + designSystemDropdown({ target: "tu" });
  assert.equal(overlayPrecedenceState(ambiguous).kind, "invalid");
  assert.throws(() => descriptors[1].assetMatch(ambiguous),
    /Ambiguous composer dropdown overlay side precedence owners/);

  const partial = applyOverlayPrecedencePatch(designSystemDropdown())
    .replace(new RegExp(`/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/`, "g"), "");
  // A bundle whose owners were already swapped but that lost the marker
  // still looks current to the offset owner; it is declined rather than
  // swapped a second time.
  assert.equal(overlayPrecedenceState(partial).kind, "invalid");
  assert.equal(applyOverlayPrecedencePatch(partial), partial);
  // Half a contract is not a contract: the side owner without the offset
  // owner is declined rather than half rewritten.
  const half = designSystemDropdown().replace("(0,I.tk)(e,e9??eu??\"bottom\",", "");
  assert.equal(overlayPrecedenceState(half).kind, "invalid");
  assert.equal(applyOverlayPrecedencePatch(half), half);
});

test("non-dropdown bundles are not modified by the precedence patch", () => {
  const unrelated = "var x=1;function q(e){return e??e?.side??e}";
  assert.equal(overlayPrecedenceState(unrelated).kind, "missing");
  assert.equal(descriptors[1].assetMatch(unrelated), false);
  drainStrategies();
  assert.equal(applyOverlayPrecedencePatch(unrelated), unrelated);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-explicit-side-precedence", strategy: "none" }]);
});

test("the precedence descriptor patches the design-system bundle and leaves other bundles alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-picker-precedence-"));
  try {
    const assetsDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assetsDir, { recursive: true });
    const systemName = "async/222222.22222222.js";
    fs.writeFileSync(path.join(root, "webview", "assets", systemName),
      `/* chunk */var d="data-dropdown-overlay-side";${designSystemDropdown()};`);
    const pickerName = "async/111111.11111111.js";
    fs.writeFileSync(path.join(root, "webview", "assets", pickerName),
      `/* chunk */var x=1;${CURRENT_SIGNED_OWNER};`);
    const unrelatedName = "async/999999.99999999.js";
    fs.writeFileSync(path.join(root, "webview", "assets", unrelatedName), PLAIN_DROPDOWN);

    const report = createPatchReport();
    report.enabledFeatures = ["ui-tweaks"];
    applyWebviewAssetPatchDescriptors(
      root,
      normalizePatchDescriptors([{ ...descriptors[1], sourceKind: "feature", featureId: "ui-tweaks" }]),
      {},
      report,
    );

    const entry = report.patches[0];
    assert.equal(entry.status, "applied");
    assert.deepEqual(entry.strategies,
      [{ group: "model-picker-explicit-side-precedence", strategy: "upstream" }]);
    assert.equal(overlayPrecedenceState(
      fs.readFileSync(path.join(root, "webview", "assets", systemName), "utf8")).kind, "applied");
    assert.equal(fs.readFileSync(path.join(root, "webview", "assets", unrelatedName), "utf8"),
      PLAIN_DROPDOWN);
    // The picker bundle is not this descriptor's business.
    assert.equal(placementState(
      fs.readFileSync(path.join(root, "webview", "assets", pickerName), "utf8")).kind, "current");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the shared composer model picker owner is given the top side", () => {
  const source = `var before=1;${SHARED_MODEL_PICKER_OWNER},after=2;`;
  assert.equal(sharedOwnerState(source).kind, "current");
  drainStrategies();
  const patched = applySharedOwnerPatch(source);
  assert.equal(sharedOwnerState(patched).kind, "applied");
  assert.ok(patched.includes(`side:/*${SHARED_SIDE_MARKER}*/"top",`));
  assert.equal(patchBreaksJavaScriptSyntax(source, patched), false);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-shared-side-top", strategy: "upstream" }]);
  // Only the side property is added.
  assert.equal(patched.replace(`side:/*${SHARED_SIDE_MARKER}*/"top",`, ""), source);
});

test("an already patched shared owner is unchanged and reported as applied", () => {
  const patched = applySharedOwnerPatch(SHARED_MODEL_PICKER_OWNER);
  drainStrategies();
  assert.equal(applySharedOwnerPatch(patched), patched);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-shared-side-top", strategy: "already-applied" }]);
});

test("drifted, ambiguous, and partially patched shared owners are declined", () => {
  const drifted = SHARED_MODEL_PICKER_OWNER.replace("portalContainer:", "portalHost:");
  drainStrategies();
  assert.equal(sharedOwnerState(drifted).kind, "missing");
  assert.equal(descriptors[2].assetMatch(drifted), false);
  assert.equal(applySharedOwnerPatch(drifted), drifted);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-shared-side-top", strategy: "none" }]);

  const ambiguous = SHARED_MODEL_PICKER_OWNER + SHARED_MODEL_PICKER_OWNER;
  assert.equal(sharedOwnerState(ambiguous).kind, "invalid");
  assert.throws(() => descriptors[2].assetMatch(ambiguous),
    /Ambiguous shared composer model picker side owners/);
  assert.equal(applySharedOwnerPatch(ambiguous), ambiguous);

  const partial = SHARED_MODEL_PICKER_OWNER.replace("onOpenChange:eD,",
    `onOpenChange:eD,side:/*${SHARED_SIDE_MARKER}*/"bottom",`);
  assert.equal(sharedOwnerState(partial).kind, "invalid");
  assert.throws(() => descriptors[2].assetMatch(partial),
    /Ambiguous shared composer model picker side owners/);
});

test("unrelated dropdowns are not modified by the shared owner patch", () => {
  assert.equal(sharedOwnerState(PLAIN_DROPDOWN).kind, "missing");
  assert.equal(descriptors[2].assetMatch(PLAIN_DROPDOWN), false);
  drainStrategies();
  assert.equal(applySharedOwnerPatch(PLAIN_DROPDOWN), PLAIN_DROPDOWN);
  assert.deepEqual(drainStrategies(),
    [{ group: "model-picker-shared-side-top", strategy: "none" }]);
});

test("the shared owner descriptor patches the shared bundle and leaves other bundles alone", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "model-picker-shared-"));
  try {
    const assetsDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(assetsDir, { recursive: true });
    const sharedName = "async/333333.33333333.js";
    fs.writeFileSync(path.join(root, "webview", "assets", sharedName),
      `/* chunk */var x=1;${SHARED_MODEL_PICKER_OWNER};`);
    const unrelatedName = "async/999999.99999999.js";
    fs.writeFileSync(path.join(root, "webview", "assets", unrelatedName), PLAIN_DROPDOWN);

    const report = createPatchReport();
    report.enabledFeatures = ["ui-tweaks"];
    applyWebviewAssetPatchDescriptors(
      root,
      normalizePatchDescriptors([{ ...descriptors[2], sourceKind: "feature", featureId: "ui-tweaks" }]),
      {},
      report,
    );

    const entry = report.patches[0];
    assert.equal(entry.status, "applied");
    assert.deepEqual(entry.strategies,
      [{ group: "model-picker-shared-side-top", strategy: "upstream" }]);
    assert.equal(sharedOwnerState(
      fs.readFileSync(path.join(root, "webview", "assets", sharedName), "utf8")).kind, "applied");
    assert.equal(fs.readFileSync(path.join(root, "webview", "assets", unrelatedName), "utf8"),
      PLAIN_DROPDOWN);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the composer picker opens upwards once both halves are applied", () => {
  const shared = applySharedOwnerPatch(SHARED_MODEL_PICKER_OWNER);
  const system = applyOverlayPrecedencePatch(designSystemDropdown());
  // The shared owner now asks for the top side.
  const asked = JSON.parse(
    shared.match(new RegExp(`side:/\\*${SHARED_SIDE_MARKER}\\*/("(?:top|bottom)")`))[1]);
  // The design system resolves the caller's side before the overlay surface.
  const resolved = system.match(
    new RegExp(`([A-Za-z_$][\\w$]*)=/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/` +
      `([A-Za-z_$][\\w$]*)\\?\\?([A-Za-z_$][\\w$]*)\\?\\?([A-Za-z_$][\\w$]*)\\?\\.side`));
  const [, , explicit, overlay, measured] = resolved;
  const choose = new Function(explicit, overlay, measured,
    `return ${explicit}??${overlay}??${measured}?.side;`);
  assert.equal(choose(asked, "bottom", undefined), "top",
    "the composer picker asks for the top side and the overlay surface no longer outranks it");
  assert.equal(choose(undefined, "bottom", undefined), "bottom",
    "a dropdown without a caller side still follows the overlay surface");
});
