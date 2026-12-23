"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");

const AUTOMATION_READ_PROJECTION_MARKER = "codexLinuxAutomationReadProjectionV1";
const AUTOMATION_READ_VIEW_MARKER = "codexLinuxAutomationReadViewHandlerV1";
const AUTOMATION_READ_VIEW_RESPONSE = "codexLinuxAutomationReadViewResponse";
const AUTOMATION_READ_HELPER = "codexLinuxAutomationReadById";
const AUTOMATION_READ_ITEM = "codexLinuxAutomationItem";

const ID = "[A-Za-z_$][\\w$]*";
// The current bundle reaches its schema library through member expressions
// such as `I.string()`, so library references are matched as member paths.
const MEMBER = "[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*";

// Official 26.915 moved automation tool execution out of the webview and into
// the main process, so this contract now spans two sources. Both sides are
// derived structurally: the minified identifiers around them have been renamed
// by every upstream release so far, while the surrounding shapes have not.

// --- main bundle: automation tool handler ---------------------------------
// The handler is an immediately invoked function inside the guarded
// local-automation method. Keep both upstream host and migration guards ahead
// of the injected view branch. Guard, failure and success responses all come
// from one automation tool module, named by key rather than by inline text.
const TOOL_INLINE_HEADER_PATTERN = new RegExp(
  `#(?<method>${ID})\\((?<request>${ID}),(?<service>${ID})\\)\\{return"local"!==\\k<request>\\.hostId\\?` +
    `Promise\\.resolve\\(\\{response:(?<tool>${ID})\\.(?<toolExport>${ID})\\.(?<responses>${ID})\\.(?<refuse>${ID})\\("unsupportedHost"\\)\\}\\):` +
    "this\\.habitatAutomationsService\\?\\.isLocalMigrationActive\\(\\)\\?" +
    "Promise\\.resolve\\(\\{response:\\k<tool>\\.\\k<toolExport>\\.\\k<responses>\\.\\k<refuse>\\(null!=this\\.habitatAutomationsService\\.getMigrationOwner\\(\\)" +
    '\\?"syncComplete":"syncPending"\\)\\}\\):' +
    `async function\\((?<owner>${ID}),\\{threadId:(?<thread>${ID}),argumentsValue:(?<raw>${ID})\\}\\)\\{`,
  "g",
);
const TOOL_ARGUMENTS_PATTERN = new RegExp(`if\\("delete"===(${ID})\\.mode\\)\\{`, "g");

// --- main bundle: the store accessor and its public get-by-id --------------
// Read off the automation service's delete path, which reads the item by id
// before removing it.
const STORE_READ_PATTERN = new RegExp(
  `async\\s*#(${ID})\\((${ID}),(${ID})\\)\\{\\3\\?\\.assertCurrent\\(\\);` +
    `let\\{item:(${ID}),status:(${ID})\\}=this\\.habitatAutomationsService\\?` +
    `await this\\.habitatAutomationsService\\.delete\\(\\2\\):` +
    `\\{item:await (${ID})\\.(${ID})\\.automations\\.getAutomation\\(\\2\\),status:await \\6\\.\\7\\.automations\\.deleteAutomation\\(\\2\\)\\},`,
  "g",
);

// --- main bundle: the automation tool module ------------------------------
// The tool module owns the argument schema, the keyed refusals and the success
// builder, and reaches the shared tool-result library for both outcomes. Prove
// each of those inside the one module the handler imports.
const RENDERED_TEXT = '"Rendered automation card in the app."';

function automationToolModule(source, toolModule) {
  const moduleId = importedModuleId(source, toolModule);
  if (moduleId == null) return null;
  const head = uniqueMatch(source, new RegExp(`[{,]${moduleId}\\(${ID},${ID},${ID}\\)\\{`, "g"));
  if (head == null) return null;
  const open = head.index + head[0].length - 1;
  const close = findMatchingBrace(source, open);
  return close === -1 ? null : source.slice(open, close + 1);
}

function importedModuleId(source, alias) {
  return uniqueMatch(source, new RegExp(`(?<![\\w$.])${escapeRegExp(alias)}=${ID}\\((\\d+)\\)`, "g"))?.[1] ?? null;
}

