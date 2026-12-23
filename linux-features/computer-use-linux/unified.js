"use strict";

const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { pinNativeRuntimeGeneration } = require("./runtime-generation.js");

const ID = "[A-Za-z_$][\\w$]*";
// A minified default value: a quoted literal or a bare expression.
const DEFAULT_VALUE = "(?:\"[^\"]*\"|'[^']*'|[^,}]+)";
const ROOT_KEY = "codexLinuxCuaPluginRoot";
const CONTEXT_KEY = "codexLinuxCuaContext";
const ROOT_PLACEHOLDER = "\u0000ROOT\u0000";
// rspack chunk modules: `exports.modules={123(e,t,r){...},456(e){...}}`.
const MODULE_HEADER = /(?:modules=\{|\},)(?<id>\d+)\((?<module>[\w$]+)(?:,(?<exports>[\w$]+))?(?:,(?<require>[\w$]+))?\)\{/g;
const CACHE_ROOT_KEYS = ["codexHome", "localVersion", "marketplaceName", "pluginName"];

function drift(description) {
  return new Error(`Linux unified Computer Use contract drift: ${description}`);
}

function uniqueMatch(source, pattern, description) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw drift(description);
  return matches[0];
}

function countBindingUses(source, name) {
  // Include bare references as well as calls so an added alias/export fails
  // closed. Property accesses such as constants.Aa and private class members
  // such as #Aa are different bindings.
  // Current rspack modules also embed large serialized tables. Scan JavaScript
  // tokens so identifier-shaped data in strings, comments, and regexes does
  // not look like a consumer of a short minified binding.
  let uses = 0;
  let previousToken = null;
  const templates = [];
  function templateChunk(index) {
    while (index < source.length) {
      if (source[index] === "\\") { index += 2; continue; }
      if (source[index] === "`") return { index: index + 1, substitution: false };
      if (source[index] === "$" && source[index + 1] === "{")
        return { index: index + 2, substitution: true };
      index += 1;
    }
    throw drift("unterminated template literal");
  }
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (/\s/u.test(char)) { index += 1; continue; }
    if (char === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index + 2);
      if (index < 0) break;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index + 2);
      if (index < 0) break;
      index += 2;
      continue;
    }
    if (char === "`" || char === "}" && templates.length && templates.at(-1) === 0) {
      if (char === "}") templates.pop();
      const chunk = templateChunk(index + 1);
      index = chunk.index;
      if (chunk.substitution) { templates.push(0); previousToken = "{"; }
      else previousToken = "literal";
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index++] === quote) break;
      }
      previousToken = "literal";
      continue;
    }
    const regexPrefix = previousToken == null || /^(?:return|throw|case|delete|void|typeof|instanceof|in)$/u.test(previousToken) ||
      /^[([{,:;=!?&|+*%^~<>-]$/u.test(previousToken);
    if (char === "/" && regexPrefix) {
      let inClass = false;
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === "[") { inClass = true; index += 1; }
        else if (source[index] === "]") { inClass = false; index += 1; }
        else if (source[index] === "/" && !inClass) { index += 1; break; }
        else index += 1;
      }
      while (/[a-z]/iu.test(source[index] ?? "")) index += 1;
      previousToken = "literal";
      continue;
    }
    if (/[A-Za-z_$]/u.test(char)) {
      const start = index++;
      while (/[\w$]/u.test(source[index] ?? "")) index += 1;
      const token = source.slice(start, index);
      let next = index;
      while (/\s/u.test(source[next] ?? "")) next += 1;
      // A colon after a conditional operand is not an object key. Ignore only
      // an uncomputed key immediately following an object boundary.
      const property = previousToken === "." || previousToken === "#" ||
        source[next] === ":" && (previousToken === "{" || previousToken === ",");
      if (token === name && !property) uses += 1;
      previousToken = token;
      continue;
    }
    if (templates.length && char === "{") templates[templates.length - 1] += 1;
    if (templates.length && char === "}") templates[templates.length - 1] -= 1;
    previousToken = char;
    index += 1;
  }
  if (templates.length) throw drift("unterminated template substitution");
  return uses;
}

function requireUsages(source, name, expected) {
  if (countBindingUses(source, name) !== expected) throw drift(`unexpected ${name} consumers`);
}

// Minified names are module scoped. Restrict every relationship check to the
// rspack module that owns the selector; plain fixtures are one module.
function moduleBounds(source, index) {
  let start = 0;
  let end = source.length;
  for (const header of source.matchAll(MODULE_HEADER)) {
    if (header.index < index) {
      start = header.index;
    } else {
      end = header.index;
      break;
    }
  }
  return { start, end };
}

function rootGuard(name) {
  return `if(typeof ${name}!==\`string\`||${name}.length===0)throw Error(\`Linux Computer Use trusted plugin root is unavailable\`);`;
}

// Chunk files are CommonJS modules, so injected code uses Node's require
// instead of a module-local rspack path alias.
function pluginFile(root, file) {
  return `require("node:path").join(${root},"scripts","${file}")`;
}

function bannerExpression(root) {
  return `'await import("@oai/cua/tinyskyAlt");await(await import('+JSON.stringify(${pluginFile(root, "native-client.mjs")})+")).installLinuxComputerUse(cua);"`;
}

function rootPattern(source) {
  return escapeRegExp(source).replace(escapeRegExp(ROOT_PLACEHOLDER), `(?<pluginRoot>${ID})`);
}

