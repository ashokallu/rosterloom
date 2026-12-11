"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { findMatchingBrace } = require("./minified-js.js");
const { patchBreaksJavaScriptSyntax } = require("./javascript-syntax.js");
const { rspackModules } = require("./rspack-modules.js");
const { TRANSPORT_ERROR, findHostMessageModuleId, patchTransportModule, REQUEST_EXPORT } = require("./rspack-ipc-request.js");

function readDirectoryNames(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir);
}

// The official main process is an rspack build: the `early-bootstrap.js`
// entry plus numbered `early-bootstrap-<id>-<hash>.js` chunks. Main-process
// code is spread across several chunks, so patches search all of them.
const MAIN_PROCESS_CHUNK_PATTERN = /^early-bootstrap(?:-\d+-[0-9a-f]+)?\.js$/;

function findMainProcessChunks(extractedDir) {
  const buildDir = path.join(extractedDir, ".vite", "build");
  const chunks = readDirectoryNames(buildDir)
    .filter((name) => MAIN_PROCESS_CHUNK_PATTERN.test(name))
    .sort();

  return chunks.length === 0 ? null : { buildDir, chunks };
}

function findIconAsset(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  return readDirectoryNames(assetsDir).find((name) => /^app-.*\.png$/.test(name)) ?? null;
}

function regexpTest(filenamePattern, name) {
  filenamePattern.lastIndex = 0;
  return filenamePattern.test(name);
}

const JAVASCRIPT_ASSET_PATTERN = /\.(?:c|m)?js$/;

function rejectsSyntaxBreak(assetName, original, patched) {
  if (!JAVASCRIPT_ASSET_PATTERN.test(assetName) || !patchBreaksJavaScriptSyntax(original, patched)) {
    return false;
  }
  console.warn(
    `WARN: Patched webview asset ${assetName} no longer parses as JavaScript — keeping the original asset`,
  );
  return true;
}

// The official webview is an rspack build: entry chunks live in
// webview/assets and lazily loaded chunks in webview/assets/async, all with
// numeric content-hashed names. Asset names below are relative to
// webview/assets (for example "async/24191.7b05d5cf83.js").
const WEBVIEW_SCRIPT_DIRECTORIES = ["", "async"];

function listWebviewAssets(extractedDir) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  const names = [];
  for (const directory of WEBVIEW_SCRIPT_DIRECTORIES) {
    for (const entry of readDirectoryEntries(path.join(webviewAssetsDir, directory))) {
      if (entry.isFile()) {
        names.push(directory === "" ? entry.name : `${directory}/${entry.name}`);
      }
    }
  }
  return names.sort();
}

function listWebviewScriptAssets(extractedDir) {
  return listWebviewAssets(extractedDir).filter((name) => /\.js$/.test(name));
}

function readDirectoryEntries(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true });
}

// Returns the webview script assets whose source contains every needle.
function findWebviewAssetsContaining(extractedDir, needles) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  return listWebviewScriptAssets(extractedDir).filter((assetName) => {
    const source = fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8");
    return needles.every((needle) => source.includes(needle));
  });
}

function assetBaseName(assetName) {
  return assetName.slice(assetName.lastIndexOf("/") + 1);
}

function selectAssetCandidates(extractedDir, filenamePattern, candidates) {
  if (candidates != null) {
    return [...candidates].sort();
  }
  return listWebviewAssets(extractedDir)
    .filter((name) => regexpTest(filenamePattern, assetBaseName(name)));
}

function patchAssetFiles(extractedDir, filenamePattern, patchFn, missingWarnMessage, candidates = null) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(webviewAssetsDir)) {
    console.warn(
      `WARN: Could not find webview assets directory in ${webviewAssetsDir} — skipping asset patch`,
    );
    return { matched: 0, changed: 0, changedAssets: [] };
  }

  const selected = selectAssetCandidates(extractedDir, filenamePattern, candidates);
  if (selected.length === 0) {
    console.warn(missingWarnMessage);
    return { matched: 0, changed: 0, changedAssets: [] };
  }

  const pendingWrites = [];
  for (const candidate of selected) {
    const filePath = path.join(webviewAssetsDir, candidate);
    const currentSource = fs.readFileSync(filePath, "utf8");
    const patchedSource = patchFn(currentSource);
    if (patchedSource !== currentSource) {
      if (rejectsSyntaxBreak(candidate, currentSource, patchedSource)) {
        return { matched: selected.length, changed: 0, changedAssets: [] };
      }
      pendingWrites.push({ candidate, filePath, patchedSource });
    }
  }
  for (const { filePath, patchedSource } of pendingWrites) {
    fs.writeFileSync(filePath, patchedSource, "utf8");
  }

  return {
    matched: selected.length,
    changed: pendingWrites.length,
    changedAssets: pendingWrites.map(({ candidate }) => candidate),
  };
}

