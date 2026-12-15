"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { lexicalScope } = require("../../scripts/patches/lib/lexical-bindings.js");

const JS_IDENT = "[A-Za-z_$][\\w$]*";
const PATCH_MARKER = "codexLinuxApiKeyFastTier";
const MODEL_MARKER = "codexLinuxApiKeyServiceTierModel";
const API_KEY_ACCESS = "{fast:!0,ultrafast:!1}";

// rspack chunks have no stable filenames, so every owner is found by content.
// The speed-mode access hook is copied into every chunk that renders a speed
// control; each copy is patched independently.
const GATE_NEEDLES = ["serviceTierAccess:", '"personalAccessToken"===', '"amazonBedrock"==='];
const MODEL_NEEDLES = [
  "hasModelSupportingUltraReasoningEffort",
  "apiKeyDaybreakSupported",
  "codex-auto-review",
];
const RESOLVER_NEEDLES = ["serviceTiers?.find(", "supportsIndependentSpeedModes"];
const FALLBACK_NEEDLES = ["serviceTiers", "iconKind:"];

const FALLBACK_FAST_TIER_HELPER =
  `function ${PATCH_MARKER}(e){return null==e||e.serviceTiers?.length||` +
  `e.${MODEL_MARKER}!==!0?null:{id:"fast",name:"Fast",description:"1.5x speed, increased usage"}}`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function warn(message, patchName) {
  console.warn(`WARN: ${message} - skipping ${patchName}`);
}

function replaceOnce(source, from, to) {
  const index = source.indexOf(from);
  if (index === -1 || source.indexOf(from, index + 1) !== -1) return null;
  return source.slice(0, index) + to + source.slice(index + from.length);
}

function spliceMatch(source, match, replacement) {
  return source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
}

// --- Speed-mode access gate -------------------------------------------------

function serviceTierGatePattern(patched = false) {
  const access = patched
    ? `"apikey"===\\k<auth>&&!\\k<loading>\\?\\{fast:!0,ultrafast:!1\\}:null`
    : "null";
  const memoAuth = patched ? "\\k<auth>" : "\\k<account>";
  return new RegExp(
    // The account-auth verdict is memoized from the host's auth method.
    `(?<method>${JS_IDENT})=(?<host>${JS_IDENT})\\?\\.authMethod;` +
      `(?<cache>${JS_IDENT})\\[0\\]!==\\k<method>\\?\\((?<verdict>${JS_IDENT})=(?<predicate>${JS_IDENT})\\(\\k<method>\\),` +
      `\\k<cache>\\[0\\]=\\k<method>,\\k<cache>\\[1\\]=\\k<verdict>\\):\\k<verdict>=\\k<cache>\\[1\\];` +
      `let (?<account>${JS_IDENT})=\\k<verdict>,(?<auth>${JS_IDENT})=\\k<host>\\?\\.authMethod\\?\\?null;[\\s\\S]{0,500}?` +
      `(?<loading>${JS_IDENT})=!!\\k<host>\\?\\.isLoading\\|\\|\\k<account>&&${JS_IDENT};` +
      `\\k<cache>\\[5\\]!==(?<requirements>${JS_IDENT})\\|\\|\\k<cache>\\[6\\]!==\\k<loading>` +
      `\\|\\|\\k<cache>\\[7\\]!==${memoAuth}\\?` +
      `\\((?<result>${JS_IDENT})=\\k<account>&&!\\k<loading>&&null!=\\k<requirements>` +
      `\\?(?<resolver>\\(0,${JS_IDENT}\\.${JS_IDENT}\\)|${JS_IDENT}(?:\\.${JS_IDENT})?)\\(\\k<requirements>\\):${access},` +
      `\\k<cache>\\[5\\]=\\k<requirements>,\\k<cache>\\[6\\]=\\k<loading>,\\k<cache>\\[7\\]=${memoAuth},` +
      `\\k<cache>\\[8\\]=\\k<result>\\):\\k<result>=\\k<cache>\\[8\\];` +
      `let (?<output>${JS_IDENT})=\\k<result>;return[\\s\\S]{0,300}?` +
      `serviceTierAccess:\\k<output>,isLoading:\\k<loading>,retry:`,
    "g",
  );
}