function lifecycleContract(source, builder, callOwner) {
  // The signed package keeps the Computer Use configuration builder in the
  // app-server host helper. The plugin synchronization owner derives the
  // verified plugin root and hands it to that helper; the cached selection
  // keeps the published root for the per-thread configuration.
  const callOwnerSource = source.slice(callOwner.start, callOwner.end);
  const ownerHeader = callOwnerSource.match(/^(?:async )?function (?<name>[A-Za-z_$][\w$]*)\((?<params>[^)]*)\)\{/);
  if (ownerHeader == null) throw drift("expected one app-server host owner");
  const ownerName = ownerHeader.groups.name;
  const ownerParams = ownerHeader.groups.params.split(",").map((value) => value.trim()).filter(Boolean);
  if (ownerParams.length !== 2) throw drift("expected one app-server host owner");
  // The verified plugin root is derived from the installed plugin metadata.
  const derivations = [...source.matchAll(new RegExp(
    `(?<rootVar>${ID})=${ID}\\.${ID}\\(\\{codexHome:(?<codexHome>${ID})\\.codexHome,` +
    `localVersion:(?<plugin>${ID})\\.plugin\\.localVersion,marketplaceName:\\k<plugin>\\.marketplace\\.name,` +
    `pluginName:\\k<plugin>\\.plugin\\.name\\}\\)`, "g"))];
  if (derivations.length !== 1) {
    throw drift("expected plugin root derived from verified installed plugin metadata");
  }
  const derivation = derivations[0];
  const syncOwner = enclosingFunction(source, derivation.index);
  if (syncOwner == null) throw drift("expected one plugin synchronization owner");
  const syncOwnerSource = source.slice(syncOwner.start, syncOwner.end);
  const syncHeader = syncOwnerSource.match(/^(?:async )?function(?: (?<name>[A-Za-z_$][\w$]*))?\((?<params>[^)]*)\)\{/);
  if (syncHeader == null) throw drift("expected one plugin synchronization owner");
  // The signed package invokes the synchronization owner with the selection
  // metadata. A detached owner must fail closed.
  if (syncHeader.groups.name == null) {
    const ownerPrefix = source.slice(Math.max(0, syncOwner.start - 128), syncOwner.start);
    const ownerInvocation = source.slice(syncOwner.end).match(/^\(\{(?:[^{}]|\{[^{}]*\})*\}/);
    if (!/=await\s*$/.test(ownerPrefix) || ownerInvocation == null ||
        !/codexHome:/.test(ownerInvocation[0])) {
      throw drift("expected one plugin synchronization call");
    }
  } else {
    const ownerCalls = [...source.matchAll(new RegExp(
      `=\\s*await\\s+${escapeRegExp(syncHeader.groups.name)}\\(`, "g"))];
    if (ownerCalls.length !== 1) throw drift("expected one plugin synchronization call");
  }
  const syncArgument = syncHeader.groups.params.split(",").map((value) => value.trim()).filter(Boolean)[0];
  if (syncArgument == null || syncArgument !== derivation.groups.codexHome) {
    throw drift("changed plugin cache relationship");
  }
  // The host helper receives that verified root as its first argument.
  const syncCalls = [...source.matchAll(new RegExp(
    `(?<![\\w$.#])(?<!function )${escapeRegExp(ownerName)}\\((?<root>${ID}),(?<config>${ID})\\)`, "g"))]
    .filter((found) => found.groups.root === derivation.groups.rootVar);
  if (syncCalls.length !== 1) throw drift("expected one plugin synchronization call");
  const syncCall = syncCalls[0];
  const syncCallOwner = enclosingFunction(source, syncCall.index);
  if (syncCallOwner == null || syncCallOwner.start !== syncOwner.start) {
    throw drift("expected one plugin synchronization call");
  }
  if (syncCall.groups.config !== syncArgument) throw drift("changed plugin cache relationship");
  // The cached selection keeps the published root for the per-thread call.
  const selections = [...source.matchAll(new RegExp(
    `\\{selection:(?<selection>${ID}),cuaReplEnabled:${ID},(?:executorLaunch:(?<executorLaunch>${ID}),)?`, "g"))];
  if (selections.length !== 1) throw drift("expected one cached selection");
  const selection = selections[0].groups.selection;
  const scope = enclosingFunction(source, selections[0].index);
  if (scope == null || syncOwner.start < scope.start || syncOwner.end > scope.end) {
    throw drift("expected one cached selection owner");
  }
  const scopeSource = source.slice(scope.start, scope.end);
  if (!new RegExp(`(?:let|var)\\s[^;]*\\b${escapeRegExp(selection)}=`).test(scopeSource)) {
    throw drift("changed plugin cache relationship");
  }
  let workClone = null;
  if (selections[0].groups.executorLaunch != null) {
    const clonePattern = new RegExp(
      `^\\(\\{\\.\\.\\.(?<config>${ID}),codexHome:${ID},marketplaceName:${ID},marketplaces:${ID}\\}\\)\\)\\?` +
      `structuredClone\\((?<value>\\k<config>|\\{\\.\\.\\.\\k<config>,${ROOT_KEY}:${escapeRegExp(selection)}\\.${ROOT_KEY}\\})\\):null`,
      "u",
    );
    const clone = clonePattern.exec(source.slice(syncOwner.end, selections[0].index));
    if (clone == null || syncHeader.groups.name != null) {
      throw drift("expected the cached Work executor clone from plugin synchronization");
    }
    workClone = {
      index: syncOwner.end + clone[0].lastIndexOf("structuredClone(") + "structuredClone(".length,
      value: clone.groups.value,
      rootPresent: clone.groups.value !== clone.groups.config,
      replacement: `{...${clone.groups.config},${ROOT_KEY}:${selection}.${ROOT_KEY}}`,
    };
  }
  requireUsages(source, builder, 3); // declaration, plugin synchronization, thread configuration
  const resume = uniqueMatch(source, new RegExp(
    `(?<![\\w$.#])${escapeRegExp(builder)}\\(\\{browserBackends:(?<resumeSelection>${ID})\\.browserBackends,` +
    `deferTools:\\k<resumeSelection>\\.desktopFeatureAvailability\\.deferCuaTools,` +
    `(?:confirmationPolicyConfig:${ID}\\.confirmationPolicyConfig,)?` +
    `(?:omitCuaConfirmationPolicyBySku:\\k<resumeSelection>\\.desktopFeatureAvailability\\.omitCuaConfirmationPolicyBySku,)?` +
    `surfaces:\\k<resumeSelection>\\.cuaReplSurfaces,nodeRepl:${ID}\\}(?<root>,\\k<resumeSelection>\\.${ROOT_KEY})?\\)`, "g"),
    "expected one thread configuration builder call");
  const resumeOwner = enclosingFunction(source, resume.index);
  if (resumeOwner == null) throw drift("expected a thread configuration owner");
  const resumeSource = source.slice(resumeOwner.start, resumeOwner.end);
  uniqueMatch(resumeSource, new RegExp(
    `(?<cached>${ID})=${ID}&&${ID}\\.browserUseTinysky\\?await ${ID}\\(${ID}\\):null,` +
    `${ID}=${ID}\\?await ${ID}\\.getAuthenticatedPrincipal\\(\\)\\.catch\\(\\(\\)=>null\\):null,` +
    `${escapeRegExp(resume.groups.resumeSelection)}=\\k<cached>\\?\\.selection\\?\\?await ${ID}\\(`, "g"),
    "expected thread configuration to reuse the cached selection");
  const reassignments = [...resumeSource.matchAll(new RegExp(
    `(?<![\\w$.#])${escapeRegExp(resume.groups.resumeSelection)}=(?!=)`, "g"))];
  const copies = [...resumeSource.matchAll(new RegExp(
    `(?<![\\w$.#])${escapeRegExp(resume.groups.resumeSelection)}=\\{\\.\\.\\.${escapeRegExp(resume.groups.resumeSelection)},`, "g"))];
  if (reassignments.length !== 1 + copies.length) {
    throw drift("thread configuration replaces the cached selection");
  }
  return {
    version: 2,
    argument: syncArgument,
    selection,
    ownerParams,
    syncOwner: { start: syncOwner.start, end: syncOwner.end },
    derivation: {
      offset: derivation.index - syncOwner.start,
      length: derivation[0].length,
      root: derivation.groups.rootVar,
    },
    sync: { index: syncCall.index, groups: { context: null, root: derivation.groups.rootVar } },
    resume,
    workClone,
  };
}

function enclosingFunction(source, targetIndex) {
  const functions = /(?:async )?function(?: [A-Za-z_$][\w$]*)?\([^)]*\)\{/gu;
  let owner = null;
  for (const candidate of source.matchAll(functions)) {
    if (candidate.index > targetIndex) break;
    const open = candidate.index + candidate[0].length - 1;
    const close = findMatchingBrace(source, open);
    if (close >= targetIndex) owner = { start: candidate.index, end: close + 1 };
  }
  return owner;
}

function freshBuilderRoot(source) {
  const identifiers = new Set(source.match(/[A-Za-z_$][\w$]*/g));
  const base = ROOT_KEY;
  let name = base;
  for (let suffix = 1; identifiers.has(name); suffix += 1) name = `${base}${suffix}`;
  return name;
}

function applyUnifiedComputerUsePatch(chunk) {
  try {
    return applyUnifiedComputerUsePatchSource(chunk);
  } catch (error) {
    // Every drift path in this patch aborts loudly; report it as drift so the
    // report distinguishes a broken contract from a proven no-op.
    recordStrategy("unified-runtime", "none");
    throw error;
  }
}

function selectorPattern() {
  return /(?<native>[\w$]+)=(?<ready>[\w$]+)&&(?<features>[\w$]+)\.computerUse&&(?<legacy>[\w$]+)\.computerUseEnabled&&\("win32"===(?<runtime>[\w$]+)\.platform\|\|"darwin"===\k<runtime>\.platform&&null!=\k<legacy>\.paths\.serviceAppPath\)(?<linux>\|\|\k<ready>&&"linux"===\k<runtime>\.platform&&\k<features>\.computerUse&&\k<legacy>\.computerUseEnabled)?,(?<mode>[\w$]+)=(?<modeLinux>"linux"===\k<runtime>\.platform\?\k<native>:)?(?<modeValue>\k<features>\.computerUse&&\(!\k<features>\.browserUseTinysky\|\|"darwin"!==\k<runtime>\.platform\|\|\k<legacy>\.computerUseEnabled\))(?=,)/g;
}

function extractTopLevelObjectKeys(body) {
  const keys = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i <= body.length; i += 1) {
    const ch = i < body.length ? body[i] : ",";
    if (quote != null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === "," && depth === 0) {
      const part = body.slice(start, i).trim();
      start = i + 1;
      if (!part) return null;
      const match = part.match(/^([A-Za-z_$][\w$]*)(?::|$)/u);
      if (!match) return null;
      keys.push(match[1]);
    }
  }
  return depth === 0 && quote == null ? keys : null;
}