// Returns the builder head, the detail helper and the library exports, or null
// when the module does not answer through them.
function automationToolResponses(moduleSource, { toolExport }) {
  const exported = uniqueMatch(moduleSource, new RegExp(
    `[{,]${escapeRegExp(toolExport)}:(${ID})(?=[},])`, "g"));
  if (exported == null) return null;
  const definitionVar = exported[1];
  const definition = uniqueMatch(moduleSource, new RegExp(
    `[{,]${escapeRegExp(definitionVar)}=(${ID})\\.(${ID})\\(\\{(?=name:${ID},parameters:${ID},definition:)`, "g"));
  if (definition == null) return null;
  const definitionOpen = definition.index + definition[0].length - 1;
  const definitionClose = findMatchingBrace(moduleSource, definitionOpen);
  if (definitionClose === -1) return null;
  const definitionBody = moduleSource.slice(definitionOpen, definitionClose + 1);
  const factory = uniqueMatch(definitionBody, new RegExp(
    `[{,]responses:\\((?<output>${ID}),(?<toolName>${ID})\\)=>\\{`, "g"));
  if (factory == null) return null;
  const factoryOpen = factory.index + factory[0].length - 1;
  const factoryClose = findMatchingBrace(definitionBody, factoryOpen);
  if (factoryClose === -1) return null;
  const { output, toolName } = factory.groups;
  const body = definitionBody.slice(factoryOpen, factoryClose + 1);
  const detail = uniqueMatch(body, new RegExp(
    `function (${ID})\\((${ID}),(${ID})\\)\\{return ${escapeRegExp(output)}\\.items\\(` +
      `\\[\\{type:"inputText",text:\\2\\},\\{type:"inputText",text:JSON\\.stringify\\(\\3\\)\\}\\]\\)\\}`, "g"));
  const invalid = uniqueMatch(body, new RegExp(
    `[{,]invalidArguments:(${ID})=>${escapeRegExp(output)}\\.invalidArguments\\(${escapeRegExp(toolName)},\\1\\),`, "g"));
  const failed = uniqueMatch(body, new RegExp(
    `[{,]failed:(${ID})=>${escapeRegExp(output)}\\.failure\\((${ID})\\[\\1\\]\\)`, "g"));
  const mutationFailed = uniqueMatch(body, new RegExp(
    `[{,]mutationFailed:\\((?<mode>${ID}),(?<error>${ID})\\)=>` +
      `\\k<error> instanceof ${ID}\\|\\|\\k<error> instanceof Error&&\\(` +
      `\\k<error>\\.message===${ID}\\.${ID}\\|\\|\\k<error>\\.message===${ID}\\.${ID}\\|\\|\\k<error>\\.message===${ID}\\.${ID}\\)\\?` +
      `${escapeRegExp(output)}\\.failure\\(\\k<error>\\.message\\):` +
      `${escapeRegExp(output)}\\.failure\\(\\x60Failed to \\$\\{\\k<mode>\\} automation\\.\\x60\\),`, "g"));
  const rendered = uniqueMatch(body, new RegExp(
    `[{,]rendered:\\(\\)=>${escapeRegExp(output)}\\.text\\(${escapeRegExp(RENDERED_TEXT)}\\),`, "g"));
  const deleted = uniqueMatch(body, new RegExp(
    `[{,]deleted\\((${ID}),(${ID})\\)\\{`, "g"));
  if (
    detail == null || invalid == null || failed == null || mutationFailed == null || rendered == null ||
    deleted == null ||
    detail[1] === output || detail[2] === output || detail[3] === output || detail[2] === detail[3] ||
    countOccurrences(body, `${detail[1]}("not_found"===`) !== 1 ||
    countOccurrences(moduleSource, `${failed[2]}={unsupportedHost:"Automations are only supported for local threads.",`) !== 1
  ) return null;
  return { detail: detail[1], rendered: rendered[0], next: deleted[0].slice(1) };
}

