"use strict";

const {
  escapeRegExp,
  findMatchingBrace,
} = require("../../scripts/patches/lib/minified-js.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const IDENT = "[A-Za-z_$][\\w$]*";
const PATCH_MARKER = "codexLinuxApiKeyModelVisibility";
const STRATEGY_GROUP = "api-key-model-visibility-ui";
// Official 26.1204 dropped the `useHiddenModels` allowlist gate; the needles
// name the per-model helper's remaining inputs and the chunk must contain it.
const ASSET_NEEDLES = ["additionalAvailableModels:", "codex-auto-review", "availableAccessPrograms"];
const HELPER_ASSET_PATTERN = new RegExp(
  `\\{additionalAvailableModels:${IDENT},apiKeyDaybreakSupported:${IDENT},authMethod:${IDENT},` +
  `(?:[^{}]*?,)?model:${IDENT}(?:,useHiddenModels:${IDENT})?\\}\\)\\{let ${IDENT}=${IDENT}\\.availableAccessPrograms\\?\\.cyber;`, "u");

// Official 26.1204 removed the desktop allowlist entirely: API-key hosts see
// every non-hidden CLI model natively, so an exact helper match is proof that
// the feature's behavior is already upstream.
function nativeVisibilityContracts(source) {
  const headerPattern = new RegExp(
    `function(?: ${IDENT})?\\(\\{additionalAvailableModels:(?<additional>${IDENT}),` +
    `apiKeyDaybreakSupported:(?<daybreak>${IDENT}),authMethod:(?<auth>${IDENT}),model:(?<model>${IDENT})\\}\\)\\{`, "g",
  );
  return [...source.matchAll(headerPattern)].flatMap((header) => {
    const { additional, daybreak, auth, model } = header.groups;
    const open = header.index + header[0].length - 1;
    const end = findMatchingBrace(source, open);
    if (end < 0) return [];
    const body = source.slice(open + 1, end);
    const access = body.match(new RegExp(`^let (${IDENT})=`))?.[1];
    if (!access) return [];
    const native = `let ${access}=${model}.availableAccessPrograms?.cyber;return(` +
      `"apikey"!==${auth}||!!${daybreak}||null==${access}||!(${access}.length>0)||` +
      `!!${access}.includes("standard"))&&(${additional}?.has(${model}.model)===!0||` +
      `"codex-auto-review"!==${model}.model&&!${model}.hidden)`;
    return body === native ? [{ bodyStart: open + 1, bodyEnd: end, patched: native, state: "native" }] : [];
  });
}

function visibilityContracts(source) {
  const headerPattern = new RegExp(
    `function(?: ${IDENT})?\\(\\{additionalAvailableModels:(?<additional>${IDENT}),` +
    `apiKeyDaybreakSupported:(?<daybreak>${IDENT}),authMethod:(?<auth>${IDENT}),` +
    `availableModels:(?<available>${IDENT}),hasConfiguredModelCatalog:(?<catalog>${IDENT}),` +
    `isCustomModelProvider:(?<custom>${IDENT}),model:(?<model>${IDENT}),` +
    `useHiddenModels:(?<hidden>${IDENT})\\}\\)\\{`, "g",
  );
  const markerCount = source.split(PATCH_MARKER).length - 1;
  const native = markerCount === 0 ? nativeVisibilityContracts(source) : [];
  return native.concat([...source.matchAll(headerPattern)].flatMap((header) => {
    const { additional, daybreak, auth, available, catalog, custom, model, hidden } = header.groups;
    const open = header.index + header[0].length - 1;
    const end = findMatchingBrace(source, open);
    if (end < 0) return [];
    const body = source.slice(open + 1, end);
    const access = body.match(new RegExp(`^let (${IDENT})=`))?.[1];
    const arrows = [...body.matchAll(
      new RegExp(`\\.some\\((${IDENT})=>[^)]*${escapeRegExp("standard")}[^)]*\\)`, "g"),
    )];
    if (!access || arrows.length !== 1) return [];
    const arrow = arrows[0][1];
    const namedGate = `${hidden}&&!${custom}&&${auth}!==\`amazonBedrock\``;
    const namedNative = `let ${access}=${model}.availableAccessPrograms?.cyber;return ` +
      `${auth}===\`apikey\`&&!${daybreak}&&${access}!=null&&${access}.length>0&&` +
      `!${access}.includes(\`standard\`)?!1:${additional}?.has(${model}.model)===!0||` +
      `${model}.model!==\`codex-auto-review\`&&(${catalog}&&!${model}.hidden||` +
      `(${namedGate}?${available}.has(${model}.model)||${auth}===\`apikey\`&&${daybreak}&&` +
      `!${model}.hidden&&${access}?.some(${arrow}=>${arrow}!==\`standard\`)===!0:!${model}.hidden))`;
    const doubleGate = `${hidden}&&!${custom}&&"amazonBedrock"!==${auth}`;
    const doubleNative = `let ${access}=${model}.availableAccessPrograms?.cyber;return(` +
      `"apikey"!==${auth}||!!${daybreak}||null==${access}||!(${access}.length>0)||` +
      `!!${access}.includes("standard"))&&(${additional}?.has(${model}.model)===!0||` +
      `"codex-auto-review"!==${model}.model&&(${catalog}&&!${model}.hidden||(${doubleGate}?` +
      `${available}.has(${model}.model)||"apikey"===${auth}&&${daybreak}&&!${model}.hidden&&` +
      `${access}?.some(${arrow}=>"standard"!==${arrow})===!0:!${model}.hidden)))`;
    const variants = [
      {
        native: namedNative,
        patched: namedNative.replace(
          namedGate,
          `${namedGate}&&${auth}!==\`apikey\`/*${PATCH_MARKER}*/`,
        ),
      },
      {
        native: doubleNative,
        patched: doubleNative.replace(
          doubleGate,
          `${doubleGate}&&"apikey"!==${auth}/*${PATCH_MARKER}*/`,
        ),
      },
    ];
    for (const { native, patched } of variants) {
      let state = null;
      if (body === native && markerCount === 0) state = "current";
      if (body === patched && markerCount === 1) state = "patched";
      if (state) return [{ bodyStart: open + 1, bodyEnd: end, patched, state }];
    }
    return [];
  }));
}

function visibilityContract(source) {
  const contracts = visibilityContracts(source);
  return contracts.length === 1 ? contracts[0] : null;
}

function applyApiKeyModelVisibilityPatch(source) {
  const contracts = visibilityContracts(source);
  const contract = contracts.length === 1 ? contracts[0] : null;
  if (!contract) {
    recordStrategy(STRATEGY_GROUP, "none");
    console.warn(
      contracts.length > 1
        ? "WARN: Desktop model allowlist gate is ambiguous - skipping API key model visibility patch"
        : "WARN: Could not find desktop model allowlist gate - skipping API key model visibility patch",
    );
    return source;
  }
  if (contract.state === "patched") {
    recordStrategy(STRATEGY_GROUP, "already-applied");
    return source;
  }
  if (contract.state === "native") {
    recordStrategy(STRATEGY_GROUP, "upstream-native");
    return source;
  }
  recordStrategy(STRATEGY_GROUP, "upstream");
  return source.slice(0, contract.bodyStart) + contract.patched + source.slice(contract.bodyEnd);
}

const descriptors = [{
  id: STRATEGY_GROUP,
  phase: "webview-asset",
  order: 20550,
  ciPolicy: "optional",
  assetNeedles: ASSET_NEEDLES,
  // Chunks that merely mention the inputs do not own the helper.
  assetMatch: (source) => HELPER_ASSET_PATTERN.test(source),
  allowMultipleAssets: true,
  missingDescription: "desktop model allowlist webview chunk",
  skipDescription: "API key model visibility patch",
  apply: applyApiKeyModelVisibilityPatch,
}];

module.exports = {
  ASSET_NEEDLES,
  HELPER_ASSET_PATTERN,
  applyApiKeyModelVisibilityPatch,
  visibilityContract,
  descriptors,
};
