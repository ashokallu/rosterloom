"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const PAUSED_CREATE_MARKER = "codexLinuxAutomationPausedCreateV1";
const CREATE_MAPPER_MARKER = "codexLinuxAutomationCreateMapperStatusV1";
const IDENTIFIER = "[A-Za-z_$][\\w$]*";
const CREATE_FUNCTION = new RegExp(
  `function (?<functionName>${IDENTIFIER})\\((?<input>${IDENTIFIER}),(?<compatibility>${IDENTIFIER})=\\[\\](?:,${IDENTIFIER})?\\)\\{`,
  "gu",
);
const CREATE_MAPPER_FUNCTION = new RegExp(
  `function (?<functionName>${IDENTIFIER})\\((?<input>${IDENTIFIER}),(?<compatibility>${IDENTIFIER})\\)\\{`,
  "gu",
);

// The current bundle writes the two result kinds with double-quoted strings.
const CREATE_MAPPER_QUOTED_HEARTBEAT = 'kind:"heartbeat",';
const CREATE_MAPPER_QUOTED_CRON = 'kind:"cron",';

// The create-status mapper is located by content needles so the descriptor
// keeps working when the chunk file name changes between upstream releases.
const AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES = [
  "executionEnvironment:",
  "targetThreadId:",
  "reasoningEffort:",
];

// The current bundle resolves the kind of an automation through a predicate
// helper instead of an inline `.kind` comparison.
function createMapperKindContract(body, input) {
  return body.includes(".kind===`heartbeat`?") ||
    new RegExp(`return ${IDENTIFIER}(?:\\.${IDENTIFIER})*\\(${input}\\)\\?\\{`, "u").test(body);
}

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

// Pure rewrite of the create-tool status mapper. It returns the candidate
// source plus the strategy that the rewrite proved, so the asset matcher can
// reuse it without recording telemetry for assets it merely inspects.
function computeAutomationCreateMapperStatus(source) {
  if (typeof source !== "string") return { source, strategy: "none" };
  const markerCount = countOccurrences(source, CREATE_MAPPER_MARKER);
  const candidates = [];
  CREATE_MAPPER_FUNCTION.lastIndex = 0;
  for (const match of source.matchAll(CREATE_MAPPER_FUNCTION)) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(source, openBrace);
    if (closeBrace === -1) continue;
    const body = source.slice(match.index, closeBrace + 1);
    if (body.length > 5_000) continue;
    const kindContract = createMapperKindContract(body, match.groups.input);
    const nativeMapper = kindContract && body.includes("id:") &&
      body.includes("executionEnvironment:") && body.includes("targetThreadId:") &&
      body.includes("reasoningEffort:") &&
      countOccurrences(body, `status:${match.groups.compatibility}`) === 2;
    if (nativeMapper || (kindContract &&
        body.includes("executionEnvironment:`local`") &&
        body.includes("targetThreadId:") &&
        body.includes("reasoningEffort:") &&
        (!body.includes("id:") ||
          (body.includes(`status:${match.groups.compatibility}`) &&
            countOccurrences(body, `status:${match.groups.compatibility}`) === 2)))) {
      candidates.push({ body, start: match.index, closeBrace, input: match.groups.input,
        compatibility: match.groups.compatibility });
    }
  }
  if (candidates.length !== 1 || markerCount > 1) return { source, strategy: "none" };
  const [candidate] = candidates;
  if (markerCount === 1) {
    // This patcher's own marker is present: the mapper already carries the
    // patched status contract.
    return { source, strategy: "already-applied" };
  }
  const nativeStatus = `status:${candidate.input}.status`;
  if (countOccurrences(candidate.body, nativeStatus) === 2) {
    // Upstream already resolves the create status through both result kinds.
    return { source, strategy: "upstream-native" };
  }
  // The current bundle resolves the create status in the main process and
  // hands the mapper the status its caller asked for, so the mapper must keep
  // that argument untouched: pause and resume set it explicitly. Rewriting it
  // here would drop those requests, so the mapper is left exactly as shipped.
  if (countOccurrences(candidate.body, `status:${candidate.compatibility}`) === 2 &&
      countOccurrences(candidate.body, CREATE_MAPPER_QUOTED_HEARTBEAT) === 1 &&
      countOccurrences(candidate.body, CREATE_MAPPER_QUOTED_CRON) === 1) {
    return { source, strategy: "upstream-native" };
  }
  // The current upstream mapper already carries the resolved status through
  // both heartbeat and cron results. Preserve that native path and record the
  // exact verified contract so an unchanged source is not mistaken for drift.
  if (countOccurrences(candidate.body, `status:${candidate.compatibility}`) === 2 &&
      countOccurrences(candidate.body, "kind:`heartbeat`,") === 1 &&
      countOccurrences(candidate.body, "kind:`cron`,") === 1) {
    return {
      source: source.slice(0, candidate.closeBrace + 1) +
        `/*${CREATE_MAPPER_MARKER}:upstream-native*/` +
        source.slice(candidate.closeBrace + 1),
      strategy: "upstream-native",
    };
  }
  if (countOccurrences(candidate.body, "kind:`heartbeat`,") !== 1 ||
      countOccurrences(candidate.body, "kind:`cron`,") !== 1 ||
      candidate.body.includes("status:")) {
    return { source, strategy: "none" };
  }
  const status = `${candidate.input}.status??\`ACTIVE\``;
  let patchedBody = candidate.body.replace(
    "kind:`heartbeat`,",
    `kind:\`heartbeat\`,status:/*${CREATE_MAPPER_MARKER}*/${status},`,
  );
  patchedBody = patchedBody.replace("kind:`cron`,", `kind:\`cron\`,status:${status},`);
  if (countOccurrences(patchedBody, CREATE_MAPPER_MARKER) !== 1 ||
      countOccurrences(patchedBody, `status:${status}`) !== 1) {
    return { source, strategy: "none" };
  }
  return {
    source: source.slice(0, candidate.start) + patchedBody + source.slice(candidate.closeBrace + 1),
    strategy: "upstream",
  };
}