function patchUniqueAssetFile(
  extractedDir,
  filenamePattern,
  assetMatch,
  patchFn,
  missingWarnMessage,
  ambiguousWarnMessage,
  candidates = null,
  allowMultiple = false,
) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(webviewAssetsDir)) {
    console.warn(
      `WARN: Could not find webview assets directory in ${webviewAssetsDir} — skipping asset patch`,
    );
    return { matched: 0, changed: 0, assetName: null, changedAssets: [] };
  }

  const matches = selectAssetCandidates(extractedDir, filenamePattern, candidates)
    .map((assetName) => ({
      assetName,
      source: fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8"),
    }))
    .filter(({ assetName, source }) => assetMatch(source, assetName));

  if (matches.length === 0) {
    console.warn(missingWarnMessage);
    return { matched: 0, changed: 0, assetName: null, changedAssets: [] };
  }
  if (matches.length !== 1 && !allowMultiple) {
    console.warn(`${ambiguousWarnMessage}: ${matches.map(({ assetName }) => assetName).join(", ")}`);
    return { matched: matches.length, changed: 0, assetName: null, changedAssets: [] };
  }

  const pendingWrites = [];
  for (const { assetName, source } of matches) {
    const patchedSource = patchFn(source);
    if (patchedSource === source) continue;
    if (rejectsSyntaxBreak(assetName, source, patchedSource)) {
      return { matched: matches.length, changed: 0,
        assetName: matches.length === 1 ? matches[0].assetName : null, changedAssets: [] };
    }
    pendingWrites.push({ assetName, patchedSource });
  }
  for (const { assetName, patchedSource } of pendingWrites) {
    fs.writeFileSync(path.join(webviewAssetsDir, assetName), patchedSource, "utf8");
  }
  return { matched: matches.length, changed: pendingWrites.length,
    assetName: matches.length === 1 ? matches[0].assetName : null,
    changedAssets: pendingWrites.map(({ assetName }) => assetName) };
}

function readWebviewAsset(webviewAssetsDir, assetName) {
  return fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8");
}

// Keep dependent edits on one view of each chunk until the descriptor's
// anchors have all been verified. Only staged assets retain snapshots.
function createWebviewAssetEdits(assetsDir) {
  const pending = new Map();
  const read = name => pending.get(name)?.next ?? readWebviewAsset(assetsDir, name);
  function stage(name, source, next) {
    if (source === next) return;
    const prior = pending.get(name);
    if (prior && prior.next !== source) throw new Error(`Stale webview asset edit: ${name}`);
    pending.set(name, { source: prior ? prior.source : source, next });
  }
  function commit() {
    const writes = [...pending].map(([name, edit]) => ({ ...edit, file: path.join(assetsDir, name), name }));
    for (const { file, name, source, next } of writes) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if ((stat && !stat.isFile()) || (stat ? readWebviewAsset(assetsDir, name) : null) !== source)
        throw new Error(`Webview asset changed before commit: ${name}`);
      if (source !== null && patchBreaksJavaScriptSyntax(source, next))
        throw new Error(`Webview asset patch failed syntax validation: ${name}`);
    }
    const attempted = [];
    try {
      for (const edit of writes) {
        attempted.push(edit);
        fs.writeFileSync(edit.file, edit.next, "utf8");
      }
    } catch (error) {
      const errors = [error];
      for (const { file, source } of attempted.reverse()) {
        try {
          if (source === null) fs.rmSync(file, { force: true });
          else fs.writeFileSync(file, source, "utf8");
        } catch (rollbackError) { errors.push(rollbackError); }
      }
      if (errors.length > 1) throw new AggregateError(errors, "Webview asset edit rollback failed");
      throw error;
    }
    pending.clear();
    return writes.length;
  }
  return { read, stage, commit };
}

