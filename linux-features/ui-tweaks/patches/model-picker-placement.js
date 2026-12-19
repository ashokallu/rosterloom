"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

// The signed upstream composer renders its merged model list and
// reasoning-effort picker through one design-system dropdown. Two different
// owners render that dropdown:
//
//   * The per-surface owners keep their own copy of the wrapper in a lazily
//     loaded rspack chunk and already pass a `side` prop down. The first
//     patch below turns that prop into "top" when the caller does not force
//     a side of its own.
//   * The composer does not use those owners. It renders the shared model
//     picker owner, which lives in one chunk and is used by every surface.
//     That owner passes no `side` prop at all, so the design system fell
//     back to its "bottom" default. The third patch below gives the shared
//     owner the same "top" preference.
//
// The design system does not take the caller's prop as the final word. The
// composer marks its dropdown overlay surface with `data-dropdown-overlay-side`,
// and the overlay surface outranks the prop, so the picker still opened
// downwards even with the side patches applied. The second patch below puts
// the caller's prop first; only the model picker passes one, so every other
// dropdown keeps the overlay surface's choice.
//
// These popovers sit above content the user is looking at (ACP agents, usage
// stats) and are easily taller than the space below a bottom-docked composer,
// so the design system clamps them to the remaining viewport and scrolls them
// in place. Declaring the preferred side "top" lets the design system place
// the full picker above the composer when the viewport has room, while its
// collision handling still keeps a popover that cannot fit above inside the
// viewport by choosing the opposite side and bounding the available height.
//
// Each owner is matched by its complete dropdown property contract, so an
// unrelated design-system dropdown does not match.
const PLACEMENT_MARKER = "codex-linux-model-picker-prefer-top";
const JS_IDENT = "[A-Za-z_$][\\w$]*";
const PICKER_TRIGGER_PREFIX =
  `\\(0,(${JS_IDENT})\\.jsx\\)\\((${JS_IDENT})\\.${JS_IDENT},\\{portalContainer:${JS_IDENT},` +
  `submenuLabel:${JS_IDENT},submenuTriggerRef:${JS_IDENT},guide:${JS_IDENT},` +
  `align:${JS_IDENT},` +
  `alignOffset:${JS_IDENT},contentClassName:${JS_IDENT},contentRef:${JS_IDENT},` +
  `disabled:${JS_IDENT},onCloseAutoFocus:${JS_IDENT},onEscapeKeyDown:${JS_IDENT},` +
  `onOpenChange:${JS_IDENT},open:${JS_IDENT},`;
const PICKER_TRIGGER_SUFFIX =
  `sideOffset:${JS_IDENT},triggerButton:${JS_IDENT},children:`;

function warn(message, label = "model picker placement") {
  console.warn(`WARN: ${message} - skipping ui-tweaks ${label} patch`);
}

function currentPlacementPattern() {
  return new RegExp(PICKER_TRIGGER_PREFIX + `side:(${JS_IDENT}),` + PICKER_TRIGGER_SUFFIX, "g");
}

function appliedPlacementPattern() {
  return new RegExp(
    PICKER_TRIGGER_PREFIX +
      `side:/\\*${PLACEMENT_MARKER}\\*/(${JS_IDENT})\\?\\?"top",` +
      PICKER_TRIGGER_SUFFIX,
    "g",
  );
}

// The current owner exists exactly once in a bundle. A bundle that carries the
// patcher's marker but not the complete owner contract was only partially
// rewritten and must not be treated as ours.
function placementState(source) {
  const current = [...source.matchAll(currentPlacementPattern())];
  const applied = [...source.matchAll(appliedPlacementPattern())];
  if (current.length === 1 && applied.length === 0) {
    return { kind: "current", match: current[0] };
  }
  if (current.length === 0 && applied.length === 1) {
    return { kind: "applied", match: applied[0] };
  }
  if (current.length === 0 && applied.length === 0) {
    return source.includes(PLACEMENT_MARKER) ? { kind: "invalid", current: 0, applied: 0 } : { kind: "missing" };
  }
  return { kind: "invalid", current: current.length, applied: applied.length };
}