// --- webview asset: structured result schema ------------------------------
function resultSchemaPattern(patched) {
  const modes = patched
    ? "\\[`view`,`create`,`update`,`delete`\\]"
    : "\\[`create`,`update`,`delete`\\]";
  const extra = patched
    ? `exists:(${ID})\\(\\)\\.optional\\(\\),` +
      "status:\\4\\(\\[`ACTIVE`,`PAUSED`\\]\\)\\.optional\\(\\)," +
      "hasNextRun:\\5\\(\\)\\.optional\\(\\),"
    : "";
  return new RegExp(
    `(${ID})=(${ID})\\(\\{automationId:(${ID})\\(\\)\\.trim\\(\\)\\.min\\(1\\),` +
      `mode:(${ID})\\(${modes}\\)\\.optional\\(\\),` +
      extra +
      "deleteStatus:\\4\\(\\[`deleted`,`not_found`\\]\\)\\.optional\\(\\)," +
      `snapshot:(${ID})\\.nullable\\(\\)\\.optional\\(\\)\\}\\)\\.strip\\(\\)`,
    "g",
  );
}

// --- webview asset: conversation-item projection ---------------------------
function conversationProjectionPattern(patched) {
  const extra = patched ? "exists:\\1\\.exists,status:\\1\\.status,hasNextRun:\\1\\.hasNextRun," : "";
  return new RegExp(
    `result:(${ID})==null\\?null:\\{automationId:\\1\\.automationId,mode:\\1\\.mode\\?\\?null,` +
      extra +
      "deleteStatus:\\1\\.deleteStatus,snapshot:\\1\\.snapshot\\}",
    "g",
  );
}

// --- current bundle style: webview asset ---------------------------------
function resultSchemaPatternQuoted(patched) {
  const modes = patched
    ? "\\[\"view\",\"create\",\"update\",\"delete\"\\]"
    : "\\[\"create\",\"update\",\"delete\"\\]";
  const extra = patched
    ? `exists:(${MEMBER})\\(\\)\\.optional\\(\\),` +
      "status:\\4\\(\\[\"ACTIVE\",\"PAUSED\"\\]\\)\\.optional\\(\\)," +
      "hasNextRun:\\5\\(\\)\\.optional\\(\\),"
    : "";
  return new RegExp(
    `(${MEMBER})=(${MEMBER})\\(\\{automationId:(${MEMBER})\\(\\)\\.trim\\(\\)\\.min\\(1\\),` +
      `mode:(${MEMBER})\\(${modes}\\)\\.optional\\(\\),` +
      extra +
      "deleteStatus:\\4\\(\\[\"deleted\",\"not_found\"\\]\\)\\.optional\\(\\)," +
      `snapshot:(${MEMBER})\\.nullable\\(\\)\\.optional\\(\\)\\}\\)\\.strip\\(\\)${patched ? `\\/\\*${AUTOMATION_READ_PROJECTION_MARKER}\\*\\/` : ""}`,
    "g",
  );
}

function conversationProjectionPatternQuoted(patched) {
  const extra = patched
    ? "exists:\\1\\.exists,status:\\1\\.status,hasNextRun:\\1\\.hasNextRun,"
    : "";
  return new RegExp(
    `result:null==(${ID})\\?null:\\{automationId:\\1\\.automationId,mode:\\1\\.mode\\?\\?null,` +
      extra +
      "deleteStatus:\\1\\.deleteStatus,snapshot:\\1\\.snapshot\\}",
    "g",
  );
}

// Official 26.1215+ spreads the validated automation result object into the
// conversation projection: `result:{...e,mode:e.mode??null,snapshot:e.snapshot??null,deleteStatus:e.deleteStatus}`.
function conversationSpreadProjectionPatternQuoted(patched) {
  const extra = patched
    ? "exists:\\1\\.exists,status:\\1\\.status,hasNextRun:\\1\\.hasNextRun,"
    : "";
  return new RegExp(
    `result:\\{\\.\\.\\.(${ID}),mode:\\1\\.mode\\?\\?null,snapshot:\\1\\.snapshot\\?\\?null,` +
      extra +
      "deleteStatus:\\1\\.deleteStatus\\}",
    "g",
  );
}

