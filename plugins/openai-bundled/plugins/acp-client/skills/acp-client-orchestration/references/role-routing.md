# Route Before Doing The Work

This is the intake contract for optional Codex Desktop ACP work selected under
the [orchestrator contract](orchestrator-contract.md). Configuration/setup alone
never forces a task through the council. Codex CLI and runtimes without ACP use
ordinary workflows. In selected council work, when a role is explicitly in `mainExecutionRoles`,
Main must assume that role and mandatorily read its brief; when `Main` is not
checked on unselected roles (or for a valid effective zero-seat declaration
across all roles), Main performs its non-delegated task work directly under
existing task authority without needing to fit into a council role persona or
read role briefs (optional) and uses the enabled ACP role agents (`enabledRoles`,
such as `critic` or `code-reviewer`) in its tasks; never stop claiming no role
is assigned to Main. Enabled ACP roles that are unavailable or have unknown
configuration hold/queue/reassign; tool/grant loss never converts Main
self-review into independent approval. Native tasks and internal agents retain
their own routes.

## Bounded scouting

Before substantive work, identify the user's intended outcome, symptom or
requested change, exact checkout/revision, relevant component and existing
evidence, effects allowed, and access needed. Read instructions, the council
configuration/briefs, and the current grant. One bounded source lookup may
locate the owner. Stop scouting as soon as a useful specialist packet can be
written. Do not trace the full execution path, diagnose the cause, compare
solutions, author the implementation plan, or review code during intake.

Use the routing table immediately. A difficult or unfamiliar question is a
reason to route investigation, not a reason for the parent to solve it first.
Roles are capabilities, not a checklist. Reuse existing evidence before assigning
new work; each role must resolve a specific uncertainty or produce a needed result.
The version 3 checker uses declared demand and assignment dependencies. Legacy
`PHASE_ROUTES` applies only to historical inspection; it cannot dispatch or accept
new work. Refresh actual host capability and current admission before effects.
Briefs supply the role-specific output contract.

## Routing table

Use explicit user requirements, consequential uncertainty and repository risk
controls to activate a capability. Architecture settles structural decisions;
planning turns established requirements/design into executable work. A Critic
challenges consequential assumptions before execution; a Code reviewer inspects
the resulting change. Neither is a substitute for the other.

A Critic can edit assigned files under the same grant and scope rules as
other roles. A report-only assignment limits that task. If the owner asks
the same Critic to implement findings, check
[writer reassignment](dispatch-and-acceptance.md) before proposing Main as
a substitute. The Critic cannot independently judge its own edits.