function hasPlacementOwner(source) {
  const state = placementState(source);
  if (state.kind === "current" || state.kind === "applied") return true;
  if (state.kind === "missing") return false;
  throw new Error(
    `Ambiguous composer model picker placement owners: ` +
      `${state.current} current, ${state.applied} applied`,
  );
}

function applyPlacementPatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string");
      recordStrategy("model-picker-prefer-upward-placement", "none");
      return source;
    }
    const state = placementState(source);
    if (state.kind === "applied") {
      recordStrategy("model-picker-prefer-upward-placement", "already-applied");
      return source;
    }
    if (state.kind !== "current") {
      if (context.warnOnMissingMarkers === true) {
        warn(state.kind === "invalid"
          ? `Found ${state.current} current and ${state.applied} applied composer model picker placement owners`
          : "Could not find the current composer model picker placement owner");
      }
      recordStrategy("model-picker-prefer-upward-placement", "none");
      return source;
    }
    const match = state.match;
    const sideExpression = match[3];
    const replacement = match[0].replace(
      `side:${sideExpression},`,
      `side:/*${PLACEMENT_MARKER}*/${sideExpression}??"top",`,
    );
    const patched = source.slice(0, match.index) + replacement +
      source.slice(match.index + match[0].length);
    if (placementState(patched).kind !== "applied") {
      warn("Composer model picker placement patch did not produce one coherent applied contract");
      recordStrategy("model-picker-prefer-upward-placement", "none");
      return source;
    }
    recordStrategy("model-picker-prefer-upward-placement", "upstream");
    return patched;
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    recordStrategy("model-picker-prefer-upward-placement", "none");
    return source;
  }
}

// The design system resolves the side a dropdown opens on from three sources:
// the side the surrounding overlay surface asks for, the side the last
// measurement produced, and the `side` prop the caller passed. The prop comes
// last, so the overlay surface wins whenever it has an opinion. The composer
// gives its dropdown overlay surface the opinion "bottom", which is why the
// picker opened downwards even with the preferred side set to "top".
//
// These two expressions are the whole contract. The first one is the side the
// dropdown content is rendered on; the second one is the side the gap to the
// overlay surface is measured from. Both have to move together, or the
// dropdown would render on one side and measure its gap on the other.
const OVERLAY_PRECEDENCE_MARKER = "codex-linux-model-picker-explicit-side-wins";
const EXPLICIT_SIDE_CURRENT = new RegExp(
  `(?<target>${JS_IDENT})=(?<overlay>${JS_IDENT})\\?\\?(?<measured>${JS_IDENT})\\?\\.side\\?\\?(?<explicit>${JS_IDENT})`,
  "g",
);
const EXPLICIT_SIDE_APPLIED = new RegExp(
  `(?<target>${JS_IDENT})=/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/(?<explicit>${JS_IDENT})\\?\\?(?<overlay>${JS_IDENT})\\?\\?(?<measured>${JS_IDENT})\\?\\.side`,
  "g",
);
// Official 26.1209 ships two copies of the dropdown owner. One measures the
// gap through an imported helper and double-quoted literals, the other through
// a directly bound helper and template literals, so the call shape and the
// literal quoting are both part of the contract.
const OVERLAY_OFFSET_CURRENT = new RegExp(
  `(?<callee>(?:\\(\\d+,${JS_IDENT}\\.[A-Za-z_$][\\w$]*\\)|${JS_IDENT}))` +
    `\\((?<trigger>${JS_IDENT}),(?<overlay>${JS_IDENT})\\?\\?(?<explicit>${JS_IDENT})\\?\\?` +
    `(?<fallback>"bottom"|\`bottom\`),`,
  "g",
);
const OVERLAY_OFFSET_APPLIED = new RegExp(
  `(?<callee>(?:\\(\\d+,${JS_IDENT}\\.[A-Za-z_$][\\w$]*\\)|${JS_IDENT}))` +
    `\\((?<trigger>${JS_IDENT}),/\\*${OVERLAY_PRECEDENCE_MARKER}\\*/(?<explicit>${JS_IDENT})\\?\\?(?<overlay>${JS_IDENT})\\?\\?` +
    `(?<fallback>"bottom"|\`bottom\`),`,
  "g",
);

