"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");

const IDENT = "[A-Za-z_$][\\w$]*";
const MARKER = "codexLinuxUsageLimitSendAttempt";
const COMPOSER = new RegExp(
  `let\\{agentMode:${IDENT},permissionProfileId:${IDENT},shouldSendPermissionOverrides:${IDENT}\\}`,
);
const LOCAL_USAGE_GATE = new RegExp(
  `(?<flag>${IDENT})=\\(0,${IDENT}\\.${IDENT}\\)\\("local"===${IDENT}&&${IDENT}\\.${IDENT}\\)`,
  "g",
);
const CURRENT_LOCAL_USAGE_REASON = new RegExp(
  `(?<flag>${IDENT})=\\(0,${IDENT}\\.${IDENT}\\)\\(${IDENT}\\.${IDENT},${IDENT}\\)(?=,${IDENT}=\\(0,)`,
  "g",
);

const DISABLED_REASON = new RegExp([
  `(?<selector>${IDENT})=\\(0,${IDENT}\\.${IDENT}\\)\\(${IDENT}\\.${IDENT},\\((?<host>${IDENT}),\\{get:(?<get>${IDENT})`,
  `\\}\\)=>\\[\\k<get>\\(${IDENT}\\.${IDENT},\\k<host>\\)&&"reserve-limit",`,
  `(?<gate>"local"===\\k<host>&&\\k<get>\\((?<limit>${IDENT})\\)&&"usage-limit"|!1/\\*${MARKER}\\*/)`,
  `\\]\\.filter\\(Boolean\\)\\.join\\(","\\)\\);${IDENT}\\.d\\(${IDENT},\\{\\},\\{U:(?<usageExport>${IDENT}),(?<exported>${IDENT}):\\k<selector>\\}\\)`,
].join(""), "g");

function disabledReasonOwner(source) {
  if (!source.includes('&&"reserve-limit"')) return null;
  const modules = rspackModules(source);
  const matches = modules.flatMap(module => [...module.body.matchAll(DISABLED_REASON)]
    .filter(match => module.body.includes("rate_limit?.allowed!==!1") &&
      (match.groups.limit == null || match.groups.usageExport === match.groups.limit))
    .map(match => ({ module, match })));
  return matches.length === 1 ? matches[0] : null;
}

function usesDisabledReason(source, owner) {
  if (!source.includes("submitDisabledReasons:") || !source.includes(JSON.stringify(owner.module.id))) return false;
  return rspackModules(source).some(module => {
    const requireName = module.params[2];
    if (!requireName || !module.body.includes("submitDisabledReasons:")) return false;
    const binding = new RegExp(`(?<alias>${IDENT})=${escapeRegExp(requireName)}\\(${escapeRegExp(JSON.stringify(owner.module.id))}\\)`);
    const imported = binding.exec(module.body)?.groups.alias;
    // The composer reads the selector through the store hook directly (26.1201,
    // `_U`) or through a memoised selector binding (26.1204, `L7((0,x.WT)(...))`).
    return imported != null && new RegExp(
      `\\(0,${IDENT}\\.(?:_U|WT)\\)\\(${escapeRegExp(imported)}\\.${escapeRegExp(owner.match.groups.exported)},${IDENT}\\)`,
    ).test(module.body);
  });
}

function usageLimitReasonContract(source, gate) {
  const after = source.slice(gate.index + gate[0].length, gate.index + gate[0].length + 20000);
  const flag = escapeRegExp(gate.groups.flag);
  const reason = [...after.matchAll(new RegExp(
    `(?<name>${IDENT})=${flag}&&"usage-limit";`,
    "g",
  ))];
  if (reason.length !== 1) return false;
  const reasonName = escapeRegExp(reason[0].groups.name);
  const reasons = [...after.matchAll(new RegExp(
    `(?<name>${IDENT})=\\[[^\\]]{0,1500}(?:^|,)${reasonName}\\]\\.filter\\(Boolean\\)`,
    "g",
  ))];
  if (reasons.length !== 1) return false;
  const reasonsName = escapeRegExp(reasons[0].groups.name);
  const joined = [...after.matchAll(new RegExp(
    `let (?<name>${IDENT})=${reasonsName}\\.join\\(","\\);`,
    "g",
  ))];
  return joined.length === 1 &&
    after.split(`submitDisabledReasons:${joined[0].groups.name}`).length === 2;
}

