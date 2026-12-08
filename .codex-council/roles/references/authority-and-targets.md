# Authority, Targets, And Activity Truth

The owner controls which admitted ACP agents Codex may call for the current
turn. The grant is task- and turn-bound. No checked agents forbids ACP calls;
it does not establish an empty selected council or block Main's non-delegated
work. Valid effective zero seats across every role permits direct Main work;
explicit `mainExecutionRoles` assignments require their role briefs; enabled
unavailable or unknown ACP assignments hold/queue/reassign and never transfer to
Main. Ordinary non-council authority stays separate. A panel direct message and a Codex native child call
have different caller identities; preserve that distinction in activity.

For investigation or research, prefer a read-only target. For file changes,
use the owner-selected access mode and a runtime that supports it. Native writes
require the main-owned tool-call route and a current-turn write selection. The
host derives the source checkout; renderer requests cannot supply origin authority.
Read-only sessions keep their target for life. Ordinary isolated-worktree
sessions use their adapter's confinement. Trusted full-host is a separate
explicit selection and grants the process ordinary host-account access, even
when its selected target is read-only or an isolated worktree.

Keep a small per-child ledger: parent task, child ID, caller route, granted
agent/model/effort, requested target, sent message, observed transport stage,
latest agent response, status, and provider-reported cost when present.
Make the call and its exact prompt inspectable in task activity, including
owner-panel calls. Label local write completion as local only; it does not
establish delivery or agent processing. Label missing cost as not reported,
not zero. Never expose credentials merely to improve optics.

When multiple children write, partition ownership before dispatch; integrate
only after each required child has a readable terminal result and the changed
artifact has been reviewed. The owner can deselect agents on a later turn;
that does not erase prior child history, but it removes permission for new
Codex calls to those agents on that turn. Native list/read may also filter
children to the current grant, so lack of native visibility after deselection
does not prove the child or its history was deleted. A child status of
`running` may mean an idle session after a completed turn; join on an observed
complete turn and reply, not on that status label alone.

## Unassigned writers

Read-only is the default. A tuple explicitly granted `isolated-worktree` writes
may contribute without a council role when it belongs to no enabled role.
This also applies when the owner has enabled other roles for different tuples.
Require the selected write mode and main-owned native ingress. Supply
`target_mode: "isolated-worktree"`; a host advertising `unassignedDirect` binds
the intent and whole-target scope if omitted. Supply a narrower `write_scope`
when the owner limits the work. Older hosts may require both fields and a plan.
Omit `council_role`, `phase_id` and `source_revision`, use a neutral purpose label,
and supply no role brief. The contribution receives no role lineage or quorum
credit. A member of an enabled role still needs that role assignment; this route
cannot bypass Main-owned roles, admit a reader as a writer or change a session's
target. An invalid explicit scope or missing native ingress holds dispatch.

If the owner selects `current-branch` for a supported agent, its unassigned writer uses `target_mode: "current-branch"`.
The current checkout and its dirty files are
shared with Main and other writers. Coordinate ownership and inspect effects
in that checkout; an isolated-worktree selection does not grant current-checkout access.
An unavailable target or adapter holds the assignment.

## Write target preflight before session creation

Select the intended target before creating a write-enabled session. Read-only has
no writable destination. Isolated worktree means a distinct checkout and input
snapshot; parent dirty/untracked files are not automatically visible and Main
owns reviewed integration. Current branch means direct edits in the exact shared
checkout, requiring a supported grant/ingress, branch/HEAD/dirty-state binding and
per-path concurrent ownership. A UI choice alone does not expose a native route.

Before assigning a writer whose integration requires a verified inventory or
checkout review, check whether the selected access and advertised host route
can produce that evidence. An isolated target does not confine a trusted
full-host writer; consult the host rather than assuming its checkout inventory
can be verified. Use a supported owner-authorized route when available; otherwise
surface the limitation before dispatch. Do not call it a model or login failure
or demand a configuration change that cannot fix it. This checkout requirement
does not apply when the complete deliverable is a supported prompt or artifact.

When a writer needs Cargo tests, choose a task-specific Cargo target under the
repository's existing `target/` outside its child checkout if the selected
access permits. Respect host inventory limits and keep reusable caches. If the
selected confinement prevents that path, use a supported writable cache route
or report the actual limit; never skip inventory or discard a cache for a
follow-up.

Bind a target receipt: requested/selected mode, source and writable checkouts,
branch/revision/dirty-state binding, workspace-to-host mapping, input manifest and
digests, owned outputs, allowed effects, concurrency owner and integration owner.
Determine required inputs from their actual consumer. A configuration the host
loads itself, such as the selected project council configuration, is not
automatically a file the child needs in its checkout. Do not require a duplicate
there merely because the host input is ignored or the adapter lacks prepared-input
staging. If the child needs a file in its checkout, verify an existing committed
copy or use a supported route to stage and verify the missing bytes. A complete
supported prompt or artifact handoff can carry task evidence when no specific
child-side file is required. Describe a missing preparation capability as that
specific gap, not as a model, login or ordinary ACP session failure.

