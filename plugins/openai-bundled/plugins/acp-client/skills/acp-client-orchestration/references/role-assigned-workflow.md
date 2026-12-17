# Role-Assigned ACP Council Workflow

## Route After Bounded Scouting

Main owns routing and acceptance; specialists execute. Apply
[Smart Council Orchestration](orchestrator-contract.md#smart-council-orchestration)
and [role routing](role-routing.md). Roles are capabilities, not stages;
retain gates and avoid duplicate work.

Before reuse, consult the [Claude cache guidance](session-continuity.md#claude-code-cold-session-rule)
for every `claude-code` model and apply the
[compatibility table](role-session-compatibility.md): exact role/tuple,
access, capability and lineage. Phase changes need no new session;
producer/judge families stay separate. Follow [continuity](session-continuity.md) on host
transitions; read-only children cannot become writers.

Apply the [session reuse gate](round-execution.md#session-reuse) before any
new start. Continue compatible open sessions and refresh their clean checkouts
for a later revision, including during subsequent review rounds.

## Check The Selected ACP Council

At the start of a new task, read the current turn grant once when the host
exposes the ACP grant tool. If the host confirms `acpEnabled: false`, Main
handles authorized work directly and leaves ACP off. When ACP is enabled,
Main orchestrates the selected sessions unless the owner directly assigns
the work to Main. An empty grant leaves the affected ACP assignment waiting
for a selection. A grant check alone does not select a council or dispatch
ACP. A user-selected council with
`orchestrationPolicy.autoApprovePlans: true` is an owner request for council
work, unless the owner explicitly directs Main to handle the task directly: use
the appropriate enabled selected roles within that grant and the smallest
sufficient team. A selected candidate or configured seat is eligibility, not a
mandatory dispatch. Unassigned direct work still needs no project or role brief.
If an explicitly selected council loses its tools or grant, hold the affected
ACP calls and continue independent work; do not infer that the council was
deselected.

Check the selected adapter's current runtime and credentials before dispatch.
The host checks readiness and the selected access mode before an authorized
send. Missing or stale observations, unknown seat status, and a ranking snapshot
are not themselves dispatch refusals. Use the supported route and report an
actual refusal; request login only after an actual authentication failure. A
read-only plan request authorizes no unrelated execution.

For selected council roles, Main Codex checks the project's
Main policy before council coordination. Read the sections applicable to the
current task; use its headings to navigate a large policy. Apply the
[Main policy loading contract](orchestrator-contract.md#project-main-policy)
before acting; other roles get only their brief and relevant constraints. Honor
explicit safety/domain obligations, and follow its links to applicable
project-owned workflows, including
[paired workflows](council-loop.md#project-owned-paired-workflows),
before routing. Missing/unreadable required policy holds affected dispatch; report
the gap. Loading never activates ACP or grants effects.

Bind the selected tuple, target and runtime/catalog revisions. Read-only grants cannot
implement. Apply [resolver limits](orchestrator-contract.md#supported-selection-and-checkpoint-limits):
one executor by default, justified helpers within budget; only Codex expands delegation.

Read [task and turn selection](council-selection.md) before interpreting
Unassigned selections, Main ownership or role-member checks.

An absent route needs zero retries. Use [bounded recovery](outage-recovery.md)
to preserve progress. For selected council work, Main must assume and read the brief for any role in
`mainExecutionRoles`. With ACP enabled and Main assigned to orchestrate, a missing
Workhorse or a failed assignment leaves product implementation waiting. Main
reports the blocker and can investigate read-only until the assignment is
verified or the owner explicitly assigns implementation to Main. For other
non-delegated work, Main can act directly without a role persona and uses `enabledRoles`
(`critic`, `code-reviewer`, etc.). Unavailable `enabledRoles` or unknown config
hold/queue/reassign; lost tools/grants never make them empty, and self-review is
not independent approval.

## Owner Approval Before Provider Prompts

Check [project folder approval](#project-folder-approval) first when a
send specifies `project_folder`. The ordinary round rules below apply
within the resulting scope.

For an unassigned tuple, `orchestrationPolicy.unassignedDirect: true` permits
direct dispatch with the selected access. For council role assignments, when
the current grant reports `orchestrationPolicy.autoApprovePlans: true` and the
owner selected the council, proceed directly within the owner's request and the
exact grant unless the owner explicitly directs Main to handle the task
directly. A separate round-plan message and decision are not required; pending
questions and explicit refusals still hold dispatch. Otherwise display the
exact, standalone `ACP round plan` as its own message and obtain
`request_user_decision` approval bound to the exact plan's digest, decision ID
and version. Make the decision prompt explicit: `Approve` uses the council and
authorizes the displayed plan; `Decline` means Main handles the work directly
without dispatching ACP; `Give feedback` is **Revise**, where the owner provides
changes. Revise the plan using that input and ask again. A saved file or approval
question does not post the plan. Old or model-asserted approval cannot substitute.
Feedback is not a direct-work choice. Silence, a missing required approval tool or
uncertain delivery is neither approval nor a direct-work choice; hold or
reconcile as applicable. Explain why every proposed role and
exact harness/model/effort is needed, what uncertainty an Investigator will
resolve, what decision a Planner will enable, why reuse or a new session is
appropriate, and why the team is the smallest sufficient choice. State read/write
scope, dependencies, expected outputs, concurrency, explicit owner limits and
stop conditions; disclose unknown cost, never invent prices. Do not impose a
prompt or repair cap unless the owner explicitly requests one.

### Project folder approval

Automatic round approval does not authorize a new `project_folder`.
For a new session check host coverage for the exact relative path, target
mode, agent kind, model and effort. A changed model or effort needs its
own coverage. Follow-ups inherit the existing session's folder. Do not
drop a requested folder to avoid approval.

Plan-based coverage lasts only for the current turn and latest plan.
Reposting even identical text clears approval. Reuse confirmed coverage
without reposting. Before replacing a plan, settle pending admissions.
Carry forward every still-needed launch scope in the replacement.

Explain the separate folder decision in `Objective`. Under `Access`,
any line mentioning “project folder” must be an exact nested scope
bullet. Include each combination once, at most 16 per plan. For larger
sets, finish each batch's admissions before posting the next plan.
Use the following format with actual values and no code fences:

    - Project folder: `<relative-path>` · <target-mode> · <agent-kind> · <model-id> · <effort-id>

Prepare the digest first. Post the complete standalone plan in commentary
immediately before calling `request_user_decision`. Never call the tool
first or put another message or tool call between them. Verify approval
before dispatch. On a retry, check the recorded decision and host coverage
before asking again. A launch error alone does not invalidate approval.

### Approval plan format

Before presenting the plan, read the live turn grant and run the
[session reuse check](round-execution.md#session-reuse). For each role, bind the
exact harness, model, and reasoning effort to an owner-assigned seat in that
role and confirm the tuple and access in the grant. Read the role's seat rows
under `councilWorkflow.seats` when present. A model listed in `agents` or a
candidate seat alone does not prove assignment to the requested role. Resolve
any mismatch before asking the owner for approval.

Replace the placeholders and post the following as one standalone assistant
message without the code fence. Keep the heading and all five top-level
bullets literal, including the colon followed by a space after each label.

```text
ACP round plan:

- Objective: <requested outcome>
- Council this turn: <exact assigned role, harness, model, and reasoning effort>
- Who gets what, and why: <short assignment, relevant inputs, and which session can be reused or the verified reason a fresh one is needed>
- Access: <granted target and write scope>
- Bounds: <permitted effects, validation, and completion>
```

Hash the exact trimmed message as UTF-8 and use that digest in the approval
request. Dispatch only the verified tuples in the approved text. A dispatch
refusal is a diagnosis step. For `plan-not-observed`, first check the standalone
message, literal delimiters, and digest. For `council_member_not_selected`,
recheck the assigned seats rather than the general model list. Confirm
non-delivery before retrying; an approved unchanged plan covers its bounded
dispatches. Request a new decision when the approved text or scope changes,
and explain the correction before asking again.

## Planner Allocation

Main reads the current ACP grant before allocating work in all three cases.
Use a compact current roster with enabled ACP roles, Main-owned roles, eligible
exact agent/model/effort choices, selected access and targets, and applicable
concurrency limits. Keep unavailable choices out of assignments. Saved rosters
and panel drafts confer no turn authority. Recheck the grant before dispatch.
Revise affected assignments on material grant, scope, or session-state changes.

1. **ACP Planner enabled.** Main scopes the Planner-only round and checks for
   a compatible Planner session before opening one. Always pass the current
   roster, accepted owner decisions, and relevant retained evidence to the
   selected write-enabled Planner. Refresh the affected roster facts when
   replanning. The Planner authors the proposal and recommends the assignments.
   The Planner can request an Investigator through Main. Main owns dispatch.
   Hold the Planner assignment when no eligible write-enabled Planner is
   available and report the blocker.
2. **Main selected as Planner.** Main reads the Planner brief and authors the
   allocation using the current roster. The grant's `mainExecutionRoles`
   records the assignment; the saved ACP Planner choices are paused.
3. **ACP council granted with Planner off.** Main authors the allocation as
   orchestrator and routes work through the enabled ACP roles. With an
   unassigned grant, use its exact choices without a council role. Keep the
   unassigned direct-dispatch and approval rules.

The proposal or Main's plan must give every work slice one accountable owner.
For each slice, record its result, scope, dependencies, and owner (Main or the
exact eligible tuple and assigned role, if any). For each ACP slice, record
the relevant context and session to reuse or the reason a new session is
needed. Keep support and independent review as separate slices with their own
owners.

Before opening any new session, complete the
[session reuse check](round-execution.md#session-reuse) for that slice,
including a Planner or reviewer slice. Check compatible owned sessions and
task links, retained context and its relevance, checkout, access, health, and
lineage. Consider context occupancy when the host reports it. Carry forward
the task-relevant evidence and decisions at the smallest useful scope.
Use a compatible continuation when it serves the slice and the
existing owner decision rules permit it. Record the concrete reason when a
fresh session is warranted. Reconcile uncertain delivery and overlapping
ownership before replacing a session.

Optimize **time to a verified result**. Compare a small sequential allocation
with a parallel split using dependencies, expected overlap, retained context,
startup and context transfer, and integration and review time. Evaluate the
work on the critical path. Exclude tokens per second from scheduling. For
every parallel session, name its distinct deliverable, why it can run
independently, and how overlap shortens completion or serves an explicit
independent review or comparison requirement. Use the smallest useful team.
Roster size and parallel limits are capacity, not a session count to fill.

Main verifies the allocation before dispatch. When the current council
enables Critic alongside Planner or Architect, include Critic in the round.
Send Critic the complete plan or design from every producer used, and send
the findings back to the producer for correction before relying on its work.
Keep the judge independent of the producer and use at most three reviews.
If Critic cannot run, report which review is blocked and hold its dependent
work. The Planner then recommends proceeding
or stopping. The owner's explicit structured approval of the final Planner
proposal is required even when automatic ACP plan approval is enabled. Return
owner feedback to the Planner, then obtain a new decision. Name every exact
model and its assigned roles while preserving producer and judge lineage.

An enabled ACP role needs selected models. Choices saved for a disabled role
are dormant: keep them without blocking the turn or dispatching that role.
ACP-off chat is not an active selection. A Workhorse role assignment requires
an enabled Workhorse; an unassigned writer may implement generic work under its
selected access without claiming that role.

For a role-assigned round when automatic approval is off, Main drafts the initial provider-routing plan
from grants, configuration and evidence; when Planner is enabled, that plan
names only the Planner. Display and authorize it before a provider call. The
enabled Planner then authors the full
implementation proposal. Council selection, enabled roles, a task request or a
classification receipt do not approve an undisplayed plan. It covers read-only
work, follow-ups, retries, reopens and transfers. When a decision is
required, wait for explicit approval; feedback amends the plan, increments its
version and asks again. `Decline` selects Main direct handling without ACP
dispatch but authorizes no provider call; silence, dismissal and timeout are
not approval or a direct-work choice. A missing required structured approval
tool and uncertain delivery are also neither approval nor direct-work choices;
hold or reconcile and do not infer a choice. An approved exact plan covers its
bounded calls without repeated approval;
material changes to objectives, tuples/roles, access, scope or increased
prompt/concurrency/cost bounds need a new decision when automatic approval is off.
If a required structured approval tool is unavailable, hold dispatch and report the
missing capability; do not replace it with plain text, an asynchronous question or
a default. Read/observe results and reconcile effects without new provider work.
Approval does not replace a current grant or runtime readiness. Follow
the
[round plan and approval contract](orchestrator-contract.md#post-the-timetable-before-the-first-send)
for the plan layout, decision mechanics and renewal triggers.
