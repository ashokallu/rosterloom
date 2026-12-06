# Role and session compatibility

Policy version: 2. Consult this table before every next-role session selection,
including reuse, fresh creation, fanout, revision and linked replacement. This
is a mandatory orchestration instruction, not a claim that the host enforces
every historical or semantic conflict. A tool accepting a call is insufficient.

## Three session families

A session lineage belongs to exactly one family: producer (Investigator,
Planner, Architect, Workhorse), Critic, or Code reviewer. Do not switch families,
even across turns or apparently unrelated tasks. Judge actual contributions,
not labels: a session asked to propose a policy is its producer even if the
prompt called it a critic. Producer self-checks are useful but are not independent
criticism or review. A new session of the same model can fill another family;
model identity alone neither creates nor destroys independence.

## Mandatory symmetric table

I = Investigator, P = Planner, A = Architect, W = Workhorse, C = Critic,
R = Code reviewer. Rows are any previously held role; columns are the next role.

| Role | I | P | A | W | C | R |
| --- | --- | --- | --- | --- | --- | --- |
| I | Preferred | Conditional | Conditional | Conditional | Banned | Banned |
| P | Conditional | Preferred | Conditional | Conditional | Banned | Banned |
| A | Conditional | Conditional | Preferred | Conditional | Banned | Banned |
| W | Conditional | Conditional | Conditional | Preferred | Banned | Banned |
| C | Banned | Banned | Banned | Banned | Preferred | Banned |
| R | Banned | Banned | Banned | Banned | Banned | Preferred |

- **Preferred:** retain a healthy, eligible same-role incumbent for the same
  phase and its revisions. This includes the same Workhorse applying review
  findings and, with separate authority, committing; the same independent judge
  may re-review revised artifacts. A repeated verdict is not another independent
  vote. Same role on a different assignment still requires all checks below.
- **Conditional:** producer context can be shared when destination eligibility,
  configured transitions, host capabilities, authority, dependencies and context
  fitness all pass. Prefer useful continuity within the selected destination
  seat; never merge phases merely because the cell permits it.
- **Banned:** no same-session or inherited-lineage reassignment in either
  direction. In particular C/R remain separate even when both are read-only.
  No rank, urgency, token-saving claim, cache hit or model change overrides a ban.

For a multi-role combination, every pair must pass: I+P+A+W can be compatible;
adding C or R makes it incompatible. C+R is incompatible. Check all recorded
roles and contributions, not only the most recent role. Unknown history cannot
prove cross-role eligibility or independent review; recover evidence or select
a fresh, qualified session with a clean context.

## Why each of the fifteen pairs mixes or does not

| Pair | Rationale and principal condition |
| --- | --- |
| I/P | Evidence informs sequencing; retain uncertainty so a hypothesis does not silently become a requirement. |
| I/A | Discovered constraints inform design; preserve alternatives rather than canonizing the first explanation. |
| I/W | Findings help implementation and debugging; a read-only investigator cannot gain write permission through reuse. |
| P/A | Sequencing and design can remain coherent; separate them when independent design alternatives are required. |
| P/W | Intent survives implementation; deviations must return through the relevant plan gate rather than changing acceptance silently. |
| A/W | Design rationale survives implementation; report feasibility problems rather than defending the design at any cost. |
| I/C | The investigator framed the question; independent criticism must be able to challenge that framing. |
| I/R | Investigative assumptions can bias judgment of the resulting code. |
| P/C | The planner cannot independently judge its own plan. |
| P/R | Reviewing downstream implementation can indirectly approve the reviewer's own plan. |
| A/C | The architect cannot independently judge its own design. |
| A/R | Code review must be able to reject the underlying design's assumptions. |
| W/C | An implementer has a stake in defending the chosen approach. |
| W/R | The implementation author cannot supply independent code approval. |
| C/R | Strategy criticism and implementation review are separate checks; one session's prior endorsement must not become a second sign-off. |

## Direction, authority and inherited conflicts

**I/P/A to W:** conceptual compatibility is not runtime permission. A read-only
session must hand off exact artifacts, source revision, constraints, ownership
and acceptance to a new admitted isolated writer. Never promote it in place or
use reopen to change permissions. An already writable producer is reusable only
if the live host supports that exact role transition and all destination gates
pass. Do not pre-authorize writes merely to preserve future reuse.

**W to I/P/A:** potentially useful for debugging its implementation or revising
its approach. Limit the assignment to the new scope; a read-only prompt does
not remove the session's underlying write capability. Its findings remain
producer evidence and need independent judgment. If the host does not support
the transition or the task requires a technically read-only sandbox, use a new
qualified session. Do not call author debugging an independent investigation.

**C to R, R to C, or either judge to any producer:** banned session reuse. Select
a different eligible session. Keep a healthy judge for same-role revision review
unless evidence shows a conflict or ineffective review; do not rotate judges
just to find one that approves.

Forks, compaction, copied conversation state, checkpoints and linked replacements
retain relevant authorship and conflicts. A fresh ID cannot erase them. A plan
or design author's conflict extends to materially dependent downstream code.
A different model given the producer's role state or conclusions as authoritative
also cannot be claimed independent. A fresh evaluator may read the actual draft,
source, requirements, rationale and evidence: reviewing an artifact is not
inheriting its author's session identity. Supply necessary facts and dissent,
not a command to confirm a prior conclusion. Prior verdicts may be evidence for
re-review, never a required answer or a second independent ballot.