// The current bundle builds its boolean schema through a member of the same
// schema library the result schema uses. The library is only provable when
// the module id bound to it inside its own module scope is also bound to an
// identifier that builds a boolean schema somewhere in the same asset.
const MODULE_SCOPE_PATTERN = /[,{]([A-Za-z0-9_$]{2,12})\(e,t,n\)\{/g;
const MODULE_BINDING_PATTERN = /([A-Za-z_$][\w$]*)=n\("([^"]+)"\)/g;

function moduleScopes(source) {
  const modules = rspackModules(source);
  if (modules.length > 0) return modules.map(module => {
    const bindings = new Map();
    const requireName = module.params[2];
    if (requireName) {
      const pattern = new RegExp(`(${ID})=${escapeRegExp(requireName)}\\("([^"]+)"\\)`, "g");
      for (const match of module.body.slice(0, 2048).matchAll(pattern)) bindings.set(match[1], match[2]);
    }
    return { start: module.start, body: module.body, bindings };
  });
  const scopes = [];
  for (const match of source.matchAll(MODULE_SCOPE_PATTERN)) {
    const bodyStart = match.index + match[0].length - 1;
    const bodyEnd = findMatchingBrace(source, bodyStart);
    if (bodyEnd === -1) continue;
    const header = source.slice(bodyStart + 1, Math.min(bodyStart + 2048, bodyEnd));
    const bindings = new Map();
    for (const binding of header.matchAll(MODULE_BINDING_PATTERN)) {
      bindings.set(binding[1], binding[2]);
    }
    scopes.push({ start: match.index, body: source.slice(bodyStart, bodyEnd + 1), bindings });
  }
  return scopes;
}

function scopeAt(scopes, index) {
  let found = null;
  for (const scope of scopes) {
    if (scope.start > index) break;
    found = scope;
  }
  return found;
}

function booleanLibraryFactory(scopes, index, library) {
  const scope = scopeAt(scopes, index);
  const moduleId = scope?.bindings.get(library);
  if (moduleId == null) return null;
  const evidence = new Map();
  for (const other of scopes) {
    for (const [identifier, bound] of other.bindings) {
      if (bound !== moduleId) continue;
      if (other.body.includes(`${identifier}.boolean(`)) return `${library}.boolean`;
      const pattern = new RegExp(`(?:\\{|,)(?<field>writable|enabled):${escapeRegExp(identifier)}\\.(?<factory>${ID})\\(\\)`, "g");
      for (const { groups } of other.body.matchAll(pattern)) {
        if (!evidence.has(groups.factory)) evidence.set(groups.factory, new Set());
        evidence.get(groups.factory).add(groups.field);
      }
    }
  }
  const factories = [...evidence].filter(([, fields]) => fields.size === 2);
  return factories.length === 1 ? `${library}.${factories[0][0]}` : null;
}

// The result schema carries no boolean field of its own, so the schema
// library's boolean factory is read off the MCP tool-annotation booleans in
// the same bundle. Those four field names are fixed by the MCP specification.
const BOOLEAN_ANNOTATION_FIELDS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

// The structured result schema is located by content needles so the descriptor
// keeps working when the chunk file name changes between upstream releases.
const AUTOMATION_READ_PROJECTION_ASSET_NEEDLES = ["automationId:", "deleteStatus:"];

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function uniqueMatch(source, pattern) {
  const matches = [];
  const regex = new RegExp(pattern.source, pattern.flags);
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(source)) != null) {
    matches.push(match);
    if (matches.length > 1) return null;
  }
  return matches.length === 1 ? matches[0] : null;
}

function booleanSchemaFactory(source) {
  const factories = BOOLEAN_ANNOTATION_FIELDS.map((field) => {
    const match = uniqueMatch(source, new RegExp(`${field}:(${ID})\\(\\)`, "g"));
    return match == null ? null : match[1];
  });
  const [factory] = factories;
  if (factory == null) return null;
  return factories.every((candidate) => candidate === factory) ? factory : null;
}

