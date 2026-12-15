# Parallel ACP Dispatch

Use this reference for complex or role-assigned batches. For a simple
unassigned batch, the direct example in the ACP orchestration skill's Direct ACP calls section
is sufficient. A send can await provider completion before returning its receipt. The serializing layer is
unestablished: never claim every batch serializes or that a receipt proves
overlap.

## Scope The Batch

Parallelize only independently scoped, authorized work: distinct
questions or deliverables, the current-turn `acp_get_turn_grant`, and per
child the exact granted tuple and selected `target_mode`. Add the authorized
role, `phase_id` and `source_revision` only for assigned role work. Field sources: the
grant supplies agent/model/effort selectors, runtime/catalog revisions
and target ceilings; Main's task evidence
supplies role/phase assignments, purpose/message, the `[<role>]` label
and bound source revision — no invented grant fields or sample values.
Placeholders need current eligible substitution and preflight before
calls. Writers need a current write grant, a supported selected target,
disjoint ownership, native ingress and write-input preflight. One
owner per child; producers never judge their own work.

For a queue larger than the concurrency cap, refill a freed prompt slot after
the exact prompt reaches a terminal state; do not wait for every child in the
batch. Count active prompts and unconfirmed dispatches against the cap, but not
an idle session with a completed prompt. Refresh the grant when the turn or selection changes,
join results before dependent work, and keep unresolved writer effects or
required approval and review barriers on the affected lane. Do not cancel or
replay a session to manufacture capacity.
Include earlier-role sessions when their prompt or dispatch may still be active;
a failed session status alone does not prove that its request stopped.

Grant seat objects can contain busy and idle child identifiers even when the
seat itself looks safe. Keep the complete grant internal. For visible output,
construct a new allowlisted summary containing only role, agent, model, effort,
grant/runtime readiness and auto-approval state; never print nested seat objects
or their child, session, thread, turn or message identifiers. The same rule
applies to saved plans and shell output: parse them privately and print only
allowlisted fields, never a raw `cat`, `head`, or JSON excerpt. Directory
entries and filenames can themselves be child identifiers; use an explicit
filename allowlist or aggregate counts rather than printing discovered names.
Store each complete tool result privately before decoding it. Tool errors can
be non-JSON text: check the content shape and catch parsing failures. Treat an
unreadable result as uncertain delivery unless the current send supplies a
source-bound `not-dispatched` proof; reconcile its exact intent and child before
any retry or replacement.
Diagnostic, recovery, completion, review-window and artifact-edition objects
may contain embedded identifiers. Never print those objects whole, even after
successful decoding; select explicitly allowlisted scalar fields for visible
output. A nested field named `completion` is not itself a safe scalar.

## One Send Per Cell

For review rounds, start the selected eligible reviewers in parallel unless the
owner explicitly asks for sequential review. Check the grant, available slots,
and applicable provider usage first. Issue a separate early-yield tool call for
each admitted reviewer immediately after the previous call yields. Do not call
`functions.wait` on any launch cell until all admitted sends have been issued.
Then run the startup checkpoint for each reviewer and observe them together.
If capacity or a route prevents overlapping launches, report that constraint
and reconcile it before proceeding. Do not silently turn the round into a
sequence of individually completed reviews.

Each new-child send issues from its own `functions.exec` cell, first line
the early-yield directive; the cell yields (`Script running` + a cell ID)
while pending. When one cell yields, send the next if capacity permits. Once
slots are full, observe and refill as each prompt settles; join its result
before dependent work.

Never launch multiple ACP sends in one `Promise.all` cell: yielding that cell
does not establish independent native starts. Writable new-child sends use
`completion: "settled"` or omit the field. For an existing-child follow-up,
use `completion: "accepted"` when the current host advertises it for the exact
session; otherwise use settled. An accepted or queued receipt is not a
completed turn. `completion: "dispatch"` is restricted to read-only sends.

For `completion: "dispatch"` or `completion: "accepted"`, supply a fresh
caller-chosen `intent_id` for every semantic send, including read-only
follow-ups. The host reserves it before provider contact. If a missing intent is
explicitly refused as not dispatched,
correct that field once; ambiguous delivery still requires reconciliation.

Use `effort_id` to identify the selected grant. Add `session_effort_id` when
choosing a supported effort in that grant for the assignment. See
the ACP orchestration skill's Choose reasoning effort for the task section.

```js
// @exec: {"yield_time_ms":1000,"max_output_tokens":1000}
const receipt = await tools.mcp__codex_app__acp_send_child_task({
  agent_kind: "<granted agent>",
  model_id: "<granted model>",
  effort_id: "<granted effort>",
  council_role: "critic",
  purpose_label: "[critic] A: verdict",
  phase_id: "<phase_id>",
  source_revision: "<revision>",
  target_mode: "read-only",
  message: "<bounded packet>"
});
store("receipt-a", receipt);
text(JSON.stringify({ stored: true, toolError: receipt.isError === true }));
```

Cell 2 issues at the first yield, not its reply:

```js
// @exec: {"yield_time_ms":1000,"max_output_tokens":1000}
const receipt = await tools.mcp__codex_app__acp_send_child_task({
  agent_kind: "<granted agent>",
  model_id: "<granted model>",
  effort_id: "<granted effort>",
  council_role: "critic",
  purpose_label: "[critic] B: verdict",
  phase_id: "<phase_id>",
  source_revision: "<revision>",
  target_mode: "read-only",
  message: "<bounded packet>"
});
store("receipt-b", receipt);
text(JSON.stringify({ stored: true, toolError: receipt.isError === true }));
```

