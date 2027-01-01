# Parallel ACP Dispatch

Use this reference for complex or role-assigned batches. For a simple
unassigned batch, the direct example in the ACP orchestration skill's Direct ACP calls section
is sufficient. A send can await provider completion before returning its receipt. The serializing layer is
unestablished: never claim every batch serializes or that a receipt proves
overlap.

## Choose the wait by what is pending

| Observed state | Main's next action |
| --- | --- |
| Dispatch exec cell yielded and the send has not returned | Wait on that exec cell in bounded calls. Keep the exact intent if the receipt is lost. |
| Send returned a running or accepted receipt without a terminal prompt | Keep the exact child and expected prompt or intent. Observe the child with `acp_observe_child_task` and `until_ready: true`. Session status cannot establish prompt completion. |
| An ACP observation cell yielded | Wait on that observation cell in bounded calls. It is already watching ACP readiness. |
| One or more prompts are pending after the send returns | Use a single blocking observation with `child_ids` and `until_ready:true`, even for one child. Never schedule a loop of peek, list, read or short observation calls. |
| Prompt completion is reported while the reusable session says `running` | Call `acp_read_child_task` with `complete: true` and the expected `prompt_message_id` or bound `intent_id`. Require `completeResult.identity.promptId` to match and `completeResult.complete` before marking the assignment Done. Check delivery, cleanup, and the acceptance criteria separately. |
| Observation reports `prompt-changed`, `cursor-reset`, or a different prompt identity | Read or reconcile the original prompt first. A later prompt's completion belongs to that later assignment. An attention wake also calls for immediate exact readback. |
| Group observation returned `STORE_BUSY` or retryable member errors | Read returned ready prompts immediately. Leave unread members pending, let the original waiter release its slots, then use individual completion observations after contention clears. A full or still-owned wait calls for reconciling the original waiter before taking another slot. No observation outcome authorizes a repeat send. |
| Group observation failed before returning any rows | Keep every child pending. After the original wait releases its slots and contention clears, reconcile the exact unresolved children with individual reads or observations. |

When an exec cell yields while the host wait is still running, keep that same
cell and use bounded wait calls of at most 60 seconds; do not replace the host
wait with repeated short observations. Marked slow models use a longer host
window, but completion still wakes the wait immediately.

### Read replies and history

For recent conversation messages, request `history_view: "messages"` with the
needed `history_limit` and optional `message_actor`. Set `max_reply_bytes` to
the amount needed for a complete reply or artifact; above that bound a complete
read exports `export.artifact.path`, a host-chosen file to read once with its
bytes and SHA-256 instead of paging. Do not scan history one event per tool
call.

### Recover an uncertain send

Use the exact attempt, intent, child, and message binding. A typed
`delivery: "not-dispatched"` refusal applies only to the identified attempt.
Check the original intent, startup status, exact child, queue and any transfer
for earlier uncertain delivery or an active writer before correcting it.
Reuse the same intent for identical inputs only after proven non-dispatch and
when the host permits a retry. An existing settled receipt is idempotent.
Changed payload or source is a different operation.

A settled `checkout_writer_busy` receipt describes the earlier attempt.
Recheck the blocker live before asking to close or cancel anything. When
the host reports `newIntentIdRequired: true` and confirms non-dispatch,
reconcile the original attempt as above. Once readiness passes and no
matching launch, queued prompt or uncertain delivery remains, use a fresh
`intent_id` for the retry. Reusing the old one replays the refusal.
Never replace a held queue entry with a new send.
If `intentDeliveryUnresolved: true`, reconcile delivery first even when
the host also returns `newIntentIdRequired: true`.

Receiver loss, generic errors, missing startup or intent rows, and a local
transport write leave delivery unresolved. Read the original intent and
pending queue. Keep its writer fence until exact evidence resolves it.
After verifying a busy original child and current access, queue needed
steering once with `completion: "accepted"` and retain the queued message
ID independently of the preceding prompt. Edit using the exact child,
message, and current `expected_revision` only while the queue permits it.
Sending or uncertain entries are held. Reconcile the queue head before
sending anything behind a failure. An owner steering message changes the
plan within its grant and does not clear earlier uncertainty.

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