// The precedence owner exists exactly once per design-system bundle. A bundle
// that carries the patcher's marker but not the complete owner contract was
// only partially rewritten and must not be treated as ours.
function overlayPrecedenceState(source) {
  const current = [...source.matchAll(EXPLICIT_SIDE_CURRENT)];
  const applied = [...source.matchAll(EXPLICIT_SIDE_APPLIED)];
  const offsetCurrent = [...source.matchAll(OVERLAY_OFFSET_CURRENT)];
  const offsetApplied = [...source.matchAll(OVERLAY_OFFSET_APPLIED)];
  if (current.length === 1 && applied.length === 0 &&
      offsetCurrent.length === 1 && offsetApplied.length === 0) {
    return { kind: "current", match: current[0], offset: offsetCurrent[0] };
  }
  if (current.length === 0 && applied.length === 1 &&
      offsetCurrent.length === 0 && offsetApplied.length === 1) {
    return { kind: "applied", match: applied[0], offset: offsetApplied[0] };
  }
  if (current.length === 0 && applied.length === 0 &&
      offsetCurrent.length === 0 && offsetApplied.length === 0) {
    return source.includes(OVERLAY_PRECEDENCE_MARKER)
      ? { kind: "invalid", current: 0, applied: 0 }
      : { kind: "missing" };
  }
  return {
    kind: "invalid",
    current: current.length,
    applied: applied.length,
    offsetCurrent: offsetCurrent.length,
    offsetApplied: offsetApplied.length,
  };
}

function hasOverlayPrecedenceOwner(source) {
  const state = overlayPrecedenceState(source);
  if (state.kind === "current" || state.kind === "applied") return true;
  if (state.kind === "missing") return false;
  throw new Error(
    `Ambiguous composer dropdown overlay side precedence owners: ` +
      `${state.current} current, ${state.applied} applied, ` +
      `${state.offsetCurrent ?? 0} current offsets, ${state.offsetApplied ?? 0} applied offsets`,
  );
}

function applyOverlayPrecedencePatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string", "model picker overlay side precedence");
      recordStrategy("model-picker-explicit-side-precedence", "none");
      return source;
    }
    const state = overlayPrecedenceState(source);
    if (state.kind === "applied") {
      recordStrategy("model-picker-explicit-side-precedence", "already-applied");
      return source;
    }
    if (state.kind !== "current") {
      if (context.warnOnMissingMarkers === true) {
        warn(state.kind === "invalid"
          ? `Found ${state.current} current and ${state.applied} applied composer dropdown overlay side precedence owners`
          : "Could not find the current composer dropdown overlay side precedence owner",
        "model picker overlay side precedence");
      }
      recordStrategy("model-picker-explicit-side-precedence", "none");
      return source;
    }
    const side = state.match.groups;
    const offset = state.offset.groups;
    // Both owners are rewritten from the original offsets, furthest first, so
    // one rewrite cannot move the other out from under its index.
    const edits = [
      {
        start: state.match.index,
        end: state.match.index + state.match[0].length,
        text: `${side.target}=/*${OVERLAY_PRECEDENCE_MARKER}*/${side.explicit}??${side.overlay}??${side.measured}?.side`,
      },
      {
        start: state.offset.index,
        end: state.offset.index + state.offset[0].length,
        text: `${offset.callee}(${offset.trigger},/*${OVERLAY_PRECEDENCE_MARKER}*/${offset.explicit}??${offset.overlay}??${offset.fallback},`,
      },
    ].sort((left, right) => right.start - left.start);
    let patched = source;
    for (const edit of edits) {
      patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
    }
    if (overlayPrecedenceState(patched).kind !== "applied") {
      warn("Composer dropdown overlay side precedence patch did not produce one coherent applied contract",
        "model picker overlay side precedence");
      recordStrategy("model-picker-explicit-side-precedence", "none");
      return source;
    }
    recordStrategy("model-picker-explicit-side-precedence", "upstream");
    return patched;
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
      "model picker overlay side precedence");
    recordStrategy("model-picker-explicit-side-precedence", "none");
    return source;
  }
}

