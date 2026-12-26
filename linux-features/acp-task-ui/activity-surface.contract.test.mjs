// The contracts the proposed activity surfaces must keep.
//
// These are focused checks on the two proposed renderers and on the proposed
// host projection. They lock the behaviour the owner asked for: the compact
// inline expansion, the second accordion, no Assignment history inline, only
// open sessions in the active groups, a settled record never claiming to be
// live, the visible Group by control, and the named token columns.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const here = path.dirname(new URL(import.meta.url).pathname);
const read = file => fs.readFileSync(path.join(here, file), "utf8");
const inlineSource = read("renderer/task-inline.js");
const councilSource = read("renderer/council-activity-view.js");

test("the inline expansion is compact, grouped and closed behind a second accordion", () => {
  assert.match(inlineSource, /data-acp-activity-mini-groups/);
  assert.match(inlineSource, /data-acp-activity-mini-group/);
  assert.match(inlineSource, /data-acp-activity-mini-model/);
  assert.match(inlineSource, /data-acp-activity-mini-status/);
  assert.match(inlineSource, /data-acp-activity-more-summary/);
  // Only the open sessions belong in the compact expansion.
  assert.match(inlineSource, /MINI_OPEN_STATUSES = new Set\(\[\"working\", \"waiting\", \"starting\", \"recovering\", \"idle\", \"cancelling\", \"stale\"\]\)/);
  // Sessions by role owns the compact rows and failed turns within Activity.
  assert.match(inlineSource, /state\.sessionsGrid\.append\(state\.miniExpansion, state\.miniFailed\)/);
  assert.match(inlineSource, /state\.details\.append\(state\.summary, state\.sessionsByRole, state\.openError, state\.openNotice, moreDetails, state\.snapshotTime\)/);
  // The update time stays outside the Activity details footer.
  assert.doesNotMatch(inlineSource, /footer\.append\(state\.costDetails, state\.snapshotTime\)/);
  // A retained failed turn that is not running is not a live role card.
  assert.match(inlineSource, /MINI_OPEN_STATUSES\.has\(bucket\.key\) && !\(retainedFailedTurn\(item\) && !activeNow\(item, state, true\)\)/);
});

test("the inline surface never carries the Assignment history", () => {
  assert.match(councilSource, /records\.length && state\.mode !== \"inline\"/);
});

test("only open sessions are active and a settled record never claims to be live", () => {
  assert.match(councilSource, /function isOpenAssignment\(entry\)/);
  assert.match(councilSource, /if \(isSettledReason\(entry\.reason\)\) return false;/);
  assert.match(councilSource, /return isOpenStatus\(entry\.status\);/);
  assert.match(councilSource, /function historyStateChip\(entry\)/);
  assert.match(councilSource, /if \(isSettledReason\(entry && entry\.reason\)\) return reason;/);
  // Running only consumes the host's live proof, so a stale stored run is
  // history and never matches the live filter.
  assert.match(councilSource, /entry\.live !== true \|\| historyStatusKey\(entry\) !== "running"/);
});

test("the history names the group control and every measured count", () => {
  assert.match(councilSource, /data-council-history-group-by-label/);
  assert.match(councilSource, /node\(doc, "strong", null, "Group by"\)/);
  // Filters and grouping are ordered: the matching rows are narrowed first,
  // then those same rows are grouped.
  assert.match(councilSource, /var matching = filterHistoryRecords\(records, filters\);/);
  assert.match(councilSource, /var groups = groupAssignmentHistory\(matching, state\.historyGroupBy/);
  assert.match(councilSource, /var tokenParts = tokens \? \[tokens\.input, tokens\.output, tokens\.cached\]/);
  assert.match(councilSource, /\[\["input", "Input"\], \["output", "Output"\], \["cached", "Cached"\]\]/);
  assert.match(councilSource, /tokensLive \? "Live " : ""/);
  assert.match(councilSource, /speedLive \? "Live " : ""/);
  assert.match(councilSource, /tok\/s/);
  // The counts are readable, not raw digits.
  assert.match(councilSource, /function formatCount\(value\)/);
  // Compact k / M / B counts keep the exact value in the cell title.
  assert.match(councilSource, /function compactCount\(value\)/);
  assert.match(councilSource, /toFixed\(1\)(\.replace)?[^\n]*\+ "B"/);
  assert.match(councilSource, /toFixed\(1\)[^\n]*\+ "M"/);
  assert.match(councilSource, /toFixed\((1|2)\)[^\n]*\+ "k"/);
});

test("the product only reopens the Assignment history the owner left open", () => {
  assert.match(councilSource, /if \(state\.historyOpen\) history\.open = true;/);
  assert.doesNotMatch(councilSource, /(?<!if \(state\.historyOpen\) )history\.open = true;/);
});

test("the status chips are not clipped", () => {
  assert.match(councilSource, /\[data-council-history-state\]\{[^}]*line-height:1\.45/);
  assert.match(councilSource, /\[data-council-role-row-status\]\{[^}]*line-height:1\.45/);
});

test("the Workbench panel never draws a second live role list", () => {
  assert.doesNotMatch(councilSource, /container\.appendChild\(activeRoleGroups\(/);
});

test("inline activity rows keep dotted dividers and an inset details summary", () => {
  assert.match(inlineSource, /data-acp-activity-mini-row\]\+\[data-acp-activity-mini-row\]\{border-top:1px dotted/);
  assert.match(inlineSource, /data-acp-activity-more\]\{[^}]*padding:0;border:1px solid/);
  assert.match(inlineSource, /data-acp-activity-more\]>summary\{[^}]*padding:11px 14px;[^}]*border:0;border-radius:0;background:transparent/);
  assert.match(inlineSource, /data-acp-activity-mini-effort\]\{/);
  assert.match(inlineSource, /data-acp-session-tps/);
});

test("a compact row's model name is a button that opens its session without writing an identifier", () => {
  assert.match(inlineSource, /data-acp-activity-mini-open/);
  assert.match(inlineSource, /openSessionFromModel\(state, entry\.item\)/);
  // The button's attributes name the model and the role, never the session.
  const button = inlineSource.slice(inlineSource.indexOf('var open = node("button", modelLabel)'),
    inlineSource.indexOf("model.appendChild(open)"));
  assert.ok(button.length > 0);
  assert.doesNotMatch(button, /setAttribute\([^)]*(childId|item\.)/);
  // The session is held in memory only: a WeakMap keyed by the button, for the focus
  // that survives a refresh. Without those two uses the row never touches the identifier.
  assert.match(button, /miniOpenChildren\.set\(open, entry\.item\.childId\)/);
  assert.match(inlineSource, /var miniOpenChildren = new WeakMap\(\)/);
  const withoutMemoryUses = button
    .replace("miniOpenChildren.set(open, entry.item.childId)", "")
    .replace("entry.item.childId === focusedChild", "");
  assert.doesNotMatch(withoutMemoryUses, /childId|textContent\s*=.*item|dataset|\.id\s*=/);
  // Only the Workbench tab acts on the request. It is held in this renderer, never in
  // shared storage, and it expires: a claim only within a short grace after the click.
  assert.match(inlineSource, /detail\.workbenchOnly === true && !state\.inWorkbench/);
  assert.match(inlineSource, /WORKBENCH_CLAIM_GRACE_MS/);
  assert.match(inlineSource, /WORKBENCH_NOTICE_MS/);
  assert.doesNotMatch(inlineSource, /localStorage/);
});

test("a failed turn row's model name reuses the compact open button without writing an identifier", () => {
  assert.match(inlineSource, /openSessionFromModel\(state, item\)/);
  const start = inlineSource.indexOf('var failedOpen = node("button", modelLabel)');
  const end = inlineSource.indexOf("model.appendChild(failedOpen)", start);
  const button = start >= 0 && end > start ? inlineSource.slice(start, end) : "";
  assert.ok(button.length > 0, "failed turn row renders a model button");
  assert.match(button, /data-acp-activity-mini-open/);
  assert.doesNotMatch(button, /setAttribute\([^)]*(childId|item\.)/);
  assert.match(button, /miniOpenChildren\.set\(failedOpen, item\.childId\)/);
  const withoutMemoryUses = button
    .replace("miniOpenChildren.set(failedOpen, item.childId)", "")
    .replace("item.childId === focusedChild", "");
  assert.doesNotMatch(withoutMemoryUses, /childId|textContent\s*=.*item|dataset|\.id\s*=/);
});