function hasExactCacheRootKeys(body) {
  const keys = extractTopLevelObjectKeys(body);
  if (!keys || keys.length !== CACHE_ROOT_KEYS.length) return false;
  const keySet = new Set(keys);
  return CACHE_ROOT_KEYS.every(key => keySet.has(key));
}

function collectChunkModules(source) {
  const headers = [...source.matchAll(MODULE_HEADER)];
  return headers.map((header, index) => ({
    id: header.groups.id,
    moduleVar: header.groups.module,
    exportsVar: header.groups.exports || null,
    requireVar: header.groups.require || null,
    start: header.index,
    end: index + 1 < headers.length ? headers[index + 1].index : source.length,
  }));
}

function stripInjectedSelectionStatement(source, marker) {
  if (!source.includes(marker)) return source;
  return source.replace(new RegExp(`${escapeRegExp(marker)}[^;]*;`, "gu"), "");
}

function collectCacheRootCalls(source, namespaceVar, found) {
  const callPattern = new RegExp(
    `(?:^|[^.\\w$])${escapeRegExp(namespaceVar)}\\.(?<fn>${ID})\\(\\{(?<body>[^{}]*)\\}\\)`,
    "gu",
  );
  for (const match of source.matchAll(callPattern)) {
    if (hasExactCacheRootKeys(match.groups.body)) {
      found.add(match.groups.fn);
    }
  }
}

function collectCacheRootDefinitions(source, exportsVar, found) {
  if (!exportsVar) return;
  const exportTables = source.matchAll(new RegExp(
    `\\.d\\(${escapeRegExp(exportsVar)},\\{(?<table>[^{}]*)\\}\\)`,
    "gu",
  ));
  for (const table of exportTables) {
    for (const entry of table.groups.table.matchAll(new RegExp(`(?<exp>${ID}):\\(\\)=>(?<local>${ID})`, "gu"))) {
      const local = escapeRegExp(entry.groups.local);
      const defMatch = source.match(new RegExp(
        `(?:function ${local}\\(\\{(?<fnParams>[^{}]*)\\}\\)\\{|(?:const|let|var)\\s+${local}=\\(\\{(?<arrowParams>[^{}]*)\\}\\)=>\\{?)`,
        "u",
      ));
      const params = defMatch?.groups.fnParams ?? defMatch?.groups.arrowParams;
      if (params != null && hasExactCacheRootKeys(params)) {
        found.add(entry.groups.exp);
      }
    }
  }
}