// The predicate must still mean "signed-in account auth": only those hosts
// receive upstream account requirements, and API keys must stay outside it.
// Factories reuse minified names, so the declaration is the one the gate's own
// call reaches, never a same-named function elsewhere in the chunk.
function accountAuthPredicate(source, match) {
  const { predicate, method } = match.groups;
  const call = match.index + match[0].indexOf(`=${predicate}(${method}),`) + 1;
  const factory = rspackModules(source).find(({ start, end }) => start < call && call < end);
  const declared = factory && lexicalScope(source, factory.start, factory.params)?.declaration(predicate, call);
  if (declared == null) return false;
  const declaration = new RegExp(
    `^${escapeRegExp(predicate)}\\((${JS_IDENT})\\)\\{return"chatgpt"===\\1\\|\\|` +
      `"personalAccessToken"===\\1\\|\\|"amazonBedrock"===\\1\\}`,
  );
  return source.endsWith("function ", declared) && declaration.test(source.slice(declared, declared + 200));
}

function serviceTierGateState(source) {
  const owned = (match) => accountAuthPredicate(source, match);
  const current = [...source.matchAll(serviceTierGatePattern())].filter(owned);
  const patched = [...source.matchAll(serviceTierGatePattern(true))].filter(owned);
  if (current.length === 1 && patched.length === 0) return { kind: "current", match: current[0] };
  if (current.length === 0 && patched.length === 1) return { kind: "patched", match: patched[0] };
  return { kind: current.length + patched.length === 0 ? "missing" : "invalid" };
}

function applyApiKeyServiceTierGatePatch(source) {
  const state = serviceTierGateState(source);
  if (state.kind === "patched") return source;
  if (state.kind === "current") {
    const { account, auth, loading, result, cache, requirements, resolver } = state.match.groups;
    // Keep account entitlements intact. The memo is keyed by the auth method
    // instead of the account boolean: API-key and other non-account hosts
    // share the same false account-auth value.
    let replacement = replaceOnce(
      state.match[0],
      `${result}=${account}&&!${loading}&&null!=${requirements}?${resolver}(${requirements}):null,`,
      `${result}=${account}&&!${loading}&&null!=${requirements}?${resolver}(${requirements}):` +
        `"apikey"===${auth}&&!${loading}?${API_KEY_ACCESS}:null,`,
    );
    replacement = replacement && replaceOnce(replacement, `${cache}[7]!==${account}?`, `${cache}[7]!==${auth}?`);
    replacement = replacement && replaceOnce(replacement, `,${cache}[7]=${account},`, `,${cache}[7]=${auth},`);
    if (replacement != null) {
      const patched = spliceMatch(source, state.match, replacement);
      if (serviceTierGateState(patched).kind === "patched") return patched;
    }
  }
  warn(
    state.kind === "invalid"
      ? "Service tier auth gate is ambiguous or partially patched"
      : "Could not find service tier auth gate",
    "API key service tier gate patch",
  );
  return source;
}

// --- Model catalog marker ----------------------------------------------------

function modelListPattern(patched = false) {
  const marker = patched ? `,${MODEL_MARKER}:"apikey"===\\2` : "";
  return new RegExp(
    // Only the signed 26.1209 model list mapping is supported: the auto-modes
    // flag sits between the auth method and the reasoning-effort parameters.
    // The superseded 26.1201/26.1204 headers (with or without the
    // available-models allowlist, configured catalog, custom-provider and
    // hidden-model parameters, or without the auto-modes flag) fail closed.
    `(function(?: ${JS_IDENT})?\\(\\{additionalAvailableModels:${JS_IDENT},apiKeyDaybreakSupported:${JS_IDENT}=!1,` +
      `authMethod:(${JS_IDENT}),autoModesEnabled:${JS_IDENT}=!1,` +
      `enabledReasoningEfforts:${JS_IDENT},includeUltraReasoningEffort:${JS_IDENT},models:${JS_IDENT}\\}\\)` +
      `\\{[\\s\\S]{0,2400}?[,;]${JS_IDENT}=\\{\\.\\.\\.${JS_IDENT},supportedReasoningEfforts:${JS_IDENT}${marker})(\\})` +
      `(?=[\\s\\S]{0,1200}?hasModelSupportingUltraReasoningEffort)`,
    "g",
  );
}

