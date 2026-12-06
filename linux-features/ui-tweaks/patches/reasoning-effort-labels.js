"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

const fs = require("node:fs");
const path = require("node:path");
const { gzipSync, gunzipSync } = require("node:zlib");
const { rspackModules } = require("../../../scripts/patches/lib/rspack-modules.js");

const ZH_CN_LOCALE_MODULE = "../locales/zh-CN.json";
const ENGLISH_REASONING_LABELS = Object.freeze({
  "composer.mode.local.reasoning.none.label": "None",
  "composer.mode.local.reasoning.minimal.label": "Minimal",
  "composer.mode.local.reasoning.medium.label": "Medium",
  "composer.mode.local.reasoning.high.label": "High",
  "composer.mode.local.reasoning.xhigh.label": "XHigh",
  "composer.mode.local.reasoning.max.label": "Max",
  "composer.mode.local.reasoning.ultra.label": "Ultra",
});
const IDENT = "[A-Za-z_$][\\w$]*";

function warn(message) {
  console.warn(`WARN: ${message} - skipping ui-tweaks reasoning label patch`);
}

function reasoningLabelConfig(context) {
  const defaults = context?.feature?.manifest?.tweaks?.reasoning?.keepEffortLabelsEnglish;
  const settings = context?.feature?.settings?.tweaks?.reasoning?.keepEffortLabelsEnglish;
  return {
    ...(defaults != null && typeof defaults === "object" && !Array.isArray(defaults) ? defaults : {}),
    ...(settings != null && typeof settings === "object" && !Array.isArray(settings) ? settings : {}),
  };
}