function patchAutomationCreateMapperStatus(source) {
  const result = computeAutomationCreateMapperStatus(source);
  recordStrategy("paused-create-tool-mapper", result.strategy);
  return result.source;
}

function matchesAutomationCreateMapperStatusContract(source) {
  const patched = computeAutomationCreateMapperStatus(source).source;
  if (patched !== source) return true;
  const markerCount = countOccurrences(source, CREATE_MAPPER_MARKER);
  if (markerCount > 1) return false;
  CREATE_MAPPER_FUNCTION.lastIndex = 0;
  const candidates = [];
  for (const match of source.matchAll(CREATE_MAPPER_FUNCTION)) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(source, openBrace);
    if (closeBrace === -1) continue;
    const body = source.slice(match.index, closeBrace + 1);
    if (body.length > 5_000) continue;
    const kindContract = createMapperKindContract(body, match.groups.input);
    const nativeMapper = kindContract && body.includes("id:") &&
      body.includes("executionEnvironment:") && body.includes("targetThreadId:") &&
      body.includes("reasoningEffort:") &&
      countOccurrences(body, `status:${match.groups.compatibility}`) === 2;
    const expectedStatus = `${match.groups.input}.status??\`ACTIVE\``;
    const patchedMapper = kindContract && !body.includes("id:") &&
      body.includes("executionEnvironment:`local`") &&
      body.includes("targetThreadId:") && body.includes("reasoningEffort:") &&
      countOccurrences(body, `status:/*${CREATE_MAPPER_MARKER}*/${expectedStatus}`) === 1 &&
      countOccurrences(body, `status:${expectedStatus}`) === 1;
    if (nativeMapper || (kindContract &&
        body.includes("executionEnvironment:`local`") &&
        body.includes("targetThreadId:") &&
        body.includes("reasoningEffort:") &&
        ((!body.includes("id:") &&
          countOccurrences(body, `status:${match.groups.input}.status`) === 2) ||
          (body.includes("id:") &&
          countOccurrences(body, `status:${match.groups.compatibility}`) === 2))) || patchedMapper) {
      candidates.push({
        nativeMarker: nativeMapper && source.startsWith(
          `/*${CREATE_MAPPER_MARKER}:upstream-native*/`, closeBrace + 1),
        patchedMarker: patchedMapper,
      });
    }
  }
  return candidates.length === 1 &&
    (markerCount === 0 || candidates[0].nativeMarker || candidates[0].patchedMarker);
}