function resolveCacheRootExport(chunk, selectionBounds, constantsVar, marker) {
  const modules = collectChunkModules(chunk);
  const selectionMod = modules.find(mod => mod.start === selectionBounds.start && mod.end === selectionBounds.end);
  const selectionClean = stripInjectedSelectionStatement(
    chunk.slice(selectionBounds.start, selectionBounds.end),
    marker,
  );
  const found = new Set();

  if (selectionMod?.requireVar) {
    const reqBindings = [...selectionClean.matchAll(new RegExp(
      `(?:^|[^.\\w$])${escapeRegExp(constantsVar)}=${escapeRegExp(selectionMod.requireVar)}\\((?<id>\\d+)\\)`,
      "gu",
    ))];
    if (reqBindings.length > 1) {
      throw drift("current unified plugin cache root module binding");
    }
    if (reqBindings.length === 1) {
      const targetModId = reqBindings[0].groups.id;
      for (const mod of modules) {
        const modSource = stripInjectedSelectionStatement(chunk.slice(mod.start, mod.end), marker);
        if (mod.id === targetModId) {
          collectCacheRootDefinitions(modSource, mod.exportsVar, found);
        }
        if (!mod.requireVar) continue;
        const nsBindings = [...modSource.matchAll(new RegExp(
          `(?:^|[^.\\w$])(?<ns>${ID})=${escapeRegExp(mod.requireVar)}\\(${escapeRegExp(targetModId)}\\)`,
          "gu",
        ))];
        for (const ns of new Set(nsBindings.map(match => match.groups.ns))) {
          collectCacheRootCalls(modSource, ns, found);
        }
      }
      if (found.size !== 1) {
        throw drift("current unified plugin cache root helper");
      }
      return [...found][0];
    }
  }

  collectCacheRootCalls(selectionClean, constantsVar, found);
  if (found.size !== 1) {
    throw drift("current unified plugin cache root helper");
  }
  return [...found][0];
}