function modelListState(source) {
  const current = [...source.matchAll(modelListPattern())];
  const patched = [...source.matchAll(modelListPattern(true))];
  const markers = source.split(`${MODEL_MARKER}:`).length - 1;
  if (current.length === 1 && patched.length === 0 && markers === 0) return { kind: "current", match: current[0] };
  if (current.length === 0 && patched.length === 1 && markers === 1) return { kind: "patched", match: patched[0] };
  return { kind: current.length + patched.length + markers === 0 ? "missing" : "invalid" };
}

function applyApiKeyModelMarkerPatch(source) {
  const state = modelListState(source);
  if (state.kind === "patched") return source;
  if (state.kind === "current") {
    const [, prefix, authMethodVar, suffix] = state.match;
    const patched = spliceMatch(
      source,
      state.match,
      `${prefix},${MODEL_MARKER}:"apikey"===${authMethodVar}${suffix}`,
    );
    if (modelListState(patched).kind === "patched") return patched;
  }
  warn(
    state.kind === "invalid" ? "Model list mapping is ambiguous or partially patched" : "Could not find model list mapping",
    "API key model service tier marker patch",
  );
  return source;
}

// --- Service tier resolver ---------------------------------------------------

function serviceTierResolverPattern() {
  return new RegExp(
    `(?<helper>${escapeRegExp(FALLBACK_FAST_TIER_HELPER)})?` +
      `function (?<name>${JS_IDENT})\\((?<model>${JS_IDENT}),(?<tier>${JS_IDENT})\\)\\{return ` +
      `null==\\k<tier>\\?null:\\k<tier>===(?:"fast"|(?<fastConst>${JS_IDENT}))` +
      `\\?(?<findFast>${JS_IDENT})\\(\\k<model>\\)(?<fallback>\\?\\?${PATCH_MARKER}\\(\\k<model>\\))?:` +
      `\\k<model>\\?\\.serviceTiers\\?\\.find\\((?<item>${JS_IDENT})=>\\k<item>\\.id===\\k<tier>\\)\\?\\?null\\}`,
    "g",
  );
}

function resolverOwnsFastConstant(source, match) {
  const { fastConst, findFast } = match.groups;
  const before = source.slice(Math.max(0, match.index - 3000), match.index);
  if (fastConst != null &&
      !new RegExp(`(?:let |,)${escapeRegExp(fastConst)}="fast"[,;]`).test(before)) {
    return false;
  }
  const after = source.slice(match.index, match.index + match[0].length + 400);
  return new RegExp(
    `function ${escapeRegExp(findFast)}\\((${JS_IDENT})\\)\\{return \\1\\?\\.serviceTiers\\?\\.find\\(`,
  ).test(after);
}

function serviceTierResolverState(source) {
  const matches = [...source.matchAll(serviceTierResolverPattern())]
    .filter((match) => resolverOwnsFastConstant(source, match));
  if (matches.length !== 1) return { kind: matches.length === 0 ? "missing" : "invalid" };
  const [match] = matches;
  const { helper, fallback } = match.groups;
  if (helper != null && fallback != null) return { kind: "patched", match };
  if (helper == null && fallback == null) return { kind: "current", match };
  return { kind: "invalid" };
}

function applyApiKeyServiceTierResolverPatch(source) {
  const state = serviceTierResolverState(source);
  if (state.kind === "patched") return source;
  if (state.kind === "current") {
    const { model, findFast } = state.match.groups;
    const replacement = replaceOnce(
      state.match[0],
      `?${findFast}(${model}):`,
      `?${findFast}(${model})??${PATCH_MARKER}(${model}):`,
    );
    if (replacement != null) {
      // The helper is declared next to the resolver, inside the same webpack
      // module factory, so it never relies on another module's scope.
      const patched = spliceMatch(source, state.match, FALLBACK_FAST_TIER_HELPER + replacement);
      if (serviceTierResolverState(patched).kind === "patched") return patched;
    }
  }
  warn(
    state.kind === "invalid"
      ? "Service tier resolver is ambiguous or partially patched"
      : "Could not find service tier resolver",
    "API key service tier resolver patch",
  );
  return source;
}

// --- Speed option list for the active model ----------------------------------