function automationCreateFunctions(source) {
  CREATE_FUNCTION.lastIndex = 0;
  const candidates = [];
  for (const match of source.matchAll(CREATE_FUNCTION)) {
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(source, openBrace);
    if (closeBrace === -1) continue;
    const body = source.slice(match.index, closeBrace + 1);
    // The current bundle compares the kind constant first and quotes it with
    // double quotes; both spellings describe the same create contract.
    const kindCron = body.includes(".kind===`cron`&&") ||
      body.includes(`"cron"===${match.groups.input}.kind&&`);
    const kindHeartbeat = body.includes(".kind===`heartbeat`") ||
      body.includes(`"heartbeat"===${match.groups.input}.kind`);
    if (
      kindCron &&
      body.includes(".pluginTemplateId?.trim()||null") &&
      kindHeartbeat &&
      body.includes("targetThreadId:") &&
      body.includes("executionEnvironment:") &&
      body.includes("createdAt:") &&
      body.includes("updatedAt:") &&
      body.includes("lastRunAt:null")
    ) {
      candidates.push({
        body,
        closeBrace,
        input: match.groups.input,
        start: match.index,
      });
    }
  }
  return candidates;
}

function patchAutomationPausedCreateSource(source) {
  if (typeof source !== "string") {
    return { source, matched: 0, changed: 0, reason: "Automation source is not text" };
  }
  const markerCount = countOccurrences(source, PAUSED_CREATE_MARKER);
  const candidates = automationCreateFunctions(source);
  if (candidates.length !== 1 || markerCount > 1) {
    return {
      source,
      matched: 0,
      changed: 0,
      reason: `Found ${candidates.length} automation create functions and ${markerCount} paused-create markers`,
    };
  }
  const [candidate] = candidates;
  if (markerCount === 1) {
    return candidate.body.includes(PAUSED_CREATE_MARKER)
      ? { source, matched: 1, changed: 0, reason: null }
      : {
          source,
          matched: 0,
          changed: 0,
          reason: "Paused-create marker is outside the automation create function",
        };
  }

  const nativeStatus = `status:${candidate.input}.status??\`ACTIVE\``;
  const nativePausedNextRun = `${candidate.input}.status===\`PAUSED\`?null:`;
  // The current bundle spells the same native contract with double-quoted
  // strings and a constant-first comparison.
  const quotedNativeStatus = `status:${candidate.input}.status??"ACTIVE"`;
  const quotedNativePausedNextRun = `"PAUSED"===${candidate.input}.status?null:`;
  if (
    (countOccurrences(candidate.body, nativeStatus) === 2 &&
      countOccurrences(candidate.body, nativePausedNextRun) >= 1) ||
    (countOccurrences(candidate.body, quotedNativeStatus) === 2 &&
      countOccurrences(candidate.body, quotedNativePausedNextRun) >= 1)
  ) {
    return { source, matched: 1, changed: 0, reason: null };
  }

  const returnMatch = candidate.body.match(
    new RegExp(
      `return ${IDENTIFIER}\\((?<automation>${IDENTIFIER})\\),${IDENTIFIER}\\(\\{automation:\\k<automation>,nextRunAt:(?<nextRun>${IDENTIFIER}),lastRunAt:null\\}\\),\\k<automation>\\}`,
      "u",
    ),
  );
  if (returnMatch == null) {
    return {
      source,
      matched: 0,
      changed: 0,
      reason: "Automation create persistence return contract changed",
    };
  }
  const activeStatus = "status:`ACTIVE`";
  const nextRun = `nextRunAt:${returnMatch.groups.nextRun}`;
  if (
    countOccurrences(candidate.body, activeStatus) !== 2 ||
    countOccurrences(candidate.body, nextRun) !== 3
  ) {
    return {
      source,
      matched: 0,
      changed: 0,
      reason: "Automation create status or next-run contract changed",
    };
  }

  let patchedBody = candidate.body;
  const pausedStatus =
    `${candidate.input}.status===\`PAUSED\`?\`PAUSED\`:\`ACTIVE\``;
  patchedBody = patchedBody.replace(
    activeStatus,
    `status:/*${PAUSED_CREATE_MARKER}*/${pausedStatus}`,
  );
  patchedBody = patchedBody.replace(activeStatus, `status:${pausedStatus}`);
  patchedBody = patchedBody.replaceAll(
    nextRun,
    `nextRunAt:${candidate.input}.status===\`PAUSED\`?null:${returnMatch.groups.nextRun}`,
  );
  if (
    countOccurrences(patchedBody, PAUSED_CREATE_MARKER) !== 1 ||
    countOccurrences(patchedBody, activeStatus) !== 0 ||
    countOccurrences(patchedBody, nextRun) !== 0
  ) {
    return {
      source,
      matched: 0,
      changed: 0,
      reason: "Automation paused-create postconditions failed",
    };
  }
  return {
    source: source.slice(0, candidate.start) + patchedBody + source.slice(candidate.closeBrace + 1),
    matched: 1,
    changed: 1,
    reason: null,
  };
}