The directive is line one; each cell is a fresh async module — no Node,
console, fs/network, top-level `return`, detached promises. Await the
exact native call; `store()` the complete receipt before any `text()` output
— cell-local `const`s do not persist; `load()` retrieves them. The example's
`toolError` reports only an MCP envelope error, not delivery or completion.
For identical assignments, store the prompt once and load it in each send
cell; start the next independent cell promptly after the previous one yields.
To report delivery or a refusal, inspect the stored `structuredContent` or
parse a JSON text content block in memory, and output only explicitly allowed
status fields with known enum values; treat missing or unrecognized values as
unknown. Never print a whole receipt, raw error text, report, source, nested
object, or session, thread, turn, message or child identifier. Keep the full
receipt internal for exact reconciliation. Apply the same rule to host
diagnostics: identifiers can appear as values of generic fields such as
`key`, so removing ID-named fields is insufficient. Emit only individually
allowlisted phase names and bounded numeric timings, never nested diagnostics.
For a same-child follow-up, use the current host's advertised steering or queue
capability while a prompt is active when that capability covers the exact
session. A queued message is not yet provider-delivered. If no such capability
is exposed, wait for the active prompt to settle. Send `child_id` without
`agent_kind`, repeat the child's selected `target_mode`, and provide a concise
`purpose_label` for the current assignment.
Awaiting all sends in ONE cell is not overlap proof; a `Promise.allSettled`
batch is the observed serial pattern. One send per yielded cell is an
observed strategy, not a blanket rule.

## Seats And Serial Cases

When a role is in `mainExecutionRoles`, Main must assume that role and read its
brief; when `Main` is not checked on unselected roles (or on a valid effective
zero-seat declaration across all roles), Main performs its non-delegated task
work directly without needing to assume a council role or read role briefs
(optional) and uses `enabledRoles` (`critic`, `code-reviewer`, etc.). An enabled
ACP role with unavailable or unknown
selected seats is a blocked assignment: hold, queue or reassign; never a
substituted Main producer or self-supplied verdict. Keep serial dependent
work (plan implements; producer judges; review integrates),
writers sharing a checkout or capacity slot, and unavailable capacity,
grant or runtime readiness. Never substitute a
raw provider CLI, internal/native-task call or permission bypass.

## Receipts And Reconciliation

- A receipt is not completion and may arrive late; later launches never
  wait on prior completions.
- Retain: exec cell ID, exact intent (tuple, role, phase, revision, mode,
  label, message length/digest), the later receipt/child ID.
- Reconcile via `acp_list_child_tasks` (`session_state`/`turn_scope`
  `"all"`, paging `nextOffset` to null; `open` omits reconciliation-required
  sessions). Match tuple/phase/source/purpose/history; no guessed IDs or
  duplicate sends; a missing row is not proof of failure.
- One pending invocation per child.

## Observe, Prove, Join

For multiple children, use one host wait with `child_ids` in the task ledger,
not a sleep/read loop or serial waits. Prefer `until_ready:true` and omit `wait_seconds` for the host-selected model wait window; no initial cursor is needed. Read a ready child immediately and
wait again on the remaining IDs. Token/progress traffic does not wake Main in this mode. A bounded wait
timeout is not a failed task; never cancel a slow or healthy session for it.
Read the exact full reply once ready. Legacy cursor waits observe any change;
the lifecycle-only `council-watch.mjs` is not a prompt-completion observer.

Prove actual overlap from exact independent child IDs, active prompts on
both sharing overlapping observed timestamps, queue time separated from
execution — Promise syntax, UI rows, receipts and running labels prove
nothing.

Join a child at `promptState` complete (or failed), final response read
once in full — never waiting for whole-session termination; a session may
stay `running` after its prompt completes. Use `complete:true`; a verified
inline reply needs no artifact read. Above the inline budget the same response
exports `export.artifact.path` (a host-chosen private file): read it once and
verify its UTF-8 bytes and SHA-256. Fall back to
`artifact_sha256`/`artifact_bytes` and `artifact.nextOffset` to null when no
export path is available. `artifact_bytes` is the complete artifact's expected
byte length, not the requested page size; use each returned offset for the next
page and digest-verify the reassembled result. For full history, follow
`history.nextBeforeSeq` to null, plus
`history.artifact` and message-level artifact references read the same
way. `detailsRequired`/`entriesOmitted` mean not delivered.

## Ambiguous Send Recovery

Before any retry, list and read the exact lane (all/all, paged to null);
unknown delivery is not proof of no dispatch; no automatic replay,
duplicate send or replacement while a writer may be active; preserve
uncertain effects and one active owner. Only the current send's
source-bound `delivery: "not-dispatched"` proves the lane never
dispatched. Refusal wording, missing evidence, uncertain delivery or
another call's proof retains child/writer reconciliation, never
releasing earlier uncertain writer effects. A prepare/transfer refusal
is not a send non-dispatch proof. Each attempt needs the current turn's
fresh grant and runtime readiness. Past the durable deadline, change approach or
report the exact outstanding lane.

## Known Vs Unverified

Known: same-child overlap refusal; a four-send `Promise.allSettled` cell
ran serially; separate yielded cells worked. Unverified: the serializing
layer; whether in-cell batches serialize or separate cells are always
required.

See: [outage recovery](../orchestrator.md#standing-acp-error-recovery).
