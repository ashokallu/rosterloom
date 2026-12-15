# Council workflow and optional comparisons

Follow the [approved principles](../principles.md) and [Main policy](../orchestrator.md).
This existing reference owns selection, optional comparisons, author repairs,
review, recovery, feedback and timing. Selecting a role does not select a paired
workflow. Main and specialists load only their relevant sections.

Reading this file grants no provider call, write, commit, build, install or
configuration change. Exact grants/admissions come from the live host; ranks
are owner preferences, not health measurements. The source checker uses v3 demand packets; legacy v2 rounds are inspection-only.
Source/test completion is separate from package/installed qualification. Missing
running-host capabilities hold the route without fake packets or Main takeover.

## Identity and states

- **Task**: the native task that owns the round, its budgets, evidence and
  artifacts.
- **Phase**: investigation, planning, architecture, workhorse, or code-review.
  Each Critic gate and each Code Review submission is its own gate.
- **Configured candidate**: one `(agent, model, reasoning-effort, rank)` entry in
  the effective role block. Candidates can be replaced, and a candidate carries no
  budget of its own.
- **Logical seat**: a named assignment slot in a task's declared arrangement.
  Replacing its occupant does not reset budget, identity or obligations. A
  comparison's winning original remains author of its repairs; a new label
  cannot hide a different producer or unauthorized transfer.
- **Phase round**: a stable identifier recorded in the task record when one declared
  unit of planning, architecture, investigation or code-review work opens. It does
  not change through artifact revisions (winner v1, v2), occupant replacement, or new
  owner messages about the same work.
- **Exact tuple**: `agent / model / reasoning-effort`.
- **Lineage**: the provider sessions bound to one logical seat for one task,
  including fresh replacements.
- **Artifact identity**: actual content hash plus revision and relevant base/context.
  Changed bytes/context invalidate approval of the new target; patch-id alone
  cannot establish equality. Explicitly rebind affected judgments after review.

Two counters are kept apart:

- **Round budget** is keyed by `(native task, phase-round ID, logical seat)`. It is
  not keyed by role category alone, occupant tuple or rank, artifact version, child
  or session ID, or current user turn. It survives artifact revisions, occupant
  replacement and session replacement. Content identity invalidates votes; it never
  resets a count.
- **Votes and scores** are keyed by `(native task, phase-round ID, logical seat,
  artifact identity)`.

A new phase-round ID is issued only for a genuinely separate declared unit of work,
and its counters start at zero. Re-declaring or renaming the same work to restart a
count is not permitted, because it would refund a consumed budget. The IDs and
counters live in the existing task and handoff records, not in a new tracker.

The worked case assumes an expressly selected comparison and declared three-call
bound; it is not a default.

Worked case (hypothetical; the IDs are placeholders). Task T has planning phase
round PR-1. C1, a combined-baseline seat, has used 2 of its 3 planning prompts. The
configured Critic occupant of C1 is replaced by a fresh session with a new provider
binding, while the winning Planner issues plan v2. C1's
counter under (T, PR-1, C1) still reads 2 of 3, so its next prompt is its last. A
genuinely separate planning question is then declared as PR-2 in the same task
record. C1's counter under (T, PR-2, C1) starts at 0 of 3. Relabelling PR-1 as PR-2
would not be a new round.

States:

- **Idle**: last operation is terminal `complete` by exact readback; nothing
  pending.