// The composer does not render the picker through those per-surface owners.
// It renders the shared model picker owner, which lives in one chunk and is
// used by every surface. That owner passes no `side` prop at all, so the
// design system falls back to the overlay surface's "bottom" and the composer
// picker opens downwards no matter what the per-surface owners ask for.
//
// This owner is matched by its own complete dropdown property contract: the
// picker menu label, its aria label, the trigger ref, the icon, the alignment,
// the picker content class, the portal container, the content style and the
// surrounding open/close handlers. Only the shared model picker owner carries
// that combination, so an unrelated design-system dropdown does not match.
const SHARED_SIDE_MARKER = "codex-linux-model-picker-shared-side-top";
const MEMBER_EXPR = "[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*";
const SHARED_OWNER_PREFIX =
  `\\.${JS_IDENT},\\{submenuLabel:${MEMBER_EXPR},submenuAriaLabel:${MEMBER_EXPR},` +
  `submenuTriggerRef:${MEMBER_EXPR},guide:${MEMBER_EXPR},` +
  // Official 26.1204 passes an explicit side offset after the alignment.
  `align:${MEMBER_EXPR},(?:sideOffset:${MEMBER_EXPR},)?` +
  `contentClassName:${MEMBER_EXPR},contentRef:${MEMBER_EXPR},` +
  `portalContainer:${MEMBER_EXPR},contentStyle:${MEMBER_EXPR},disabled:${MEMBER_EXPR},` +
  `open:${MEMBER_EXPR},` +
  // Official 26.1215 forwards capture handlers before triggerButton.
  `(?:onContentKeyDownCapture:${MEMBER_EXPR},)?(?:onContentPointerDownCapture:${MEMBER_EXPR},)?` +
  `triggerButton:${MEMBER_EXPR},onCloseAutoFocus:${MEMBER_EXPR},` +
  `onEscapeKeyDown:${MEMBER_EXPR},onInteractOutside:${MEMBER_EXPR},` +
  `onOpenChange:${MEMBER_EXPR},`;
const SHARED_OWNER_SUFFIX = "children:";

function currentSharedOwnerPattern() {
  return new RegExp(SHARED_OWNER_PREFIX + SHARED_OWNER_SUFFIX, "g");
}

function appliedSharedOwnerPattern() {
  return new RegExp(
    SHARED_OWNER_PREFIX + `side:/\\*${SHARED_SIDE_MARKER}\\*/"top",` + SHARED_OWNER_SUFFIX,
    "g",
  );
}

// The shared owner exists exactly once in the bundle that carries it. A bundle
// that carries the patcher's marker but not the complete owner contract was
// only partially rewritten and must not be treated as ours.
function sharedOwnerState(source) {
  const current = [...source.matchAll(currentSharedOwnerPattern())];
  const applied = [...source.matchAll(appliedSharedOwnerPattern())];
  if (current.length === 1 && applied.length === 0) {
    return { kind: "current", match: current[0] };
  }
  if (current.length === 0 && applied.length === 1) {
    return { kind: "applied", match: applied[0] };
  }
  if (current.length === 0 && applied.length === 0) {
    return source.includes(SHARED_SIDE_MARKER) ? { kind: "invalid", current: 0, applied: 0 } : { kind: "missing" };
  }
  return { kind: "invalid", current: current.length, applied: applied.length };
}

function hasSharedOwner(source) {
  const state = sharedOwnerState(source);
  if (state.kind === "current" || state.kind === "applied") return true;
  if (state.kind === "missing") return false;
  throw new Error(
    `Ambiguous shared composer model picker side owners: ` +
      `${state.current} current, ${state.applied} applied`,
  );
}