This table is a capability guide, not a council schedule. Project/task instructions
may expressly choose a comparison and its sequence, budgets and coverage; selecting
a role alone activates none of that machinery. Preserve explicit safety/domain
and full-scope duties. A shortfall against required demand holds/queues/reassigns;
never shrink it to capacity or supply Main independence. See
[project-owned comparisons](council-loop.md#project-owned-paired-workflows).

| Role | Invoke / skip | Useful output | Handoff and reuse |
| --- | --- | --- | --- |
| investigator | Invoke for unknown facts, unexplained failures or conflicting evidence; skip when valid evidence already answers the question. | Reproduction where authorized, observations, supported explanation and remaining uncertainty. | Evidence to Codex, then only needed capabilities and required gates. Retain the inquiry's session; I/P/A transitions require exact eligibility and configured host support. |
| architect | Invoke for consequential boundaries, invariants or unresolved structural trade-offs; skip localized changes with an established design. | Named decision, constraints, alternatives, contracts and a falsifying check. | Decisions to the needed Planner or Workhorse without duplicating execution steps. A version 3 assignment may start without a Planner predecessor; honor its declared dependencies and required safeguards, and reuse only compatible eligible producer context. |
| planner | Invoke when established requirements/design need sequencing, ownership or acceptance evidence; skip trivial edits with ready scope and checks. | Executable bounded steps, dependencies, ownership, acceptance and required proof. | Steps to Workhorse, with required critic gates. Consume design decisions rather than restating them; eligible I/P/A continuity may preserve facts and decisions. |
| critic | Invoke for consequential assumptions/plans before expensive or irreversible execution, or a required packet gate; skip reassurance and preference-only objections. | Artifact-bound accept/revise/reject, concrete risk, disputed assumption and smallest discriminating check. | Findings to the producer; keep a healthy same-role independent judge for affected revisions. Never reuse a producer or Code reviewer lineage. |
| workhorse | Invoke when bounded scope, authority and acceptance are ready; skip until required evidence, dependencies and write access exist. | Smallest complete diff, required checks and honest remaining limitations. | Exact change and proof to Code reviewer. Reuse the selected writer for fixes; a read-only producer hands off to a new writer with a supported target. |
| code-reviewer | Invoke for post-change correctness, regression or security judgment; when selected write access and the assignment permit, the reviewer can also make scoped fixes. | Exact-artifact approve/changes-requested/blocking with evidence and impact, plus assigned fixes when authorized. | Identify authored changes; do not present the author's judgment as independent approval. Reuse a compatible reviewer for unrelated work and honor required independent review. |

Every role can take a read-only assignment or implement a scoped change.
Use the current grant and supported target for each operation. A read-only
session cannot be upgraded in place. Record authorship for every change
and never count the author's judgment as independent approval.

Every handoff/reuse above remains subject to the
[compatibility gate](role-session-compatibility.md), exact destination
agent/model/effort eligibility, capabilities, permissions and host reuse rules.
These conditions govern ACP sessions; unavailable capabilities in selected
populated work hold/queue/reassign without Main substitution or invented votes.
A role change alone neither creates eligibility nor requires a fresh session.
Codex owns routing, scope, synthesis, acceptance and integration decisions;
status or clarification alone needs no artificial specialist dispatch.

Skip investigation only when existing evidence makes the task sufficiently
known; record the concrete reason. "It seems simple" is not evidence for an
unknown failure. A diagnosis-only task ends at an accepted investigation;
a planning-only task ends at an accepted plan/design. Do not demand a workhorse
or code-reviewer for a read-only outcome. Architecture is conditional, but a
required architecture decision cannot disappear because its seat is disabled.
A trivial known edit may skip planning with rationale; use an eligible workhorse
when available; otherwise hold/queue/reassign under the
[outage policy](outage-recovery.md#verification-stays-honest). Required review
coverage never silently shrinks; independent-approval effects remain held.

## Proportional routing examples

These examples guide capability selection, not new scheduler behavior. Keep
actual packet prerequisites and mandatory repository checks; report a mismatch
when the supported route cannot realize the smallest sufficient assignment.

| Scenario | Smallest useful route and contradiction to reject |
| --- | --- |
| Localized fix with established design | One eligible author and decisive verification; independent review only when justified or explicitly required. Declare that demand directly in version 3; skip unneeded roles while preserving actual host admission and required checks. |
| Unknown bug | Investigator reproduces or narrows the failure and returns evidence. Then activate only the missing fix/design/plan capability and required gates; do not make every role rediscover the bug. |
| Cross-cutting change | Architect settles unresolved boundaries/invariants; invoke a Planner only if sequencing is needed. Version 3 follows declared dependencies rather than a universal accepted-plan predecessor. Never invent a prerequisite artifact or duplicate design work. |
| High-risk change | Critic tests the consequential assumption before costly/irreversible execution; Workhorse implements after required gates; Code reviewer independently checks the resulting change. Keep mandated broader verification without adding opinion rounds. |
| Warm session has the wrong role tuple | Check exact destination eligibility and reuse-from. Use an eligible route or hold/queue/reassign; never change model/effort or force a tuple across roles. |
| Required role is unavailable while other roles exist | Preserve progress, reconcile delivery/writers and hold/queue/reassign that role; no Main producer exception. |
| Ordinary work outside a selected council, including Codex CLI | Main Codex uses ordinary workflows within existing authority; do not require council setup. Retain verification and honest review limits. |

Verification is universal. Discretionary review states purpose, interactions and
coverage without a universal minimum; preserve all explicit full-scope/safety
obligations. Required demand shortfalls hold/queue rather than shrink to capacity.
Judge actual final content plus relevant base/context; patch-id alone cannot
carry approval. Review affected changes and explicitly rebind judgment.

## Synchronous dependency barriers

Dispatch the needed capability and read its complete result. When independent
judgment is selected or explicitly required, dispatch its judges and consume every
required verdict before dependent work. No judge is created solely by a phase
label; actual unsupported host capabilities stay held. The historical checker
does not impose predecessors on version 3 assignments. Transport receipts do not
establish completed results.
A receipt, partial answer, activity indicator or timeout never opens a gate.
Default to one executor for the current assignment; justify separable helpers
or independent review before fan-out. Follow the supported
[selection limits](orchestrator-contract.md#supported-selection-and-checkpoint-limits);
width and parallel-agents are ceilings, not targets. Do not bypass actual gates.
Independent implementation slices may run concurrently within the selected agent count.
Dependent slices and later batches wait for their required prerequisite evidence.

While waiting, Codex may prepare the next packet's template, identify its
required fields, and check unchanged eligibility. It must not perform the
specialist's work, assume findings, dispatch dependent work, or pre-open future
sessions. The host permits independent child sessions concurrently and offers
only a bounded, read-only observation wait, not session prewarm or a reply join.
Follow the [orchestrator contract](orchestrator-contract.md)
for paced observations, complete-result joins and interruption recovery.
A pending reply never justifies ending the turn; never busy-poll. If transport cannot progress, preserve the exact outstanding
child and apply [bounded recovery](outage-recovery.md), then continue safely
through an eligible specialist once effects are reconciled, or hold/queue/reassign
if no eligible route exists. Disclose the unavailable role without blocking unrelated work. Never advance on a receipt.

The investigator owns discovery and possible remedy directions; the planner
owns selected work and sequencing; the architect owns named design decisions;
the workhorse owns implementation technique. Send outcomes, scope, constraints
and acceptance, not an invented implementation recipe from the coordinator.
When an eligible reviewer is assigned, Codex checks artifact identity, revision,
owned paths, result completeness, verdicts and effect authority; it does not
repeat the delegated review. If required review is unavailable in populated work,
hold/queue/reassign. Main's declared deterministic acceptance checks and mechanical
integration of unchanged accepted bytes are coordination, not review verdicts.

## Mandatory session compatibility gate

Before choosing a session for the next role, apply the
[role/session compatibility table](role-session-compatibility.md) to its complete
history and inherited contributions. Every pair in a multi-role combination
must pass. Producer reuse is conditional; producer/judge and Critic/Code reviewer
mixes are banned. Same-model fresh sessions remain possible. The table does not
override destination rank, configured transitions, admission or write authority.

## Human-readable exchanges

The owner reads ACP prompts and replies in the tool rows. Write packets with
normal word spacing, short paragraphs, blank lines and small labelled sections
such as Task, Scope, Evidence, and Expected result. Use bullets for independent
requirements. Avoid compressed run-on prose and walls of text. Ask specialists
to lead with their finding or verdict, then supporting evidence and limitations.
Keep exact identifiers, authority boundaries and required structured output
intact; readability never justifies omitting technical detail or changing quoted
evidence. Preserve the agent's actual reply rather than rewriting it for display.

## Packet and result contract

Every new council-role session must start its `purpose_label` with the exact
assigned role in brackets, followed by a space and the task purpose, for example
`[workhorse] Implement session refresh` or `[code-reviewer] Review session refresh`.
Use only investigator, planner, critic, architect, workhorse, or code-reviewer.
Keep the entire label within the tool limit. Follow-ups retain the immutable
label; linked replacements carry the same role prefix. The activity panel uses
this explicit label for a role badge. Untagged legacy sessions remain role
unspecified: never infer their role from the harness or model. A label grants
no role eligibility, provider access, write authority or approval.

Configured seat membership is also not authorization to assign that role. Read
the current grant's `roleIntent`: when `mode` is `unassigned`, send a neutral
contribution with the selected access and no `council_role`, `phase_id`, `source_revision` or
role brief. Do not use `[task:<council-role>]`, an unassigned `[role]` label, or
role eligibility to manufacture assignment intent. Only a role listed in
`roleIntent.enabledRoles` may use the council-role envelope above.

Deliver the assigned project role brief at session start, linked replacement,
and permitted role transition. A transition's new brief replaces the earlier
role's guidance. Send an edited brief again when its bytes change. Once that
exact live session returns a completed reply to a prompt containing the brief,
omit the unchanged brief on same-role follow-ups while its context remains
intact. Resend after a reported context reset or compaction, or observed role
drift. A send receipt alone does not prove delivery, and a closed session does
not retain it. If a future live
grant explicitly reports host-delivered council briefing, use that capability
instead of pasting the brief; never infer it from an earlier host run. Avoid
repeating unchanged project instructions in follow-up packets. Verify the checkout
matches the packet's source identity; when the seat lacks that access or the
versions differ, supply bounded applicable instruction excerpts and disclose
the access or version limit.

Every dispatch still includes the bounded question/outcome, assigned role and
phase, exact source identity, allowed evidence, accepted upstream artifact IDs,
owned scope, allowed/prohibited effects, acceptance, attempt/time bounds, stop
rule, and required output. These changing facts cannot be cached as role
knowledge. Verify source access first. When only a curated packet can be sent,
mark omissions and require evidence limits in the answer. Filenames alone are
not source access.

Every result identifies its producing session, artifact revision or digest,
source identity, observations versus assumptions, checks actually performed,
status, blockers and next consumer. Every judge names the exact artifact it
judged. Join results without rewriting their technical conclusions; conflicting
findings identify the disputed assumption and the smallest discriminating test
or source check for the responsible specialist. Do not resolve by majority vote.
Never manufacture completion.

## Revisions and unavailable roles

Critic `revise` returns findings to the report/plan/design producer. Reviewer
`changes-requested` returns to the workhorse. Changed root-cause evidence goes
back to investigation; a changed solution scope goes back to planning. A new
artifact invalidates its own verdict and dependent artifacts; keep exact input
IDs so stale work cannot silently pass. Return review findings to the same
healthy Workhorse session that produced the diff. The
[Claude cache guidance](session-continuity.md#claude-code-cold-session-rule)
does not require rotating a session merely because its cache is cold.
The eligible author must fix the findings and return revised evidence for
independent code review. Do not create a fresh worker or take over merely for
convenience. Replace a session when the owner requests it, bounded recovery
establishes it is unavailable, or bounded correction establishes its output
unusable. Reconcile writer state and try eligible same-role routes before
holding/queuing/reassigning unavailable populated work. Other revisions retain
healthy eligible producer sessions.
A child cannot cross producer/judge roles. Compatible read-only
producer phase transitions require explicit `reuse-from` configuration and
host provenance under [session continuity](session-continuity.md). Critic `reject` and reviewer `blocking` require an owner
resolution. The coordinator cannot override findings with its own approval.

An unavailable enabled ACP role enters [task-first recovery](outage-recovery.md).
Preserve completed progress, correct the failure hypothesis and route only the
bounded remainder. If no eligible ACP route remains for an enabled ACP role in
populated work, hold/queue/reassign that enabled ACP role; unknown configuration
is held. When a role is in `mainExecutionRoles`, Main must assume that role and
read its brief; when unselected roles are left off without `Main` checked (or on
a verified empty council), Main performs its non-delegated task work directly
without needing to assume a council role or read role briefs (optional) and
without claiming independent judgment. Never infer admission or expand effects.
Uncertain writers and independent-approval requirements hold their affected
actions.

## Review and separately authorized commits

Workers return reviewable uncommitted content unless a separate effect was
already authorized. Review uses the exact diff and content identity, not a
requirement to pre-commit. A worktree's current HEAD may still equal its base;
retain the working diff digest separately in the artifact ID.

After review approval, send a commit-only assignment back to the responsible
Workhorse session only if owner commit authority and its Git-capable route exist. Include
the approved artifact identity, exact paths and target. Read back the commit,
tree, changed paths and status. A hook/formatter changing bytes requires renewed
validation and review. Approval does not authorize commit, merge, push, install
or restart. If the route cannot commit, report that gap; a parent Git action
needs explicit effect authority and may only mechanically publish unchanged
accepted bytes. Substantive edits require the admitted author; unavailable
execution does not expand Main's authority. Preserve content/base and readback.