function applyCurrentSplitArchitecture(chunk) {
  const marker = "/*codex-linux-current-unified-cua*/";
  const selectors = [...chunk.matchAll(selectorPattern())];
  if (selectors.length !== 1) return null;
  const selector = selectors[0];
  const bounds = moduleBounds(chunk, selector.index);
  const selectionModule = chunk.slice(bounds.start, bounds.end);
  const selectionOwnerPattern = new RegExp(
    `async function\\(\\{appServerConnection:${ID},desktopFeatureAvailability:${ID},marketplaces:(?<marketplaces>${ID}),` +
      `shouldUseWslPaths:${ID},\\.\\.\\.${ID}\\}\\)\\{`, "gu");
  const selectionOwners = [...selectionModule.matchAll(selectionOwnerPattern)];
  // The previous unified owner shares the native surface selector, but not the
  // current split selection function. Let the legacy semantic contract inspect
  // it instead of misclassifying it as a drifted current owner.
  if (selectionOwners.length === 0) return null;
  if (selectionOwners.length !== 1) throw drift("current split selection owner");
  const selectionOwner = selectionOwners[0];
  const selectionOwnerClose = findMatchingBrace(selectionModule, selectionOwner.index + selectionOwner[0].length - 1);
  if (selectionOwnerClose < 0) throw drift("current split selection owner");
  const selectorInModule = selector.index - bounds.start;
  if (selectorInModule < selectionOwner.index || selectorInModule >= selectionOwnerClose) {
    throw drift("current split selection owner");
  }
  const selectionOwnerSource = selectionModule.slice(selectionOwner.index, selectionOwnerClose + 1);
  const selectionReturnMatch = uniqueMatch(selectionOwnerSource, new RegExp(
    `\\{codexHome:(?<home>${ID}),marketplaceName:(?<market>${ID}),` +
    `browserServicePluginVersion:${ID}\\.browserServicePluginVersion,desktopFeatureAvailability:(?<features>${ID}),` +
    `runtimePaths:(?<runtime>${ID}),shouldUseWslPaths:${ID},browserBackends:${ID},computerUse:(?<computer>${ID}),` +
    `computerUsePaths:${ID}\\.paths,cuaReplSurfaces:(?<surfaceList>${ID})(?<selectionRoot>,${ROOT_KEY}:${ID})?\\}`, "gu"),
  "current split selection return");
  const selectionReturnIndexInModule = selectionOwner.index + selectionReturnMatch.index;
  if (selectionReturnIndexInModule <= selectorInModule) {
    throw drift("current split selection return ordering");
  }
  uniqueMatch(
    selectionModule.slice(selectorInModule + selector[0].length, selectionReturnIndexInModule),
    new RegExp(
      `(?:${escapeRegExp(selector.groups.native)}&&|if\\(${escapeRegExp(selector.groups.native)}\\))` +
        `${escapeRegExp(selectionReturnMatch.groups.surfaceList)}\\.push\\("computer"\\)`,
      "gu",
    ),
    "current split native computer surface push",
  );
  const lookup = uniqueMatch(selectionOwnerSource, new RegExp(
    `let (?!codexLinuxCuaPlugin\\b)${ID}=(?<lookup>${ID})\\.(?<lookupFn>${ID})\\(\\{marketplaceName:${ID},marketplaces:${ID},pluginName:(?<constants>${ID})\\.(?<pluginConst>${ID})\\}\\);`, "gu"),
  "current unified plugin lookup");
  const cacheRootExport = resolveCacheRootExport(chunk, bounds, lookup.groups.constants, marker);
  const selectionReturn = selectionReturnMatch;
  const builders = [...chunk.matchAll(new RegExp(
    `function (?<builder>${ID})\\(\\{browserBackends:(?<backends>${ID}),deferTools:(?<defer>${ID}),` +
      `confirmationPolicyConfig:(?<confirmation>${ID})="\\{\\}",omitCuaConfirmationPolicyBySku:(?<omit>${ID}),` +
      `surfaces:(?<builderSurfaces>${ID}),nodeRepl:(?<nodeRepl>${ID}),sharedPlugin:(?<shared>${ID})=!1` +
      `(?<root>,${ROOT_KEY})?\\}\\)\\{`, "gu"))];
  if (builders.length !== 1) return null;
  const builder = builders[0];
  const builderClose = findMatchingBrace(chunk, builder.index + builder[0].length - 1);
  if (builderClose < 0) throw drift("current split builder owner");
  const builderSource = chunk.slice(builder.index, builderClose + 1);
  const service = uniqueMatch(builderSource, new RegExp(
    `${escapeRegExp(builder.groups.builderSurfaces)}\\.includes\\("computer"\\)&&\\((?<services>${ID})\\.sky=` +
      `(?<patched>"linux"===process\\.platform\\?${escapeRegExp(pluginFile(ROOT_KEY, "native-service.mjs"))}:)?"@oai/sky/service"\\)`, "gu"),
  "current split native service");
  const environment = uniqueMatch(builderSource, new RegExp(
    `CUA_REPL_ENABLED_SURFACES:${escapeRegExp(builder.groups.builderSurfaces)}\\.join\\(","\\),` +
      `(?<patched>\\.\\.\\.\\("linux"===process\\.platform&&${escapeRegExp(builder.groups.builderSurfaces)}\\.includes\\("computer"\\)\\?\\{` +
      `CODEX_LINUX_CUA_HOST_SOCKET:process\\.env\\.CODEX_LINUX_CUA_HOST_SOCKET,NODE_REPL_JS_BANNER:[^}]+\\}:\\{\\}\\),)?`, "gu"),
  "current split builder environment");
  const sharedCall = uniqueMatch(chunk, new RegExp(
    `${escapeRegExp(builder.groups.builder)}\\(\\{\\.\\.\\.(?<options>${ID}),sharedPlugin:!0\\}\\)`, "gu"),
  "current split shared plugin builder");
  const sharedOwner = enclosingFunction(chunk, sharedCall.index);
  if (sharedOwner == null) throw drift("current split shared plugin synchronizer owner");
  const sharedOwnerSource = chunk.slice(sharedOwner.start, sharedOwner.end);
  const sharedOwnerHeader = sharedOwnerSource.match(new RegExp(
    `^async function ${ID}\\((?<pluginRoot>${ID}),(?<options>${ID})\\)\\{`, "u"));
  if (sharedOwnerHeader == null) throw drift("current split shared plugin synchronizer parameters");
  uniqueMatch(sharedOwnerSource, new RegExp(
    `${ID}(?:\\(\\))?\\.join\\(${escapeRegExp(sharedOwnerHeader.groups.pluginRoot)},"\\.mcp\\.json"\\)`, "gu"),
  "current split shared plugin root ownership");
  if (sharedOwnerHeader.groups.options !== sharedCall.groups.options) {
    throw drift("current split shared plugin synchronizer parameters");
  }
  // Work prepares the executor plugin by copying it into a `.staging-<uuid>`
  // directory and synchronizing that temporary root. The synchronizer must
  // therefore never derive a trusted runtime root from its own argument; the
  // pinned root travels on the launch options instead.
  // Direct sync and Work both spread the launch options. Keep the selected
  // plugin root on those options *before* the structuredClone, so the pinned
  // path also participates in the executor cache key.
  const launch = uniqueMatch(chunk, new RegExp(
    `\\{codexHome:(?<home>${ID}),marketplaceName:(?<market>${ID}),runtimePaths:${ID},` +
      `browserBackends:(?<backends>${ID}),cuaReplSurfaces:(?<surfaces>${ID})\\}=(?<selection>${ID}),` +
      `(?<thread>${ID})=await ${ID}\\.${ID}\\(\\{appServerConnection:${ID},appVersion:${ID},selection:\\k<selection>,` +
      `hostServicesPipePath:null,includePrivateProcessEnv:!1\\}\\)[^;]{0,200};if\\("local"===${ID}\\.hostConfig\\.kind\\)\\{let (?<repl>${ID})=\\k<thread>\\?\\.\\["mcp_servers\\.node_repl"\\],` +
      `(?<config>${ID})=\\{browserBackends:\\k<backends>,deferTools:(?<features>${ID})\\.deferCuaTools,` +
      `confirmationPolicyConfig:${ID},omitCuaConfirmationPolicyBySku:\\k<features>\\.omitCuaConfirmationPolicyBySku,` +
      `surfaces:\\k<surfaces>,(?<node>nodeRepl:${ID}\\?void 0:\\k<repl>)(?<root>,${ROOT_KEY}:\\k<selection>\\.${ROOT_KEY})?\\};` +
      `${ID}=\\(${ID}=await ${ID}\\.${ID}\\(\\{\\.\\.\\.\\k<config>,codexHome:\\k<home>,marketplaceName:\\k<market>,` +
      `marketplaces:${ID}\\}\\)\\)\\?structuredClone\\(\\k<config>\\):null`, "gu"),
  "current split Work launch options");
  const daemonCall = uniqueMatch(chunk, new RegExp(
    `${ID}\\.${ID}\\(\\{browserBackends:(?<selection>${ID})\\.browserBackends,` +
      `deferTools:\\k<selection>\\.desktopFeatureAvailability\\.deferCuaTools,confirmationPolicyConfig:${ID}\\.confirmationPolicyConfig,` +
      `omitCuaConfirmationPolicyBySku:\\k<selection>\\.desktopFeatureAvailability\\.omitCuaConfirmationPolicyBySku,` +
      `surfaces:\\k<selection>\\.cuaReplSurfaces,nodeRepl:${ID}(?<root>,${ROOT_KEY}:\\k<selection>\\.${ROOT_KEY})?\\}\\)`, "gu"),
  "current split daemon builder");
  const root = `codexLinuxCuaPluginRoot`;
  const cacheRoot = `${lookup.groups.constants}.${cacheRootExport}({codexHome:${selectionReturn.groups.home},` +
    `localVersion:codexLinuxCuaPlugin.plugin.localVersion,marketplaceName:codexLinuxCuaPlugin.marketplace.name,` +
    `pluginName:codexLinuxCuaPlugin.plugin.name})`;
  const selectionInjection = `${marker}let codexLinuxCuaPlugin=${lookup.groups.lookup}.${lookup.groups.lookupFn}({marketplaceName:${selectionReturn.groups.market},` +
    `marketplaces:${selectionOwner.groups.marketplaces},pluginName:${lookup.groups.constants}.${lookup.groups.pluginConst}}),${root}=` +
    `codexLinuxCuaPlugin?.plugin.installed?("linux"===process.platform&&${selector.groups.native}?codexLinuxPinNativeRuntime(${cacheRoot}):${cacheRoot}):null;`;
  const helperSource = pinNativeRuntimeGeneration.toString().replace("pinNativeRuntimeGeneration", "codexLinuxPinNativeRuntime");
  const rootGuardSource = `if("linux"===process.platform&&${builder.groups.builderSurfaces}.includes("computer")){${rootGuard(ROOT_KEY)}}`;
  const guarded = builderSource.startsWith(rootGuardSource, builder[0].length);
  const patched = selector.groups.linux != null || builder.groups.root != null || service.groups.patched != null ||
    environment.groups.patched != null || launch.groups.root != null || daemonCall.groups.root != null ||
    guarded || chunk.includes(marker) || chunk.includes("codexLinuxPinNativeRuntime");
  if (patched) {
    if (selector.groups.linux != null && selector.groups.modeLinux != null && selectionReturn.groups.selectionRoot != null && builder.groups.root != null &&
        service.groups.patched != null && environment.groups.patched != null && launch.groups.root != null &&
        daemonCall.groups.root != null && guarded &&
        chunk.split(marker).length === 2 && selectionModule.includes(selectionInjection) &&
        chunk.includes("\n;" + helperSource + "\n") &&
        chunk.split("function codexLinuxPinNativeRuntime(").length === 2) {
      recordStrategy("unified-runtime", "already-applied");
      return chunk;
    }
    throw drift("partial current split unified Computer Use patch");
  }
  const g = selector.groups;
  const selectorReplacement =
    `${g.native}=${g.ready}&&${g.features}.computerUse&&${g.legacy}.computerUseEnabled&&("win32"===${g.runtime}.platform||"darwin"===${g.runtime}.platform&&null!=${g.legacy}.paths.serviceAppPath)` +
    `||${g.ready}&&"linux"===${g.runtime}.platform&&${g.features}.computerUse&&${g.legacy}.computerUseEnabled,` +
    `${g.mode}="linux"===${g.runtime}.platform?${g.native}:${g.modeValue}`;
  const returnReplacement = selectionReturn[0].replace(/\}$/, `,${ROOT_KEY}:${root}}`);
  const selectionReturnIndex = selectionModule.lastIndexOf("return ", selectionReturnIndexInModule);
  if (selectionReturnIndex < 0 || selectionReturnIndexInModule - selectionReturnIndex > 200) {
    throw drift("current split selection return owner");
  }
  const builderHeader = builder[0].replace(`${builder.groups.shared}=!1}){`, `${builder.groups.shared}=!1,${ROOT_KEY}}){`) + rootGuardSource;
  const serviceReplacement = `${builder.groups.builderSurfaces}.includes("computer")&&(${service.groups.services}.sky=` +
    `"linux"===process.platform?${pluginFile(ROOT_KEY, "native-service.mjs")}:"@oai/sky/service")`;
  const environmentReplacement = `CUA_REPL_ENABLED_SURFACES:${builder.groups.builderSurfaces}.join(","),` +
    `...("linux"===process.platform&&${builder.groups.builderSurfaces}.includes("computer")?{` +
    `CODEX_LINUX_CUA_HOST_SOCKET:process.env.CODEX_LINUX_CUA_HOST_SOCKET,NODE_REPL_JS_BANNER:${bannerExpression(ROOT_KEY)}}:{}),`;
  const launchReplacement = launch[0].replace(launch.groups.node,
    () => `${launch.groups.node},${ROOT_KEY}:${launch.groups.selection}.${ROOT_KEY}`);
  const daemonReplacement = daemonCall[0].replace(/\}\)$/, `,${ROOT_KEY}:${daemonCall.groups.selection}.${ROOT_KEY}})`);
  const edits = [
    { index: selector.index, length: selector[0].length, replacement: selectorReplacement },
    { index: bounds.start + selectionReturnIndex, length: 0, replacement: selectionInjection },
    { index: bounds.start + selectionReturnIndexInModule, length: selectionReturn[0].length, replacement: returnReplacement },
    { index: builder.index, length: builder[0].length, replacement: builderHeader },
    { index: builder.index + service.index, length: service[0].length, replacement: serviceReplacement },
    { index: builder.index + environment.index, length: environment[0].length, replacement: environmentReplacement },
    { index: launch.index, length: launch[0].length, replacement: launchReplacement },
    { index: daemonCall.index, length: daemonCall[0].length, replacement: daemonReplacement },
  ];
  let result = chunk;
  for (const edit of edits.sort((a, b) => b.index - a.index)) {
    result = result.slice(0, edit.index) + edit.replacement + result.slice(edit.index + edit.length);
  }
  recordStrategy("unified-runtime", "upstream");
  return result + "\n;" + helperSource + "\n";
}