function fallbackOptionsPattern() {
  return new RegExp(
    `(?<helper>${escapeRegExp(FALLBACK_FAST_TIER_HELPER)})?` +
      `function(?: (?<wrapper>${JS_IDENT}))?\\((?<model>${JS_IDENT})\\)\\{` +
      `(?<inlineHelper>${escapeRegExp(FALLBACK_FAST_TIER_HELPER)})?return (?<options>${JS_IDENT})` +
      `\\(\\k<model>\\?\\.model,(?:\\k<model>\\?\\.serviceTiers|(?<fallback>\\k<model>\\?\\.serviceTiers\\?\\.length` +
      `\\?\\k<model>\\.serviceTiers:\\[${PATCH_MARKER}\\(\\k<model>\\)\\]\\.filter\\(Boolean\\)))\\)\\}`,
    "g",
  );
}

function optionsOwner(source, optionsVar) {
  // The option builder prepends the Standard option and maps every advertised
  // tier into a picker option that keeps the tier object as `tier`. Official
  // 26.1209 moved that option object out of the map callback into a separate
  // item builder, so the item builder is part of the contract.
  const pattern = new RegExp(
    `function ${escapeRegExp(optionsVar)}\\(${JS_IDENT},(${JS_IDENT})\\)\\{return\\[${JS_IDENT},` +
      `\\.\\.\\.\\(\\1\\?\\?\\[\\]\\)\\.map\\((${JS_IDENT})=>(${JS_IDENT})\\(${JS_IDENT},\\2\\)\\)\\]\\}` +
      `[\\s\\S]{0,600}?function \\3\\(${JS_IDENT},(${JS_IDENT})\\)\\{[\\s\\S]{0,1600}?` +
      `iconKind:${JS_IDENT},label:[\\s\\S]{0,400}?tier:\\4,value:\\4\\.id\\}\\}`,
    "g",
  );
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : null;
}

function fallbackFastTierState(source) {
  const wrappers = [...source.matchAll(fallbackOptionsPattern())];
  if (wrappers.length === 0) return { kind: "missing" };
  const factories = rspackModules(source);
  const factoryAt = index => factories.find(({ start, end }) => start < index && index < end);
  const matches = wrappers
    .filter((match) => {
      const owner = optionsOwner(source, match.groups.options);
      if (owner == null) return false;
      const ownerFactory = factoryAt(owner.index);
      const wrapperFactory = factoryAt(match.index);
      if (source.includes("__webpack_modules__=") && (ownerFactory == null || wrapperFactory == null)) return false;
      return ownerFactory === wrapperFactory;
    });
  if (matches.length !== 1) return { kind: matches.length === 0 ? "missing" : "invalid" };
  const [match] = matches;
  const { helper, inlineHelper, fallback } = match.groups;
  if ((helper != null) !== (inlineHelper != null) && fallback != null) return { kind: "patched", match };
  if (helper == null && inlineHelper == null && fallback == null) return { kind: "current", match };
  return { kind: "invalid" };
}

function applyFallbackFastTierPatch(source) {
  const state = fallbackFastTierState(source);
  if (state.kind === "patched") return source;
  if (state.kind === "current") {
    const { model, wrapper } = state.match.groups;
    let replacement = replaceOnce(
      state.match[0],
      `${model}?.model,${model}?.serviceTiers)}`,
      `${model}?.model,${model}?.serviceTiers?.length?${model}.serviceTiers:` +
        `[${PATCH_MARKER}(${model})].filter(Boolean))}`,
    );
    if (replacement != null) {
      replacement = wrapper == null
        ? replaceOnce(replacement, `function(${model}){return `, `function(${model}){${FALLBACK_FAST_TIER_HELPER}return `)
        : FALLBACK_FAST_TIER_HELPER + replacement;
    }
    if (replacement != null) {
      const patched = spliceMatch(source, state.match, replacement);
      if (fallbackFastTierState(patched).kind === "patched") return patched;
    }
  }
  warn(
    state.kind === "invalid"
      ? "Service tier option helpers are ambiguous or partially patched"
      : "Could not find service tier option helpers",
    "API key fallback fast tier patch",
  );
  return source;
}

function applyApiKeyServiceTierPatch(source) {
  return applyFallbackFastTierPatch(
    applyApiKeyServiceTierResolverPatch(
      applyApiKeyModelMarkerPatch(applyApiKeyServiceTierGatePatch(source)),
    ),
  );
}