- **Busy**: an operation is in flight or queued, or its state is unknown.
- **Eligible**: configured for the role; current-turn grant for the exact tuple;
  required admission for the route; not excluded (see
  [exclusion and requalification](#exclusion-and-requalification)); required
  independence met (see [families and independence](#families-and-independence));
  not unavailable.
- **Cold**: at least one hour since the last evidenced cache-refreshing request
  start, or a shorter known TTL has elapsed, or freshness is unknown. Cold is not
  an error. It makes a `claude-code` session reuse-ineligible.
- **Unavailable**: structurally absent route, persistent auth or quota failure,
  or tool refusal. This is never a quality signal.
- **Confirmed failed**: see [confirmed failure](#confirmed-failure-and-recovery).
  Silence or a timeout alone is not failure.

## Role selection

Only Main selects/routes roles. First establish the outcome, uncertainties,
verification and justified review purposes/interaction coverage. Choose the
smallest sufficient arrangement and its bounds before filling seats. Roles
supply capabilities; apply the owner's Planner-first and selected-Critic workflow
when those roles are enabled. Verify every outcome;
zero discretionary reviewers may suffice. Preserve all explicit safety/domain
and full-scope requirements. Counts never substitute for evidence.

1. Sort role candidates by rank ascending, config order for ties; retain the
   effective snapshot. Filter exact eligible tuples before width/concurrency.
2. A quality exception before selection requires cited correctness/fitness
   evidence from retained feedback, its confidence and a reason. Owner ranks do
   not change; speed/cost alone does not justify skipping an eligible preference.
3. Reuse an idle healthy compatible lineage only with current destination
   eligibility, grant/admission, target and contribution checks. Apply cold rules;
   skip busy candidates or queue against exact operation IDs/cursors. Reserve one
   owner before sending. No two concurrent sends to one child or double counting.
4. Stop at the justified assignment demand, within actual caps and approved
   budget. If capacity/eligibility cannot meet required demand or coverage,
   queue, reassign within policy or hold/escalate. Never silently take a smaller
   minimum or invent failure records to force a preferred selection.
5. For selected council work, enabled ACP roles (`enabledRoles`) execute through
   their selected ACP agents. When the current grant explicitly assigns a role
   to Main in `mainExecutionRoles`, Main must assume that role and mandatorily
   read its `.codex-council/roles/<role>.md` brief; when `mainExecutionRoles` omits a
   role or is empty (or for a valid effective declaration with zero seats across
   all roles), Main performs its non-delegated task work directly under existing
   task authority without needing to assume a council role persona or read role
   briefs (optional), while using the enabled ACP roles (`critic`,
   `code-reviewer`, etc.) in its tasks. Never stop or hand off as blocked
   claiming no role is assigned to Main when `Main` was left unchecked. An
   enabled ACP role that is unavailable or has unknown/invalid config is held,
   including loss of tools/grants/admissions. Ordinary non-council authorization
   remains separate. Main owns coordination, acceptance and permitted mechanical
   integration; no standing producer exception for unavailable enabled ACP roles, and Main self-review is never independent approval.

Main consults relevant existing evidence and exclusions, assigns one accountable
owner, disjoint edit scope and completion proof, and follows the lane through
acceptance or an explicit unresolved state. An unrepresentable old-checker route
is held, not bypassed with raw calls, false readiness or extra staffing.

Do not repeat approval questions where current authority already covers the
exact effect. Reserved owner decisions include requalification, rank/configuration
changes and effects outside task authority. Selection creates no effect authority.

## Investigation

Invoke investigation for an unanswered factual question or disputed diagnosis.
Main names the inquiry, evidence, bounds and stopping condition. Additional
Investigators need an independent hypothesis or useful coverage; no default
pair or automatic Critic gate. A Planner/Architect may return a bounded missing
question; only Main dispatches helpers within current authority and real capacity.

Keep reports independent where independent judgment is claimed. Share neutral
source facts with source identity and disclose correlated/plan-conditioned
analysis. Reuse valid investigation unless cited source changes, assumptions are
contradicted or the question changes. An accepted inconclusive report does not
establish a root cause or readiness for dependent work. Reconcile exact delivery
and all effects before any replacement, and preserve spent task bounds.

## Planning graph

A plan is needed when sequencing, ownership or consequential acceptance decisions
need it. A design or accepted task brief may precede it. When Critic is
enabled alongside Planner or Architect, route each plan or design used to an
independent Critic before relying on it. Report and hold dependent work if that
review is blocked. Other paired review and comparison remain task-dependent.
When a comparison is
expressly useful, declare its candidates, judge purposes/coverage, acceptance,
input identity and bound before dispatch. All initial alternatives remain
independent; each author returns `READY(path, sha256)` plus relevant base/context.

### Critic dispatch and baselines

Send complete, verified inputs to the selected judges when dependencies permit.
Hold a busy seat's input Main-side; no simultaneous sends to one child. Every
selected result must be retrieved fully. Use a numeric rubric only for a chosen
comparison; freeze absolute baseline judgments before showing peer reports.
Record arrival/input order where it affects comparison, with honest unknowns.

### Peer exchange, lead and winner

A peer exchange is optional and resolves a material disputed assumption; it is
not a reporting turn. It needs a named discriminating question, evidence and
remaining budget. Preserve baseline grades and dissent. Only Main selects a
lead when useful and chooses the winner on finding validity, coverage and
fitness; no self-election or hidden extra judge response. Required corrections
and useful optional ideas remain distinct. Main cannot waive a valid blocker or
turn new substantive design into independent judgment.

### Canonical tie-break

When an expressly selected comparison needs a tie-break, Main records the
criterion and rationale using comparable evidence. Scores/ranks do not approve
blocked work, missing evidence is unknown and a numeric mean cannot manufacture
consensus. The winning bytes stay unchanged unless the original author repairs
them; synthesis or adopted borrow items change identity and need fresh judgment.

### Winning author and repairs

The winning original Planner/Architect is canonical author and owns repairs.
No new producer is hidden under a reused seat name. Main routes consolidated
substantiated findings and optional borrow items without deleting dissent.
The author states adoption/decline reasons, returns the new identity and names
invalidated approvals. Required findings cannot be declined to bypass acceptance.
For the owner's selected Planner/Critic loop, after the third Critic review the
Planner may recommend proceeding with unresolved findings or stopping; present
those findings and the exact final document to the owner without claiming a
Critic approval that was not given.
An optional decline leaving bytes/context unchanged needs no new artifact judgment.

Pass peer artifacts only as bounded inline input or staged bytes verified
readable/hash-matching in the author's actual target. No paid missing-file probe.
Reuse the winner's healthy eligible open session with explicit target mode;
otherwise apply confirmed-failure rules for the same tuple after reconciling
its last handoff and current files/jobs. Unknown effects hold the successor.

If the original tuple cannot recover (absent route/admission or a second failed
fresh session), hold. Transfer to another producer requires explicit authority
and a recorded transfer after reconciliation; it is not silently a new winner.
Main does not repair as fallback in a populated council. Original contributions,
custody, consumed bounds and independence conflicts survive every replacement.
Required judges normally assess the same final bytes and relevant context;
changed identity invalidates old approvals. The owner's three-review limit for
the Planner proposal still applies: if the Planner revises after the third
review, identify the new bytes as not Critic-approved and send them to the owner.

## Planning Critic prompts

For the Planner proposal, an enabled Critic reviews at most three times as
specified by the owner. Return each complete review to the Planner; after the
third, the Planner recommends proceed or stop with any remaining findings, and
the owner decides. Do not invent a separate prompt or repair cap. Reconcile
ambiguous delivery before resending and preserve prior findings and evidence.

## Architecture gate

Invoke architecture for a consequential unresolved structural decision. An
accepted task brief, investigation or design question can supply its inputs;
no universal Critic-accepted Planner predecessor or paired Architect count.
Use justified independent alternatives/review when their value warrants it.
A comparison preserves the winning original and declared final judgments.

The fixed `takes: [plan]` frontmatter and current checker still describe the old
schema; they remain unchanged pending executable followup. Unsupported routes
stay held; do not invent a plan, dispatch extra producers or bypass a gate.
Missing evidence returns a bounded question; material changed scope is reported
for accountable replanning rather than silently expanding the task.

## Workhorse and Code Review

Assign construction when scope, authority, inputs and acceptance are ready.
Several writers require independent outcomes, disjoint ownership and actual
admitted capacity. The responsible author owns repairs; Main owns integration
decisions and may mechanically apply unchanged accepted bytes within authority.
Substantive integration/conflict edits require the admitted author.

Verify each result. Select discretionary reviewers by purpose and relevant
interaction coverage; preserve expressly required full-scope review and never
split that whole-target duty between reviewers. A purpose-scoped result is not
reported as full-scope. Required reviewer demand/coverage cannot silently shrink
for availability. Final verdicts bind actual content plus revision/base/context,
including integration. After changes, reassess affected consequences and
explicitly rebind judgment; patch-id alone never carries approval forward.

Use as many focused reviews and repairs as needed, honoring limits explicitly
set by the owner. Preserve proper/improper verdict, no-coaching and exclusion
rules below. Missing required proof holds acceptance with findings and next action.
A valid adverse result is never grounds for reviewer shopping or replacement.

## Proper and improper verdicts

A **proper verdict** is bound to the exact target identity and covers its assigned
purpose and relevant interactions, including every explicitly required whole-target
duty. It states actual coverage; a purpose-scoped verdict is not full-scope
approval. It uses exactly one of `approve`, `changes-requested` or `blocking`. It
gives findings with location, evidence and the resolving check, and it states
material limits. (Critic verdicts use `accept`, `revise` and `reject`. That is a
separate contract.)

**Complete retrieval comes first.** Before any classification, Main retrieves the
full result to verified completion. That includes every referenced or paged result
and any message-level artifact reference. A readback can show `response.complete`
and `response.textIncluded` as true while an agent message still has
`textComplete: false` and an artifact reference. That result is incomplete. Retrieve
the referenced bytes, verify completion, and classify the actual full result. A
clipped projection is Main retrieval work. It is not an improper verdict, a model
failure, a refund, or a reason for a paid retry. This adds no tool envelope field and
no new capability.

| Observation, after complete retrieval and confirmed correct inputs | Class | Action |
| --- | --- | --- |
| `blocking` or `changes-requested` with evidence, even when it stops acceptance | Valid adverse | Keep it. Route it to the author. It is never grounds for replacement. |
| Nonstandard layout, but complete, target-bound and with a verdict token | Valid, nonstandard | Accept as proper. Note the formatting in feedback. No replacement. |
| No verdict token, wrong target, no coverage statement, or "looks good" with no findings or limits | Confirmed improper | No coaching or re-roll. Close that session with readback, record the exclusion per [exclusion](#exclusion-and-requalification), select the next eligible seat, and start a fresh full-scope review. |
| Still running or partially streamed | Running | Wait by ID and cursor. |
| Transport failure with no provider acceptance proven | Route failure | One resend. It counts if the provider accepted it. |
| Persistent auth or quota failure | Unavailable | No unchanged replay. Report it and take the next eligible seat. No exclusion. |
| Reviewer could not see the inputs | Main packaging error | Fix the inputs and resend. Charged to Main, not the reviewer. |
| An approval that later proved a defect | Ordinary miss | Calibration feedback. No replacement. |

Replacement reviews are independent and full-scope. Earlier dissent stays on the
record. If the required reviewer coverage cannot be met, stop, leave acceptance unmet,
and inform the owner.

## Exclusion and requalification

- **Scope.** A confirmed improper Code Review verdict excludes that reviewer's
  **agent and model on that harness, across all reasoning efforts**, from Code
  Review selection only, until the owner requalifies it. Critics and producers are
  not excluded. Improper Critic assessments follow the
  [planning Critic prompts](#planning-critic-prompts) and held-acceptance rules.
- **Authority.** The owner has instructed that a confirmed improper reviewer be
  closed, excluded and replaced. Main uses that instruction for this case only,
  closes the exact session, and reads back the closure. Standing error authority is
  not the basis for this closure.
- **Recording.** The exclusion goes into the existing persistent task or handoff
  record that holds the review: the exact agent, model, the efforts observed,
  closure readback, and the reason. This adds no service, tracker or configuration
  edit.
- **Consultation.** Suitability comes from the current explicit owner direction and
  the current review record, never from a search of old session history. There is
  no historical preflight before a Code Review selection:
  - a confirmed improper verdict on that agent and model → excluded;
  - the current record does not name the candidate's agent and model → eligible.
  An absent or unreadable record is not a reason to hold selection.
- **Requalification.** Only an explicit owner statement naming the agent and model
  requalifies a tuple. Later good output, Main's judgment, or the reviewer's own
  claim does not.
- **Closure failure.** If the closure cannot be read back, mark the session
  retired/do-not-resume, disclose it, and do not claim the reviewer was closed. The
  tuple stays excluded. Hold any verdict that depended on that session.
- **No coaching.** Never prompt an improper reviewer to fix its format or re-roll
  its verdict.

## Families and independence

- Session families stay separate: producer (Investigator, Planner, Architect,
  Workhorse), Critic, and Code Reviewer. A session never changes family.
- A lineage that contributed to an artifact cannot provide an independent
  judgment of that artifact; identify any self-check as such.
- Main prefers judges on a different model from the producer.
  When no eligible different-model judge exists, a fresh, independent session of
  the same model may judge. Disclose it as a same-model fallback.
- Model-family correlation is reported, not banned. There is no hard overlap rule.

## Confirmed failure and recovery

**Confirmed failure** means a terminal `error` or unhealthy readback, or a
tool-reported refusal to continue the session in an unhealthy state. A timeout or
silence alone is not failure. Observe the session by ID and cursor, reconcile
delivery, and treat the result as censored. Timeouts never justify cancellation.

On confirmed failure, follow the same recovery sequence for every harness.
It uses standing error authority, which is separate from the
[cold-session rule](#cold-sessions):

1. Preserve the transcript, partial output, diagnostic, assignment and spent
   counts.
2. Inspect automatic recovery. Wait while it is preparing, waiting or attempting;
   follow up on the same session if it reopens. Do not revive an owner-cancelled
   session automatically or replay a message whose delivery is uncertain.
3. If recovery is held or exhausted, reconcile delivery and writer effects and
   try an authorized prompt-free resume of the same session where possible.
   Uncertain writer effects hold any successor writer.
4. If the session cannot resume, preserve and transfer its retained worktree to an
   eligible workhorse when the host verifies writer release. Reuse exact approved
   scope and carry the remaining assignment, evidence and spent bounds forward.
5. Cancel the exact task-owned session under the standing error authority in
   [orchestrator.md](../orchestrator.md#standing-acp-error-recovery) only if needed
   and read back the result. Cancellation is not rollback, writer release or completion.
   A replacement provider session is a fallback, not the definition of resume.
6. Opening a replacement completes nothing. Main keeps the lane until the
   successor delivers a usable handoff and its required verdicts. If an explicit
   ceiling prevents another call, name the exhausted budget and hold acceptance.

## Cold sessions

A cold session is not failed or ineligible solely because its cache is cold.
Reuse a healthy, compatible open session for follow-ups and new assignments.
For a new review range, refresh the retained clean checkout and keep the session.
If a retained session cannot take the work, record the concrete blocker and
get explicit owner authorization before replacing it.

- **No inferred authority.** Coldness, cache policy and a generic grant never grant
  cancellation or physical closure authority. Use closure only when first-party,
  authorized closure is actually available for the exact task-owned session.
- **Local recovery.** Recover the accepted context and evidence locally into the
  successor's bounded packet. Do not ask the cold session to summarize, compact,
  warm up or answer a probe. Send no keepalive, probe or summary prompt. A recent
  reply does not prove cache freshness.
- **Quiescence and reconciliation first.** Prove that the old operation is
  quiescent: no in-flight or queued send, a terminal readback, and no pending
  writer effects. Reconcile every delivered effect. Until both hold, hold the lane
  and any successor writer.
- **Closure, if available.** Close the exact session through supported, authorized
  first-party closure and read back the closed state. Record `closed` only on that
  readback.
- **Retirement, if closure is unavailable or unproved.** Mark the quiescent old
  session retired/do-not-resume. Disclose that physical closure is unproved. Do not
  claim closure or rotation succeeded.
- **Fresh conversation.** Under this project's explicit adoption of the Fable v3
  workflow, a genuinely fresh provider conversation for the same eligible tuple
  may open for necessary, currently authorized work. It needs a fresh exact grant,
  admission and role check for the tuple, plus the independent-family rules in
  [families and independence](#families-and-independence). Physical closure being
  unavailable does not trigger a new permission question.
- **Changed binding.** Verify a changed provider binding: a new provider session
  identity in the host record. A new child ID or label alone is insufficient. Send
  no paid probe or summary to the new session to establish its state.
- **Inheritance.** Budgets are inherited, not reset. Contributions, exclusions and
  custody survive. The successor starts no writer while any effect is uncertain.
- **Eligible route or hold.** If no eligible fresh route exists in a populated
  council, queue, reassign within policy or hold; Main does not take over.
  Unreconciled effects or missing authority also hold the affected action.
  Unavailable physical closure alone never establishes failure or writer release.
- **Scope.** This is a project preference from the adopted Fable v3 workflow. It
  does not change other projects' defaults. It does not permit disregarding
  unsupported tool effects. Normal selection may still use another eligible seat as
  a new lineage, except for the winning author: that needs the same tuple or an
  explicitly authorized transfer (see [winning author](#winning-author-and-repairs)),
  never a silent new author.

A recovered transcript is evidence for the successor's packet only. The successor
gets the bounded handoff, not the full history.

## Custody and retries

- Retry a transport failure only after reconciling delivery and effects, and
  when the retry tests a changed condition or can make meaningful progress.
- Never replay an auth or quota failure unchanged.
- Partial predecessor output is evidence for the successor. It is never a vote or
  an accepted artifact.
- A changed artifact identity invalidates earlier approvals. Producer
  contributions, exclusions, round budgets and the created-resource inventory
  survive replacement, with custody updated.

## Feedback block

Any role that assesses another agent's work ends its ordinary reply with this block.
That includes every Critic and Code Reviewer. It also includes a Planner, Architect,
Investigator or Workhorse whenever its assignment asks it to cross-review,
peer-exchange, or consolidate-review another agent's artifact. Examples are a winning
author that assesses the other plan, an Architect that assesses a peer design, and an
Investigator that checks another Investigator's report.

Keep the block in the ordinary handoff. It is attributable and reasoned, cites
artifacts by path and hash rather than pasting bodies, and is evidence for Main's
future selection only. It is not a nomination, it grants no eligibility, and it
dispatches nothing. It adds no envelope field and no tracker. The fields below are
placeholders, not a record of this round.

```text
### Role-suitability feedback (evidence for Main's future selection; not a nomination, no dispatch effect)
source: <role> / <agent> / <model> / <effort> / seat <id> / session <provider-id>
target: <assessed role> / <agent> / <model> / <effort> / artifact <path> sha256 <hash>
strengths: <observed, cited to sections>
weaknesses: <observed, cited, with consequence>
evidence: <sections, brief criteria, source lines if checked>
confidence: <0-1 or low/medium/high>
future suitability: <role(s) and task type>; insufficient evidence for <roles>
separated: Main packaging - <none/observed>; route/auth - <none/observed>; speed/cost - not observed by this seat
```

## Timing

Main records timing. Agents do not self-time or estimate their own elapsed time.
Main adds one provisional line per attempt:

```text
timing (Main-observed, provisional): attempt <N> request <ts> -> complete <ts>, end-to-end <hh:mm:ss>;
queue/provider/retrieval/Main split: unavailable unless the runtime exposed it;
Main materialization/read: <ts>; accepted usable handoff: <ts, or pending n/N required verdicts>;
revisions: <n>; retries: <n>; earlier attempts: <censored|complete>
```

Rules:

- Keep the observed end-to-end attempt interval separate from total elapsed time
  to acceptance, and from any sum of attempt intervals.
- Unknown stays unknown. A timeout or cancellation is censored, never a fast success.
- A fast incomplete reply is not a usable handoff.
- Rework and extra turns are kept on the record.
- Main's packaging, collection and authorization delays are never charged to the
  agent. Do not make a provider call to measure speed.

## Using feedback in selection

Quality comes first; measured speed comes second.

- At the [quality exception](#role-selection) only, Main consults role-specific
  quality feedback before reliability, speed or cost. Main records one sentence
  per seat on how the evidence affected the choice.
- Conflicting feedback: show both and keep rank. Insufficient feedback: write "no
  evidence" and keep rank.
- A faster judge is never preferred for approval.
- Rank-change recommendations state scope, inputs, effort, harness, retries and
  sample size. One study is not a benchmark. Main does not edit configuration to
  apply a recommendation.

Anti-gaming: feedback never grants eligibility or dispatch. Reciprocal praise
between a producer and its judge is flagged. Feedback about Main's own packaging
is recorded separately.

## Owner visibility

- Publish each Planner or Architect artifact promptly in the existing progress
  message or handoff. Give a verified absolute host-file link and one status:
  `draft/unreviewed`, `under review (n/N required verdicts)`, or `reviewed` with each
  verdict. Availability is not acceptance.
- For a selected Critic gate, show each judge's verdict and material or blocking findings,
  with the full report linked. Show each numeric score, and show the 50/50 mean
  only when the comparison uses those equal weights for comparable scores on the
  same artifact identity. Label a pending
  required vote. Keep dissent and blocks beside the scores. Averaging never
  approves blocked work.
- For a Workhorse, show the actual host checkout path, the run mode and verified
  file links. Distinguish an isolated checkout from Main's current branch. Name
  Main and its actual checkout for any empty-council direct execution.
- Report a Workbench open, queue, failure or unavailability only as confirmed.
- Show the timing line labelled provisional.

## Records and load

Use the existing task/handoff record for outcome, one owner, scope/effects,
separately explained Complexity/Risk, state, decisions, artifact custody,
verification and next action. A small task needs a few lines, not a new tracker,
status document, protocol or reporting turn. Supporting artifacts are linked.

Retain task-declared budgets, exact operation/delivery/writer state, exclusions,
contributions, required results and unresolved dissent through revision/recovery.
No new round label or replacement refunds expenditure. Read each required
complete result once; projections, receipts and previews are not full evidence.
Keep attributable assessment feedback in ordinary assessing handoffs, with no
ceremony for non-assessing exchanges. Main records observed timing/cost and
checkpoint decisions; unknown splits/cost stay unknown, never zero.

Publish available artifacts with verified links, actual checkout/mode and honest
status, including `verified; no independent review selected` when appropriate.
Stop at the declared accepted outcome/proof or name the precise hold. Separate
source, test, package, installed and live claims; documentation review cannot
complete executable/installed adoption or grant commits, builds or cleanup.
