"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { lexicalScope } = require("../../scripts/patches/lib/lexical-bindings.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");

const IDENT = "[A-Za-z_$][\\w$]*";
const MARKER = "codexLinuxUsageLimitSendAttempt";
const DISABLED_REASON = new RegExp([
  `(?<selector>${IDENT})=${IDENT}\\.${IDENT}\\(${IDENT}\\.${IDENT},\\((?<host>${IDENT}),\\{get:(?<get>${IDENT})`,
  `\\}\\)=>\\[\\k<get>\\(${IDENT}\\.${IDENT},\\k<host>\\)&&"reserve-limit",`,
  `(?<gate>"local"===\\k<host>&&\\k<get>\\((?<limit>${IDENT})\\)&&"usage-limit"|!1/\\*${MARKER}\\*/)`,
  `\\]\\.filter\\(Boolean\\)\\.join\\(","\\)\\);${IDENT}\\.d\\(${IDENT},\\{\\},\\{U:(?<usageExport>${IDENT}),(?<exported>${IDENT}):\\k<selector>\\}\\)`,
].join(""), "g");

// Every module holding the selector. The caller needs exactly one across all
// assets, so an asset with several owners must not look like one with none.
function disabledReasonOwners(source) {
  if (!source.includes('&&"reserve-limit"')) return [];
  return rspackModules(source).flatMap(module => [...module.body.matchAll(DISABLED_REASON)]
    .filter(match => module.body.includes("rate_limit?.allowed!==!1") &&
      (match.groups.limit == null || match.groups.usageExport === match.groups.limit))
    .map(match => ({ module, match })));
}

// The composer reads the selector through a memoised binding, lists the value
// with its other disabled reasons, joins that list and submits the string:
//   value=r.L(i.W(x.o,host)) ... (list=[a,!1,value].filter(Boolean),c[0]=...,
//   c[1]=list):list=c[1];let joined=list.join(",") ... submitDisabledReasons:joined
// Returns null when the module does not read the selector at all, otherwise
// whether its one read is proven to reach the submitted list.
function submitsDisabledReason(source, module, owner) {
  const body = module.body;
  const requireName = module.params[2];
  if (!requireName || !body.includes("submitDisabledReasons:") ||
      !body.includes(`${requireName}(${JSON.stringify(owner.module.id)})`)) return null;
  const scope = lexicalScope(source, module.start, module.params);
  if (scope == null) return false;
  const all = pattern => [...body.matchAll(new RegExp(pattern, "g"))]
    .map(match => ({ ...match.groups, at: module.start + match.index }));
  const reads = all(`(?<![\\w$.])(?<alias>${IDENT})\\.${escapeRegExp(owner.match.groups.exported)}(?![\\w$])`)
    .filter(({ alias, at }) => scope.importedModule(alias, at) === owner.module.id);
  if (reads.length === 0) return null;
  const values = all(`(?<![\\w$.])(?<value>${IDENT})=${IDENT}\\.${IDENT}\\(${IDENT}\\.W\\((?<alias>${IDENT})\\.` +
    `${escapeRegExp(owner.match.groups.exported)},${IDENT}\\)\\)(?=[,;])`);
  const lists = all(`(?<![\\w$.])(?<list>${IDENT})=\\[(?<items>(?:${IDENT}|!1)(?:,(?:${IDENT}|!1))*)\\]` +
    `\\.filter\\(Boolean\\),(?:${IDENT}\\[\\d+\\]=(?:${IDENT}|!1),)*(?<slot>${IDENT}\\[\\d+\\])=\\k<list>\\)` +
    `:(?<cached>\\k<list>=\\k<slot>);let (?<joined>${IDENT})=\\k<list>\\.join\\(","\\)(?=[,;])`);
  const submitted = all(`[{,]submitDisabledReasons:(?<joined>${IDENT})(?=[,}])`);
  if (reads.length !== 1 || values.length !== 1 || lists.length !== 1) return false;
  const [{ value, alias, at: valueAt }] = values;
  const [{ list, items, cached, joined, at: listAt }] = lists;
  const text = source.slice(listAt);
  const cachedAt = listAt + text.indexOf(`:${cached};`) + 1;
  const joinedAt = listAt + text.indexOf(`let ${joined}=`) + 4;
  const item = items.split(",").indexOf(value);
  const itemAt = listAt + list.length + 2 + items.split(",").slice(0, item).join("").length + item;
  // The list is only ever the filtered reasons or their memoised copy.
  const stored = scope.binding(list, joinedAt + joined.length + 1);
  return reads[0].at === valueAt + source.slice(valueAt).indexOf(`${alias}.`) &&
    item >= 0 && scope.declaration(value, itemAt) === valueAt &&
    stored?.declarations.length === 1 && stored.writes.join() === [listAt, cachedAt].join() &&
    submitted.length === 1 && submitted[0].joined === joined &&
    scope.declaration(joined, submitted[0].at + "{submitDisabledReasons:".length) === joinedAt;
}

function applyUsageLimitSendAttemptAppPatch(extractedDir) {
  const unavailable = (reason) => {
    recordStrategy("usage-limit-send-attempt-ui", "none");
    return { changed: 0, reason };
  };
  const assets = path.join(extractedDir, "webview", "assets", "async");
  if (!fs.existsSync(assets)) return unavailable("webview composer assets missing");
  const owners = [];
  const composers = [];
  for (const name of fs.readdirSync(assets)) {
    if (!name.endsWith(".js")) continue;
    const file = path.join(assets, name);
    const source = fs.readFileSync(file, "utf8");
    for (const owner of disabledReasonOwners(source)) owners.push({ ...owner, source, file });
    if (source.includes("submitDisabledReasons:")) composers.push(source);
  }
  if (owners.length === 0) return unavailable("local Codex composer usage gate changed");
  const consumers = owners.length !== 1 ? [] : composers.flatMap(source => rspackModules(source)
    .map(module => submitsDisabledReason(source, module, owners[0])).filter(submits => submits != null));
  if (consumers.length === 0 || !consumers.every(Boolean)) {
    return unavailable("local Codex composer usage selector or renderer binding changed");
  }
  const [{ module, match, source, file }] = owners;
  const target = path.relative(extractedDir, file);
  if (match.groups.gate.includes(MARKER)) {
    recordStrategy("usage-limit-send-attempt-ui", "already-applied");
    return { matched: 1, changed: 0, targets: [target] };
  }
  const start = module.start + match.index + match[0].indexOf(match.groups.gate);
  const patched = source.slice(0, start) + `!1/*${MARKER}*/` + source.slice(start + match.groups.gate.length);
  if (disabledReasonOwners(patched).length !== 1 || !javascriptSourceParses(patched)) {
    return unavailable("local Codex composer usage selector patch failed validation");
  }
  fs.writeFileSync(file, patched);
  recordStrategy("usage-limit-send-attempt-ui", "upstream");
  return { matched: 1, changed: 1, targets: [target] };
}

const descriptors = [{
  id: "usage-limit-send-attempt-ui",
  phase: "extracted-app:post-webview",
  order: 20560,
  ciPolicy: "optional",
  apply: applyUsageLimitSendAttemptAppPatch,
  status: (result) => result.changed > 0 ? "applied" : result.matched === 1 ? "already-applied" :
    { status: "skipped-optional", reason: result.reason },
}];

module.exports = {
  applyUsageLimitSendAttemptAppPatch,
  descriptors,
};