function findAutomationPausedCreateBundle(extractedDir) {
  const buildDir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(buildDir)) {
    return { target: null, result: null, reason: ".vite/build directory not found" };
  }
  const candidates = fs.readdirSync(buildDir, { withFileTypes: true })
    // The create function moves between Rolldown chunks across releases, so
    // discover it by its semantic contract instead of the chunk file name.
    .filter((entry) => entry.isFile() && /^[A-Za-z0-9_-]+\.js$/u.test(entry.name))
    .map((entry) => path.join(buildDir, entry.name))
    .sort()
    .map((bundlePath) => ({
      bundlePath,
      result: patchAutomationPausedCreateSource(fs.readFileSync(bundlePath, "utf8")),
    }))
    .filter(({ result }) => result.matched === 1);
  if (candidates.length > 1 && candidates.every(({ result }) =>
    result.changed === 0 && !result.source.includes(PAUSED_CREATE_MARKER))) {
    // Current Electron workers can each carry the same native persistence
    // contract. Every discovered copy already creates paused automations
    // with no next run, so no assignment or file needs rewriting.
    return { nativeTargets: candidates.map(({ bundlePath }) => bundlePath) };
  }
  if (candidates.length !== 1) {
    return {
      target: null,
      result: null,
      reason: `Found ${candidates.length} automation paused-create bundles`,
    };
  }
  return {
    target: candidates[0].bundlePath,
    result: candidates[0].result,
    reason: candidates[0].result.reason,
  };
}

function applyAutomationPausedCreatePatch(extractedDir) {
  const discovery = findAutomationPausedCreateBundle(extractedDir);
  if (discovery.nativeTargets) {
    recordStrategy("paused-create-status", "upstream-native");
    return {
      matched: discovery.nativeTargets.length,
      changed: 0,
      reason: null,
      targets: discovery.nativeTargets.map(target => path.relative(extractedDir, target)),
    };
  }
  if (discovery.target == null || discovery.result?.matched !== 1) {
    recordStrategy("paused-create-status", "none");
    const reason = discovery.reason ?? "Automation paused-create contract not found";
    console.warn(`WARN: ${reason} - skipping automation paused-create patch`);
    return { matched: 0, changed: 0, reason };
  }
  if (discovery.result.changed === 1) {
    fs.writeFileSync(discovery.target, discovery.result.source, "utf8");
  }
  recordStrategy("paused-create-status", discovery.result.changed === 1 ? "upstream" :
    discovery.result.source.includes(PAUSED_CREATE_MARKER) ? "already-applied" : "upstream-native");
  return {
    matched: 1,
    changed: discovery.result.changed,
    reason: null,
    target: path.relative(extractedDir, discovery.target),
  };
}

module.exports = {
  AUTOMATION_CREATE_MAPPER_ASSET_NEEDLES,
  CREATE_MAPPER_MARKER,
  PAUSED_CREATE_MARKER,
  applyAutomationPausedCreatePatch,
  automationCreateFunctions,
  findAutomationPausedCreateBundle,
  matchesAutomationCreateMapperStatusContract,
  patchAutomationCreateMapperStatus,
  patchAutomationPausedCreateSource,
};