function applyCurrentGatePatch(source) {
  const gateAlreadyPatched = serviceTierGateState(source).kind === "patched";
  const gateCandidate = gateAlreadyPatched ? source : applyApiKeyServiceTierGatePatch(source);
  const gateReady = gateAlreadyPatched || gateCandidate !== source;

  if (gateAlreadyPatched) {
    recordStrategy("api-key-service-tier-gate", "already-applied");
    return gateCandidate;
  }
  if (gateReady) {
    recordStrategy("api-key-service-tier-gate", "upstream");
    return gateCandidate;
  }
  recordStrategy("api-key-service-tier-gate", "none");
  return gateCandidate;
}

function applyCurrentModelPatch(source) {
  const modelAlreadyPatched = modelListState(source).kind === "patched";
  const modelCandidate = modelAlreadyPatched ? source : applyApiKeyModelMarkerPatch(source);
  const modelReady = modelAlreadyPatched || modelCandidate !== source;

  if (modelAlreadyPatched) {
    recordStrategy("api-key-service-tier-model", "already-applied");
    return modelCandidate;
  }
  if (modelReady) {
    recordStrategy("api-key-service-tier-model", "upstream");
    return modelCandidate;
  }
  recordStrategy("api-key-service-tier-model", "none");
  return modelCandidate;
}

function applyCurrentResolverPatch(source) {
  const resolverState = serviceTierResolverState(source);
  const resolverCandidate = resolverState.kind === "patched"
    ? source
    : applyApiKeyServiceTierResolverPatch(source);
  const resolverReady = resolverState.kind === "patched" || resolverCandidate !== source;

  if (resolverState.kind === "patched") {
    recordStrategy("api-key-service-tier-resolver", "already-applied");
    return resolverCandidate;
  }
  if (resolverReady) {
    recordStrategy("api-key-service-tier-resolver", "upstream");
    return resolverCandidate;
  }
  recordStrategy("api-key-service-tier-resolver", "none");
  warn("Could not identify current service tier resolver", "API key service tier resolver patch");
  return resolverCandidate;
}

function applyCurrentFallbackFastTierPatch(source) {
  if (fallbackFastTierState(source)?.kind === "patched") {
    recordStrategy("api-key-service-tier-fallback", "already-applied");
    return source;
  }
  if (
    !source.includes(PATCH_MARKER) &&
    !source.includes("serviceTiers")
  ) {
    warn("Could not identify current service tier option helpers", "API key fallback fast tier patch");
  }
  const patched = applyFallbackFastTierPatch(source);
  recordStrategy("api-key-service-tier-fallback", patched === source ? "none" : "upstream");
  return patched;
}
const descriptors = [
  {
    id: "api-key-service-tier-gate",
    phase: "webview-asset",
    order: 20600,
    ciPolicy: "optional",
    assetNeedles: GATE_NEEDLES,
    missingDescription: "current API key service tier gate bundle",
    skipDescription: "API key service tier gate patch",
    apply: applyCurrentGatePatch,
  },
  {
    id: "api-key-service-tier-model",
    phase: "webview-asset",
    order: 20605,
    ciPolicy: "optional",
    assetNeedles: MODEL_NEEDLES,
    missingDescription: "current API key service tier model bundle",
    skipDescription: "API key model service tier marker patch",
    apply: applyCurrentModelPatch,
  },
  {
    id: "api-key-service-tier-resolver",
    phase: "webview-asset",
    order: 20608,
    ciPolicy: "optional",
    assetNeedles: RESOLVER_NEEDLES,
    missingDescription: "current API key service tier resolver bundle",
    skipDescription: "API key service tier resolver patch",
    apply: applyCurrentResolverPatch,
  },
  {
    id: "api-key-service-tier-fallback",
    phase: "webview-asset",
    order: 20610,
    ciPolicy: "optional",
    assetNeedles: FALLBACK_NEEDLES,
    assetMatch: source => ["current", "patched"].includes(fallbackFastTierState(source).kind),
    missingDescription: "current API key service tier fallback bundle",
    skipDescription: "API key fallback fast tier patch",
    apply: applyCurrentFallbackFastTierPatch,
  },
];

module.exports = {
  FALLBACK_FAST_TIER_HELPER,
  applyApiKeyModelMarkerPatch,
  applyApiKeyServiceTierGatePatch,
  applyApiKeyServiceTierResolverPatch,
  applyFallbackFastTierPatch,
  descriptors,
  fallbackFastTierState,
  serviceTierGateState,
  serviceTierResolverState,
};
