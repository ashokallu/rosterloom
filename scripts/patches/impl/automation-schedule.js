"use strict";

const { recordStrategy } = require("../strategy-telemetry.js");
const { escapeRegExp, findMatchingBrace } = require("../lib/minified-js.js");
const { rspackModules } = require("../lib/rspack-modules.js");

// The automation schedule owner lives in an rspack webview chunk. The current
// SWC output destructures the RRULE options and builds the single display
// time from the first hour/minute values:
//   let{dtstart:a,byhour:o,byminute:l,...}=r.options,d=o?.[0],m=l?.[0]??null;
//   ... time:g?ei(d,m):ei(a.getHours(),a.getMinutes())
// and the summary formats `e.time` through a module import call such as
// `(0,u.mm)(e.time,t)`. Injected helpers are declared next to their only
// caller and receive the combine/label functions as arguments, so they never
// depend on another function's scope.
const AUTOMATION_SCHEDULE_PATCH_MARKER = "function codexLinuxNormalizeRruleNumbers(";
const AUTOMATION_SCHEDULE_ASSET_NEEDLES = ["hasMultipleTimeValues:", "settings.automations.scheduleSummary.daily"];
const ID = "[A-Za-z_$][\\w$]*";
const CALLEE = `(?:\\(0,${ID}\\.${ID}\\)|${ID}(?:\\.${ID})?)`;

const TIMES_HELPER =
  "function codexLinuxNormalizeRruleNumbers(e,t,n){let r=Array.isArray(e)?e:[e];return Array.from(new Set(r.filter(e=>\"number\"==typeof e&&Number.isInteger(e)&&e>=t&&e<=n))).sort((e,t)=>e-t)}" +
  "function codexLinuxRruleTimes(e,t,n,a){let r=codexLinuxNormalizeRruleNumbers(e,0,23),i=codexLinuxNormalizeRruleNumbers(t,0,59);n.dtstart&&(0!==r.length||(r=[n.dtstart.getHours()]),0!==i.length||(i=[n.dtstart.getMinutes()]));let o=[];for(let e of r)for(let t of i)o.push(a(e,t));return Array.from(new Set(o)).sort()}";
const LABEL_HELPER =
  "function codexLinuxAutomationTimeLabel(e,t,a){let n=Array.isArray(e.timeValues)&&e.timeValues.length>0?e.timeValues:[e.time],r=n.map(e=>a(e,t)).filter(Boolean);return 0===r.length?null:\"function\"==typeof t.formatList?t.formatList(r,{type:\"conjunction\"}):r.join(\", \")}";

// Returns the factory body range of the rspack module that contains offset.
// Minified names are only unique inside one module factory, so every
// declaration lookup below is scoped to that range.
function uniqueMatch(source, pattern) {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : null;
}

function namedFunction(source, name) {
  const declarations = [...source.matchAll(new RegExp(`(?<![\\w$])function ${escapeRegExp(name)}\\(([^)]*)\\)\\{`, "gu"))];
  if (declarations.length !== 1) return null;
  const [declaration] = declarations;
  const open = declaration.index + declaration[0].length - 1;
  const close = findMatchingBrace(source, open);
  return close < 0 ? null : { name, start: declaration.index, end: close + 1 };
}

function containingNamedFunction(source, offset) {
  const prefixStart = Math.max(0, offset - 8_000);
  const declarations = [...source.slice(prefixStart, offset).matchAll(new RegExp(`(?<![\\w$])function (${ID})\\(`, "gu"))];
  for (const declaration of declarations.reverse()) {
    const owner = namedFunction(source, declaration[1]);
    if (owner != null && owner.start === prefixStart + declaration.index && owner.end > offset) return owner;
  }
  return null;
}

// Signed 26.1218 added a UTC-start fast path that returns before the label
// call, so a daily multi-time rule would show only its first scheduled time.
// Optional: bundles without that fast path have nothing to guard.
function utcEarlyReturnPattern() {
  return new RegExp(
    `if\\(1===${ID}&&${ID}\\.length===${ID}\\.${ID}\\.length&&null!=(${ID})\\)\\{let (${ID})=Math\\.round\\(\\(\\((${ID})\\?\\?\\1\\)-\\1\\)/864e5\\);return ${CALLEE}\\(${ID}\\.formatTime\\(\\1\\+864e5\\*\\2\\),${ID},${ID}\\)\\}`,
    "gu",
  );
}

