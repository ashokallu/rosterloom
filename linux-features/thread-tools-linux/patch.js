"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { findMatchingBrace, escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");

const THREAD_TOOLS_GATE = "2395575782";
// Official 26.924 exposes the thread tools as a direct app-tool group and no
// longer has the feature override this patch used to lift. Prove that native
// group semantically (unique tool-name constants, unique definitions, and one
// direct group containing all of them) before accepting it as already enabled.
const IDENT = "[A-Za-z_$][\\w$]*";

function uniqueCapture(source, pattern) {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0][1] : null;
}

function escapeIdent(name) {
  return name.replace(/\$/g, "\\$");
}


function hasNativeThreadTools(source, groupSource = source, resolve = name => name) {
  if (source.includes("thread_tools") || source.includes(THREAD_TOOLS_GATE)) return false;
  const definitions = {};
  for (const tool of ["create_thread", "read_thread", "send_message_to_thread", "list_projects"]) {
    const nameVar = uniqueCapture(source, new RegExp(`(${IDENT})=\`${tool}\``, "g"));
    if (nameVar == null) return false;
    const definition = uniqueCapture(
      source,
      new RegExp(`(?<![\\w$])(${IDENT})=\\{name:${escapeIdent(nameVar)},`, "g"),
    );
    if (definition == null) return false;
    definitions[tool] = resolve(definition);
    if (definitions[tool] == null) return false;
  }
  const groups = [...groupSource.matchAll(
    new RegExp(`function ${IDENT}\\(${IDENT},\\{availableHandoffHosts:[^}]*forkThreadEnabled:[^}]*\\}=\\{\\}\\)\\{return ${IDENT}\\?\\[([^\\n]*?)\\]\\.map\\(`, "g"),
  )];
  if (groups.length !== 1) return false;
  const members = `,${groups[0][1]},`;
  const direct = (name) => members.includes(`,${name},`);
  const withModels = (name) => new RegExp(`,${IDENT}\\(${escapeIdent(name)},${IDENT}\\),`).test(members);
  return direct(definitions.list_projects) &&
    direct(definitions.read_thread) &&
    withModels(definitions.create_thread) &&
    withModels(definitions.send_message_to_thread);
}

// True while the bracket stack opened at `open` is still the only open level at
// `end`. String literals are skipped; template literals and regex-capable slashes
// fail closed.
function stillOpenAt(source, open, end) {
  const closers = { "]": "[", ")": "(", "}": "{" };
  const stack = [];
  for (let i = open; i < end; i += 1) {
    const char = source[i];
    if (char === '"' || char === "'") {
      let close = i + 1;
      while (close < end && source[close] !== char) close += source[close] === "\\" ? 2 : 1;
      if (close >= end) return false;
      i = close;
    } else if (char === "`" || char === "/") {
      return false;
    } else if (char === "[" || char === "(" || char === "{") {
      stack.push(char);
    } else if (closers[char] != null && stack.pop() !== closers[char]) {
      return false;
    }
  }
  return stack.length === 1;
}