Prepare required child-side inputs and verify readability and digests in the
actual target before provider dispatch. Create the session against that prepared
target with current runtime readiness. An atomic clone-and-prompt API without
staging support cannot satisfy this preflight for genuinely required unstaged
files; report the capability gap and use an eligible route or hold, not a paid
missing-file probe.

Preflight route-specific prompt bytes including host-added context, turn-count
limits and required edit/verification tools as well as model context. They are
different capabilities; unknown bounds are not unlimited. A short transport may
need a supported, already-readable artifact reference. Do not invent staging or
reference access to force an oversized task through the route. Bind a separate
validator when required checks exceed the writer's available tools.

Targets are immutable for existing sessions. Reconcile previous effects before a
fresh session for a different target; never direct writes outside the
mount or disguise current branch as isolated worktree. Input-packaging failures
are orchestrator failures, separate from model quality and route reliability.
Keep staged files/directories and their custody in the resource inventory.

An omitted `target_mode` on a follow-up infers the child's immutable retained
mode; an explicitly supplied mode must match. Reconcile uncertain delivery,
refresh the exact grant and runtime readiness, and never change the session
target or bypass the native ingress gate.

## Existing-file handoffs and route selection

Choose the handoff route before the first send, not after a preparation
refusal. A report, document or other existing file a role must read has four
supported shapes, and each one needs a different route:

- Task evidence the role only has to read: carry it in the prompt or a
  supported artifact handoff. No child-side file is required.
- A file the role needs inside its own checkout: use the prepared-input route
  on an isolated-worktree target. Declare `source` as a path relative to the
  source checkout; an absolute path naming a file inside that checkout names
  the same file. Prepared inputs require an isolated-worktree target.
- A file the role must read at its real host path, such as a report another
  session produced outside the checkout: select the trusted full-host access
  when the owner granted it and put that path in the prompt. That session runs
  as the desktop user with ordinary host-account access and no kernel
  isolation, so it reads the file in place instead of receiving a copy.
- Sealed evidence: no prepared-input route serves it. Keep the evidence held
  and carry it in the prompt or an artifact handoff; a writable copy is not
  sealed evidence.

A preparation refusal names the specific gap, and none of them proves the
file's content, readability or existence:

| Refusal | Meaning | Next step |
| --- | --- | --- |
| `source-absolute` | The declared path is outside the source checkout | Use a checkout-relative path, or a route that reads the file in place |
| `source-escape` | The declared path leaves the source checkout | Use a checkout-relative path, or a route that reads the file in place |
| `sealed-evidence-unsupported` | Sealed evidence has no prepared-input mount | Keep it held; carry it in the prompt or an artifact handoff |
| `inputs-need-isolated-target` | Prepared inputs need an isolated-worktree target | Select that target, or carry the evidence another way |

Do not retry the same declaration under a different spelling, and do not
report a file as read, readable or staged when its preparation was refused.
Verify the chosen route's own result before claiming access.

## Document authorship and resource handoffs

Any authoring assignment needs the current write grant and a supported route.
A read-only assignment cannot become writable through instructions or a prompt;
report the capability gap and use an eligible route or hold the assignment.

If the owner requires Planners and Architects to be admitted Workhorses, enforce
that prerequisite for each exact tuple: a live write grant, permitted role/target combination and supported native ingress. A
read-only grant cannot satisfy it. An unsupported role combination is unavailable;
use an eligible route or hold the selected populated assignment.
Instructions do not change the role schema or grant writes.

Authors write owned artifacts and return references with a resource
inventory: created files/directories, modified/pre-existing paths distinguished,
canonical workspace-to-host mapping, hashes/bytes, creator child/role, source
revision, retention/dependencies and cleanup owner. Carry a large manifest through
supported reference fields. Preserve custody across recovery and promotion.
Owner-requested cleanup must re-derive and verify each target's ownership, Git
tracking, references and live use. Shared and pre-existing resources retain
their own protections; an inventory alone grants no deletion authority and proves
no staleness.

## Independent scratch-artifact lane

For bug investigations, research, and architecture or ADR drafts, a separately
admitted scratch-write role may avoid worktrees. Bind the exact project
checkout, branch, HEAD, and dirty-state fingerprint first. Create a fresh,
ignored `tmp/acp/<task-id>/<agent-id>/` under that checkout with no symlink or
path escape; use bounded private prompt files and let each agent write only
its own bounded Markdown artifacts there. Do not grant source-file writes.
Keep prompt/artifact directories owner-private (0700) and prompt files private
(0600); exclude secrets and incidental conversation history from those files.
Record an exact per-lane input/output manifest with a bounded file count and
size, and verify ignored status before dispatch. Never use a shared or
predictable session alias to route a follow-up to the wrong lane.
Prefer a host mount that exposes read-only project source and only that
agent's writable directory. A prompt saying “do not read peers” is not a
filesystem boundary; if peer paths remain visible, describe independence as
best effort rather than guaranteed. Do not expose drafts to other agents
before their proposal turns finish.

Join each exact child result, check that all produced paths stay in its lane,
and lint those Markdown files with the project's pinned formatter or linter
when one exists. Codex then compares and synthesizes without silently
rewriting the agents' evidence. Preserve the prompt and artifact directories
for owner review with restricted access; do not auto-delete them. The current
read-only native ACP route cannot create these files, even if an agent is
selected in the UI.
