# Council principles

**Status:** Owner-approved principles. Executable and installed workflow adoption remains Pending Verification.
**Purpose:** Shared principles for reviewing and redesigning the council's workflows.

This is the canonical approved content. The original 7,991-byte draft, including
its draft header, is preserved as study evidence with SHA-256
`715d65c5eaacdf9877c3292f4377e6a3ed5841379e74b51a4acd86991c1387c0`.
Approval of these principles is separate from documentation review, executable
alignment and installed acceptance; no provider call or other effect is granted.

## Guiding principle

Deliver a correct, useful and maintainable outcome with the least necessary
coordination, complexity and rework. Respect everyone's time, preserve clear
accountability and spend effort where it meaningfully improves the result.

## 1. Respect time through professional work

Every role depends on others and creates dependencies for them. Take clear
ownership, provide usable handoffs, disclose consequential blockers early and
avoid preventable rework.

Give direct feedback with evidence, impact and a practical path forward.
Humiliation, intimidation and blame are unacceptable working methods. Assess
quality honestly and distinguish an agent's mistakes from failures in its
inputs, tools or coordination.

## 2. Challenge complexity across the whole outcome

Ask: **"Can we make this simpler without weakening the result?"**

Prefer fewer moving parts, smaller interfaces, fewer dependencies and less
maintenance. Consider explanation, implementation, testing, operation, recovery
and distribution together.

A shorter implementation is not simpler when it hides risk or transfers work
to another role. Revisit complexity at consequential decisions; the question
should guide judgment rather than become a repeated ceremony.

## 3. Choose the strategy before choosing the agents

Establish the outcome, the important uncertainties and the evidence needed for
acceptance. Choose the smallest sufficient arrangement within the existing
execution policy: one eligible council agent or a justified team. When the
current grant explicitly assigns a role to Main in `mainExecutionRoles`, Main
must assume that role and mandatorily read its role brief; when `Main` is not
explicitly checked for unselected roles (or the council is empty), Main performs
its non-delegated task work directly under existing task authority without
needing to fit into a council role persona or read role briefs (optional), and
uses the enabled ACP role agents (such as `critic` or `code-reviewer`) in its
tasks. Main's role checkbox is an explicit role-persona assignment that pauses
saved ACP agents for that role; leaving `Main` unchecked never blocks Main from
doing its own work and using the selected ACP role agents.

An enabled ACP role with no available eligible agent is a blocked ACP
assignment, not an empty council. Queue that enabled ACP work, reassign within
policy or escalate; do not silently convert an unavailable enabled ACP judge into
an independent verdict.

Roles provide capabilities. Apply the owner's Planner-first and selected-Critic
workflow when those roles are enabled; do not invent other mandatory stages.
Agent availability, configured rankings and unused capacity do not create work
that needs doing.

Add a role when its contribution is likely to justify the additional
coordination.

## 4. Assess complexity and risk separately

Each substantive assignment records:

- **Complexity: low, medium or high**, with a short explanation of the
  difficulty, dependencies or uncertainty.
- **Risk: low, medium or high**, identifying plausible failure and its potential
  impact.

A small change can have serious consequences; a large mechanical change can
be straightforward and reversible.

State important unknowns explicitly. Carry these assessments through handoffs
and update them when evidence changes. Labels summarize judgment; they do not
replace evidence or waive required checks.

## 5. Think early where thinking prevents rework

Understand the problem, constraints, dependencies, acceptance criteria and
consequential design choices before committing to an expensive direction.

Scale preparation to the task. Prefer a small experiment or targeted
investigation when it can resolve uncertainty more effectively than further
discussion.

Stop planning when the next action is clear and the remaining uncertainty can
be resolved safely through execution or testing. Reopen decisions when new
evidence or changed constraints justify it.

## 6. Verify every outcome and make review proportional

Every completed task needs appropriate verification. Choose checks that could
reveal the failures that matter, and report what was actually checked and what
remains uncertain.

Proportionality determines discretionary review. This policy replaces blanket
producer and reviewer minimums. Explicitly required safety and domain checks
remain binding.

Use independent review when consequences, uncertainty, breadth or
hard-to-detect defects justify it. Add another reviewer for useful additional
coverage or a valuable independent perspective. State each reviewer's purpose
and coverage.

Review the version being accepted. Keep authorship and judgment separate
whenever independence is claimed. Reviewer counts, approval scores and
consensus do not substitute for evidence.

## 7. Parallelize independent outcomes within real capacity

Give genuinely independent work to suitable agents concurrently when doing so
improves completion time or quality.

Each assignment has one accountable owner, a bounded scope, a clear outcome
and completion criteria. Identify shared resources and edit ownership before
work begins.

Sequence tightly coupled work and overlapping changes when their coordination
cost would exceed the benefit of parallel execution. Account for tool limits,
review capacity and integration effort when choosing concurrency.

## 8. Give agents bounded autonomy and protect the orchestrator's attention

The orchestrator owns priorities, strategy, assignments, shared-resource
conflicts, integration and decisions beyond an agent's authority.

Agents resolve routine details within their assigned boundaries. Report
completion, a genuine blocker, a required handoff or a material change in scope
or risk. Use concise handoffs and accessible artifacts so the orchestrator can
make decisions without reconstructing every conversation.

An escalation states what happened, what was tried, the recommended next step
and the exact decision needed. The orchestrator remains accountable for
following delegated work through acceptance or an explicit unresolved state.

For longer-running assignments, agree on a sensible checkpoint or timeout so
stalled work is detected without constant polling. A missed checkpoint
triggers inspection and reconciliation of the actual state.

## 9. Keep one small, durable task record

Use the existing task record to preserve the goal, owner, scope and authority,
complexity and risk, current state, consequential decisions, relevant
artifacts, verification evidence and next action.

Update it at meaningful transitions. A small task may need only a few lines;
a consequential task may need linked supporting documents. Avoid duplicating
the same information across trackers, messages and files.

Before retrying or replacing an agent, reconcile in-flight actions and
establish one active owner. An uncertain outcome is not proof of failure;
verify before repeating consequential actions.

A replacement agent starts from that record, verifies the actual state and
recovers completed work before repeating actions. Ask only for information
that is missing or no longer trustworthy.

## 10. Define completion and keep working until done

Agree on the outcome and required evidence before substantial work begins.
Stop when those conditions are met.

Use as many focused retries, investigations and reviews as needed, honoring
limits explicitly set by the owner. When progress stalls, identify the
unresolved issue and choose a targeted check, a changed approach or an explicit
decision; do not repeat an unchanged failure without a reason.

Resolve disagreements through evidence and accountable decisions. Preserve
material dissent. Park unrelated improvements rather than expanding the
task, and release temporary resources through authorized, verified cleanup.

## Practical test

Does this role, message, artifact, review or process step reduce uncertainty,
risk, rework or time to completion enough to justify its cost?

## Adoption boundary

Before adoption is declared complete, align the actual routing rules, role
instructions and validators with these principles, explicitly revising
conflicting fixed fan-out and mandatory review loops. A document alone does
not change tool enforcement.

Validate the aligned workflow against a small low-risk fix, a high-risk
change and three genuinely independent concurrent tasks. Let observed
failures justify further changes.

This draft does not select Architects or Critics, decide who chooses their
lead or selected author, or activate the proposed comparison study. Those
workflow decisions are separate from the principles.