function applyUsageLimitSendAttemptPatch(source) {
  if (source.includes(MARKER)) return source;

  // Match the local Codex composer and the complete semantic path from the
  // account usage gate through its disabled-reason list and rendered prop.
  const rawGates = [...source.matchAll(LOCAL_USAGE_GATE)];
  if (rawGates.length === 0) {
    const current = [...source.matchAll(CURRENT_LOCAL_USAGE_REASON)].filter((gate) => {
      const after = source.slice(gate.index + gate[0].length, gate.index + gate[0].length + 25000);
      return COMPOSER.test(after) &&
        new RegExp(`=\\[[^\\]]{0,1500},${escapeRegExp(gate.groups.flag)}\\]\\.filter\\(Boolean\\)`).test(after) &&
        after.includes("submitDisabledReasons:");
    });
    if (current.length !== 1) return source;
    const gate = current[0];
    return source.slice(0, gate.index) + `${gate.groups.flag}=!1/*${MARKER}*/` +
      source.slice(gate.index + gate[0].length);
  }
  if (rawGates.length !== 1) return source;
  const gates = rawGates.filter((gate) => {
    const before = source.slice(Math.max(0, gate.index - 1200), gate.index);
    if (!COMPOSER.test(before)) return false;

    return usageLimitReasonContract(source, gate);
  });
  if (gates.length !== 1) return source;

  const gate = gates[0];
  return source.slice(0, gate.index) + `${gate.groups.flag}=!1/*${MARKER}*/` +
    source.slice(gate.index + gate[0].length);
}

function applyUsageLimitSendAttemptAppPatch(extractedDir) {
  const unavailable = (reason) => {
    recordStrategy("usage-limit-send-attempt-ui", "none");
    return { changed: 0, reason };
  };
  const assets = path.join(extractedDir, "webview", "assets", "async");
  if (!fs.existsSync(assets)) return unavailable("webview composer assets missing");
  const candidates = [];
  const owners = [];
  const composers = [];
  for (const name of fs.readdirSync(assets)) {
    if (!name.endsWith(".js")) continue;
    const file = path.join(assets, name);
    const source = fs.readFileSync(file, "utf8");
    const owner = disabledReasonOwner(source);
    if (owner) owners.push({ ...owner, source, file });
    if (!source.includes("submitDisabledReasons:")) continue;
    composers.push(source);
    if (COMPOSER.test(source)) candidates.push({ file, source });
  }
  if (owners.length > 0) {
    if (owners.length !== 1 || !composers.some(source => usesDisabledReason(source, owners[0]))) {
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
    if (!disabledReasonOwner(patched) || !javascriptSourceParses(patched)) {
      return unavailable("local Codex composer usage selector patch failed validation");
    }
    fs.writeFileSync(file, patched);
    recordStrategy("usage-limit-send-attempt-ui", "upstream");
    return { matched: 1, changed: 1, targets: [target] };
  }
  if (candidates.length === 0) return unavailable("local Codex composer usage gate changed");
  const writes = candidates.map(({ file, source }) => ({ file, source, patched: applyUsageLimitSendAttemptPatch(source) }));
  if (writes.some(({ source, patched }) => source === patched)) return unavailable("local Codex composer usage gate changed");
  recordStrategy("usage-limit-send-attempt-ui", "upstream");
  for (const { file, patched } of writes) fs.writeFileSync(file, patched);
  return {
    changed: candidates.length,
    targets: candidates.map(({ file }) => path.relative(extractedDir, file)),
  };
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
  applyUsageLimitSendAttemptPatch,
  applyUsageLimitSendAttemptAppPatch,
  descriptors,
};