function scheduleContract(source) {
  // Parser result: bind both value arrays, the DTSTART fallback, and the
  // shared time combiner from one coherent result object.
  const parser = uniqueMatch(source, new RegExp(
    `hasMultipleTimeValues:(?<count>${CALLEE})\\((?<hours>${ID})\\)>1\\|\\|\\k<count>\\((?<minutes>${ID})\\)>1,` +
      `(?<middle>interval:Math\\.max\\(1,Math\\.round\\(${ID}\\?\\?1\\)\\),minute:${ID},` +
      `origOptions:${ID}\\.origOptions,rruleText:${ID},utcStart:.{1,400}?,` +
      `time:(?<available>${ID})\\?(?<combine>${CALLEE})\\((?<hour>${ID}),(?<minute>${ID})\\):\\k<combine>\\((?<dtstart>${ID})\\.getHours\\(\\),\\k<dtstart>\\.getMinutes\\(\\)\\),)` +
      `weekdays:${ID}`,
    "gu",
  ));
  if (parser == null) return null;
  const { hours, minutes, dtstart, combine } = parser.groups;
  const parserOwner = containingNamedFunction(source, parser.index);
  if (parserOwner == null) return null;

  // Summary: the only consumer that formats `e.time` after rejecting
  // multi-time rules, called directly with the parser's result.
  const summaries = [...source.matchAll(new RegExp(
    `(?<![\\w$])function (${ID})\\(e,t,${ID}\\)\\{if\\(!e\\|\\|e\\.hasMultipleTimeValues\\)return null;`,
    "gu",
  ))].map((head) => namedFunction(source, head[1])).filter(Boolean);
  if (summaries.length !== 1) return null;
  const [summary] = summaries;
  if (summary.start < parserOwner.end && parserOwner.start < summary.end) return null;
  const summarySource = source.slice(summary.start, summary.end);
  const label = uniqueMatch(summarySource, new RegExp(`let (${ID})=(${CALLEE})\\(e\\.time,t\\);return \\1\\?`, "gu"));
  if (label == null) return null;
  const utcEarlyReturn = uniqueMatch(summarySource, utcEarlyReturnPattern());
  const ownerCalls = [...source.matchAll(new RegExp(
    `(?<![\\w$.])${escapeRegExp(summary.name)}\\(${escapeRegExp(parserOwner.name)}\\(`,
    "gu",
  ))];
  if (ownerCalls.length !== 1) return null;

  return { parser, hours, minutes, dtstart, combine, parserOwner, summary, summarySource, label, utcEarlyReturn };
}

function matchesAutomationScheduleContract(source) {
  return source.includes(AUTOMATION_SCHEDULE_PATCH_MARKER) || scopedScheduleContract(source) != null;
}

function hasCompleteAutomationSchedulePatch(source) {
  return [
    AUTOMATION_SCHEDULE_PATCH_MARKER,
    "function codexLinuxRruleTimes(",
    "function codexLinuxAutomationTimeLabel(",
    "timeValues:codexLinuxRruleTimes(",
    "=codexLinuxAutomationTimeLabel(e,t,",
  ].every((needle) => source.split(needle).length === 2);
}

function scopedScheduleContract(source) {
  const anchors = [...source.matchAll(new RegExp(`hasMultipleTimeValues:${CALLEE}\\(`, "gu"))];
  if (anchors.length !== 1) return null;
  const anchor = anchors[0].index;
  const owner = rspackModules(source).find(module => module.start < anchor && anchor < module.end);
  if (owner == null) return null;
  const contract = scheduleContract(owner.body);
  return contract == null ? null : { ...contract, offset: owner.start };
}

function applyAutomationScheduleMultiTimePatch(source) {
  if (source.includes(AUTOMATION_SCHEDULE_PATCH_MARKER)) {
    if (!hasCompleteAutomationSchedulePatch(source)) {
      recordStrategy("multi-time-rrule", "none");
      console.warn("WARN: Found incomplete or ambiguous automation schedule patch — leaving bundle unchanged");
    } else {
      recordStrategy("multi-time-rrule", "already-applied");
    }
    return source;
  }

  const contract = scopedScheduleContract(source);
  if (contract == null) {
    recordStrategy("multi-time-rrule", "none");
    console.warn("WARN: Could not find automation schedule parser and summary contract — skipping RRULE multi-time patch");
    return source;
  }
  const { parser, hours, minutes, dtstart, combine, parserOwner, summary, summarySource, label, utcEarlyReturn, offset } = contract;
  const times = `codexLinuxRruleTimes(${hours},${minutes},{dtstart:${dtstart}},${combine})`;
  const parserPatch =
    `hasMultipleTimeValues:${times}.length>1,${parser.groups.middle}timeValues:${times},weekdays:` +
    parser[0].slice(parser[0].lastIndexOf("weekdays:") + "weekdays:".length);
  let summaryPatch = summarySource
    .replace("if(!e||e.hasMultipleTimeValues)return null;", "if(!e)return null;")
    .replace(
      label[0],
      `let ${label[1]}=codexLinuxAutomationTimeLabel(e,t,(e,t)=>${label[2]}(e,t));return ${label[1]}?`,
    );
  if (utcEarlyReturn != null) {
    // The UTC fast path returns before the label call, so a multi-time rule
    // must not take it; the head guard no longer stops it.
    const guarded = utcEarlyReturn[0].replace(`null!=${utcEarlyReturn[1]}){`,
      `null!=${utcEarlyReturn[1]}&&!e.hasMultipleTimeValues){`);
    summaryPatch = summaryPatch.replace(utcEarlyReturn[0], () => guarded);
  }

  // Each helper is declared in the same scope as its only caller. Apply edits
  // from the end of the file so earlier offsets stay valid.
  const edits = [
    { start: offset + parserOwner.start, end: offset + parserOwner.start, text: TIMES_HELPER },
    { start: offset + parser.index, end: offset + parser.index + parser[0].length, text: parserPatch },
    { start: offset + summary.start, end: offset + summary.end, text: LABEL_HELPER + summaryPatch },
  ].sort((a, b) => b.start - a.start);
  let patched = source;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  if (!hasCompleteAutomationSchedulePatch(patched)) {
    recordStrategy("multi-time-rrule", "none");
    console.warn("WARN: Automation schedule patch did not produce a complete contract — leaving bundle unchanged");
    return source;
  }
  recordStrategy("multi-time-rrule", "upstream");
  return patched;
}

module.exports = {
  AUTOMATION_SCHEDULE_ASSET_NEEDLES,
  applyAutomationScheduleMultiTimePatch,
  matchesAutomationScheduleContract,
};
