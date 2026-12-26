---
name: codex-desktop-custom-build
description: Use for roadmapping, inspecting, updating, building, installing, smoke-testing, rolling back, diagnosing or cleaning the custom ChatGPT Community / codex-desktop Linux build. Covers signed upstream drift, Linux features, installed ACP authentication and runtime lifecycle, package provenance, fresh-task acceptance and generated artifacts. Not for ordinary Codex or unrelated repositories.
---

# Codex Desktop Custom Build

Read repository rules and
[work-orchestration](../work-orchestration/SKILL.md) before acting.
Select lanes/effects in
[routing policy](references/routing-policy.md).

## Mandatory Entry

Before every maintainer build or retry, run
`node scripts/build-workflow.mjs check-build-terminal` in the current task’s
background Workbench terminal. Pass this gate before runtime refresh or setup.
Use `activate: false`. Only request visibility for interactive sudo authentication.

1. Select one lane using **Lane Map** in the
   [routing policy](references/routing-policy.md#lane-map). Source-only work reads
   its complete active section and prerequisites; it does not preload machine,
   build, install, rollback or live-acceptance trees.
2. Before relying on installed/machine/package/updater/rollback state, read the
   relevant complete sections of [shared](references/shared.md) and
   [machine profile](references/machine-profile.md), resolve this skill's absolute
   root and run `scripts/discover-state.sh`. Shell discovery cannot advertise or
   prove live task tools; unknown capability stays unknown.
3. Before builds read [build policy](references/build-policy.md), choose rapid-alpha
   or strict-final, and use [scripted checkpoints](references/scripted-build-checkpoints.md).
   Rapid alpha reads [lab-first proof](references/rapid-alpha-lab.md); install and
   live acceptance require build policy and [live prerequisites](references/live-test-prerequisites.md).
4. Use [knowledge map](references/knowledge-ownership-map.md) only when ownership
   is unclear. Retain task-bound hashes AND mandatory constraints/obligations;
   reload missing/changed active sections, never replay whole unchanged trees.
   Fresh grants and acceptance evidence cannot be cached.
5. Before source edits discover commands from current README, Makefile and
   adjacent tests. Before an effect load its complete owning section and required
   prerequisites. No instruction budget waives authority, safety gates or proof.
6. ACP onboarding and upgrades follow the [harness lifecycle](references/acp-harness-lifecycle.md):
   system-installed runtime, actual adapter lifecycle, selected access mode and OS boundaries.

## Safety-Critical First Decisions

- Only the user's native `Resume Computer Use` action grants one fresh lease.
  Agent answers, timeouts, pause IDs, CLI input and D-Bus setters never resume it.
  Restart-before-fresh-lease requires the exact live prerequisite reconciliation.
- Unknown, malformed or attention-required space/runtime evidence stops work.
  Guards do not authorize cleanup, app shutdown or a Chromium sandbox bypass.
- A complete native task plane wins. Legacy is a capability-selected route, never
  a task type inferred from age, ID, title, placement or static tool visibility.
  It requires an incomplete native plane and the complete advertised source-bound
  quartet. Load **Task And Terminal Coordination** before routing or dispatch.
- Tasks default to this repo's saved Local checkout/custom branch. Other checkouts
  require explicit user direction. Authorized worktrees use project `tmp/worktrees/`.
  Verify canonical task placement before continuation or terminal creation;
  a terminal cwd override cannot mask a mismatch.
- Terminal uncertainty holds retries. Use the [terminal route](references/owner-terminal.md)
  before declaring no terminal: absent integrated tools permit native discovery
  and an owned xterm, never adoption, ambiguous replay or UI-guard bypass.
- Never silently close a healthy app. A user-operated restart handoff ends the
  turn; agent-owned handover needs the repository controller, fresh explicit
  checkpoint and durable terminal readback. Before COMMIT independently drain
  peer tasks and in-flight build/package/handover jobs, retaining terminal evidence
  and refreshing both inventories. Exclude only the initiating task's exact ID.
  Active peers use first-party structured `Notify then wait` / `Wait silently`;
  required capability absent or a peer needing attention blocks that transition.
- Never answer a harness login, trust, approval, password or credential prompt.
  Required structured choices have no default or fallback on failure/dismissal.
- Use a short private disk-backed `TMPDIR` for socket-using runtime checks.
  A package handoff includes the actual `.deb` install command.
- Preserve reusable build caches and verified source checkouts; revalidate on reuse.

## Lane Map

Open the selected lane and prerequisites in the routing policy. Preserve owner,
effect ceiling,
ordered guard and exit proof. **Phase Boundaries**, **Structured User Questions**
and **Decision-Answer Fidelity** apply when their boundary is active.

Keep changes inside their feature unless a generic extension is needed;
never repair generated payloads. Source tests cannot
establish an official-bundle build, cross-format payload or installed acceptance.
Build/package while running does not authorize promotion; transactional handover
waits for exit, and rollback retains the immediate previous artifact.

## Completion

Load active sections; routine output: 1000-2000 tokens. Retain full
artifacts, exact failures/uncertainty and next action. Full paging, bytes/digests,
continuity and independent review remain mandatory. Use
[orchestration](../work-orchestration/SKILL.md#context-preservation) for recovery,
bulky chat reads and concurrent edits; no eager whole-policy read is required.

Publish an exact eight-field receipt before each phase/revision; re-enter on changed
targets/effects/evidence. Close with atomic proof, Pending Verification and
residual artifacts. Preserve eager safety rules; measure kernel floor and
disclose overage before budget changes.