function applyUnifiedComputerUsePatchSource(chunk) {
  if (!chunk.includes("cuaReplSurfaces")) {
    // The rspack main process spans several chunks; only one owns CUA setup.
    console.warn("WARN: Could not find the unified Computer Use surface selector - skipping Linux unified Computer Use patch");
    return chunk;
  }
  const current = applyCurrentSplitArchitecture(chunk);
  if (current != null) return current;
  // Match the current selector, including variable relationships. Both pristine
  // and patched forms must have exactly one owner; drift must abort the build.
  const ownersPattern = /[\w$]+=[\w$]+&&[\w$]+\.computerUse&&[\w$]+\.computerUseEnabled&&\("win32"===[\w$]+\.platform\|\|"darwin"===[\w$]+\.platform&&null!=[\w$]+\.paths\.serviceAppPath/g;
  const chunkSelectors = [...chunk.matchAll(selectorPattern())];
  if (chunkSelectors.length !== 1 || [...chunk.matchAll(ownersPattern)].length !== 1 || !chunk.includes("cuaReplSurfaces:")) {
    throw drift("expected one native surface selector");
  }
  const bounds = moduleBounds(chunk, chunkSelectors[0].index);
  const source = chunk.slice(bounds.start, bounds.end);
  const patchedModule = applyUnifiedComputerUseModulePatch(source);
  return patchedModule === source ? chunk : chunk.slice(0, bounds.start) + patchedModule + chunk.slice(bounds.end);
}

function applyUnifiedComputerUseModulePatch(source) {
  const match = uniqueMatch(source, selectorPattern(), "expected one native surface selector");
  const { native, ready, runtime, features, legacy, mode, modeValue, linux, modeLinux } = match.groups;
  if (Boolean(linux) !== Boolean(modeLinux)) throw drift("partial native selector patch");
  // The signed package shares a config builder between the app-server host
  // helper and the per-thread configuration. Publish synchronization's
  // verified root in its cached selection, then pass that context through both
  // builder calls.
  const builder = uniqueMatch(source, new RegExp(
    `function (?<builder>[\\w$]+)\\(\\{browserBackends:(?<backends>[\\w$]+),deferTools:(?<defer>[\\w$]+),` +
      `(?:confirmationPolicyConfig:(?<confirmationPolicyConfig>${ID})=${DEFAULT_VALUE},)?` +
      `(?:omitCuaConfirmationPolicyBySku:(?<confirmationPolicy>${ID}),)?` +
      `surfaces:(?<surfaces>[\\w$]+),nodeRepl:(?<nodeRepl>[\\w$]+)` +
      `(?:,sharedPlugin:(?<sharedPlugin>${ID})=${DEFAULT_VALUE})?` +
      `\\}(?<rootParam>,(?<pluginRoot>[\\w$]+))?\\)\\{`,
    "g",
  ), "expected one native config builder");
  if (builder.groups.sharedPlugin == null) throw drift("expected one native shared plugin builder");
  const builderOwner = enclosingFunction(source, builder.index);
  if (builderOwner == null || builderOwner.start !== builder.index) throw drift("expected one native config builder");
  const builderSource = source.slice(builderOwner.start, builderOwner.end);
  const { surfaces, nodeRepl } = builder.groups;
  const currentServices = [...builderSource.matchAll(new RegExp(
    `${surfaces}\\.includes\\("computer"\\)&&\\((?<services>[\\w$]+)\\.sky="@oai/sky/service"\\)`, "g"))];
  const patchedServices = [...builderSource.matchAll(new RegExp(
    `${surfaces}\\.includes\\("computer"\\)&&\\((?<services>[\\w$]+)\\.sky=` +
      `${rootPattern(pluginFile(ROOT_PLACEHOLDER, "native-service.mjs"))}\\)`, "g"))];
  // Optional audio environment block; carried through unchanged.
  const audioEnvironmentPattern =
    `(?<audio>\\.\\.\\.${nodeRepl}\\?\\.env\\.SKY_[A-Z_]+==="1"\\?\\{` +
    `SKY_ENABLE_AUDIO:${surfaces}\\.includes\\("computer"\\)\\?"1":"0",` +
    `[^{}]*\\}:\\{\\},)`;
  const confirmationPolicy = builder.groups.confirmationPolicy;
  const confirmationPolicyConfig = builder.groups.confirmationPolicyConfig;
  // Keep the newer upstream confirmation settings in their original order.
  const policyEnvironment = confirmationPolicy == null ? "" :
    (confirmationPolicyConfig == null ? "" :
      `CUA_REPL_CONFIRMATION_POLICY_CONFIG:${confirmationPolicyConfig},`) +
    `\\[(?<policyKey>${ID})\\]:JSON\\.stringify\\(${confirmationPolicy}\\),` +
    `\\[(?<allowlistKey>${ID})\\]:\\[${nodeRepl}\\?\\.env\\[\\k<allowlistKey>\\],\\k<policyKey>` +
    (confirmationPolicyConfig == null ? "" : `,"CUA_REPL_CONFIRMATION_POLICY_CONFIG"`) +
    `\\]\\.filter\\(Boolean\\)\\.join\\(","\\),`;
  const environmentPrefix = `(?<environmentPrefix>\\{\\.\\.\\.${nodeRepl}\\?\\.env,${policyEnvironment}CUA_REPL_ENABLED_SURFACES:${surfaces}\\.join\\(","\\),)`;
  const servicesEnvironment = `\\[(?<constants>[\\w$]+)\\.(?<constant>[\\w$]+)\\]:JSON\\.stringify\\((?<services>[\\w$]+)\\)`;
  const currentBanners = [...builderSource.matchAll(new RegExp(
    environmentPrefix + audioEnvironmentPattern + servicesEnvironment, "g"))];
  const patchedBanners = [...builderSource.matchAll(new RegExp(
    environmentPrefix + "CODEX_LINUX_CUA_HOST_SOCKET:process\\.env\\.CODEX_LINUX_CUA_HOST_SOCKET," +
      `NODE_REPL_JS_BANNER:${rootPattern(bannerExpression(ROOT_PLACEHOLDER))},` +
      audioEnvironmentPattern + servicesEnvironment, "g"))];
  // The packaged cua-repl instructions path rebuilds the environment but keeps
  // caller-provided trusted services and banner; anything else drops the bridge.
  const bannerKeys = builderSource.split("NODE_REPL_JS_BANNER:").length - 1;
  const serviceKeys = builderSource.split("NODE_REPL_TRUSTED_SERVICES:").length - 1;
  const bannerFallback = [...builderSource.matchAll(new RegExp(
    `NODE_REPL_JS_BANNER:(${ID})\\.NODE_REPL_JS_BANNER\\?\\?`, "g"))];
  const serviceFallback = [...builderSource.matchAll(new RegExp(
    `NODE_REPL_TRUSTED_SERVICES:(${ID})\\.NODE_REPL_TRUSTED_SERVICES\\?\\?`, "g"))];
  if (bannerFallback.length !== 1 || serviceFallback.length !== 1 || serviceKeys !== 1 ||
      bannerKeys !== 1 + patchedBanners.length) {
    throw drift("packaged cua-repl environment no longer preserves the native bridge");
  }
  // The patch injects its own `require("node:path")` call into the builder, so
  // only that call is allowed; every other use of `require` means the builder
  // shadows it and the injected call would not reach Node's module loader.
  const injectedRequireCalls = builderSource.split('require("node:path")').length - 1;
  if (countBindingUses(builderSource, "require") !== injectedRequireCalls) {
    throw drift("native config builder shadows require");
  }
  const callPattern = new RegExp(
    `Object\\.assign\\([\\w$]+(?:\\.[\\w$]+)*,${escapeRegExp(builder.groups.builder)}\\(\\{\\.\\.\\.(?<argument>[\\w$]+),` +
      `sharedPlugin:(?<sharedPluginValue>[^,{}]+)\\}` +
      `(?<rootArg>,(?<pluginRoot>[\\w$]+))?\\)\\)`,
    "g",
  );
  const calls = [...source.matchAll(callPattern)];
  const callOwner = calls.length === 1 ? enclosingFunction(source, calls[0].index) : null;
  if (callOwner == null) throw drift("expected one app-server host owner");
  const callOwnerSource = callOwner == null ? "" : source.slice(callOwner.start, callOwner.end);
  const pluginRoots = [...callOwnerSource.matchAll(new RegExp(
    `${ID}=${ID}\\(\\)\\.join\\((?<pluginRoot>${ID}),"\\.mcp\\.json"\\)`, "g"))];
  const lifecycle = lifecycleContract(source, builder.groups.builder, callOwner);
  if (calls[0].groups.sharedPluginValue !== "!0" && calls[0].groups.sharedPluginValue !== "true") {
    throw drift("changed native shared plugin relationship");
  }
  if (calls[0].groups.argument !== lifecycle.ownerParams[1]) {
    throw drift("changed plugin cache relationship");
  }
  const serviceCurrent = currentServices.length === 1 && patchedServices.length === 0;
  const servicePatched = currentServices.length === 0 && patchedServices.length === 1;
  const bannerCurrent = currentBanners.length === 1 && patchedBanners.length === 0;
  const bannerPatched = currentBanners.length === 0 && patchedBanners.length === 1;
  // The signed package already selects the Linux native surface; the patch
  // only adds the trusted native runtime root to the shared configuration.
  const current = builder.groups.rootParam == null && calls.length === 1 &&
    calls[0].groups.rootArg == null && serviceCurrent && bannerCurrent &&
    (lifecycle.version === 2 || lifecycle.sync.groups.context == null) && lifecycle.resume.groups.root == null;
  const patched = builder.groups.rootParam != null && calls.length === 1 &&
    calls[0].groups.rootArg != null && servicePatched && bannerPatched &&
    (lifecycle.version === 2 || lifecycle.sync.groups.context != null) && lifecycle.resume.groups.root != null;
  if (!current && !patched) throw drift("expected one native trusted service selector");
  const service = current ? currentServices[0] : patchedServices[0];
  if (pluginRoots.length !== 1) throw drift("changed plugin cache relationship");
  const root = pluginRoots[0];
  const argument = lifecycle.argument;
  const syncOwnerSource = source.slice(lifecycle.syncOwner.start, lifecycle.syncOwner.end);
  // The host helper pins the verified plugin root it receives. The
  // synchronization owner pins the same root and publishes it on the cached
  // selection that the per-thread configuration reads.
  const pin = `codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(${root.groups.pluginRoot}),`;
  const syncPin = `,codexLinuxNativeRuntimeRoot=codexLinuxPinNativeRuntime(${lifecycle.derivation.root})`;
  const declarationEnd = lifecycle.derivation.offset + lifecycle.derivation.length;
  const statementEnd = syncOwnerSource.indexOf(";", declarationEnd);
  if (statementEnd < 0) throw drift("changed plugin cache relationship");
  if (!/(?:let|var)\s+$|,$/.test(syncOwnerSource.slice(0, lifecycle.derivation.offset))) {
    throw drift("changed plugin cache relationship");
  }
  const publishRoot = lifecycle.version === 2
    ? `${lifecycle.selection}.${ROOT_KEY}=codexLinuxNativeRuntimeRoot;`
    : `${argument}.${CONTEXT_KEY}.${ROOT_KEY}=codexLinuxNativeRuntimeRoot;`;
  const banner = current ? currentBanners[0] : patchedBanners[0];
  if (banner.groups.services !== service.groups.services) {
    throw drift("changed native banner relationship");
  }
  if (patched && (service.groups.pluginRoot !== builder.groups.pluginRoot ||
      banner.groups.pluginRoot !== builder.groups.pluginRoot ||
      calls[0].groups.pluginRoot !== "codexLinuxNativeRuntimeRoot")) {
    throw drift("changed native service path relationship");
  }
  const completePropagation = syncOwnerSource.split(publishRoot).length === 2 &&
    syncOwnerSource.includes(syncPin) &&
    builderSource.startsWith(builder[0] + rootGuard(builder.groups.pluginRoot)) &&
    callOwnerSource.startsWith(pin, root.index - pin.length) &&
    lifecycle.resume.groups.root != null &&
    (lifecycle.workClone == null || lifecycle.workClone.rootPresent);
  if ((current && (source.includes(publishRoot) || lifecycle.workClone?.rootPresent)) ||
      (patched && !completePropagation)) {
    throw drift("incomplete trusted root propagation");
  }
  const helperSource = pinNativeRuntimeGeneration.toString().replace("pinNativeRuntimeGeneration", "codexLinuxPinNativeRuntime");
  if (patched) {
    if (!source.includes("\n;" + helperSource + "\n") ||
        source.split("function codexLinuxPinNativeRuntime(").length !== 2)
      throw new Error("Linux unified Computer Use contract drift: runtime pin helper mismatch");
    // The patched form is re-derived from the live source, so the runtime pin
    // helper and every anchored relationship are verified present.
    recordStrategy("unified-runtime", "already-applied");
    return source;
  }
  if (source.includes("codexLinuxPinNativeRuntime") || source.includes("codexLinuxNativeRuntimeRoot"))
    throw new Error("Linux unified Computer Use contract drift: partial runtime pin");
  const pluginRoot = "codexLinuxNativeRuntimeRoot";
  // Caller and helper have independent minified scopes. A caller alias can be
  // an existing destructured parameter or local in the helper. Use a fresh
  // helper binding, including nested scopes that capture the injected value.
  const builderRoot = freshBuilderRoot(builderSource);
  const edits = [
    { index: callOwner.start + root.index, length: 0, replacement: pin },
    {
      index: match.index,
      length: match[0].length,
      replacement:
        `${native}=${ready}&&${features}.computerUse&&${legacy}.computerUseEnabled&&("win32"===${runtime}.platform||"darwin"===${runtime}.platform&&null!=${legacy}.paths.serviceAppPath)` +
        `||${ready}&&"linux"===${runtime}.platform&&${features}.computerUse&&${legacy}.computerUseEnabled,` +
        `${mode}="linux"===${runtime}.platform?${native}:${modeValue}`,
    },
    {
      index: builderOwner.start + service.index,
      length: service[0].length,
      replacement: `${surfaces}.includes("computer")&&(${service.groups.services}.sky=${pluginFile(builderRoot, "native-service.mjs")})`,
    },
    {
      index: builderOwner.start + banner.index,
      length: banner[0].length,
      replacement:
        banner.groups.environmentPrefix +
        "CODEX_LINUX_CUA_HOST_SOCKET:process.env.CODEX_LINUX_CUA_HOST_SOCKET," +
        `NODE_REPL_JS_BANNER:${bannerExpression(builderRoot)},` +
        banner.groups.audio +
        `[${banner.groups.constants}.${banner.groups.constant}]:JSON.stringify(${banner.groups.services})`,
    },
    {
      index: builder.index + builder[0].length - 2,
      length: 1,
      replacement: `,${builderRoot})`,
    },
    {
      index: builder.index + builder[0].length,
      length: 0,
      replacement: rootGuard(builderRoot),
    },
    {
      index: calls[0].index,
      length: calls[0][0].length,
      replacement: calls[0][0].slice(0, -2) + `,${pluginRoot}` + calls[0][0].slice(-2),
    },
    {
      index: lifecycle.syncOwner.start + statementEnd + 1,
      length: 0,
      replacement: publishRoot,
    },
    {
      index: lifecycle.syncOwner.start + declarationEnd,
      length: 0,
      replacement: syncPin,
    },
    {
      index: lifecycle.resume.index,
      length: lifecycle.resume[0].length,
      replacement: lifecycle.resume[0].slice(0, -1) + `,${lifecycle.resume.groups.resumeSelection}.${ROOT_KEY})`,
    },
  ];
  if (lifecycle.workClone != null) {
    edits.push({
      index: lifecycle.workClone.index,
      length: lifecycle.workClone.value.length,
      replacement: lifecycle.workClone.replacement,
    });
  }
  let patchedSource = source;
  for (const edit of edits.sort((left, right) => right.index - left.index)) {
    patchedSource = patchedSource.slice(0, edit.index) + edit.replacement +
      patchedSource.slice(edit.index + edit.length);
  }
  recordStrategy("unified-runtime", "upstream");
  return patchedSource + "\n;" + helperSource + "\n";
}

module.exports = { applyUnifiedComputerUsePatch, countBindingUses };