function findRequiredWebviewAsset(webviewAssetsDir, filenamePattern, marker, description) {
  if (!fs.existsSync(webviewAssetsDir)) {
    throw new Error(`Missing webview assets directory ${webviewAssetsDir}`);
  }

  const candidates = listWebviewScriptAssets(path.dirname(path.dirname(webviewAssetsDir)))
    .filter((name) => regexpTest(filenamePattern, assetBaseName(name)));
  const matches = marker == null
    ? candidates
    : candidates.filter((name) => readWebviewAsset(webviewAssetsDir, name).includes(marker));

  if (matches.length === 0) {
    throw new Error(`Could not find ${description} in ${webviewAssetsDir}`);
  }

  return matches[0];
}

function findRspackChunkId(source) {
  const scalar = [...source.matchAll(/(?:^|[;\n])export const __rspack_esm_id=(\d+)(?=;)/g)];
  const arrays = [...source.matchAll(/(?:^|[;\n])export const __rspack_esm_ids=\[([^\]]*)\](?=;)/g)];
  if (scalar.length > 1 || arrays.length > 1 ||
      (scalar.length === 0 && arrays.length === 0) ||
      (arrays.length === 1 && !/^\d+$/.test(arrays[0][1]))) return null;
  const scalarId = scalar.length ? Number(scalar[0][1]) : null;
  const arrayId = arrays.length ? Number(arrays[0][1]) : null;
  if ((scalarId != null && !Number.isSafeInteger(scalarId)) ||
      (arrayId != null && !Number.isSafeInteger(arrayId)) ||
      (scalarId != null && arrayId != null && scalarId !== arrayId)) return null;
  return scalarId ?? arrayId;
}

function resolveCodexRequestWebviewAsset(webviewAssetsDir, edits = null) {
  if (!fs.existsSync(webviewAssetsDir)) {
    throw new Error(`Missing webview assets directory ${webviewAssetsDir}`);
  }

  const candidates = listWebviewScriptAssets(path.dirname(path.dirname(webviewAssetsDir)));
  const sources = candidates.map((name) => ({
    name,
    source: edits ? edits.read(name) : readWebviewAsset(webviewAssetsDir, name),
  }));
  const transports = sources
    .filter(({ source }) => source.includes(TRANSPORT_ERROR) && source.includes("__webpack_modules__={"))
    .map(({ name, source }) => ({ name, source, chunkId: findRspackChunkId(source) }))
    .filter(({ chunkId }) => chunkId != null);

  if (transports.length > 1) {
    throw new Error(
      `Found multiple Codex request transport assets (${transports.map(({ name }) => name).join(", ")})`,
    );
  }
  if (transports.length === 0) {
    const error = new Error(`Could not find Codex request API asset in ${webviewAssetsDir}`);
    error.code = "CODEX_REQUEST_ASSET_NOT_FOUND";
    throw error;
  }

  // Isolate the host-message owner only once a current transport exists, so a
  // bundle without one still reports CODEX_REQUEST_ASSET_NOT_FOUND to callers
  // that keep a legacy request lookup.
  const hostMessageModuleId = findHostMessageModuleId(sources);
  const [{ name, source, chunkId }] = transports;
  const patched = patchTransportModule(source, name, hostMessageModuleId);
  if (edits) edits.stage(name, source, patched.source);
  return { assetName: name, chunkId, moduleId: patched.moduleId, exportName: patched.exportName, ipcAdapter: true };
}

function findCodexRequestWebviewAsset(webviewAssetsDir) {
  return resolveCodexRequestWebviewAsset(webviewAssetsDir);
}

function stageCodexRequestWebviewAsset(webviewAssetsDir, edits) {
  return resolveCodexRequestWebviewAsset(webviewAssetsDir, edits);
}

function findImportedAsset(webviewAssetsDir, importerAsset, description) {
  const importedAsset = readWebviewAsset(webviewAssetsDir, importerAsset).match(/from"\.\/([^"]+)"/)?.[1];
  if (!importedAsset || !fs.existsSync(path.join(webviewAssetsDir, importedAsset))) {
    throw new Error(`Could not find ${description} imported by ${importerAsset}`);
  }
  return importedAsset;
}

module.exports = {
  findWebviewAssetsContaining,
  listWebviewAssets,
  listWebviewScriptAssets,
  findCodexRequestWebviewAsset,
  createWebviewAssetEdits,
  stageCodexRequestWebviewAsset,
  findIconAsset,
  findImportedAsset,
  MAIN_PROCESS_CHUNK_PATTERN,
  findMainProcessChunks,
  findRequiredWebviewAsset,
  patchAssetFiles,
  patchUniqueAssetFile,
  readDirectoryNames,
  readWebviewAsset,
};