Review findings, counterexamples, constraints and illustrative suggestions are
normal review. Choosing the solution, writing substantive adopted code/design,
or pairing through repairs is coauthorship, even without file tools. A Code
Reviewer may make assigned fixes when the owner selected write access; record that
authorship and do not count the reviewer's judgment of those fixes as independent
approval. Obtain a separate qualified judgment when independent review is
required. A Code Reviewer that authored a fix may still review unrelated work
after its lineage, access and the new artifact are checked. For other assessing
roles, retain the existing coauthorship conflict and retire the affected lineage
from further council-role dispatch. Do not hide coauthorship behind a reviewer
label.

Across tasks, retain the family boundary and recheck project, target, objective,
context relevance and artifact dependencies. Use a concise handoff when retained
context is irrelevant; a phase or task label alone is not a session-creation rule. A context reset does not erase recorded contribution
history. General context percentages or review counts do not establish failure;
use observed evidence. The
[Claude Code cache guidance](session-continuity.md#claude-code-cold-session-rule)
does not require rotating an otherwise eligible open session solely because its
cache is cold or its freshness is unknown.

## Deterministic check before every selection

1. Bind destination role, exact artifact/source revision, required effects and
   completed prerequisite results/verdicts. A pending reply is not completion.
2. Consult this table against full session history and contributions, including
   inherited conflicts. Apply bans before considering reuse savings. Record the
   policy version and the relevant cell; cached lookup is fine, skipping it is not.
3. Apply the current grant, destination role configuration, exact agent/model/
   effort, project/target, admission, permissions and host transition support.
   Follow [session continuity](session-continuity.md); a permissive table cell
   cannot broaden the host's supported `reuse-from` or writable routes.
4. Prefer an eligible open incumbent for the next assignment or follow-up.
   Check that its exact agent/model/effort tuple is configured and granted for the destination role;
   one tuple need not be eligible for every role. Assess task fit, useful context,
   reliability, latency, cost and observed performance among suitable candidates.
   Rank is a preference; the current resolver still enforces ranked selection.
   Use supported incumbent reuse or report a selection mismatch, never change
   model/effort, admission or configuration to force reuse. An incompatible
   session does not disqualify its model, but a new session still needs a concrete
   assignment. Uncertain writer effects hold any replacement write.
5. Default to one executor for the current assignment. Helpers require separable
   deliverables or justified independent review; larger fan-out requires an
   approved task-specific budget or user approval. One session cannot fill
   simultaneous lanes or independent votes. Respect actual caps and quorum;
   never silently override ranks or add paid calls. Fresh same-model judges are permissible, with correlated
   blind spots acknowledged. Split producer roles when distinct strategies,
   uncertainty, consequential tradeoffs or repeated anchoring justify it.
6. Confirm the previous operation completed and released its writer. Assess
   relevant context and known failure state. Select reuse, fresh session, bounded
   handoff, or hold/queue/reassign an unavailable enabled ACP assignment. Main
   Codex handles separate non-delegated work without an off role or brief;
   explicit `mainExecutionRoles` assignments require their briefs. Unknown is
   held and never transfers an enabled role to Main; no standing producer
   exception exists. Missing independent capability never makes self-review
   independent; specifically gated effects stay held.
7. Record a short reason: `role; tuple/session; cell; lineage/capability result;
   rank or incumbent reason; reuse/create/handoff`. Keep this in the task routing
   ledger alongside exact session/artifact IDs and verified host role history
   where available; a label or cached summary is not proof of missing history.
   Reuse unchanged strategy
   rather than repeating the entire planning exercise.

Cache the policy lookup and strategy, not authority or verdict validity. Policy,
config/briefs, grant/admission, objective, source/artifact, role history,
contributions, target, health or session changes invalidate affected decisions.
Refresh mutable gates before each dispatch; unchanged inputs need only a delta
check. Do not reread unchanged source or call the council again as ceremony.
Retained context is not guaranteed cache savings. Never send paid keepalives.

When account quota could change the choice among eligible providers, use
`acp_check_provider_usage` if the current host exposes it. Check only the
providers under consideration. Use a limit and its reset time only when the
reported account scope matches the candidate session. An unavailable or
different-account result leaves that candidate's quota unknown.

## Acceptance scenarios

- I→P→A: allow only configured, host-supported producer transitions; keep the
  required independent critic gate between dependent artifacts.
- Read-only I→W: new admitted writer and bounded handoff, never in-place elevation.
- W→I debugging: producer evidence, no claim of independent assurance.
- P→A→C or A→W→R: banned by historical roles, despite the latest label.
- C→R and R→C: separate lineages, even without prior edits.
- W fork/checkpoint→R: inherited conflict blocks independent approval.
- Fresh same-model R reads a diff: permitted when otherwise eligible; it is not
  forbidden merely for reading the artifact it must judge.
- R supplies an adopted substantive algorithm: new independent R for its review.
- W fixes findings; R re-reviews: keep both healthy sessions in their own roles;
  changed artifacts need new verdicts and commit still needs authority.
- Two independent critic lanes: one session or copied conversation cannot count twice.
- Unchanged next turn: reuse the strategy after current grant/health/history checks.
- Warm exact tuple absent from the destination role: no reuse; use a suitable
  eligible route or hold/queue/reassign without changing its model or effort.
- Lower-ranked warm session: assess its fit, but honor resolver selection;
  report a mismatch where supported incumbent reuse cannot realize the choice.
- New phase with compatible eligible incumbent: reuse after live delta checks.
- Missing Workhorse/provider in a selected populated council: reconcile writers,
  then hold/queue/reassign; missing tools/grants never makes it empty.
- Ordinary non-council work, including Codex CLI: ordinary Main Codex execution; no
  council setup requirement. Selected work cannot be relabelled after an outage.
- Repeated failed strategy: preserve progress, change the discriminating check
  or report the blocker; do not repeat discovery in a fresh session.

These are instruction acceptance cases. Static tests prove table coverage and
routing links, not reliable future model behavior or new host enforcement.