function templateReadProjectionPoints(source, patched = false) {
  const schema = uniqueMatch(source, resultSchemaPattern(patched));
  if (schema == null) return null;
  const projection = uniqueMatch(source, conversationProjectionPattern(patched));
  if (projection == null) return null;
  const boolean = patched ? schema[5] : booleanSchemaFactory(source);
  if (boolean == null) return null;

  const [, schemaVar, object, string, enumerated] = schema;
  const snapshot = patched ? schema[6] : schema[5];

  const unpatchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}([\`create\`,\`update\`,\`delete\`]).optional(),` +
    `deleteStatus:${enumerated}([\`deleted\`,\`not_found\`]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()`;
  const patchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}([\`view\`,\`create\`,\`update\`,\`delete\`]).optional(),` +
    `exists:${boolean}().optional(),` +
    `status:${enumerated}([\`ACTIVE\`,\`PAUSED\`]).optional(),` +
    `hasNextRun:${boolean}().optional(),` +
    `deleteStatus:${enumerated}([\`deleted\`,\`not_found\`]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()/*${AUTOMATION_READ_PROJECTION_MARKER}*/`;

  const result = projection[1];
  const unpatchedProjection =
    `result:${result}==null?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;
  const patchedProjection =
    `result:${result}==null?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `exists:${result}.exists,status:${result}.status,hasNextRun:${result}.hasNextRun,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;

  return [
    ["result schema", unpatchedSchema, patchedSchema],
    ["conversation projection", unpatchedProjection, patchedProjection],
  ];
}

function quotedReadProjectionPoints(source, patched = false) {
  const schema = uniqueMatch(source, resultSchemaPatternQuoted(patched));
  if (schema == null) return null;
  const legacyProjection = uniqueMatch(source, conversationProjectionPatternQuoted(patched));
  const spreadProjection = legacyProjection == null
    ? uniqueMatch(source, conversationSpreadProjectionPatternQuoted(patched))
    : null;
  const projection = legacyProjection ?? spreadProjection;
  if (projection == null) return null;
  let booleanCall;
  if (patched) {
    booleanCall = schema[5];
  } else {
    const library = booleanLibraryFactory(
      moduleScopes(source),
      schema.index,
      schema[2].split(".")[0],
    );
    if (library == null) return null;
    booleanCall = library;
  }

  const [, schemaVar, object, string, enumerated] = schema;
  const snapshot = patched ? schema[6] : schema[5];

  const unpatchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}(["create","update","delete"]).optional(),` +
    `deleteStatus:${enumerated}(["deleted","not_found"]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()`;
  const patchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}(["view","create","update","delete"]).optional(),` +
    `exists:${booleanCall}().optional(),` +
    `status:${enumerated}(["ACTIVE","PAUSED"]).optional(),` +
    `hasNextRun:${booleanCall}().optional(),` +
    `deleteStatus:${enumerated}(["deleted","not_found"]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()/*${AUTOMATION_READ_PROJECTION_MARKER}*/`;

  const result = projection[1];
  const unpatchedProjection = spreadProjection != null
    ? `result:{...${result},mode:${result}.mode??null,snapshot:${result}.snapshot??null,deleteStatus:${result}.deleteStatus}`
    : `result:null==${result}?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
      `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;
  const patchedProjection = spreadProjection != null
    ? `result:{...${result},mode:${result}.mode??null,snapshot:${result}.snapshot??null,` +
      `exists:${result}.exists,status:${result}.status,hasNextRun:${result}.hasNextRun,` +
      `deleteStatus:${result}.deleteStatus}`
    : `result:null==${result}?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
      `exists:${result}.exists,status:${result}.status,hasNextRun:${result}.hasNextRun,` +
      `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;

  return [
    ["result schema", unpatchedSchema, patchedSchema],
    ["conversation projection", unpatchedProjection, patchedProjection],
  ];
}

function automationReadViewPoints(source, patched = false) {
  const store = uniqueMatch(source, STORE_READ_PATTERN);
  const header = uniqueMatch(source, TOOL_INLINE_HEADER_PATTERN);
  if (store == null || header == null) return null;

  const { request, service, tool, toolExport, responses: responsesProperty, refuse, owner, thread, raw } = header.groups;
  if (responsesProperty !== "responses" || refuse !== "failed") return null;
  const namespace = store[6];
  const readById = store[7];
  let enclosingClass = null;
  for (const match of source.matchAll(new RegExp(`\\bclass (${ID}) extends ${MEMBER}\\{`, "g"))) {
    if (match.index > Math.min(store.index, header.index)) break;
    enclosingClass = match;
  }
  const classOpen = enclosingClass == null ? -1 : enclosingClass.index + enclosingClass[0].length - 1;
  if (
    classOpen === -1 || findMatchingBrace(source, classOpen) < Math.max(store.index, header.index) ||
    [enclosingClass[1], store[2], store[3], store[4], store[5]].includes(namespace)
  ) return null;
  const open = header.index + header[0].length - 1;
  const close = findMatchingBrace(source, open);
  if (close === -1) return null;
  const body = source.slice(open + 1, close);
  const parse = new RegExp(
    `^let\\{parameters:(?<schema>${ID}),responses:(?<responses>${ID})\\}=${escapeRegExp(tool)}\\.${escapeRegExp(toolExport)},` +
      `(?<parsed>${ID})=\\k<schema>\\.safeParse\\(${escapeRegExp(raw)}\\);` +
      `if\\(!\\k<parsed>\\.success\\)return\\{response:\\k<responses>\\.invalidArguments\\(\\k<parsed>\\.error\\)\\};` +
      `let (?<argumentsVar>${ID})=\\k<parsed>\\.data;`,
  ).exec(body);
  if (parse == null) return null;
  const { schema, responses: responsesVar, parsed, argumentsVar } = parse.groups;
  const args = uniqueMatch(body, TOOL_ARGUMENTS_PATTERN);
  if (args == null || args[1] !== argumentsVar) return null;
  const binding = `let{parameters:${schema},responses:${responsesVar}}=${tool}.${toolExport},`;
  // The namespace and the tool module must be inherited from module scope.
  // Reject any other use of the namespace in the IIFE, including a
  // destructuring binding; after patching it occurs once in our helper.
  const namespaceUses = [...body.matchAll(new RegExp(`(?:^|[^\\w$])${escapeRegExp(namespace)}(?![\\w$])`, "g"))].length;
  if (
    countOccurrences(body, binding) !== 1 ||
    countOccurrences(body, `let ${argumentsVar}=${parsed}.data;`) !== 1 ||
    ["e", request, service, owner, thread, raw, schema, responsesVar, parsed, argumentsVar, tool, AUTOMATION_READ_HELPER].includes(namespace) ||
    [request, service, owner, thread, raw, schema, responsesVar, parsed, argumentsVar].some(name => name === tool) ||
    namespaceUses !== (patched ? 1 : 0)
  ) return null;

  const suffix = `(${service},${request})`;
  const methodOpen = source.indexOf("{", header.index);
  if (!source.startsWith(suffix, close + 1) ||
      findMatchingBrace(source, methodOpen) !== close + 1 + suffix.length) return null;

  // The fall-through acknowledges unhandled modes through the tool module's
  // rendered success builder. Prove that module before editing it.
  const marker = patched ? `/\\*${AUTOMATION_READ_VIEW_MARKER}\\*/` : "";
  const end = new RegExp(`return${marker}\\{response:${escapeRegExp(responsesVar)}\\.(${ID})\\(\\)\\}$`).exec(body);
  const moduleSource = end == null ? null : automationToolModule(source, tool);
  const moduleResponses = moduleSource == null ? null
    : automationToolResponses(moduleSource, { toolExport });
  if (moduleResponses == null || end[1] !== "rendered") return null;

  const { detail, rendered, next } = moduleResponses;
  const viewResponse =
    `${AUTOMATION_READ_VIEW_RESPONSE}:value=>${detail}(!1===value.exists?` +
    `"Automation does not exist in the app.":"Read automation state from the app.",value),`;
  const headBefore = rendered + next;
  const headAfter = rendered + viewResponse + next;

  const helper =
    `async function ${AUTOMATION_READ_HELPER}(e){return(await ${namespace}.${readById}.automations.getAutomation(e))??null}`;
  const respond = `${responsesVar}.${end[1]}`;
  const branch =
    `if("view"===${argumentsVar}.mode){try{` +
    `let ${AUTOMATION_READ_ITEM}=await ${AUTOMATION_READ_HELPER}(${argumentsVar}.id??"");` +
    `return{response:${responsesVar}.${AUTOMATION_READ_VIEW_RESPONSE}(` +
    `${AUTOMATION_READ_ITEM}==null?` +
    `{automationId:${argumentsVar}.id??"",mode:"view",exists:!1,snapshot:null}:` +
    `{automationId:${AUTOMATION_READ_ITEM}.id??${argumentsVar}.id??"",mode:"view",exists:!0,` +
    `kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
    `status:${AUTOMATION_READ_ITEM}.status,rrule:${AUTOMATION_READ_ITEM}.rrule,` +
    `hasNextRun:${AUTOMATION_READ_ITEM}.nextRunAt!=null,` +
    `snapshot:{kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
    `rrule:${AUTOMATION_READ_ITEM}.rrule}})}` +
    `}catch{return{response:${responsesVar}.mutationFailed("view")}}}`;
  const fallthroughBefore = `return{response:${respond}()}}${suffix}`;
  const fallthroughAfter =
    `${helper}${branch}return/*${AUTOMATION_READ_VIEW_MARKER}*/{response:${respond}()}}${suffix}`;

  if (patched) {
    if (countOccurrences(source, headAfter) !== 1 ||
        countOccurrences(source, fallthroughAfter) !== 1) return null;
    return [];
  }
  if (countOccurrences(source, headAfter) !== 0 ||
      countOccurrences(source, AUTOMATION_READ_VIEW_RESPONSE) !== 0) return null;
  return [
    ["view response", headBefore, headAfter],
    ["view handler", fallthroughBefore, fallthroughAfter],
  ];
}

const READ_PROJECTION_STYLES = [templateReadProjectionPoints, quotedReadProjectionPoints];


function automationReadProjectionPoints(source, patched = false) {
  for (const style of READ_PROJECTION_STYLES) {
    const points = style(source, patched);
    if (points != null) return points;
  }
  return null;
}

function applyPatchPoints({ source, marker, points, describe, strategy }) {
  const markerCount = countOccurrences(source, marker);
  if (markerCount > 1) {
    console.warn(`WARN: ${describe} marker is ambiguous - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  if (markerCount === 1) {
    if (points(source, true) != null) {
      recordStrategy(strategy, "already-applied");
      return source;
    }
    console.warn(`WARN: ${describe} marker has incomplete postconditions - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }

  const patchPoints = points(source);
  if (patchPoints == null) {
    console.warn(`WARN: ${describe} contract could not be derived - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  const mismatches = patchPoints
    .map(([label, before]) => [label, countOccurrences(source, before)])
    .filter(([, count]) => count !== 1);
  if (mismatches.length > 0) {
    console.warn(
      `WARN: ${describe} contract changed (${mismatches
        .map(([label, count]) => `${label}=${count}`)
        .join(", ")}) - skipping patch`,
    );
    recordStrategy(strategy, "none");
    return source;
  }

  let patched = source;
  for (const [, before, after] of patchPoints) {
    patched = patched.replace(before, () => after);
  }
  if (
    countOccurrences(patched, marker) !== 1 ||
    patchPoints.some(
      ([, before, after]) =>
        countOccurrences(patched, before) !== 0 || countOccurrences(patched, after) !== 1,
    )
  ) {
    console.warn(`WARN: ${describe} postconditions failed - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  recordStrategy(strategy, "upstream");
  return patched;
}

function matchesAutomationReadProjectionContract(source) {
  if (typeof source !== "string") return false;
  if (countOccurrences(source, AUTOMATION_READ_PROJECTION_MARKER) === 1) {
    return automationReadProjectionPoints(source, true) != null;
  }
  return automationReadProjectionPoints(source) != null;
}

function applyAutomationReadProjectionPatch(source) {
  if (typeof source !== "string") {
    recordStrategy("automation-read-projection", "none");
    return source;
  }
  return applyPatchPoints({
    source,
    marker: AUTOMATION_READ_PROJECTION_MARKER,
    points: automationReadProjectionPoints,
    describe: "Automation read projection",
    strategy: "automation-read-projection",
  });
}

function matchesAutomationReadViewContract(source) {
  if (typeof source !== "string") return false;
  if (countOccurrences(source, AUTOMATION_READ_VIEW_MARKER) === 1) {
    return automationReadViewPoints(source, true) != null;
  }
  return automationReadViewPoints(source) != null;
}

function applyAutomationReadViewPatch(source) {
  if (typeof source !== "string") {
    recordStrategy("automation-read-view-handler", "none");
    return source;
  }
  return applyPatchPoints({
    source,
    marker: AUTOMATION_READ_VIEW_MARKER,
    points: automationReadViewPoints,
    describe: "Automation read view handler",
    strategy: "automation-read-view-handler",
  });
}

module.exports = {
  AUTOMATION_READ_PROJECTION_ASSET_NEEDLES,
  AUTOMATION_READ_HELPER,
  AUTOMATION_READ_PROJECTION_MARKER,
  AUTOMATION_READ_VIEW_MARKER,
  applyAutomationReadProjectionPatch,
  applyAutomationReadViewPatch,
  automationReadProjectionPoints,
  automationReadViewPoints,
  matchesAutomationReadProjectionContract,
  matchesAutomationReadViewContract,
};