// The group's spread must sit directly in a local array binding of the nearest
// enclosing function body that takes a single (plain or destructured) parameter,
// and that binding must be the `tools` option of the function's returned registrar
// call, `X.Y({...})`, reached by a return sequence. Extra uses are limited to
// `.push(...)` calls in the same function.
function isRegisteredGroupArray(source, spreadIndex) {
  let fnOpen = -1;
  for (let i = spreadIndex - 1; i >= 0 && fnOpen < 0; i -= 1) {
    if (source[i] !== "{" || findMatchingBrace(source, i) <= spreadIndex) continue;
    if (/function\((?:\{[^{}]*\}|[A-Za-z_$][\w$]*)\)\s*$/.test(source.slice(Math.max(0, i - 400), i))) fnOpen = i;
  }
  if (fnOpen < 0) return false;
  const fnClose = findMatchingBrace(source, fnOpen);
  if (fnClose < 0) return false;
  const candidates = [...source.slice(fnOpen + 1, spreadIndex).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)=\[/g)]
    .map(match => ({ name: match[1], open: fnOpen + 1 + match.index + match[0].length - 1 }))
    .filter(candidate => stillOpenAt(source, candidate.open, spreadIndex));
  if (candidates.length !== 1) return false;
  const { name } = candidates[0];
  const usage = source.slice(fnOpen + 1, fnClose);
  const refs = [...usage.matchAll(new RegExp(`(?<![\\w$.])${escapeIdent(name)}(?![\\w$])`, "g"))].length;
  const pushes = [...usage.matchAll(new RegExp(`(?<![\\w$.])${escapeIdent(name)}\\.push\\(`, "g"))].length;
  const tools = [...usage.matchAll(new RegExp(`(?<![\\w$.])tools:${escapeIdent(name)}(?=[,}])`, "g"))];
  // Every reference must be the declaration, a `.push(...)` call or the `tools`
  // option; the current package appends four conditional entries before it
  // registers the array, so the exact accounting proves the binding on its own.
  if (tools.length !== 1 || refs !== 1 + pushes + tools.length) return false;
  const toolsAt = fnOpen + 1 + tools[0].index;
  let objOpen = -1;
  for (let i = toolsAt - 1; i > fnOpen && objOpen < 0; i -= 1) {
    if (source[i] === "{" && findMatchingBrace(source, i) > toolsAt) objOpen = i;
  }
  const objClose = objOpen < 0 ? -1 : findMatchingBrace(source, objOpen);
  if (objClose < 0 || source[objClose + 1] !== ")") return false;
  const object = source.slice(objOpen, objClose + 1);
  if (!["eagerToolNames", "deferredToolNames", "additionalNamespaces"].every(key =>
    new RegExp(`(?<![\\w$.])${key}:`).test(object))) return false;
  const callee = source.slice(Math.max(fnOpen, objOpen - 40), objOpen)
    .match(/(?<![\w$.])[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\($/);
  if (callee == null) return false;
  const calleeStart = objOpen - callee[0].length;
  const returnAt = source.lastIndexOf("return", calleeStart);
  if (returnAt <= fnOpen || /[;{}]/.test(source.slice(returnAt + "return".length, calleeStart))) return false;
  return true;
}

// Official 26.1204 moved some tool-name constants out of the definitions
// module: the definition reads `name:o.D` where `o` imports a tiny module whose
// export object carries `D:"read_thread"`. Resolve that name through the
// definition module's own import binding; both the exporting module and the
// import binding must be unique or the proof fails closed.
function importedToolName(definitionSource, exportRequire, modules, tool) {
  const owners = modules.flatMap(module => {
    const [, exportParam, requireParam] = module.params ?? [];
    if (!requireParam || !exportParam || !module.body.startsWith(`{${requireParam}.d(${exportParam},`)) return [];
    const keys = [...module.body.matchAll(new RegExp(`(?<![\\w$])(${IDENT}):"${tool}"(?=[,}])`, "g"))];
    return keys.length === 1 ? [{ id: module.id, key: keys[0][1] }] : [];
  });
  if (owners.length !== 1) return null;
  const alias = uniqueCapture(definitionSource,
    new RegExp(`(?<![\\w$])(${IDENT})=${escapeIdent(exportRequire)}\\(${escapeRegExp(JSON.stringify(owners[0].id))}\\)`, "g"));
  return alias ? `${alias}.${owners[0].key}` : null;
}

function hasRspackNativeThreadTools(definition, group, modules = []) {
  const id = definition?.id;
  const source = definition?.body;
  const body = group?.body;
  if (typeof id !== "string" || typeof source !== "string" || typeof body !== "string") return false;
  const requireName = group.params?.[2];
  const exportName = definition.params?.[1];
  const exportRequire = definition.params?.[2];
  if (!requireName || !exportName || !exportRequire) return false;
  const exportStart = source.lastIndexOf(`${exportRequire}.d(${exportName},`);
  if (exportStart < 0) return false;
  const exports = source.slice(exportStart);
  const refs = {};
  for (const tool of ["create_thread", "read_thread", "send_message_to_thread", "list_projects"]) {
    const literal = [...source.matchAll(new RegExp(`(${IDENT})="${tool}"`, "g"))];
    if (literal.length > 1) return false;
    const name = literal.length === 1 ? literal[0][1] :
      source.includes(`"${tool}"`) ? null : importedToolName(source, exportRequire, modules, tool);
    if (!name) return false;
    const local = uniqueCapture(source, new RegExp(`(?<![\\w$])(${IDENT})=\\{name:${escapeRegExp(name)},`, "g"));
    const inline = uniqueCapture(exports, new RegExp(`(?:\\{|,)(${IDENT}):\\{name:${escapeRegExp(name)},`, "g"));
    // The export object lists a definition either as a value (`By:N`) or, since
    // 26.1204, as a getter (`By:()=>N`).
    const exported = local && uniqueCapture(exports, new RegExp(`(?:\\{|,)(${IDENT}):(?:\\(\\)=>)?${escapeIdent(local)}(?=[,}])`, "g"));
    if (Boolean(inline) === Boolean(exported)) return false;
    refs[tool] = inline || exported;
  }
  const imports = [...body.matchAll(new RegExp(`(?<![\\w$])(${IDENT})=${escapeIdent(requireName)}\\(${JSON.stringify(id)}\\)`, "g"))];
  if (imports.length !== 1) return false;
  const alias = imports[0][1];
  // Official 26.1201 emits the app-tool group as an immediately invoked function:
  // one destructured parameter whose body returns the array directly, called with
  // the host-services object. The signature must carry both the handoff-host and
  // fork-thread options, and the call must pass the same handoff-host option.
  // The IIFE must be a spread element of the enclosing array literal and its
  // call must be the consequent of a `cond ? group : []` spread. That array must
  // be a local binding passed as `tools` to the registrar (see
  // isRegisteredGroupArray), so a discarded array cannot prove registration.
  const groups = [...body.matchAll(new RegExp(
    `(?<=\\.\\.\\.${IDENT}\\?)function\\(\\{(?=[\\s\\S]{0,6000}?availableHandoffHosts:)[\\s\\S]{0,6000}?forkThreadEnabled:[^,}]*,pinThreadEnabled:[^}]*\\}\\)\\{return\\[([\\s\\S]{0,5000}?)\\]\\}\\(\\{availableHandoffHosts:[^}]*\\}\\):\\[\\]`, "g",
  ))];
  if (groups.length !== 1) return false;
  if (!isRegisteredGroupArray(body, groups[0].index)) return false;
  const members = groups[0][1];
  return ["create_thread", "read_thread", "send_message_to_thread", "list_projects"].every(tool =>
    new RegExp(`(?<![\\w$])${escapeIdent(alias)}\\.${escapeIdent(refs[tool])}(?![\\w$])`).test(members));
}

function inspectThreadToolsAssets(extractedDir) {
  const fs = require("node:fs"), path = require("node:path");
  const root = path.join(extractedDir, "webview", "assets");
  const read = pattern => fs.readdirSync(root).filter(name => pattern.test(name)).map(name => ({
    name, source: fs.readFileSync(path.join(root, name), "utf8"),
  }));
  const tools = read(/^initialize-app-host-services-[^.]+\.js$/).filter(chunk =>
    chunk.source.includes("availableHandoffHosts:") && chunk.source.includes("forkThreadEnabled:"));
  const definitions = read(/^thread-handoff-dynamic-tool-progress-[^.]+\.js$/).filter(chunk =>
    chunk.source.includes("`create_thread`") && chunk.source.includes("`read_thread`"));
  let valid = false;
  if (tools.length === 1 && definitions.length === 1) {
    const support = require("../computer-use-linux/native-parent-child-relationships.js").nativeChunkSupport;
    const exports = support.moduleExports(definitions[0].source)?.exported ?? new Map();
    const escaped = definitions[0].name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const imports = [...tools[0].source.matchAll(new RegExp(`import\\{([^{}]*)\\}from"\\./${escaped}"`, "g"))];
    if (imports.length === 1) {
      const aliases = new Map(imports[0][1].split(",").map(entry => {
        const [name, local = name] = entry.split(" as "); return [name, local];
      }));
      valid = hasNativeThreadTools(definitions[0].source, tools[0].source, local => {
        const names = [...exports].filter(([, value]) => value === local);
        return names.length === 1 ? aliases.get(names[0][0]) : null;
      });
    }
  }
  if (!valid) {
    const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
    const modules = listWebviewScriptAssets(extractedDir).flatMap(name => {
      const source = fs.readFileSync(path.join(root, name), "utf8");
      return source.includes('"create_thread"') || source.includes("availableHandoffHosts:")
        ? rspackModules(source) : [];
    });
    // The read_thread name may be imported (26.1204), so it does not select the
    // definitions module; the proof below still requires it to resolve.
    const rspackDefinitions = modules.filter(module => module.body.includes('"create_thread"') &&
      module.body.includes('"send_message_to_thread"') && module.body.includes('"list_projects"'));
    const rspackGroups = modules.filter(module => module.body.includes("availableHandoffHosts:") &&
      module.body.includes("forkThreadEnabled:"));
    valid = rspackDefinitions.length === 1 && rspackGroups.length === 1 &&
      hasRspackNativeThreadTools(rspackDefinitions[0], rspackGroups[0], modules);
  }
  recordStrategy("thread-tools-override", valid ? "upstream-native" : "none");
  return { matched: valid ? 1 : 0, changed: 0, reason: valid ? null : "native thread-tool imports and group not proved" };
}

function applyThreadToolsLinuxPatch(source) {
  if (hasNativeThreadTools(source)) {
    recordStrategy("thread-tools-override", "upstream-native");
    return source;
  }
  recordStrategy("thread-tools-override", "none");
  console.warn(
    "WARN: Could not prove the native thread-tools contract - skipping Linux thread-tools override patch",
  );
  return source;
}

const descriptors = [
  {
    id: "thread-tools-override",
    phase: "extracted-app:post-webview",
    order: 20_760,
    ciPolicy: "optional",
    missingDescription: "current thread-tools app-initial bundle",
    skipDescription: "Linux thread-tools override patch",
    apply: inspectThreadToolsAssets,
    status: result => ({ status: result?.reason == null ? "already-applied" : "skipped-optional", reason: result?.reason }),
  },
];

module.exports = {
  THREAD_TOOLS_GATE,
  applyThreadToolsLinuxPatch,
  hasNativeThreadTools,
  hasRspackNativeThreadTools,
  inspectThreadToolsAssets,
  descriptors,
};