function enabled(context) {
  return reasoningLabelConfig(context).enabled !== false;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The rspack webview loads each locale through one lazy map entry such as
// "../locales/zh-CN.json":function(){return i.e(547807).then(()=>i("F4or"))}.
// Namespace catalogs instead use .then(i.t.bind(i,"wrpI",19)).
// The locale file name is the only stable identity of the Simplified Chinese
// catalog; its chunk and module ids are captured from that entry, never assumed.
function zhCnLoaderPattern() {
  return new RegExp(
    `"${escapeRegExp(ZH_CN_LOCALE_MODULE)}":function\\(\\)\\{return (?<require>${IDENT})\\.e\\((?<chunk>\\d+)\\)` +
      `\\.then\\((?:\\(\\)=>\\k<require>\\("(?<module>[^"\\\\]+)"\\)|` +
      `\\k<require>(?<namespace>\\.t)\\.bind\\(\\k<require>,"(?<namespaceModule>[^"\\\\]+)",\\d+\\))\\)\\}`,
    "g",
  );
}

// The catalog module is `<id>(e){e.exports=JSON.parse('{...}')}`: messages are
// JSON members inside a single-quoted JavaScript string literal.
function localeCatalogPattern(moduleId) {
  return new RegExp(
    `[{,]${escapeRegExp(moduleId)}\\((?<module>${IDENT})\\)\\{\\k<module>\\.exports=JSON\\.parse\\('`,
    "g",
  );
}

function labelPattern(key) {
  return new RegExp(`"${escapeRegExp(key)}":"[^"\\\\']*"`, "g");
}

function declaresRspackChunk(source, chunk) {
  const header = /^(?:\/\*![\s\S]*?\*\/\s*)?((?:export const __rspack_esm_(?:id=\d+|ids=\[\d+(?:,\d+)*\]);){1,2})export const __webpack_modules__=\{/.exec(source.slice(0, 1024));
  if (!header) return false;
  const declarations = [...header[1].matchAll(/export const __rspack_esm_(id|ids)=(\d+|\[\d+(?:,\d+)*\]);/g)];
  if (new Set(declarations.map((match) => match[1])).size !== declarations.length) return false;
  return declarations.every((match) => {
    if (match[1] === "id") return match[2] === chunk;
    const ids = match[2].slice(1, -1).split(",");
    return ids.includes(chunk) && new Set(ids).size === ids.length;
  });
}

function applyEnglishReasoningLabels(source, context = {}) {
  try {
    if (typeof source !== "string") {
      warn("Asset source is not a string");
      recordStrategy("reasoning-effort-labels-english", "none");
      return source;
    }
    if (!enabled(context)) {
      return source;
    }

    const missingKeys = [];
    const replacements = [];
    for (const [key, label] of Object.entries(ENGLISH_REASONING_LABELS)) {
      const matches = [...source.matchAll(labelPattern(key))];
      if (matches.length !== 1) {
        missingKeys.push(key);
        continue;
      }
      const replacement = `"${key}":"${label}"`;
      if (matches[0][0] !== replacement) {
        replacements.push([labelPattern(key), replacement]);
      }
    }

    if (missingKeys.length > 0) {
      recordStrategy("reasoning-effort-labels-english", "none");
      if (context.warnOnMissingMarkers === true) {
        warn(`Could not find exactly one ${missingKeys.join(", ")}`);
      }
      return source;
    }
    if (replacements.length === 0) {
      // Every label already carries the English text this patch installs.
      recordStrategy("reasoning-effort-labels-english", "already-applied");
      return source;
    }
    let patched = source;
    for (const [pattern, replacement] of replacements) {
      patched = patched.replace(pattern, replacement);
    }
    recordStrategy("reasoning-effort-labels-english", "upstream");
    return patched;
  } catch (error) {
    warn(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    recordStrategy("reasoning-effort-labels-english", "none");
    return source;
  }
}

// Relative to webview/assets: entry chunks plus lazily loaded async chunks.
function listWebviewScriptAssets(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  return ["", "async"].flatMap((directory) => {
    const dir = path.join(assetsDir, directory);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
      .map((entry) => (directory === "" ? entry.name : `${directory}/${entry.name}`));
  }).sort();
}

function findZhCnLocaleAsset(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const assetNames = listWebviewScriptAssets(extractedDir);
  const loaders = [];
  for (const assetName of assetNames) {
    const source = fs.readFileSync(path.join(assetsDir, assetName), "utf8");
    if (source.includes(`"${ZH_CN_LOCALE_MODULE}":`)) loaders.push(...source.matchAll(zhCnLoaderPattern()));
  }
  if (loaders.length !== 1) {
    throw new Error(`Expected one Simplified Chinese locale loader, found ${loaders.length}`);
  }
  const { chunk, module, namespace, namespaceModule } = loaders[0].groups;
  const moduleId = module ?? namespaceModule;
  const chunkPattern = new RegExp(`^async/${chunk}\\.[0-9a-f]+\\.js$`);
  const chunkAssets = assetNames.filter((assetName) => chunkPattern.test(assetName));
  if (chunkAssets.length !== 1) {
    throw new Error(`Expected one Simplified Chinese locale chunk ${chunk}, found ${chunkAssets.length}`);
  }
  const assetName = chunkAssets[0];
  const source = fs.readFileSync(path.join(assetsDir, assetName), "utf8");
  if (!declaresRspackChunk(source, chunk)) {
    throw new Error(`Simplified Chinese locale chunk ${assetName} does not declare rspack chunk ${chunk}`);
  }
  const catalogs = [...source.matchAll(localeCatalogPattern(moduleId))];
  if (catalogs.length === 0 && !namespace) {
    const factories = rspackModules(source).filter(module => module.id === moduleId);
    const compressed = factories.flatMap(({ body }) => [...body.matchAll(
      /let\[(?<keys>[\w$]+),(?<values>[\w$]+)\]=await Promise\.all\(\[(?<load>[\w$]+)\("assets\/(?<keysAsset>locales\/keys\.(?<digest>[a-f0-9]+)\.json\.codex-gzip)"\),\k<load>\("assets\/(?<valuesAsset>locales\/zh-CN\.keys\.\k<digest>\.[a-f0-9]+\.json\.codex-gzip)"\)\]\);[\w$]+\.default=Object\.fromEntries\(\k<keys>\.map\(\((?<key>[\w$]+),(?<index>[\w$]+)\)=>\[\k<key>,\k<values>\[\k<index>\]\]\)\)/g,
    )]);
    if (factories.length === 1 && compressed.length === 1 && factories[0].body.includes('new DecompressionStream("gzip")')) {
      return { keyAssetName: compressed[0].groups.keysAsset, assetName: compressed[0].groups.valuesAsset };
    }
  }
  if (catalogs.length !== 1) {
    if (source.includes(".json.codex-gzip")) {
      throw new Error(`Expected one Simplified Chinese compressed catalog in ${assetName}`);
    }
    throw new Error(`Expected one Simplified Chinese locale catalog in ${assetName}, found ${catalogs.length}`);
  }
  return { assetName, source };
}

function applyEnglishReasoningLabelsToApp(extractedDir, context = {}) {
  if (!enabled(context)) return { matched: 0, changed: 0 };
  let locale;
  try {
    locale = findZhCnLocaleAsset(extractedDir);
    if (locale.keyAssetName) {
      const assetsDir = path.join(extractedDir, "webview", "assets");
      const readTable = asset => {
        const file = path.join(assetsDir, asset);
        if (!fs.existsSync(file)) throw new Error(`Simplified Chinese compressed catalog ${asset} is missing`);
        return JSON.parse(gunzipSync(fs.readFileSync(file)));
      };
      const keys = readTable(locale.keyAssetName);
      const values = readTable(locale.assetName);
      if (!Array.isArray(keys) || !Array.isArray(values) || values.length !== keys.length) {
        throw new Error("Invalid Simplified Chinese compressed catalog: the key and value tables differ");
      }
      let changed = false;
      for (const [key, label] of Object.entries(ENGLISH_REASONING_LABELS)) {
        const index = keys.indexOf(key);
        if (index < 0 || keys.lastIndexOf(key) !== index || typeof values[index] !== "string") {
          throw new Error(`Simplified Chinese locale key ${key} is missing or ambiguous`);
        }
        changed ||= values[index] !== label;
        values[index] = label;
      }
      if (changed) fs.writeFileSync(path.join(assetsDir, locale.assetName), gzipSync(JSON.stringify(values)));
      recordStrategy("reasoning-effort-labels-english", changed ? "upstream" : "already-applied");
      return { matched: 1, changed: Number(changed), targets: [path.join("webview", "assets", locale.assetName)] };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(reason);
    return { matched: 0, changed: 0, reason };
  }
  const patched = applyEnglishReasoningLabels(locale.source, { ...context, warnOnMissingMarkers: true });
  const changed = patched !== locale.source;
  if (changed) {
    fs.writeFileSync(path.join(extractedDir, "webview", "assets", locale.assetName), patched);
  }
  return { matched: 1, changed: Number(changed), targets: [path.join("webview", "assets", locale.assetName)] };
}

const descriptors = [
  {
    id: "reasoning-effort-labels-english",
    phase: "extracted-app:post-webview",
    order: 20_797,
    ciPolicy: "optional",
    enabled,
    apply: applyEnglishReasoningLabelsToApp,
  },
];

module.exports = {
  ENGLISH_REASONING_LABELS,
  ZH_CN_LOCALE_MODULE,
  applyEnglishReasoningLabels,
  applyEnglishReasoningLabelsToApp,
  descriptors,
  findZhCnLocaleAsset,
};
