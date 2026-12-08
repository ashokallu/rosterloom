# Task And Turn Council Selection

Read the committed current-turn grant before deciding who executes. The panel
is a draft until Send; its selected scope is either this task or next turn only.
Task/turn choices do not edit project JSONC. Restore project defaults is explicit.

## Models And Role Ownership

- A manually added exact harness/model/effort starts checked in **Unassigned
  selections**. Every selected model stays visible there. Checked means no
  saved role assignments. Unchecking assigns it to all six roles; checking it
  clears its assignments from every role. Clearing its final role checks it in
  Unassigned; membership in one or more roles leaves it unchecked.
- Role-member checks define candidates, not mandatory calls. Choose the smallest
  useful subset, explain each assignment, and respect the maximum-at-once cap.
  An off role or empty candidate list grants no ACP role dispatch. When `Main`
  is left unchecked on unselected roles, Main is not blocked and does not need
  to fit into any of the six council role personas or read their role briefs
  (optional): Main performs its non-delegated task work directly as orchestrator
  under existing task authority and uses the enabled ACP role agents (such as
  `critic` or `code-reviewer`) in its tasks; never stop or hand off as blocked
  claiming no role is assigned to Main. Unassigned models may work with their
  selected read-only, write-target or trusted-host access.
- A role's **Main** checkbox explicitly assigns that role to Main. Saved agent
  choices remain paused; clearing Main restores those choices. The committed
  grant records this in `roleIntent.mainRoles` and `mainExecutionRoles`, excludes
  it from ACP `enabledRoles`, and rejects ACP dispatch for that Main-owned role.
  When a role is in `mainExecutionRoles`, Main must assume that role and
  mandatorily read its matching role brief (in `roles/` or the legacy council root); `mainMayExecute: true`
  is not blanket authority for other ACP roles. Existing task permissions and
  separately gated effects still apply. A Main-only selection needs no ACP call.
- Missing tools, lost admission, unknown configuration and unavailable models
  never transfer an enabled ACP role to Main. Hold, queue or reassign the
  affected enabled ACP role. A valid declaration empty across all roles retains
  ordinary Main execution.
- If Main produces and reviews the same result, label the review **self-review**.
  It supplies no independent vote and cannot satisfy required independent review.

## Reuse Is A Session Decision

`reuse-from` allows a destination role to continue an existing compatible owned
session; it is not a model-family substitution or an instruction to populate an
empty role. First check the exact model/effort, destination membership, fresh
grant/admission, completed prior reply, healthy idle state and producer/judge
lineage. For a producer role change, the destination must explicitly list the
source role in `reuse-from`. Cache age alone does not disqualify an eligible
open session.

The same exact model assigned to several producer roles can reuse one eligible
session sequentially when these checks pass. Different models, efforts or
families require fresh sessions with concise artifact handoffs. An empty or off
role does not borrow another role's member implicitly. A fresh independent judge
can use the same model family; the producing session cannot independently judge
its own contribution. Main ownership never converts Main's prior work into an
independent ACP verdict.

For role-assigned work when automatic approval is off, show the complete ACP plan with exact tuples,
role-specific rationale, access and prompt/concurrency bounds. Obtain the bound
structured approval. Candidate checks, Main checks and project council loading
do not approve an undisplayed plan. An unchanged approved bounded assignment
does not need repeated approval; material changes require an amended plan.

## Unassigned Writer Call Preflight

For a direct unassigned writer, use its granted target mode and omit council
role/phase/source fields. A host advertising `unassignedDirect` supplies an
intent and whole-target scope when omitted. Supply a narrower `write_scope` if
the owner limits the assignment. An older host may require an explicit intent
and scope. The grant and native origin remain required.

## Browser And Rendering Support

Main owns browser access and coordinates graphics, rendering, Playwright and
UI/UX checks when a member lacks the tools. The member supplies the exact
revision, local URL or preview, viewport, steps and expected result. Main returns
screenshots, console errors and observed results to the accountable author or
judge. Prefer isolated headless fixtures where appropriate; shared headed work
retains its lease and human-control gates. Missing capabilities are reported,
never treated as a skipped check or a pass. This test support does not transfer
authorship, create an independent verdict, or authorize login, installation,
restart or remote writes.
