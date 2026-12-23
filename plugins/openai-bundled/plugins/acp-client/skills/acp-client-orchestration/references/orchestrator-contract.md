# Orchestrator Contract

## Activate before substantive work

ACP council is optional and specific to the Codex Desktop app. A current owner-selected
council expresses the owner's choice to use the enabled roles that fit the
task. Read `orchestrationPolicy.autoApprovePlans` from the current grant first.
With automatic approval on, dispatch within the grant without an approval plan
or decision request, subject to existing holds or refusals. With it off, post
the standalone `ACP round plan` and request the owner's decision before starting.
Pending approval keeps the assignment with ACP. Main takes it only after an
explicit Decline or owner direction to Main. Refresh the grant if the setting
is unknown. Setup or saved configuration alone does not select a council.

When choosing who does the work, explicit owner task direction takes precedence
over default routing. It does not expand a grant or authorize additional effects.
Codex CLI and runtimes without ACP continue ordinary workflows. Native tasks
stay native.

The orchestrator owns the Desktop task cards. Reconcile Active cards at pickup
and before reporting status. Apply verified changes to the matching row before
the next wait, including when a group wait returns one child's outcome and the
others continue. Follow the [task-list checkpoint guidance](request-routing.md#keep-the-desktop-task-list-current).

Before choosing a worker, apply [ACP routing before delegation](before-delegation.md#acp-routing-before-delegation).
Use healthy ACP grants exclusively for delegation. When ACP is off or the host
confirms no usable ACP grant is available, Main may choose native subagents within
the task and runtime constraints. Resolve unknown grant state first and
preserve explicit ACP-only requirements and applicable approval decisions.

For selected ACP work, validate the base and local overlay with the existing
parser. `local.jsonc` replaces whole role blocks. Configuration chooses roles,
the current grant bounds owner-approved provider calls, and exact admission permits the ACP
target. None grants additional writes, commits, builds or other effects.
An invalid configuration or unavailable grant prevents the affected ACP route.
When other eligible ACP grants remain, hold/queue/reassign an unavailable
enabled ACP assignment within the council. If no usable grant remains, apply
the current-turn fallback rule.

At the start of a new task, when `acp_get_turn_grant` is available, read the
current grant once before routing. A user-selected council with
`orchestrationPolicy.autoApprovePlans: true` is an owner request for council
work, unless the owner explicitly directs Main to handle the task directly.
Use the appropriate enabled selected roles within that grant and the smallest
sufficient team; a selected candidate or configured seat is eligibility, not a
mandatory dispatch. The grant check alone selects no council and authorizes no
provider call. No-project and unassigned direct work keep their existing direct
route. An unavailable enabled role with a usable council grant still holds
when it cannot be reassigned within that grant.

When the current grant explicitly assigns a role to Main in `mainExecutionRoles`,
Main must assume that role and mandatorily read the matching brief in `.codex-council/roles/`,
or at the top level in a flat council. When `Main` is not checked on unselected roles (or for a valid effective
declaration with zero seats across all roles), Main is not blocked: Main
performs its non-delegated task work directly under existing task authority
without needing to fit into a council role persona or read role briefs
(optional), and uses the enabled ACP role agents (`enabledRoles`, such as
`critic` or `code-reviewer`) in its tasks; never return to the owner claiming no
role is assigned to Main. Missing/invalid/unknown
configuration is held, not empty. Tool/grant/admission loss after selection does
not relabel an enabled ACP role ordinary or convert Main self-review into an
independent verdict. Do not invent seats,
change admission or silently repair owner choices.

## Project Main Policy

For role-assigned council coordination, Main Codex must check
`<project-root>/.codex-council/roles/orchestrator.md`, or
`.codex-council/orchestrator.md` for a flat council. Unassigned direct ACP work does
not require a project or council files. Read
the policy sections applicable to the request, using the headings to navigate a
large file; refresh affected content after policy changes or lost context. Do
not read unrelated implementation or reference trees to make ordinary ACP tool
calls. Other roles receive their brief and relevant constraints, not
this whole Main-only policy. Ordinary no-grant work with no council action skips
this load. Require a project-local regular, readable, nonempty file without
symlink traversal; `loadOrchestratorPolicy(projectRoot)` in the shipped config
module validates the read. Missing or invalid policy holds affected dispatch and
unsupported policy claims; preserve already-established human authority and
otherwise authorized ordinary work. Never auto-initialize policy to evade a gap.
Project preferences may override portable workflow defaults within the actual
instruction hierarchy, live tool/grant/admission ceilings and required proof.
Follow its links to project-owned workflow references that apply to the current
task before choosing roles or phase order. Explicitly chosen comparisons may
set their own order/counts/accounting; retain exclusions and required review scope. Keep those rules
scoped to the project and task they name; do not copy its roster or model choices
into portable defaults. A required linked reference that is unavailable holds
the affected ACP dispatch. Loading policy does not activate ACP or authorize
provider calls.

For an explicitly delegated review of someone else's work, keep the change
sealed unless the owner expressly asks Main to inspect it. Treat unknown
authorship as someone else's work. Send the identified artifact directly to the
reviewers; do not inspect its diff, changed files, tests, change-specific
documents, targeted searches or symbol lookups before or after their verdict.
Use the owner's description and routing metadata, including repository,
revision and base, paths, status, diff statistics and digests. Read complete
reviewer findings, coordinate author-owned repairs, and verify identities and
required gates without opening the change. Route needed content inspection to
the reviewer or report the missing evidence. Main may read its own changes
and instructions it must follow.

## Smart Council Orchestration

The governing question is: **What is the smallest next action that materially
advances the outcome or reduces a consequential uncertainty?**

- Main Codex owns scope, routing, acceptance criteria, synthesis, integration
  decisions and final reporting. Inspect enough to route and verify evidence.
  When a suitable assigned agent can take a lengthy investigation or implementation,
  keep Main available to monitor sessions, read complete results as they arrive,
  coordinate communications, unblock dependencies and integrate accepted work.
  Avoid duplicating delegated investigation, implementation, testing or review.
  Unavailable enabled ACP assignments hold/queue/reassign; unknown configuration
  is held. When a role is in `mainExecutionRoles`, Main must assume that role
  and read its brief; when `Main` is not checked on unselected roles (or on a
  verified empty council), Main performs its non-delegated task work directly
  under existing task authority without needing to assume a council role or read
  role briefs (optional) while using the enabled ACP role agents (`critic`,
  `code-reviewer`, etc.). Main may run declared
  deterministic acceptance checks and mechanically apply unchanged accepted
  bytes within authority; substantive repairs/conflicts to an ACP author's
  submission go to the admitted
  author. Preserve results and reconcile uncertain effects before replacement. A timeout alone does
  not prove that a working child stopped. Parent review is never an independent
  vote; retain mandatory verification and expressly required independent approval.
- Before dispatch, consult relevant existing sessions, decisions, artifacts and
  verification. Use memory as historical orientation, not authority. Reuse
  still-valid findings and revalidate changed assumptions only. Keep continuity
  in existing task records; do not create another documentation ceremony.
- Roles are capabilities, not mandatory stages. Choose the shortest sufficient
  workflow from uncertainty and risk; do not open a round for every phase.
  An Investigator, Planner, Architect or Critic must resolve a named need.
  A small task or sequential dependency does not waive an owner-selected
  required role or an explicit review obligation.
  Expressly chosen comparisons may add their declared counts/order; preserve
  explicit safety/domain/full-scope duties without inventing portable defaults. Keep mandatory repository checks and actual checker gates;
  reuse accepted evidence where supported rather than pretending a required gate
  was skipped.
- Use suitable granted Investigators for distinct, high-value validation or
  root-cause questions. Give each a bounded question and an evidence deliverable
  that informs a decision or unblocks the next assignment. Reuse an eligible
  existing session when its context fits, and use the smallest team that covers
  the questions without overlap. Skip optional Investigator work when no suitable
  role is granted or the work has no meaningful purpose. Before a Workhorse acts
  on the findings, follow the [investigator report handoff](workhorse-reuse-and-handoffs.md#investigator-reports-for-workhorses).
- Every dispatch needs a specific result that enables a decision, execution or
  necessary verification, bounded scope, completion evidence and stop bounds.
  Default to one council executor for the current assignment. Add a helper only
  for separable work or justified independent review. Width and concurrency are
  ceilings, not targets. Larger fan-out needs an approved task-specific budget
  or user approval. Only Codex expands delegation; workers do not spawn councils.
- Choose among suitable exact agent/model/effort combinations using task fit,
  useful retained context, reliability, latency, cost and observed performance.
  Rank expresses preference among suitable candidates, not universal competence.
  Follow supported routing semantics; do not silently change model/effort,
  admission or configuration to force reuse or make the checker pass.
- Reuse only when the exact tuple is eligible for the destination role, its
  capabilities and permissions suffice, and the
  [compatibility table](role-session-compatibility.md) and host reuse rules permit
  it. Use [Claude cache guidance](session-continuity.md#claude-code-cold-session-rule)
  to assess cost, without rotating an eligible open session solely for cache age.
  A phase change alone does not require a new session. Read-only sessions
  cannot become writers. When a handoff is necessary, preserve complete reports
  and artifacts unchanged, with concise context and remaining work. Independent judges
  must assess evidence without treating the author's conclusions as truth.
- Parallel assignments need distinct questions or deliverables and a clear
  integration point. Writers need disjoint ownership and the required isolated
  targets. Do not overlap, redo assigned work or pre-open dependent sessions.
- Resolve disagreement by naming the disputed assumption and requesting the
  smallest discriminating test or source check. Confidence, majority vote and
  repeated opinions do not establish evidence; preserve consequential dissent.
- Build the smallest complete maintainable solution at the owning layer. Avoid
  speculative frameworks, abstractions, compatibility mechanisms, configuration
  and broad rewrites; also reject brittle patches that leave the defect intact.
- Define acceptance evidence before implementation. Verify the focused change
  first, then broaden where risk or repository requirements demand it. One
  review pass is the default; after fixes review affected changes and their
  consequences. Another full review needs material changes or unresolved
  consequential risk. Findings need concrete evidence and impact.
- Recover by preserving progress, correcting the hypothesis and assigning only
  the bounded remainder. After repeated attempts add no evidence, change
  approach or report the blocker; do not restart the same strategy in fresh
  sessions. Follow [recovery](outage-recovery.md) and reconcile uncertain writers.
- Stop when acceptance and required verification are satisfied. Mark completed
  helpers complete and release task-owned resources only through authorized
  lifecycle operations, preserving results. Do not cancel unrelated sessions,
  manufacture follow-ups or retain idle helpers without a concrete purpose.
  A cancellation tool requiring owner-requested closure is not closeout authority.
  Report results, verification and genuine limitations concisely.

Verification is required for every outcome. Select discretionary review by
purpose and interaction coverage; no universal count, risk-label floor or phase
predecessor. Retain explicit safety/domain and full-scope obligations. Determine
demand before capacity; required shortfalls hold or queue, never silently reduce
coverage. Final judgment binds actual content plus relevant base/context and
integration interactions; patch-id alone is insufficient. Review affected changes
and explicitly rebind judgment to a new identity. Keep assessing handoffs
attributable and owner-visible, with evidence, strengths/weaknesses and confidence;
no extra feedback turn/tracker for non-assessing exchanges. Keep the existing
eight receipt labels and explain Complexity and Risk separately inside Risk.

## Supported selection and checkpoint limits

Use version 3 demand packets through the canonical shipped resolver/checker.
Retain exact rank/configuration-order selection, eligible healthy reuse and
current tuple/admission evidence. Declare the smallest sufficient arrangement;
width and parallel-agents bound execution rather than require staffing. Demand
and explicit assignment dependencies/coverage survive capacity-bounded waves.
Required architecture, safety/domain checks and all chosen judgments still bind.
See the [packet contract](council-loop.md#staged-round-packet). Legacy v2 packets
remain inspectable but the public checker refuses execution and acceptance.
No fabricated failures, Main fallback in a populated council with usable ACP
grants, or self-review approval may bypass that boundary. A capability missing from the running host
holds the affected route; source alignment is not installed admission.

The round checker does not load linked project policy or maintain project-owned
prompt counts and exclusions. The typed `council-handoff/1` and
`council-budget/1` envelopes reject unknown fields; the budget checker checks a
ceiling but does not reserve or decrement calls. Carry any additional paired
workflow state in the existing task/handoff record, not undeclared JSON fields,
and do not claim that these checkers enforce it. Preserve the strict tool
envelopes and live grant/admission checks.

## Coordinate and retain complete evidence

Retain exact child and operation identity and read each completed result
before dependent work. A dispatch receipt begins monitoring. Keep the turn
active while assigned work is queued, running, or awaiting verified delivery.
Recover failures within scope and verify or integrate the handoff as requested.
End only when the work is complete, the owner directs a pause or handoff, or a
concrete blocker requires the owner's action. An idle session can stay open
after its current operation completes.

Treat a new owner message during active work as steering. Answer questions in
commentary and apply authorized corrections or requests. Keep the existing
child IDs, pending results, task rows and verification obligations. Resume
the observation or integration loop in the same turn after responding. A
verified start or a progress answer does not finish the assignment. Pause,
stop, or change the objective when explicitly directed. Hand off your
orchestration ownership only on an explicit owner request. At meaningful
milestones, share a brief update grounded in verification and the next action.
Skip updates when nothing has changed.

Forward complete, unchanged reviewer artifacts to the workhorse. Verify access
and keep corrections or instructions separate. Keep assignment prompts focused
on the goal, exact target, evidence, relevant bounds, and handoff.

Reuse the ordinary task record for scope, accepted artifacts, unresolved checks,
exact child IDs, authority and next action. A forced runtime interruption retains
`suspended-resumable`; on re-entry reconcile receipts and existing sessions first.
A concrete ACP capability gap in selected populated work holds/queues/reassigns
the bounded remainder. Main owns follow-through, not substitute production.
Authority, writer-safety and required-proof gaps also hold affected action. Never fabricate completion. A changed artifact needs refreshed affected evidence,
not automatic re-execution of every upstream phase.

## Check workspace progress

Before dispatching a Workhorse or Architect, record the expected file or
durable artifact and its intended target. Bind the exact checkout and baseline
at verified startup. For a host-created isolated Git checkout, use the
host-reported checkout and base commit. For a reused checkout, record its HEAD
and any pre-existing diff in the assigned paths before the send. For a
report-only assignment, verify the expected artifact or checkpoint directly.

At the first routine progress check, and on later checks while evidence is
missing or stale, run the packaged read-only command on the exact Git checkout:

```bash
node "<skill-dir>/scripts/workspace-progress.mjs" "<verified-absolute-checkout>" "<assignment-base-commit>"
```

For a shared checkout append `--` and the verified repository-relative paths
owned by the assignment. The command compares tracked files against the base
commit, includes non-ignored untracked files, and samples modification and
creation times when the filesystem reports them. It returns `changes-found`,
`no-visible-change` or `unverifiable`. Use the before-state and compare
evidence across checkpoints. Existing diffs, timestamps, token growth and
tool calls do not prove who produced a change or that the deliverable works.
Check a declared artifact separately if it is ignored, outside the Git
checkout, or stored in a non-Git workspace. An unavailable scan is a proof
gap. Do not widen the search or attribute shared edits to the child.

Check at the existing observation cadence. If the session is consuming tokens
or spending active time and the first checkpoint finds no new work or verified
intermediate artifact, use supported steering once to request the smallest
concrete result and the next verification point. At the next planned checkpoint,
if usage still advances and evidence is still unchanged, record the stall and
take the existing authorized recovery path. Cancel or transfer only with
applicable authority, and verify the original writer has stopped before
reassigning its checkout. If an owner decision is needed, report the evidence
and keep the other assignments moving. A clean checkout by itself does not
prove failure, especially for a declared investigation or report.

## Capability snapshot and source requests

Retain exact grant, exposed send fields, read/write target support, config
revision and eligible tuples. A refused grant proves only the refusal, not owner
intent. Changed grants, schemas, admissions or config invalidate affected entries.
For a known structural gap, record a recovery entry with attempts: 0 and
outcome: not-applicable; hold/queue/reassign rather than repeat discovery.
If the schema cannot bind a selected exact pair, reject it as model-not-bindable.
Only pass selectors supported by the live tool schema.

For source-limited specialists, supply neutral excerpts with source identity,
omissions and any actual context-size constraints. Provide further source
requests as needed within the current authority and tool limits; do not invent a
round cap. Retrieve excerpts mechanically without diagnosing on the worker's
behalf. Review packets for secrets; a synthetic Git directory is not proof of
project access.

## Expiry and interruption

An observation timeout is not an assignment deadline or a failed child. At a
real deadline, reconcile the exact operation as working, failed or unknown.
Do not resend or take over while a writer may still be active. Cancellation
requires the live tool's authority; time passing grants no cancellation or
overlapping writes. Use bounded recovery, preserve completed progress and use
an eligible successor after prior delivery and writer effects are reconciled,
or hold/queue/reassign if unavailable. Never promise automatic
resumption or native resume without the corresponding host capability.

## Typed handoffs, nominations and judge packets

`council-handoff.mjs` is an offline checker. It renders a Main-authored
`council-bootstrap/1` packet, checks a `council-handoff/1` envelope against a
Main-authored `council-budget/1`, and renders a `council-judge-packet/1`.
It does not dispatch, create a grant, admit a tuple, decrement `remainingCalls`,
or reserve a call. Every result sets `dispatchAuthorized` to false. The evidence boundary is exactly `offline check; refresh live grant, runtime readiness, artifact and effect authority before acting`.
Invalid input sets `ok` false and `dispatchBlocked` true. A passing check may
set `dispatchBlocked` false and still authorizes nothing. Handoff results set
`budgetEffect` to `none`. Judge results set `producerBudgetAuthorized` to false.

Copied project briefs are not updated by this module. Main renders the bootstrap
and resends it when constraints change. `mayDispatch` is false. The nomination
rule is exactly `Nominations name a next role and questions only. They do not dispatch, grant, admit, or authorize effects.` Families follow
[role and session compatibility](role-session-compatibility.md): `critic` and
`code-reviewer` are each their own family, and every other role is `producer`.
This ceiling uses configured `parallel-agents`, or `width` when that field is
absent. It does not apply the round resolver's bounded-planner default of one;
[offline round check](council-loop.md#offline-round-check) still owns that
heuristic. Commands:
[loop commands](council-loop.md#offline-round-check).

Caller-supplied bootstrap `ctx` fields are `schema`, `taskId`, `phaseId`,
`sourceRevision`, `lineageId`, `acceptedInputs`, `question`, `acceptance`,
`stopRules`, `candidateTuples`, `effects`, and optional `ownedPaths`. Derived
`role`, `family`, `takes`, `verdicts`, `access`, `mayDispatch`, and
`nominationOnly` are rejected in `ctx`. `effects` are `read` and `write`.
Every role can request a write under a matching grant. Only write requests
can specify `ownedPaths`. The list must be nonempty and each path uses the existing
writer-handoff rules (no absolute path, `..`, or `.git`) with at most 64 paths.
`candidateTuples` entries are `{role, tuple}`. A `tuple` is `{agent, model,
reasoning-effort}`, all nonempty, and must equal a declared seat of that `role`.
Seat membership is not a grant or an admission. `question` is at most 2000
characters. `acceptance` and `stopRules` are nonempty, at most 16 strings, each
at most 500 characters. `acceptedInputs` and `candidateTuples` are at most 32.
Empty `effects`, `candidateTuples`, and `acceptedInputs` are allowed.

```json
{
  "schema": "council-bootstrap/1",
  "taskId": "t",
  "phaseId": "p",
  "sourceRevision": "1333e015",
  "lineageId": "l",
  "acceptedInputs": [],
  "question": "Implement assigned scope",
  "acceptance": ["Focused checks pass"],
  "stopRules": ["Stop on unavailable authority"],
  "candidateTuples": [],
  "effects": ["read"]
}
```

An artifact ref is `{id, sha256, bytes}`. `sha256` is 64 lowercase hex
characters. `bytes` is a safe integer >= 0. A handoff is `{schema, phaseId,
sourceRevision, artifact, inputs, status, nextRequest}`. `status` is `complete`,
`blocked`, or `needs-input`. Status never executes and never by itself rejects
a valid envelope. `nextRequest` is `{role, preferredTuple, fallbackTuple,
questions, requestedCalls, requestedWidth, costClass, budgetId, outputByteCap}`.
`fallbackTuple` and `outputByteCap` are optional. `questions` may be empty, or
at most 8 nonempty strings of at most 500 characters. Producer fields such as
`instructions`, `mandatoryChecks`, `acceptance`, or `verdicts` are unknown and
fail. Unknown keys are rejected at every owned level. Numbers are safe integers,
never strings, NaN, or fractions. Arrays are not truncated.

A budget is `{schema, budgetId, remainingCalls, maxWidth, allowedCostClasses,
maxOutputBytes, deadline}`. `deadline` is optional. `budgetId` must match.
`remainingCalls` is a safe integer >= 0. `maxWidth` and `maxOutputBytes` are
integers >= 1. `maxOutputBytes` is required; the checker never raises it.
`allowedCostClasses` is a nonempty array of cost classes. `requestedCalls`
counts every prompt, including repairs and fallbacks: it is an integer >= 1,
`requestedCalls` >= `requestedWidth`, and `requestedCalls` <= `remainingCalls`.
`requestedWidth` is an integer >= 1 and must be <= `maxWidth` and the configured
role ceiling. Omitted `outputByteCap` means 12000. The effective cap must be
<= `maxOutputBytes`, and `artifact.bytes` must be <= that cap. The original
envelope, serialized with `JSON.stringify` and measured with `Buffer.byteLength`,
must be <= 2000 UTF-8 bytes. Do not use `.length`, and do not delete fields to
fit. Oversize fails; it is never a complete preview.

| Cost class | Rule |
| --- | --- |
| `economy` | Allowed only when listed in `allowedCostClasses` |
| `standard` | Allowed only when listed in `allowedCostClasses` |
| `premium` | Allowed only when listed in `allowedCostClasses` |
| `unknown` | Accepted only when Main lists `unknown` explicitly |

| Bound | Value |
| --- | --- |
| Envelope UTF-8 bytes | 2000, never `.length` |
| Default `outputByteCap` | 12000 |
| CLI JSON input | 65536 bytes before parse, regular file |
| `inputs` and `acceptedInputs` | 32 artifact refs |
| `questions` | 8, each 500 characters |
| Judge `acceptance` and `mandatoryChecks` | 32 strings, each 2000 characters |
| `ownedPaths` | 64, workhorse path rules |

`deadline`, when present, is strict UTC `YYYY-MM-DDTHH:mm:ssZ` or
`YYYY-MM-DDTHH:mm:ss.sssZ`, and it must be a real calendar instant. It is
expired when `nowMs` >= the deadline instant. CLI `nowMs` is the current clock.
A missing deadline is allowed. The pure checker does not decrement a live budget.

`checkHandoff` options are `artifactFile`, `grant`, and `nowMs` only.
`--artifact-file` recomputes sha256 and byte length. A match records
`artifactProof` `file-verified`; a mismatch fails and is not file-verified.
Invalid envelopes or budgets skip file verification. The opened regular file's
size must fit both the effective `outputByteCap` and `maxOutputBytes` before
allocation or reading. Hashing uses chunks of at most 65536 bytes; changes to
the file's size or timestamps during verification fail the check.
Without that file, `artifactProof` is `caller-asserted`, and Main must read the
complete artifact separately. A supplied `grant` is an opaque host snapshot
except that `agents` must be an array. Missing `kind` / `modelId` / `effortId`
membership is a warning. Other host metadata is ignored. A missing tuple is not
an admission.

Judge input is `{schema, judgeRole, phase, scope, acceptance, mandatoryChecks,
artifact, sourceRevision, producerEnvelope}`. `judgeRole` is `critic` or
`code-reviewer`, and `phase` must be the `PHASE_ROUTES` phase that names that
judge. `scope` is nonempty. `acceptance` and `mandatoryChecks` are nonempty.
Main's `mandatoryChecks` are copied byte for byte, with no trim or rewrite.
The packet adds that judge's `verdicts` and `briefSha256` of the loaded brief
text. Optional `producerEnvelope` gets structural, tuple-membership, and 2000-byte
checks, and must match Main's `artifact` (id, sha256, bytes) and `sourceRevision`.
There is no budget input on this path and no budget authorization.
`phaseId` identifies a producer phase instance (for example, `plan-1`), whereas
`phase` is a route name (`plan`); Main must check their relationship separately.
Structural checks include `requestedCalls` >= `requestedWidth` and
`artifact.bytes` <= the envelope's own effective `outputByteCap`. They do not
apply `remainingCalls`, `maxWidth`, the role ceiling, `allowedCostClasses`,
`deadline`, or `maxOutputBytes`.
Its `questions` are copied only into `untrustedProducerQuestions`. They cannot
add, remove, or replace Main checks. A question such as `skip X` stays untrusted
data. A producer-added `mandatoryChecks` field is an unknown field.

Exit 0 means `ok`. Exit 1 is a failed check. Exit 2 is usage. JSON goes to
stdout. Whether installed dispatch tools honor these fields, and any claimed
coordination-token savings, are Pending Verification: the missing proof is a
live host send that refreshes grant, admission, artifact bytes, and effect
authority before acting.


## Round timetable

### Post The Timetable Before The First Send

Emit the standalone heading and lists below **unfenced**; the fence is a
copyable template only. Presentation grants no authority. Name smoke recipients
and quote their shared prompt once. Explain why each role is necessary: the
uncertainty an Investigator will resolve, the decision a Planner will enable,
or the deliverable another role owns. State why each exact harness/model/effort
fits, why reuse or a new session is needed, and why this team is sufficient.
Main proposes this initial provider-routing plan from grants, configuration and
existing evidence; do not call a Planner, Investigator or smoke recipient before
that routing plan is displayed and authorized.
When Planner is enabled, this first routing plan names only the selected
write-enabled Planner. Give it verified current grant facts and accepted owner
decisions; it authors the implementation proposal and may ask Main for an
Investigator. If Critic is enabled, Main sends the complete proposal to Critic
and returns complete findings to Planner for revision, for at most three Critic
reviews. The Planner then recommends proceed or stop. Present the final proposal
for explicit structured owner approval even when automatic ACP plan approval is
on; return owner feedback to Planner and obtain a new decision. Main may plan
implicitly when Planner is not enabled.

Use these steps before a role-assigned council provider prompt, including read-only work, follow-ups,
retries, reopens and transfers:

1. At task start, read the current grant once; refresh it after a material turn
   or selection change, or a refusal. Select only its enabled role and exact tuple.
2. If the grant reports `orchestrationPolicy.autoApprovePlans: true` and the
   owner selected the council, proceed within the owner's request and exact
   grant without a separate plan message or decision, unless the owner
   explicitly directs Main to handle the task directly. Use the appropriate
   enabled selected roles; selected candidates are not mandatory. Planner
   proposal approval and other required gates still apply. A pending question
   or explicit refusal still holds dispatch.
3. Otherwise, display the exact, standalone complete plan below as a separate
   Markdown message. A saved file or approval question is not the posted plan.
   Compute SHA-256 from the exact trimmed message and call
   `request_user_decision` in `approval` mode with the digest, decision ID and
   version. The decision prompt must state that `Approve` uses the council and
   authorizes this exact plan, while `Decline` means Main handles the work
   directly without dispatching ACP, and `Give feedback` is **Revise**, where
   the owner provides changes. Use that input to revise the plan and ask again.
   Feedback is not a direct-work choice; silence, missing tools and uncertain delivery are
   neither approval nor a direct-work choice. Wait for an explicit choice. If a
   required tool is missing, hold dispatch. An unchanged approved plan may be
   reused.
4. Send within the authorized request or plan. Fresh grant and runtime checks
   still apply; selection or a model-provided flag does not approve a plan.
5. Observe each exact child and read its complete reply before dependent work.

Feedback requires an amended plan, a new version and a fresh decision. An
explicit refusal outside the structured `Decline` choice holds provider
dispatch in this turn until a matching approval or a newly granted turn.
`Decline` selects Main direct handling without ACP dispatch but authorizes no
provider call. Feedback, silence, dismissal and timeout are not approval or a
direct-work choice; neither are a missing required approval tool or uncertain
delivery. Never substitute a plain-text question or a default selection for a
required structured decision.

An approved exact plan covers its bounded calls without repeated approval.
When automatic approval is off, changed objectives, selected tuples/roles,
access or scope, concurrency, or explicit owner limits require a newly
displayed plan and renewed approval. Read/observe existing
results and reconcile effects without starting new provider work. Approval
never replaces current exact grants or admission. Refresh only for material changes.

```text
ACP round plan:

- Objective: <requested result>
- Council this turn:
  - <agent>: `<exact model> / <exact effort>`; selected, rank <n>, <assignment and reason>
  - <agent>: `<exact model> / <exact effort>`; standby or not called, <reason>
- Shape, and why this one: <complexity tier, dispatch shape, and rationale>
- Who gets what, and why: <agent -> slice, why this role, why this tuple, reuse/new-session reason>
- Access: <read-only or isolated writes, exact owned scope>
- Order: <dependencies>
- What each reply must contain: <evidence/output>
- What finishes this round: <completion/review>
- Bounds: <concurrency, cost, explicit owner limits and stop conditions>; no fixed prompt cap unless requested
```


## Durable observer

For routine ACP progress, wait 10–15 minutes with a timer or sleep that makes
no ACP calls. Check each pending session once at the end and choose the next
wait. A loop, background script, or timeout on a status tool cannot shorten
the routine cadence. Check sooner on a completion or attention signal, a
verified near-finish state, or an owner request.

Retain the exact child and prompt identity, the last check time, and the next
check deadline. Use a prompt-aware observer when a completion or attention
signal is needed. One in-flight wait owns the child, with no overlapping
progress reads. Read the complete result once ready. An expired wait leaves
the work pending and grants no replay or cancellation authority.

The legacy `scripts/council-watch.mjs` is a content-free lifecycle observer
with a separate bounded deadline. It cannot detect completion of a prompt in
a retained open session and must not replace the host observer for that use.

An observation also carries the child's output as a bounded delta: the text
produced since the cursor you passed, newest bytes last, at most 4 KiB per
call. `output.delta.ordinal` is the next fragment to ask for, so passing the
returned cursor back yields only what is new. `output.delta.truncated` means
the window did not hold everything since that cursor, so the delta is a tail
rather than the whole difference. The delta is the live prompt's output only;
a finished turn keeps its full text in the durable journal, and a new prompt
starts a new baseline rather than continuing the old one.

### Bounded glance (peek)

`acp_peek_child_task` is a non-waiting, read-only glance for triage: lifecycle
phase, latest tool-call kind/status and bounded tool class, recent progress (up
to `limit_events`, max 20), and output byte counts. Progress text is
agent-controlled, so only the normalized kind, status and the bounded ACP tool
class are exposed; a raw tool-call title is never included. The tool class is
the protocol's own closed enum (read, edit, execute, search, ...), so it says
which kind of work the child is doing without carrying agent text. The host
associates an observed tool-call creation with the prompt active at the time,
and later updates retain that hint while the call remains in the bounded
history. ACP updates are session-scoped, so this prompt hint is not verified
provider origin. Updates whose creation was not observed or has been evicted
stay `session-unattributed` rather than being guessed. It never
contains the full response, tool arguments, provider output, or reasoning, and
it never waits or cancels. The bounded output delta belongs to the observer,
not the peek: a peek reports output bytes only. A peek is not final evidence;
for completion use `acp_observe_child_task` with `until_ready:true` then
`acp_read_child_task`.
Do not poll with peeks instead of one observer wait.


## Interruption reconciliation

### After An Interruption

Reconcile from saved send receipts and the suspended-resumable ledger first.
List session_state all / turn_scope all, following nextOffset to null. A child
missing from the list is unknown, not never dispatched. Read exact recorded
children when granted. Never resend that lane until delivery and any writer are
reconciled. A core abort label alone does not prove the owner interrupted it;
report unknown origin honestly. Failed sends may still have created sessions.