For an authorized queue larger than the concurrency cap, refill a freed
prompt slot as soon as its exact prompt reaches a terminal state and the next
assignment is ready. Count active prompts and unconfirmed dispatches against
the cap, including prompts from earlier roles. An idle session with a completed
prompt does not occupy a slot.

Before refilling, recheck the grant, prerequisites, ownership, and write
boundaries. Refresh the grant when the turn or selection changes. Join each
result before dependent work. Keep unresolved writer effects and required
dependency, approval, or review barriers on the affected lane. Do not cancel
or replay a session to manufacture capacity.
A failed session status alone does not prove that its request stopped.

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

When another agent is already running the candidate's full tests, ask reviewers
to focus on code and targeted tests, then share the full-test results when
available.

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
send cells are full, collect an early receipt to free a cell. Refill as host
admission and workspace capacity permit. Join each prompt before dependent work.

Never put more than one session start in the same cell, including
`Promise.all`, `Promise.allSettled` and loops. Yielding a shared cell does
not establish independent native starts. When the current tool advertises
acceptance for fresh native writable starts, send each with
`completion: "accepted"`, its own `intent_id`, and the admitted write scope.
An early receipt confirms a durable local prompt write and includes the child
and prompt IDs. Observe that exact prompt separately. The host retains its
writer fences and reports the final result through observation and intent
readback. If the current tool lacks this mode, use `"settled"` from the start.
An early or missing receipt does not release the writer's scope. You can
steer or queue a follow-up on that same child. If another child receives
`checkout_writer_busy`, wait for settlement or choose a disjoint scope.
For an existing-child follow-up use `"accepted"` when advertised for that
session. `completion: "dispatch"` is restricted to read-only sends.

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
Use a separate yielded cell for each independent ACP send so its startup
and result can be handled on their own schedule.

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

## Startup Checkpoint

Retain the standalone cell ID and immutable send inputs, including the intent
ID, exact assignment, tuple, role, phase and revision. Capture both structured
refusals and unstructured tool errors. A response that cannot be decoded is an
unknown result.

After submission, use `acp_get_session_startup_status` to look for that launch.
If the receipt or session is missing, look up the original `intent_id` with
`acp_read_child_task` and check a bounded all-status session list for the exact
tuple, role, phase and assignment. Reconcile an admitted launch by its recorded
child ID. A missing row, absent intent or a pending cell alone cannot establish
non-dispatch. Keep monitoring admitted peers while resolving the missing start.

Retry in a new standalone cell with identical send inputs and the
[host-permitted intent](#recover-an-uncertain-send)
only after the original send is proven not dispatched and no matching start is
in flight. If delivery is uncertain, hold that intent for reconciliation.

## Receipts And Reconciliation

- A receipt is not completion and may arrive late; later launches never
  wait on prior completions.
- Retain: exec cell ID, exact intent (tuple, role, phase, revision, mode,
  label, message length/digest), the later receipt/child ID.
- Check each launch promptly using `acp_get_session_startup_status` and
  the exact `acp_read_child_task` intent receipt. Record its observed state.
  A pending startup can continue while you check the other launches.
- Reconcile via `acp_list_child_tasks` (`session_state`/`turn_scope`
  `"all"`, paging `nextOffset` to null; `open` omits reconciliation-required
  sessions). Match tuple/phase/source/purpose/history; no guessed IDs or
  duplicate sends; a missing row is not proof of failure.
- Resolve a missing launch while its peers run. Check the send's own
  result or receipt and the matching startup and child records. Once the
  host confirms non-dispatch and no matching launch remains in flight,
  repair the refusal or retry using the [intent rules](#recover-an-uncertain-send).
  Keep uncertain sends under reconciliation.
- One pending invocation per child.

## Observe, Prove, Join

For one or more children, use one host wait with `child_ids` in the task ledger,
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
