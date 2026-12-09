# Council Loop

Use this reference after the parent skill resolves an owner-requested ACP
task or scoped workflow in Codex Desktop under the
[orchestrator contract](orchestrator-contract.md), and reads its current-turn
grant. ACP is optional; setup/configuration alone never forces routing. Codex CLI
and ordinary non-council work retain their own workflows. After selection, loss
of tools, grants or runtime readiness never relabels the task ordinary or empty.
For initial setup, start with [project setup](council-setup.md).
A configuration, saved round, or test
fixture grants no provider, write, Git, or remote authority.

## Declaration And Briefs

The project owns these source-controlled files:

```text
.codex-council/
  config.jsonc
  orchestrator.md  Main-only project policy; not an ACP seat
  investigator.md
  planner.md
  critic.md
  architect.md
  workhorse.md
  code-reviewer.md
  local.jsonc       optional; gitignored
```

Main reads the actual project `orchestrator.md` under the
[policy-loading contract](orchestrator-contract.md#project-main-policy). It is
separate from the six peer instruction files. Older six-brief
declarations still validate; missing Main policy is advisory for `--check` but
holds affected council dispatch until its loading requirement is satisfied.

The base is `{ "version": 2, "roles": { ... } }` with all six roles. Each
role has an ordered `seats` array, integer `quorum >= 0`, and integer
`width >= 1`, with quorum no greater than width. Each seat requires
`agent`, `model`, and `reasoning-effort`, with optional `rank`; an empty effort string is allowed.
It is not a synonym for a host effort ID such as `none`: copy the exact
selected effort identifier, including `none` when advertised.
An unknown agent kind is invalid. There is no per-seat `optional`, no access
setting, or configurable fallback authority.

**Quorum** is the minimum eligible selected seat count for an active role; it
never excuses missing dispatched results or dissent. **Width** caps eligible
candidates. **parallel-agents** caps simultaneous selection, from 1 through width.
Set all three in `config/role-policy.jsonc`. An Architect quorum of zero disables
its seat while the design decision can still be required.

The resolver sorts rank ascending, ties by seat order, unranked last. It takes
up to width candidates and selects up to parallel-agents. Fresh project policy
sets that maximum to 2 for Critic and 4 for the other roles. Follow the
[selection and checkpoint limits](orchestrator-contract.md#supported-selection-and-checkpoint-limits):
assess suitability and continuity, respect ceilings and actual selection, and
report mismatches instead of changing configuration or silently skipping results.

The ACP Agents Control Panel can supply `councilWorkflow.turnPreferences` for
this exact turn. Honor those bounded parallel counts rather than asking the owner
to type them. Zero requests no agents in a role; required gates stay held.
Each project-role checkbox controls that same zero/nonzero count. Pass the
current grant's enabled/off/blocked roles, eligible exact choices and parallel
limits in an **Available roles this turn** section of the Planner assignment.
Plan with that team; never dispatch an unchecked role or waive a required gate.
Quorum, width, membership, runtime availability and write permissions remain unchanged;
lower nonzero concurrency uses waves. No checkbox launches a provider or edits
project ranks. Stale project settings
must be reloaded, not silently applied to a new configuration.
The optional `newPlanningTask` preference requires three or more eligible
selected exact Planner choices and Planner parallelism above two. Main compares
the request with owned Planner history, prefers a fresh ACP Planner session for
genuinely new work, and passes that classification and relevant prior artifacts
in the assignment. Follow-ups retain useful continuity; the hint never creates
native tasks, forces duplicate planning or grants provider/session access.
Unavailable enabled ACP assignments hold/queue/reassign; unknown config
is held. When a role is explicitly in `mainExecutionRoles`, Main must assume
that role and mandatorily read its brief; when `Main` is not checked on
unselected roles (or for a valid effective zero-seat declaration across all
roles), Main performs its non-delegated task work directly without needing to
assume a council role or read role briefs (optional) while using the enabled ACP
role agents (`critic`, `code-reviewer`, etc.), never stopping to claim Main has
no assigned role.

The optional overlay also has version two and role blocks. Each role it names
replaces that entire base block; seats are never appended or merged. An empty
seat array intentionally removes that role's choices. Validate the base and
overlay before selecting seats, including roles the current loop will skip.
A required design decision with a disabled/unavailable Architect holds/queues/
reassigns; the obligation cannot disappear or be supplied by Main in populated work. Configuration comments may describe older
resolver defaults. The governing orchestration contract takes precedence when
those comments conflict; no comment widens authority, posture or live eligibility.

The runtime's role packet protocol uses these inputs and verdicts. They are not
required frontmatter in the owner's editable project role files:

| File / `role` | `takes` | `verdicts` |
| --- | --- | --- |
| `investigator` | `[task]` | `[]` |
| `planner` | `[task, investigation]` | `[]` |
| `critic` | `[investigation, plan, architecture]` | `[accept, revise, reject]` |
| `architect` | `[plan]` | `[]` |
| `workhorse` | `[slice]` | `[]` |
| `code-reviewer` | `[diff, branch, commit]` | `[approve, changes-requested, blocking]` |

The reviewer binds branch and commit inputs to exact comparisons and captured
contents; a branch name alone is not a stable approval target. No provider or
Git effect is authorized by this input contract.

For example, an owner may write `critic.md` as:

```markdown
---
role: critic
takes: [investigation, plan, architecture]
verdicts: [accept, revise, reject]
---
Review the supplied artifact and identify its strongest unsupported assumption.
```

The owner may edit each role file freely. Never read packaged role templates or
compare project files with them. Codex reads the project configuration; seats receive their project
instructions and bounded task packet. Initialize defaults with the scripts in
the installed skill as shown in the [setup guide](council-setup.md); no source
checkout is required.

The old `.codex-council.jsonc` is rejected, including when a new directory is
also present. Migrate explicitly: its architect seat becomes both planner
and architect, its other three roles carry over, and each role uses quorum
one and width one. Add an unselected investigator and all six briefs. Review the resulting declaration and remove the old file
before validation. Initialization is a local file operation, not a grant. Existing version 1
directories require [explicit migration](council-setup.md#version-1-migration).

## Offline Round Check

From any directory, inspect a planned round without making a provider call:

```bash
council_skill_dir=/opt/rosterloom/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration
council_node=/opt/rosterloom/resources/cua_node/bin/node
"$council_node" "$council_skill_dir/scripts/council-round.mjs" --check /path/to/project /path/to/round.json
```

The config checker and default briefs ship alongside the script. If the app is
installed at a different prefix, use the skill directory in that installation.

Offline handoff checks use the same boundary and do not dispatch:
`"$council_node" "$council_skill_dir/scripts/council-handoff.mjs" --check-handoff /path/to/project /path/to/envelope.json /path/to/budget.json`.
`--bootstrap` and
`--judge-packet` share it; see [typed handoffs](orchestrator-contract.md#typed-handoffs-nominations-and-judge-packets).

## Staged Round Packet

Execution packets use `version: 3`; configuration stays version 2 with owner
ranks unchanged. State strategy/outcome, separate complexity and risk with their
reasons, architecture necessity, required role demand, mandatory safety/domain
checks, and explicit assignments. Each assignment has one id/role, purpose,
relative scope, acceptance, dependencies and review target ids. Reviewers are
selected by purpose, never by availability alone. A required architecture needs
an Architect assignment. Dependent work waits; overlapping writers are sequenced
unless explicitly isolated comparison alternatives (`comparison: true`).

Width limits the configured roster; parallel-agents is the usual scheduling
preference. An explicit owner request for concurrent independent sessions takes
precedence when the host permits it. Required demand never shrinks to capacity:
three judges at capacity two remain three in two waves. An unavailable enabled
ACP role holds; invalid/unknown is not empty. When a role is in
`mainExecutionRoles`, Main must assume that role and read its brief; when `Main`
is not checked on unselected roles (or on a validated declaration with zero
seats in every role), Main performs its non-delegated task work directly within
current human authority without needing to assume a council role or read role
briefs (optional) while using `enabledRoles` (`critic`, `code-reviewer`, etc.).
An empty grant alone does not make a populated declaration empty.

Role eligibility follows the host for ACP role assignments. A role is planned
only when the host-captured `grant.councilWorkflow.turnPreferences.parallelAgents`
gives it a positive safe-integer count. A zero, negative, non-integer or missing
entry — or a packet with no captured map — holds that role rather than falling
back to `width` or `parallel-agents`; an explicit zero demand remains a no-op,
and a validated empty declaration stays Main-only. Refresh the actual host grant
instead of reconstructing this map.

Illustrative shape only; use the actual host grant and project scope:

```json
{
  "version": 3,
  "threadId": "actual-task-id",
  "turnId": "actual-turn-id",
  "grant": {
    "threadId": "actual-task-id",
    "turnId": "actual-turn-id",
    "agents": []
  },
  "outcome": "investigate",
  "complexity": "low",
  "complexityReason": "one bounded uncertainty",
  "risk": "low",
  "riskReason": "read-only source inspection",
  "rationale": "one investigator can establish the failure boundary",
  "architectureRequired": false,
  "demand": {
    "investigator": 1
  },
  "verification": {
    "present": true
  },
  "requiredChecks": [
    "source evidence readback"
  ],
  "assignments": [
    {
      "id": "diagnose",
      "role": "investigator",
      "purpose": "identify the failure boundary",
      "scope": [
        "src"
      ],
      "acceptance": "evidence supports a bounded next action",
      "dependsOn": [],
      "reviews": []
    }
  ]
}
```

Before execution, `nextActions` lists only assignments whose dependencies are
complete; it is not permission to dispatch. Refresh exact live grants, targets,
catalog/runtime revisions, origin and ownership at every send. Planning never
makes a provider call. `--require-ready` refuses a mere plan.

Completion keeps the exact `grant` and `results`, one per assignment. Each result
names `id`, selected `seat`, `childId`, `lineageId`, `promptMessageId`, `complete`,
and `artifact: {sha256, bytes, baseRevision, sourceRevision, contextDigest, complete}`.
`inputs` maps every dependency id to JSON.stringify of its ordered artifact
identity `[sha256, bytes, baseRevision, sourceRevision, contextDigest]`.
When Main produced the item without an assigned council role, list it in
`externalTargets` as `{id, producerChildId: "parent:codex", producerLineageId,
artifact}`. A judge lists that id in both `dependsOn` and `reviews`, and binds
the same identity in `inputs`. The target is already available for scheduling;
it does not assign Main a role. Verification also binds its id to that identity.
Every judge needs an explicit target, including a round with only judges.
Judges additionally give `verdict` (Critics: `accept`, `revise`, `reject`; Code Reviewers:
`approve`, `changes-requested`, `blocking`),
`coverage` and `limits`, bind every reviewed dependency's final identity and
remain independent of its producer lineage. All chosen judgments must approve.
`verification` contains passing `{command, evidence, passed: true}` records,
including every `requiredChecks` entry, and `targets` binding every produced
assignment id to the same ordered artifact identity; `effectsReconciled: true` records the
completed effect-ownership gate. These supplied records are evidence for offline
checking, never capabilities or substitutes for actual execution/readback.

A read-only native grant cannot authorize ACP writes. A writer requires the
owner-selected writable target and a runtime that supports that access mode.
The completion packet carries the current `completion.grant` binding.

Version 2 packets are historical inspection only. The public checker/CLI refuses
their execution and acceptance, including old parent/self-review fallbacks. The
explicit `inspectLegacyRound` helper preserves old evidence interpretation for
tests and diagnostics; its output cannot unlock execution. The remaining legacy
sections below document those historical fields, not the version 3 execution path.

## Outage Recovery And Local Continuation

Use [task-first recovery](outage-recovery.md) for exact legacy `seatFailures`,
`recovery` and `selfReview` fields. Availability diagnosis is Main coordination,
not substantive execution or another permission question. Preserve healthy work,
completed evidence and uncertainty. Never replace/overlap an unreconciled writer.
An unavailable enabled ACP assignment holds/queues/reassigns; unknown config is
held. When a role is in `mainExecutionRoles`, Main must assume that role and
read its brief; when `Main` is not checked on unselected roles (or on a valid
effective zero-seat declaration), Main performs its non-delegated task work
directly without needing a council role persona or brief (optional) while using
enabled ACP roles.

The historical inspection helper distinguishes `localWorkComplete`,
`independentReviewComplete`, `self-reviewed-only`, `requiresIndependentReview`
and `readyToClose`. These describe supplied legacy snapshots, not proof or
permission to take over a populated lane. Required independent approval remains
held. Unsupported approved routes stay held pending executable alignment. Retain
successful artifacts/failure provenance and refresh invalidated grant/identity
bindings. Documentation review is not executable or installed adoption.

## Partial Completion And Dependencies

`completion` is optional while planning a dispatch. Once present it retains
`grant` exactly bound to the current task/turn, tuple, target and runtime/catalog
revisions. Include only actual completed artifacts in `investigation`, `plan`,
`architecture` or `slices`; never placeholders for future results. Omit unused
phases. Diagnosis/planning outcomes must omit `completion.slices` entirely.

Every phase result has `artifact` and, after judgment, `judgements`:

| Evidence | Contract |
| --- | --- |
| `artifact` | `{id, inputs, producers: [{childId, seat, complete: true}]}` |
| Single producer | `{id, inputs, producerChildId, producerSeat}` remains accepted; it asserts complete readback, not a receipt |
| `id` | Exact immutable revision or content digest; retain real content separately and verify the binding |
| `inputs` | Ordered exact accepted upstream artifact IDs; investigation has `[]`, plan consumes investigation if required, architecture consumes plan, slice consumes latest plan/design plus its declared dependency slices |
| `judgements` | `[{childId, artifactId, seat, verdict, complete: true, reason}]`; all selected judges must finish |
| Investigation fields | `summary` of evidence and `readyForPlanning` boolean; an accepted inconclusive report can close diagnosis but cannot unlock planning |
| Slice result | `{id, artifact, judgements, worktree}`; `id` matches the assigned slice |
| `worktree` | For every writer, including an excepted parent: absolute canonical `path`, `branch`, `baseCommit`, current `headCommit`, `changedFiles`, `complete: true`; artifact base/head must match. ACP writers additionally require `isolatedClone: true` and non-overlapping clone roots |
| `effects` | Optional array; each requires effect, target, authorized true, owner authority, exact task/turn and ordered `artifactIds` matching every reviewed slice |

Seat shapes remain `{agent, model, "reasoning-effort"}`. For an authorized parent
producer, use `parent:codex` and omit producerSeat. All selected producers must
finish. Legacy completion packets without continuity history require distinct
children per phase/slice and judgment. Supported continuity may reuse compatible
producer sessions and same-role judges with exact host dispatch/source provenance;
producer and judge lineages remain separate. A phase change alone does not
require a new session. A changed artifact needs renewed affected judgment and
invalidates dependent input IDs, not every valid upstream result.

Read back artifact identity and completeness without replacing specialist
technical judgment. The checker compares supplied identities; it does not
hash files, prove that commands ran or establish truth from invented IDs.

The batch-specific behavior in this section describes historical version 2
inspection only. Active version 3 work uses a rolling queue and waits for
dependencies or required review gates, not unrelated batch peers.

The checker returns `nextAction` for the next producer or judge, `prepare-slices`
after accepted planning when needed, or `resolve` for revision/blockers.
Supplying dependent evidence before the preceding gate passes is an error.
Independent slices may execute and receive review concurrently within each
batch. Every batch must finish its required reviews before the next batch. Batches bound concurrent
execution. Partial results from independent slices in the same batch are valid;
results from later batches before prerequisite review are rejected. `nextActions`
lists the current batch actions; `nextAction` is its first action for compatibility. A slice action also names its `sliceId`. To dispatch a revision, retain the
old report/verdict privately, remove superseded completion and all dependent
evidence from the active packet, then recheck the fresh producer action.
Missing future evidence is valid progress, never ready-to-close proof. A
rejected/inconclusive gate holds dependents. Every selected verdict counts;
quorum never hides dissent. Effects cannot pass until all implementation gates
pass. Allowed effect names are commit, merge, push, pull-request and ci-monitor;
the checker performs none of them.

Stricter owner review requirements are additional gates. A configured quorum of
one cannot satisfy an owner requirement for two independent reviewers who each
cover the whole submission and approve the same final bytes. Keep fixes with the
producer and rebind both verdicts after changes; the checker alone does not prove
that stronger requirement.

### Required Checkpoints

For every council round, before the first send run `--check` with the
actual current grant and the current outcome. Inspect the JSON result: `ok` must
be true and `closeBlocked` false, and `dispatchBlocked` false. An unavailable role
uses bounded recovery then holds/queues/reassigns in populated work before
dependent action; a diagnosis does not require a code-reviewer. Do not construct future write grants
or synthetic readiness to make a production packet pass. A planned result
cannot include verdicts for work that has not happened.

Rerun this preflight when the plan, roster, grant, target, or runtime/catalog
revision materially changes. Before each dependent dispatch, rerun against partial completion, require
`dispatchBlocked: false`, and require `nextAction` to name the intended role
and artifact. Independently read the exact producer/judge results; never
invent future completion evidence merely to call the whole-round checker.

For every tier, before close or a separately authorized integration effect,
refresh the grant, read back the actual completed artifacts and judgements,
then run:

```bash
"$council_node" "$council_skill_dir/scripts/council-round.mjs" --check /path/to/project \
  /path/to/round.json --require-ready
```

Require exit
zero, `ok: true`, and `readyToClose: true`. This flag fails when completion is
missing, even if ordinary `--check` accepts the plan. Missing helpers, invalid
packets, and failed gates block the checkpoint. Retain the private packet and
result as phase exit evidence; do not commit grant snapshots. A changed diff,
revision, conflict resolution, or runtime change invalidates the relevant evidence
and requires refreshed checks and judge results before another integration.

An offline `readyToClose` result is not proof of installed behavior or real
artifact truth. The check is mandatory in the workflow, but no host tool is intercepted by
this script. Supplied snapshots can be false, so a successful check does not
replace independent readback or runtime guards. Missing independent judgment remains `Pending Verification`. Recorded
Main Codex self-review in verified-empty work is never independent approval or
an effect explicitly requiring it. Outside active ACP rounds, use ordinary checks;
do not manufacture packets or grants merely to route non-ACP work.

## Select The Round

Resolve seats against the live grant's selected agent, model, effort and target.
A seat absent from the grant or a runtime that is not ready is unavailable.
For writes, require an explicitly selected writable target and a route that
supports it. Do not silently switch a seat or upgrade read-only access.

Refresh runtime readiness, catalog and the grant when they change. Credential
renewal does not itself select a target or grant access. If a required role is
unavailable, queue, reassign within the selected council or report the gap.

A read-only session can review project files only if the selected project is
actually available to it. Verify the task-bound source mount or provide a
curated source packet before claiming a repository review.

Resolve role choices using rank, exact eligibility, width and parallel-agents as
specified above. Before dispatch, publish the chosen seats and their ranks,
standby seats, rejected seats with reasons, and effective parallel count. A
round plan can group these as nested agent bullets under `Council this turn`,
with exact model/effort code spans and one disposition/reason per seat, as shown
in the parent skill. Top-level agent and standby rows are also valid authored
content. Optional card rendering preserves these rows and grants no authority. A
bounded planner defaults to one only when parallel-agents is omitted; explicit
parallelism takes precedence. Never lower quorum to fit available capacity.


This table describes current role capabilities. If the owner requires Planner
and Architect document authors to also be admitted Workhorses, apply the
[document authoring gate](authority-and-targets.md#document-authorship-and-resource-handoffs).
An unsupported role/target combination stays unavailable; the read-only entries
below do not grant document writes or waive the owner's prerequisite.

| Role | Current capability posture | Unavailable required work in a populated council |
| --- | --- | --- |
| `investigator` | Bounded diagnosis | Hold/queue/reassign |
| `planner` | Work selection/sequencing when needed | Hold/queue/reassign |
| `critic` | Independent judgment of consequential assumptions | Hold/queue/reassign required coverage |
| `architect` | Named structural decision | Hold/queue/reassign; never waive design |
| `workhorse` | Admitted isolated construction | Reconcile writers, then hold/queue/reassign |
| `code-reviewer` | Independent judgment of actual change/context | Hold/queue/reassign required coverage |

Role briefs never widen access. Current role schema lists Investigator/Planner/
Architect as read-only; document authors need an actual admitted authoring route.
Quorum-zero Architect disables its configured seat, not a required design. Other
active legacy checker roles still require eligibility. Do not invent votes,
prerequisite artifacts or permissions to represent a desired proportional route.
The unchanged resolver can select to caps; a smaller justified assignment it
cannot express is held pending executable followup, not staffed to fill capacity.

Before the first send, post the parent skill's round plan. Put complexity and
its rationale on the existing “shape, and why this one” line:

| Tier | Required phases and gates | Rationale |
| --- | --- | --- |
| trivial | Verification and only justified/required review; hold unsupported checker routes | Existing evidence makes separate planning unnecessary |
| bounded | Only needed capabilities, retaining actual checker gates | Which uncertainty or result each assignment resolves |
| council-worthy | Justified separable work or independent review, within budget | Which consequential uncertainty the additional perspective resolves |

Use one packet across supported phases; do not start a round for each phase.
List selected and standby seats with concise reasons. If packet staging requires
a needless phase, report the mismatch rather than inventing its artifact. Give independent
planners identical neutral packets without peer drafts or scores. Name the
artifact each judge will see and the result barrier before it can start.
Account for same-agent/model judging as weaker independence in that plan.

## Project-Owned Paired Workflows

Follow relevant project/task policy links before selection. Only an expressly
selected comparison activates its producer/judge counts, sequence, baselines,
lead or prompt accounting. A role invocation does not imply a paired workflow.
Explicit safety/domain and whole-target review duties stay binding. Discretionary
reviews state purpose, relevant interactions and coverage without a universal
floor. Determine needed demand before real capacity; shortfalls hold/queue/
reassign, never silently shrink or use Main to supply required independence.
Do not copy a project's roster, task history or standing effect authority into
portable defaults. A smaller configured quorum cannot waive an explicit duty.

Carry task-declared accepted-send budgets and exclusions in the existing record,
with exact task/phase/seat/round, tuple, harness/role scope, evidence and owner
requalification. Counts survive artifact/session changes; no refunds through new
labels. Reconcile ambiguous delivery before retries. This creates no automatic
runtime exclusion or budget service.

For every expressly required full-scope review, freeze the same final content
plus relevant base/context and integration scope. Each required reviewer covers
the whole target; never split files or label purpose-scoped work full-scope.
Retain complete verdicts and dissent. The original responsible author repairs;
after changes, assess affected consequences and explicitly rebind final judgment.
Patch-id alone never transfers approval. Preserve material dissent and original
winner/transfer/recovery controls. No extra tracker or reporting turn.

## Phase Classification Receipts

Before the first meaningful action of every phase, the parent publishes this
receipt visibly in commentary with concrete values for the current phase:

```text
Classification receipt:
- Phase: <current phase and revision/iteration when applicable>
- Work type/outcome: <work type, exact target/revision, requested result>
- Owner: <one owning lane or actor; parent/delegated and sequential/parallel mode>
- Allowed effects: <specific effects authorized for this phase>
- Excluded: <effects outside this phase's authority>
- Risk: <separately explained Complexity and Risk, failure/impact and unknowns>
- Exit proof: <observable evidence required to complete this phase>
- Next owner: <next actor or lane; unresolved acceptance remains Pending Verification>
```

Keep all fields in the round manifest, including for a trivial round. A phase
receipt shown to the owner must use a standalone `Classification receipt:`
Markdown paragraph followed immediately by a Markdown field list with the
exact labels above; do not fence it or compress it into one sentence. This
shape stays readable as plain text and permits optional Desktop coloring. A phase
receipt may be a concise delta identifying its manifest and changed fields;
unchanged fields are explicitly inherited, never silently dropped. Reissue the
full receipt when authority, effects or target changes. A task-start receipt does not cover
later phases. Publish a new receipt for Investigation, Plan, active Architecture, Implement,
Review, and Close as each is entered. Setup, validation, integration, Git,
build, installation, or cleanup phases use the same contract when present.
An embedded critic gate also needs a fresh receipt when its owner, effects,
or exit proof changes. State a skipped phase and its reason explicitly;
do not pretend that it executed.

Every revision re-entry requires a fresh receipt before returning to the
producer or reviewer. Refresh before actions when the target/revision, owner,
mode, effects, risks, exit proof, or next owner materially changes. Parallel
phases each name their owner and scope. Routine calls within an unchanged
phase do not need repeated receipts.

The receipt describes current authority; it cannot grant permission, count as
exit proof, or import allowances from a copied example or another session.
The parent retains phase ownership and keeps each delegated phase visible.
Combine the receipt with the existing timetable/progress update; it must retain every receipt field directly or by explicit manifest inheritance,
and the timetable's required detail. Do not publish separate duplicate tables
for timetable, rank selection and phase ownership. The
rows still carry each ACP exchange. The offline checker does not prove that
these visible receipts were emitted; that requires live transcript evidence.

## Artifacts And Gates

Give each produced artifact a stable identity and exact revision or digest.
Retain producing child IDs, agent/model/effort, source/base revision, output,
and its acceptance criteria. A judge must use a distinct child session from
all producers of that artifact. A different model is preferred; a different
session is mandatory. Codex-produced artifacts require independent review for
independent approval. Unavailable populated-council review follows the
[outage policy](outage-recovery.md#verification-stays-honest); effects explicitly
requiring independent approval remain held. Never ask a judge for a vote without an artifact.

A gate result identifies the artifact and exact revision, the judging child,
agent/model/effort, verdict, findings, and missing evidence. Read the complete
reply from that exact child before evaluating it. Truncated, empty,
misattributed, contaminated, or stale results do not satisfy the gate. Every
selected judge must complete; meeting quorum with some replies does not
dispose of a missing or dissenting judge. A file
change, revised plan, rebased branch, or new diff invalidates its old verdicts.
Retain every dissent rather than reducing replies to a count of approvals.

The checker exposes the active producer phases from `PHASE_ROUTES`: Investigation,
Plan, Architecture, Implement. Critic and code-reviewer gates belong to those
artifacts; these are legacy checker stages, not universal policy predecessors.
A route they cannot express remains held without a fake artifact or bypass. See
[role routing](role-routing.md) for ownership and synchronous sequencing.

1. Investigation produces evidence and readiness; critic judges the report.
2. Planning consumes accepted evidence and produces slices/acceptance; critic
   judges the plan. Diagnosis-only outcomes stop before this phase.
3. Architecture resolves required design questions; critic judges the design.
4. Implementation consumes accepted plan/design and produces a diff and checks.
5. Review judges that exact diff; findings return to its workhorse.
6. Close checks every required gate, target identity and effect authority.

`accept` passes a critic gate. `revise` returns to its producer; `reject`
requires owner resolution. `approve` passes a slice gate. `changes-requested`
requires a revision and fresh review; the parent cannot override it with its
own rationale. `blocking` requires an owner decision. Missing required judges
hold/queue/reassign under the [outage policy](outage-recovery.md);
expressly independent-approval effects retain that requirement. One review pass is the default;
after fixes reassess affected changes and consequences. Another full review needs
material changes or unresolved consequential risk. Changed upstream artifacts
invalidate affected dependent evidence only; preserve unaffected accepted work.

## Workhorse Access And Partitioning

A workhorse needs current owner-granted write access, a supported selected
target and the applicable host-enforced boundary. Verify that the parent can
inspect and integrate its result. If the chosen route is unavailable, report
that and queue or reassign within the selected council; a plan or offline
checker does not grant access.

When a writable route is available, partition accepted work into slices with explicit
non-overlapping file ownership and one writer each. Use a separate host-owned
isolated clone per child, with its own Git store; a linked Git worktree shares
refs and objects and is not ACP isolation. Record dependencies and hold a
slice behind its prerequisites. Directory ownership overlaps its descendants;
renames own both paths. Shared files require sequencing or a single owner.
Keep simultaneous selected slices within workhorse width, and stop if a child
changes an unowned path. Do not integrate that expansion without resolving
ownership and fresh review.

The host permits **bounded independent fan-out** within one turn.
Read every completed result before dependent work. Never open
all six roles preemptively; only open the seats the active phase needs.
Recheck capability at each exchange, and settle an old writer before retrying
or assigning its slice elsewhere.

## Readback And Parent-Owned Integration

A worker need not commit before review: base and HEAD may be equal while the
artifact ID binds the working diff. For each finished slice retain child ID, isolated-clone identity, branch,
base commit, result HEAD, changed paths, exact diff identity, validation results,
and terminal writer state. Independently read this evidence with the parent's
authorized tools; a child saying it committed or passed tests is not readback.
Confirm the source checkout did not change and the diff stays within the
slice's ownership. Missing readback, unresolved cancellation, or a changing
HEAD blocks integration and review claims.

Give the independent reviewer that exact committed or uncommitted diff and its acceptance
criteria. After all slice gates pass, Codex checks the integration target's
current base and routes cross-slice technical concerns to reviewers. It sends
any authorized commit assignment back to its admitted worker. A parent Git
action needs explicit effect authority and may only mechanically apply unchanged
accepted bytes on the reviewed base/context; it is not substantive production. If integration changes the reviewed diff or resolves
conflicts, validate and review that new result before calling it accepted.
Commit, merge, push, pull-request creation, and CI monitoring each require
their own existing authority. A successful council gate authorizes none of
them. Retain clones and evidence until cleanup is separately authorized.

Close with implemented results, judge findings and their disposition,
validation, effects actually performed, and exact pending evidence. Local
configuration and deterministic checks prove neither installed skill behavior
nor a full live council loop. Installed selection, source-bound dispatch,
revocation during a round, interruption/restart, and loop wall-clock/memory
acceptance remain `Pending Verification` until their real evidence exists.

## Owner Model Selection Reference

The setup guide's `codex-desktop-acp council-catalog --project-root <root>`
command refreshes gitignored `.codex-council/model-catalog.jsonc`. Owners pick
exact model and reasoning-effort strings there for `config.jsonc`; refreshing
the catalog never rewrites the configured roster. Catalog availability and
current-turn access are separate. Never use the catalog to widen a grant.

## Continuity across turns

Follow [session continuity](session-continuity.md): reuse healthy same-phase
sessions and unchanged evidence; freshly check each turn grant. New phases
require exact destination role eligibility and explicit producer compatibility,
not automatic session creation. Honor supported resolver selection. Cached strategy
is not cached authority, and replacement never erases producer ancestry.