function applySharedOwnerPatch(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string", "shared model picker side");
      recordStrategy("model-picker-shared-side-top", "none");
      return source;
    }
    const state = sharedOwnerState(source);
    if (state.kind === "applied") {
      recordStrategy("model-picker-shared-side-top", "already-applied");
      return source;
    }
    if (state.kind !== "current") {
      if (context.warnOnMissingMarkers === true) {
        warn(state.kind === "invalid"
          ? `Found ${state.current} current and ${state.applied} applied shared composer model picker side owners`
          : "Could not find the current shared composer model picker side owner",
        "shared model picker side");
      }
      recordStrategy("model-picker-shared-side-top", "none");
      return source;
    }
    const match = state.match;
    const replacement = match[0].replace(
      SHARED_OWNER_SUFFIX,
      `side:/*${SHARED_SIDE_MARKER}*/"top",${SHARED_OWNER_SUFFIX}`,
    );
    const patched = source.slice(0, match.index) + replacement +
      source.slice(match.index + match[0].length);
    if (sharedOwnerState(patched).kind !== "applied") {
      warn("Shared composer model picker side patch did not produce one coherent applied contract",
        "shared model picker side");
      recordStrategy("model-picker-shared-side-top", "none");
      return source;
    }
    recordStrategy("model-picker-shared-side-top", "upstream");
    return patched;
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
      "shared model picker side");
    recordStrategy("model-picker-shared-side-top", "none");
    return source;
  }
}

const descriptors = [
  {
    id: "model-picker-prefer-upward-placement",
    phase: "webview-asset",
    order: 20_798.5,
    ciPolicy: "optional",
    // Each per-surface owner carries its own copy of the contract in a lazily
    // loaded async chunk; patch all of them and fail closed on a bundle whose
    // owner contract is ambiguous or partially patched.
    pattern: /\.js$/,
    assetNeedles: ["submenuTriggerRef:", "{portalContainer:"],
    assetMatch: (source) => hasPlacementOwner(source),
    allowMultipleAssets: true,
    missingDescription: "composer model picker placement owner",
    skipDescription: "ui-tweaks model picker upward placement patch",
    apply: (source, context = {}) =>
      applyPlacementPatch(source, { ...context, warnOnMissingMarkers: true }),
  },
  {
    id: "model-picker-explicit-side-precedence",
    phase: "webview-asset",
    order: 20_798.6,
    ciPolicy: "optional",
    // The design system ships one copy of the side-resolution contract per
    // bundle that carries the dropdown owner. Patch each of them and fail
    // closed on a bundle whose contract is ambiguous or partially patched.
    pattern: /\.js$/,
    assetNeedles: ["data-dropdown-overlay-side", "?.side??"],
    assetMatch: (source) => hasOverlayPrecedenceOwner(source),
    allowMultipleAssets: true,
    missingDescription: "composer dropdown overlay side precedence owner",
    skipDescription: "ui-tweaks model picker explicit side precedence patch",
    apply: (source, context = {}) =>
      applyOverlayPrecedencePatch(source, { ...context, warnOnMissingMarkers: true }),
  },
  {
    id: "model-picker-shared-side-top",
    phase: "webview-asset",
    order: 20_798.7,
    ciPolicy: "optional",
    // The shared composer model picker owner lives in one chunk and carries one
    // copy of the contract. Patch it there and fail closed on a bundle whose
    // contract is ambiguous or partially patched.
    pattern: /\.js$/,
    assetNeedles: ["submenuAriaLabel:", "portalContainer:", "submenuTriggerRef:"],
    assetMatch: (source) => hasSharedOwner(source),
    allowMultipleAssets: true,
    missingDescription: "shared composer model picker side owner",
    skipDescription: "ui-tweaks model picker shared side patch",
    apply: (source, context = {}) =>
      applySharedOwnerPatch(source, { ...context, warnOnMissingMarkers: true }),
  },
];

module.exports = {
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
};
