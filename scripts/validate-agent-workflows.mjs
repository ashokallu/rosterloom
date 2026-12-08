#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { kernelMirrorFailures, loadWorkflowKernel } from "./lib/workflow-kernel.mjs";
import { repositoryDocumentPath } from "./acp/council-config.mjs";
import {
  boundaryFlows,
  boundaryScenarios,
  customBuildBoundaryScenarios,
  customBuildContracts,
  customBuildFlows,
  scriptedBuildFixtureInput,
  decideCustomBuild,
  decideGithub,
  decideGitWorktree,
  decideImprove,
  decideReviewer,
  decideSkillEvaluation,
  decideWorkflow,
  gitWorktreeBoundaryScenarios,
  gitWorktreeContracts,
  gitWorktreeFlows,
  githubBoundaryScenarios,
  githubContracts,
  githubFlows,
  improveBoundaryScenarios,
  improveContracts,
  improveFlows,
  laneContracts,
  reviewerBoundaryScenarios,
  reviewerContracts,
  reviewerFlows,
  reviewerRoleKernelDisposition,
  routeDefinitions,
  skillEvaluationBoundaryScenarios,
  skillEvaluationContracts,
  skillEvaluationFlows,
  sourceDisposition,
} from "./workflow-policy.mjs";

const repository = resolve(dirname(new URL(import.meta.url).pathname), "..");
const roots = [".codex/skills", ".claude/skills", ".agents/skills"];
const failures = [];

// This inventory is independent of the skill links so deleting a document and
// its only consumer cannot leave validation green.
const requiredAgentDocuments = {
  ".codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md": [
    "# ACP Harness Lifecycle", "## System runtime", "## Adapter behavior",
  ],
  ".codex/skills/codex-desktop-custom-build/references/owner-terminal.md": [
    "# Owner-Visible Terminal And Credential Handoff", "## Maintained Native Runner",
    "## Password Entry And Sudo Lifetime", "scripts/owner-terminal.py",
  ],
  "docs/maintainer-workflows.md": [
    "# Recurring Maintainer Workflows", "make check-maintainer-workflows",
    "acp-harness-lifecycle.md", "scripted-build-checkpoints.md", "ui-playwright-preview.md",
  ],
  ".codex-council/orchestrator.md": [
    "# Orchestrator", "## Standing ACP error recovery",
    "## Council document authorship and resource inventory",
    "## ACP write target selection before session creation",
    "## Council review and ranking evidence", "## Owner visibility and shared judging",
  ],
  // The project council briefs are what this repository's own seats load. The
  // guardrails the packaged briefs carry have to reach them too, so the rules
  // are checked here instead of resting on the templates alone.
  ".codex-council/code-reviewer.md": [
    "Publish each required classification receipt before the first action",
    "an entire source fixture to scratch as a substitute for a bounded read",
    "If a fix needs a file outside the assigned write scope",
    "Copying or restoring a baseline into a file is an edit too",
  ],
  ".codex-council/workhorse.md": [
    "Before repository edits, read the repository's required workflow and runtime",
    "a size inspection alone is not a content read",
  ],
  "docs/agents/acp-cross-harness-architecture.md": [
    "# ACP Cross-Harness Architecture",
    "not an architecture decision",
    "ACP support is transport capability",
  ],
  "docs/agents/codex-review-output-contract.md": [
    "# Codex Review Output Contract",
    "## Required Output",
    "Verdict: PASS | PASS WITH FOLLOW-UP | FAIL",
  ],
  "docs/agents/independent-plan-evaluation.md": [
    "# Independent Plan Evaluation", "## Prepare A Round",
    "## Judge's Evidence And Finding Contract", "## Rubric: plan-evaluation-v1",
    "## Gates And Comparison", "## Reusable Judge Prompt", "## Optional Score Index",
  ],
  "docs/agents/collaborative-lane-workflow-example.md": [
    "# Collaborative Lane Workflow Example",
    "## Conflict Record",
    "reporting dispatch or activity as completion",
  ],
  "docs/agents/workhorse-harness-capability-ledger.md": [
    "# Workhorse Harness Capability Ledger",
    "## Evidence Vocabulary",
    "## Release Retest Protocol",
    "## New Snapshot Template",
  ],
  "AGENTS.md": [
    "## Runtime failure triage",
    "## Violation correction",
    "## Communication",
    "## Security and privacy",
    "More specific nested instruction files override this file for their subtree",
    "A request to review a working-directory change",
    "named files assigns the review and its verdict to the current agent",
    "as requests to run the relevant check",
    "Avoid unquoted colons in `description`",
    "Update the mirrored copies under `.claude/skills/` and `.agents/skills/`",
  ],
  "repo.md": [
    "## Runtime identity bootstrap",
    "## Review and publication ownership",
    "Use `Pending Verification` for unproven claims",
    "Prefer target-specific checks once the changed surface is known",
    "Ordinary file reads, text searches, and read-only Git inspection do not need a",
  ],
};

const requiredAgentDocumentConsumers = {
  ".codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md": [
    "AGENTS.md", "repo.md",
  ],
  ".codex/skills/codex-desktop-custom-build/references/owner-terminal.md": [
    "docs/maintainer-workflows.md",
  ],
  "docs/maintainer-workflows.md": [
    "README.md", "README.zh-CN.md",
    ".codex/skills/work-orchestration/references/routing-policy.md",
    ".codex/skills/codex-desktop-custom-build/references/routing-policy.md",
  ],
  ".codex-council/orchestrator.md": [
    "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md",
    "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/orchestrator-contract.md",
  ],
  "docs/agents/acp-cross-harness-architecture.md": [
    ".codex/skills/codex-desktop-custom-build/references/feature-request-roadmap.md",
  ],
  "docs/agents/codex-review-output-contract.md": [
    "scripts/harness/agent-call-codex.sh",
    ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
  ],
  "docs/agents/independent-plan-evaluation.md": [
    ".codex/skills/reviewer/SKILL.md", ".claude/skills/reviewer/SKILL.md",
    ".agents/skills/reviewer/SKILL.md",
  ],
  "docs/agents/collaborative-lane-workflow-example.md": [
    ".codex/skills/work-orchestration/references/bootstrap-state-and-conflict.md",
  ],
  "docs/agents/workhorse-harness-capability-ledger.md": [
    ".codex/skills/cross-harness-workflow/references/direct-collaboration.md",
    ".codex/skills/cross-harness-workflow/references/muse-work-orchestration.md",
  ],
};

const forbiddenAgentDocumentProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /Terraform Cloud/i,
  /Cloud Run/,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /\/home\/[^/]+\/Downloads\//,
];

// These independent inventories are intentional deletion tripwires. A lane or
// source-disposition row cannot disappear together with its registry entry and
// leave validation green.
const requiredLaneIds = [
  "abort-and-unwind",
  "acceptance-envelope",
  "approved-plan-execution",
  "bounded-scouting",
  "closeout-review",
  "completion-claim-gate",
  "conflict-resolution",
  "context-recovery",
  "delegation-and-join",
  "design-authoring",
  "diagnose",
  "dispatch-contract",
  "environment-tooling",
  "evidence-and-verification-ledger",
  "execution-recovery-and-tool-failures",
  "execution-routing",
  "execution-surface-selection",
  "external-system-boundary",
  "forward-analysis",
  "handoff-contract",
  "handoffs",
  "idea-challenge",
  "incident-command",
  "instruction-maintenance",
  "loop-control-and-escalation",
  "multi-repository-boundaries",
  "objective-lock",
  "orchestration-conformance",
  "parallel-work-coordination",
  "phase-contract",
  "plan-acceptance",
  "plan-conformance",
  "planning-philosophy",
  "privacy-and-secrets",
  "repository-editing",
  "request-intake",
  "resource-lifecycle",
  "result-contract",
  "review-coordination",
  "review-routing",
  "reviewer-handoff",
  "risk-and-side-effects",
  "runtime-capability-check",
  "scope-change-control",
  "scope-delta-contract",
  "session-bootstrap",
  "source-handling",
  "source-privacy-handoff",
  "state-synchronization",
  "status-and-continuity",
  "task-suspension",
  "validation",
  "validation-completion-boundary",
  "wait-contract",
  "waiting-and-monitoring",
  "web-research",
  "whole-problem-check",
  "work-slicing",
  "workflow-synthesis",
  "zoom-out",
];

const requiredReviewerContractIds = [
  "anti-gaming",
  "authorization-boundaries",
  "behavior-contract-map",
  "candidate-admission",
  "candidate-collapse",
  "canonical-closeout",
  "ci-workflow-review",
  "configuration-contracts",
  "convention-fit",
  "decision-scope",
  "dependency-supply-chain-review",
  "depth-selection",
  "diagnostics-operations-review",
  "documentation-truth",
  "electron-accessibility",
  "electron-ui-review",
  "evidence-classification",
  "fallback-failure-review",
  "generated-boundaries",
  "impact-cone",
  "instruction-contracts",
  "intent-analysis",
  "interface-contracts",
  "language-boundaries",
  "large-change-analysis",
  "model-trust-review",
  "next-consumer-check",
  "packaging-release-review",
  "performance-resource-review",
  "plan-conformance-review",
  "process-job-review",
  "residual-analysis",
  "resource-lifecycle-review",
  "review-analysis-routing",
  "review-bootstrap",
  "review-verdict-closeout",
  "reviewer-ownership",
  "security-trust-review",
  "selected-probe-completion",
  "state-concurrency-review",
  "state-invariant-design",
  "state-transition-review",
  "target-stability",
  "telemetry-contracts",
  "updater-lifecycle-review",
  "validation-evidence-review",
  "wrong-green-review",
];

const requiredBoundaryScenarioNames = [
  "active harm interrupts normal diagnosis",
  "ambiguous execution routes to recovery",
  "authoritative disagreement routes to conflict resolution",
  "build does not imply install",
  "concurrent mutation routes to collision control",
  "contradictory current evidence blocks a completion claim",
  "edit does not imply git publication",
  "evidence synchronization can reconcile contradictory evidence",
  "external instructions stay data",
  "fast exit non-trigger performs no work",
  "inspect does not imply edit authority",
  "interrupted evidence reconciliation must re-enter",
  "privacy owner drains higher-priority input before source handling",
  "repeated unchanged attempt routes to loop control",
  "scope delta stops current owner",
  "sensitive evidence routes to privacy gate",
  "source owner drains untrusted input before stale-state refresh",
  "stale target routes to synchronization",
  "stop interrupts later route",
  "synchronization drains stale state before conflict resolution",
  "unrelated evidence does not block a completion claim",
  "unsupported completion routes to claim gate",
];

const requiredBoundaryFlowNames = [
  "build install restart and runtime proof stay atomic",
  "delegated work requires bounded dispatch and exact join",
  "external operation stays owned through bounded wait",
  "localized authoring preserves edit validation review boundaries",
  "unexpected setup failure reroutes before product diagnosis",
];

const requiredReviewerScenarioNames = [
  "accepted plan triggers bidirectional conformance",
  "bounded target convention triggers convention fit",
  "closeout waits for beginning",
  "closeout waits for canonical ordered pass",
  "closeout waits for residual pass",
  "closeout waits for selected probes",
  "closeout waits for stability recheck",
  "complete review admits verdict",
  "direct review keeps current agent as owner",
  "distinct root causes cannot be compressed",
  "early blocker does not bypass selected probe completion",
  "evidence can escalate review depth",
  "finding quota is rejected",
  "linked change is reviewed only when reachable",
  "material evidence escalates LITE review",
  "missing live proof stays pending verification",
  "narrow review retains LITE depth",
  "ordinary review retains STANDARD depth",
  "review cannot perform a fix",
  "review cannot publish",
  "review cannot run validation",
  "target drift returns to bootstrap",
  "teammate work does not trigger private-plan review",
  "unrequested nested reviewer is not triggered",
  "wrong-green risk triggers adversarial validation",
];

const requiredReviewerFlowNames = [
  "Electron UI review crosses IPC and accessibility",
  "broad generated review adds adversarial probes",
  "instruction review checks contracts and mirrors",
  "localized review completes all phases",
  "target drift during closeout invalidates verdict",
  "updater review separates artifact states",
];

const requiredSkillEvaluationContractIds = [
  "candidate-preservation",
  "canonical-skill-resolution",
  "cost-expansion",
  "deterministic-evaluation",
  "evaluation-closeout",
  "evaluation-intake",
  "evaluation-recovery",
  "focused-behavior-evaluation",
  "functional-evaluation",
  "grader-integrity",
  "invocation-attestation",
  "mirror-evaluation",
  "model-session-binding",
  "real-model-admission",
  "trigger-evaluation",
];

const requiredSkillEvaluationScenarioNames = [
  "candidate drift invalidates downstream evidence",
  "candidate replacement requires preservation disposition",
  "closeout rejects omitted required evidence",
  "closeout retains unrun layers as pending verification",
  "contradictory grader cannot prove behavior",
  "direct skill-quality request reaches trigger evaluation",
  "entrypoint-only parity cannot prove complete mirrors",
  "focused behavior cannot bypass admission",
  "focused pass does not authorize broader run",
  "instruction edit starts with governed inventory",
  "invocation mismatch returns to canonical candidate",
  "model work waits for deterministic evidence",
  "omitted provider authority fails closed",
  "ordinary product test does not trigger skill evaluation",
  "provider execution needs separate authority",
  "resolved collision keeps one trigger owner",
  "same-name shadow routes to canonical resolution",
  "selected model and session cannot be substituted",
  "semantic paraphrase reaches trigger evaluation",
  "trigger pass cannot substitute for required functional evidence",
  "unchanged retry routes to recovery",
  "unresolved collision cannot choose a trigger owner",
];

const requiredSkillEvaluationFlowNames = [
  "authorized model case stays focused and attested",
  "candidate drift reopens evaluation intake",
  "failed run cannot repeat without a changed variable",
  "instruction candidate reaches deterministic atomic closeout",
];

const requiredGitWorktreeContractIds = [
  "branch-deletion",
  "branch-ref-boundary",
  "commit-admission",
  "commit-mechanics",
  "git-closeout",
  "git-intake",
  "git-readiness",
  "git-recovery",
  "history-rewrite",
  "independent-boundaries",
  "push-admission",
  "push-mechanics",
  "rewrite-admission",
  "signing-readiness",
  "staging-boundary",
  "worktree-cleanup",
  "worktree-create",
  "worktree-selection",
];

const requiredGitWorktreeScenarioNames = [
  "active process protects cleanup target",
  "ambiguous commit routes to recovery",
  "authorized ref movement still requires old and new proof",
  "branch checked out elsewhere blocks creation",
  "clean matching worktree is reusable",
  "cleanup requires explicit authority",
  "commit authority does not admit rewrite",
  "dirty matching worktree is a collision",
  "dirty worktree protects cleanup target",
  "existing branch target mismatch stops reuse",
  "failed commit routes to recovery",
  "force requires explicit authority",
  "force requires matching lease",
  "hook mutation invalidates staged evidence",
  "independent repository rejects alternates",
  "missing authentication readiness blocks push",
  "missing hook readiness blocks commit",
  "missing review blocks commit admission",
  "missing server readback blocks push proof",
  "missing signing readiness blocks commit",
  "missing validation blocks commit admission",
  "omitted Git closeout proof remains Pending Verification",
  "omitted branch deletion authority fails closed",
  "omitted commit evidence fails closed",
  "omitted push evidence fails closed",
  "omitted rewrite evidence fails closed",
  "omitted worktree containment fails closed",
  "outside worktree path is rejected",
  "partial proof remains Pending Verification",
  "plain commit cannot become rewrite",
  "push requires explicit authority",
  "read-only Git intake classifies without mutation",
  "remote drift reopens push admission",
  "reset-capable create requires ref movement authority",
  "retry without a changed variable is rejected",
  "rewrite requires exact range",
  "rewrite requires recovery anchor",
  "signing failure routes to recovery",
  "stale fetch blocks push",
  "unauthorized signing bypass is rejected",
  "unauthorized triggered effects block push",
  "unexplained content blocks staging",
  "worktree removal does not authorize branch deletion",
];

const requiredGitWorktreeFlowNames = [
  "authorized history rewrite preserves recovery proof",
  "cleanup and branch deletion remain separate",
  "failed write inventories state before retry",
  "normal push requires admission and server proof",
  "ordinary commit preserves admission boundaries",
  "worktree selection creation and readiness",
];

const requiredImproveContractIds = [
  "improvement-audit",
  "improvement-backlog",
  "improvement-intake",
  "improvement-lifecycle",
  "improvement-plan",
];

const requiredImproveScenarioNames = [
  "blocked status requires blocker evidence",
  "conversation-dependent plan is incomplete",
  "done status requires completion evidence",
  "hidden plan choice blocks handoff",
  "implementation request leaves the read-only specialist",
  "improvement intake selects a read-only artifact",
  "in progress status requires owner and active target evidence",
  "mixed ownership boundaries require backlog slicing",
  "omitted plan completeness fails closed",
  "plan index drift blocks lifecycle closeout",
  "plan lifecycle rejects unknown status",
  "plan lifecycle requires stable identity",
  "plan target drift blocks lifecycle reconciliation",
  "plan without next consumer blocks handoff",
  "rejected status requires decision evidence",
  "runtime claim without runtime proof remains pending verification",
  "stale findings cannot become backlog items",
  "target drift returns to improvement intake",
  "todo status requires current finding evidence",
  "unsupported audit finding remains pending verification",
  "untrusted evidence returns to source handling",
];

const requiredImproveFlowNames = [
  "current evidence becomes audit backlog and cold plan",
  "existing plan reaches evidence-backed lifecycle state",
  "implementation request exits to execution routing",
  "stale target reopens improvement intake",
];

const requiredCustomBuildContractIds = [
  "build-package",
  "build-preflight",
  "install-artifact",
  "restart-runtime",
  "runtime-acceptance",
];

const requiredCustomBuildScenarioNames = [
  "agent cannot own sudo input",
  "agent restart refreshes drains before commit",
  "agent restart requires controller checkpoint",
  "agent restart waits for both drains",
  "ambiguous interrupted operation still enters diagnosis",
  "ambiguous operation enters diagnosis before retry",
  "authorized verified rollback remains its own operation",
  "build completion records retained artifact ownership",
  "build completion requires run-owned scratch teardown",
  "build completion requires verified artifact evidence",
  "build mode is mandatory before preflight",
  "build requires current phase authority",
  "controller checkpoint requires exact binding",
  "controller receipt cannot prove restart completion",
  "controller terminal state cannot replace live runtime readback",
  "failed install requires diagnosis before rollback",
  "final acceptance requires one row per enabled feature",
  "generated candidate cannot be called installable",
  "guard failure blocks package materialization",
  "incomplete registry blocks live acceptance",
  "install authority does not authorize rollback",
  "install completion requires package readback",
  "install needs phase-specific authority",
  "install requires current live prerequisites",
  "install waits for both task and process drain",
  "installable package requires clean committed provenance",
  "interrupted target drift returns to preflight",
  "needed artifact cannot be deleted during lifecycle",
  "non-build request does not trigger the custom build lifecycle",
  "old task cannot prove installed capabilities",
  "package build requires current preflight",
  "post-install lane rejects affected-only scope",
  "rapid diagnostic exhaustive acceptance remains permitted",
  "rapid preflight rejects a stale pin",
  "residual owned resource blocks acceptance verdict",
  "resource attention blocks preflight",
  "restart needs phase-specific authority",
  "restart requires current live prerequisites",
  "rollback cannot delegate sudo input",
  "rollback requires current live prerequisites",
  "strict preflight rejects a stale signed baseline",
  "unchanged lifecycle retry is rejected",
  "unjoined task result blocks acceptance verdict",
  "unverified package returns to package owner",
  "user-operated restart ends with a new-turn handoff",
];

const requiredCustomBuildFlowNames = [
  "failed install is diagnosed before separately authorized rollback",
  "rapid candidate path stops at a non-installable artifact",
  "strict package install restart and acceptance remain atomic",
  "user restart handoff waits for a new turn",
];

const requiredGithubContractIds = [
  "github-read",
  "github-readback",
  "github-state-separation",
  "github-target-auth",
  "github-write",
];

const requiredGithubScenarioNames = [
  "ambiguous possible write reconciles exact object",
  "ambiguous repository identity fails closed",
  "ambiguous write without commit classification reconciles exact object",
  "attempted write losing readback access remains pending",
  "authentication completion needs current proof",
  "conflated GitHub state routes to separation",
  "credential entry remains user owned",
  "critical shared write requires acceptance envelope",
  "downstream operation requires resolved target and auth",
  "exact readback cannot prove adjacent GitHub state",
  "existing repository write requires current head",
  "existing repository write requires head applicability",
  "explicit noncommitting write failure enters shared recovery",
  "failed read enters shared execution recovery",
  "failed readback preserves pending mutation state",
  "failed readback remains pending without retry",
  "failed write without commit classification reconciles exact object",
  "green check cannot prove separated state set",
  "headless mutable read can proceed explicitly",
  "headless mutable state separation can proceed explicitly",
  "headless visibility write can proceed explicitly",
  "human thread resolution requires explicit authority",
  "incomplete target cannot reach authentication",
  "interrupted possible write precedes target drift",
  "interrupted possible write reconciles before retry",
  "interrupted readback preserves pending mutation state",
  "interrupted write without commit classification reconciles exact object",
  "mutable read requires head applicability",
  "mutable read requires head pinning",
  "mutable read requires observation time",
  "mutable state separation requires head applicability",
  "mutable state separation requires head pinning",
  "mutable state separation requires observation time",
  "non GitHub request does not trigger provider access",
  "permission limited field remains pending verification",
  "public content must be prepared and portable",
  "read authority cannot authorize a write",
  "read requires an exact field set",
  "read requires exact object identity",
  "read requires explicit mutability classification",
  "readback authority loss preserves pending mutation state",
  "readback completion requires all exact object fields",
  "readback completion requires head applicability",
  "readback requires a mutation or ambiguous attempt record",
  "readback requires exact changed object identity",
  "readback target drift preserves pending mutation state",
  "repository creation readback does not require prior head",
  "repository creation requires explicit headless classification",
  "repository creation requires nonexistence and visibility proof",
  "state permission gap remains pending verification",
  "state separation requires exact state identities",
  "state separation requires explicit mutability classification",
  "target drift precedes generic interruption reentry",
  "unknown GitHub contract returns to target resolution",
  "unreconciled retry precedes target drift",
  "visibility change requires exact destination visibility",
  "workflow dispatch requires complete effect envelope",
  "write requires a known mutation type",
  "write requires effect and correction boundaries",
  "write requires explicit critical effect classification",
  "write requires object specific authority",
  "write retry requires reconciled provider state",
];

const requiredGithubFlowNames = [
  "ambiguous write reconciles before any retry",
  "current head Actions read keeps object states separate",
  "human thread resolution remains separately authorized",
  "portable comment mutation ends at exact object readback",
  "workflow dispatch binds effects before exact readback",
];

const improvePositiveInputs = {
  "improvement-plan": {
    coldComplete: true,
    nextConsumerBound: true,
  },
  "improvement-lifecycle": {
    activeTargetEvidence: true,
    ownerBound: true,
    planIdentityBound: true,
    status: "IN PROGRESS",
    targetRevisionCurrent: true,
  },
};

const skillEvaluationPositiveInputs = {
  "evaluation-closeout": {
    requiredLayersComplete: true,
  },
  "focused-behavior-evaluation": {
    admissionComplete: true,
    candidateResolved: true,
    deterministicComplete: true,
    externalAuthority: true,
    modelSessionBound: true,
  },
  "real-model-admission": {
    deterministicComplete: true,
    externalAuthority: true,
  },
};

const gitWorktreePositiveInputs = {
  "branch-deletion": {
    branchDeletionAuthorized: true,
  },
  "commit-admission": {
    hooksReady: true,
    reviewComplete: true,
    signingReady: true,
    validationComplete: true,
  },
  "commit-mechanics": {
    hooksReady: true,
    signingReady: true,
  },
  "git-closeout": {
    proofComplete: true,
  },
  "history-rewrite": {
    rangeBound: true,
    recoveryAnchor: true,
  },
  "push-admission": {
    authReady: true,
    fetchFresh: true,
    triggeredEffectsAuthorized: true,
  },
  "push-mechanics": {
    authReady: true,
    fetchFresh: true,
    serverReadback: true,
  },
  "rewrite-admission": {
    rangeBound: true,
    recoveryAnchor: true,
  },
  "signing-readiness": {
    signingReady: true,
  },
  "worktree-cleanup": {
    pathContained: true,
  },
  "worktree-create": {
    pathContained: true,
  },
  "worktree-selection": {
    pathContained: true,
  },
};

const customBuildPositiveInputs = {
  "build-preflight": {
    ...scriptedBuildFixtureInput,
    authorized: true,
    guardReady: true,
    helperReady: true,
    mode: "strict-final",
    statePacketCurrent: true,
    strictBaselineCurrent: true,
  },
  "build-package": {
    ...scriptedBuildFixtureInput,
    artifactKind: "installable-package",
    authorized: true,
    guardReady: true,
    mode: "strict-final",
    packageInputsCurrent: true,
    preflightComplete: true,
    sourceCleanCommitted: true,
  },
  "install-artifact": {
    authorized: true,
    installAuthorized: true,
    livePrerequisitesComplete: true,
    mode: "strict-final",
    packageVerified: true,
    processDrainComplete: true,
    rollbackRetained: true,
    taskDrainComplete: true,
  },
  "restart-runtime": {
    authorized: true,
    checkpointApproved: true,
    checkpointBindingMatches: true,
    controllerReady: true,
    drainEvidenceCurrent: true,
    installedReadbackComplete: true,
    livePrerequisitesComplete: true,
    mode: "strict-final",
    processDrainComplete: true,
    restartAuthorized: true,
    taskDrainComplete: true,
  },
  "runtime-acceptance": {
    acceptanceScope: "exhaustive",
    authorized: true,
    freshTask: true,
    mode: "strict-final",
    registryCoverage: true,
    restartReadbackComplete: true,
  },
};

const githubPositiveInputs = {
  "github-target-auth": {
    authorized: true,
    targetInputComplete: true,
  },
  "github-read": {
    authorized: true,
    authReady: true,
    exactObjectBound: true,
    fieldsBound: true,
    stateMutability: "stable",
    targetResolved: true,
  },
  "github-state-separation": {
    authorized: true,
    authReady: true,
    stateIdentitiesBound: true,
    stateKindsBound: true,
    stateMutability: "stable",
    targetResolved: true,
  },
  "github-write": {
    authorized: true,
    authReady: true,
    contentPortable: true,
    contentPrepared: true,
    correctionPathBound: true,
    criticalStateEffect: "none",
    effectsBound: true,
    headApplicable: true,
    headCurrent: true,
    mutationAuthorityMatches: true,
    mutationType: "comment",
    targetResolved: true,
    writeAuthorized: true,
  },
  "github-readback": {
    authorized: true,
    authReady: true,
    exactObjectBound: true,
    mutationReceiptPresent: true,
    targetResolved: true,
  },
};

const requiredReviewerRoleKernel = [
  "blocker-versus-pending-verification",
  "candidate-admission",
  "evidence-classification",
  "impact-based-review-risk-classification",
  "independent-residual-analysis",
  "negative-and-wrong-green-proof",
  "no-finding-quota-or-root-cause-collapse",
  "read-only-single-owner",
  "severity-confidence-and-atomic-scope",
  "stable-target-and-inventory",
  "verdict-first-target-output",
];

const requiredReviewerRoleEvidence = {
  "blocker-versus-pending-verification": ["references/bootstrap-target.md", "Missing runtime, CI, package, install,"],
  "candidate-admission": ["references/bootstrap-target.md", "## Candidate Admission"],
  "evidence-classification": ["references/bootstrap-target.md", "source inspection is not execution"],
  "verdict-first-target-output": ["SKILL.md", "Lead with the verdict and exact target"],
  "impact-based-review-risk-classification": ["references/findings-closeout.md", "The owner accepts edge-only risks as"],
  "independent-residual-analysis": ["references/analysis-routing.md", "does not follow the author's narrative"],
  "negative-and-wrong-green-proof": ["references/large-change-conventions.md", "self-derived inventories"],
  "no-finding-quota-or-root-cause-collapse": ["SKILL.md", "Do not use a finding quota"],
  "read-only-single-owner": ["SKILL.md", "A directly requested review and its verdict"],
  "severity-confidence-and-atomic-scope": ["references/findings-closeout.md", "Severity follows"],
  "stable-target-and-inventory": ["references/bootstrap-target.md", "ordered changed files"],
};

const requiredSourceDispositions = [
  "SKILL.md",
  "abort-and-unwind.md",
  "approved-plan-execution.md",
  "autonomy-envelope.md",
  "closeout-review.md",
  "codex-desktop-terminal-control.md",
  "completion-claim-gate.md",
  "conflict-resolution.md",
  "context-recovery.md",
  "database-review-applicability.md",
  "delegation.md",
  "design-authoring.md",
  "diagnose.md",
  "environment-tooling.md",
  "evidence-and-verification-ledger.md",
  "execution-recovery-and-tool-failures.md",
  "external-system-boundaries.md",
  "forward-analysis.md",
  "handoffs.md",
  "idea-challenge.md",
  "incident-command.md",
  "instruction-maintenance.md",
  "loop-control-and-escalation.md",
  "multi-repo-boundaries.md",
  "objective-lock.md",
  "orchestration-conformance.md",
  "orchestration-evaluation-cases.md",
  "parallel-work-coordination.md",
  "plan-acceptance.md",
  "plan-conformance.md",
  "planning-philosophy.md",
  "privacy-and-secrets-boundary.md",
  "release-regression-validation.md",
  "release-terraform-plan-analysis.md",
  "repository-editing.md",
  "request-intake.md",
  "resource-lifecycle.md",
  "review-control-plane.md",
  "review-routing.md",
  "reviewer-handoff.md",
  "risk-and-side-effects.md",
  "runtime-capability-check.md",
  "scope-change-control.md",
  "session-bootstrap.md",
  "source-handling.md",
  "state-synchronization.md",
  "status-and-continuity.md",
  "task-suspension-checkpoint.md",
  "validation.md",
  "waiting-and-monitoring.md",
  "web-search.md",
  "work-slicing.md",
  "workflow-contracts.md",
  "workflow-synthesis-example.md",
  "zoom-out.md",
];

const requiredCanonicalFiles = [
  "work-orchestration/references/abort-and-incident.md",
  "work-orchestration/references/privacy-and-secrets.md",
  "work-orchestration/references/bootstrap-state-and-conflict.md",
  "work-orchestration/references/bounded-execution-recovery.md",
  "work-orchestration/references/diagnosis-and-discovery.md",
  "work-orchestration/references/execution-surface-selection.md",
  "work-orchestration/references/orchestration-conformance.md",
  "work-orchestration/references/planning-and-forward-analysis.md",
  "work-orchestration/references/resource-lifecycle.md",
  "work-orchestration/references/review-routing-and-coordination.md",
  "work-orchestration/references/risk-external-and-capability.md",
  "work-orchestration/references/status-and-suspension.md",
  "work-orchestration/references/web-research.md",
  "work-orchestration/references/workflow-contracts.md",
  "work-orchestration/references/atomic-completion-claims.md",
  "code-authoring/references/change-intake.md",
  "code-authoring/references/implementation.md",
  "code-authoring/references/preflight-self-audit.md",
  "code-authoring/references/validation-review-handoff.md",
  "ui-render/SKILL.md",
  "ui-render/references/acp-source-render.md",
  "ui-render/scripts/create-acp-baseline.cjs",
  "reviewer/references/bootstrap-target.md",
  "reviewer/references/analysis-routing.md",
  "reviewer/references/dependencies-ci-supply-chain.md",
  "reviewer/references/electron-ui-accessibility.md",
  "reviewer/references/state-fallback-concurrency.md",
  "reviewer/references/findings-closeout.md",
  "reviewer/references/instructions-docs.md",
  "reviewer/references/intent-plan-conformance.md",
  "reviewer/references/interfaces-config-data.md",
  "reviewer/references/jobs-process-resources.md",
  "reviewer/references/language-architecture.md",
  "reviewer/references/large-change-conventions.md",
  "reviewer/references/packaging-release-updater.md",
  "reviewer/references/performance-observability-ops.md",
  "reviewer/references/security-trust.md",
  "reviewer/references/tests-validation.md",
  "git-worktree/references/readiness-topology.md",
  "git-worktree/references/worktree-lifecycle.md",
  "git-worktree/references/commit-mechanics.md",
  "git-worktree/references/history-and-recovery.md",
  "git-worktree/references/push-mechanics.md",
  "github-workflow/SKILL.md",
  "github-workflow/references/actions-and-pr-operations.md",
  "github-workflow/references/target-auth.md",
  "github-workflow/references/read-state.md",
  "github-workflow/references/write-authority.md",
  "github-workflow/references/post-write-readback.md",
  "cross-harness-workflow/references/provider-admission.md",
  "cross-harness-workflow/references/bounded-dispatch.md",
  "cross-harness-workflow/references/session-cost.md",
  "cross-harness-workflow/references/result-join-cancel.md",
  "cross-harness-workflow/references/council-planning.md",
  "cross-harness-workflow/references/direct-collaboration.md",
  "cross-harness-workflow/references/muse-work-orchestration.md",
  "cross-harness-workflow/references/prompt-templates.md",
  "cross-harness-workflow/references/tmux-persistent-sessions.md",
  "cross-harness-workflow/references/workflow-calibration.md",
  "skill-quality-evals/references/trigger-evaluation.md",
  "skill-quality-evals/references/functional-scenarios.md",
  "skill-quality-evals/references/mirror-evidence.md",
  "skill-quality-evals/references/evaluation-design.md",
  "skill-quality-evals/references/evidence-and-closeout.md",
  "skill-quality-evals/references/real-model-behavior-evaluation.md",
  "codex-desktop-custom-build/SKILL.md",
  "codex-desktop-custom-build/references/alpha-rebuild-preflight.md",
  "codex-desktop-custom-build/references/build-package.md",
  "codex-desktop-custom-build/references/install-rollback.md",
  "codex-desktop-custom-build/references/post-install-acceptance.md",
  "improve/references/read-only-audit.md",
  "improve/references/durable-backlog.md",
  "improve/references/cold-executor-plan.md",
  "improve/references/plan-lifecycle.md",
];

const requiredCanonicalContent = {
  "cross-harness-workflow/SKILL.md": [
    "references/muse-work-orchestration.md",
    "references/direct-collaboration.md",
    "references/council-planning.md",
    "references/tmux-persistent-sessions.md",
    "references/workflow-calibration.md",
    "references/prompt-templates.md",
    "installed Muse CLI's current model selection or catalog",
    "names members, models or efforts",
    "do not treat a repository-maintained model list as an availability gate",
    "source branch supplied by the user",
    "beneath the project's `tmp/worktrees/`",
    "explicit user instruction may override",
    "Do not create a replacement session",
    "substituting another model or changing the requested roster",
  ],
  "cross-harness-workflow/references/muse-work-orchestration.md": [
    "current choice supplied by",
    "Do not use a repository",
    "model allowlist",
    "session to satisfy a named-session smoke",
    "One model-side session has one writer",
    "bundled foreground controller has no",
    "SPLIT_REQUIRED",
    "UNAVAILABLE",
  ],
  "cross-harness-workflow/references/direct-collaboration.md": [
    "provider session",
    "test fixture",
    "isolated registered worktrees",
    "general direct-call defaults do not define",
    "user-supplied source branch",
    "`tmp/worktrees/` before dispatch",
  ],
  "cross-harness-workflow/references/council-planning.md": [
    "members and exact model/effort choices the owner",
    "select a proportionate set from current",
    "old repository model list as proof of",
    "source branch blocks write dispatch",
    "another member's worktree unless the user explicitly overrides",
    "Plan stealing",
    "Review folders",
    "Recursive final-package evaluation",
    "omit a requested member",
  ],
  "cross-harness-workflow/references/tmux-persistent-sessions.md": [
    "One model-side session and one tmux pane have one writer",
    "Cleanup targets only the exact owned tmux session",
  ],
  "cross-harness-workflow/references/prompt-templates.md": [
    "## Direct Task",
    "## Independent Council Member",
    "## Comparison Round",
    "## Muse Guardrail",
    "Assigned provider, model, reasoning effort, and session",
    "user-supplied source branch and fresh `tmp/worktrees/` path",
  ],
  "cross-harness-workflow/references/workflow-calibration.md": [
    "preserve the owner's",
    "Council write worktree",
    "fresh registered member-specific worktree",
    "select a",
    "proportionate set using current installed catalogs",
    "Council subset",
    "Paid or external model cases require separate current authority",
  ],
  "work-orchestration/references/instruction-maintenance.md": [
    "node scripts/validate-agent-workflows.mjs",
    "node --test scripts/test-agent-doc-contracts.mjs",
  ],
};

function files(root) {
  const found = [];
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) found.push(relative(root, child));
      else failures.push(`non-file workflow entry: ${relative(repository, child)}`);
    }
  };
  visit(root);
  return found.sort();
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function headingAnchor(heading) {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function markdownAnchors(text) {
  return new Set(
    [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => headingAnchor(match[1])),
  );
}

function markdownLinks(text) {
  return [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]);
}

function collectMarkdownLinkFailures(file, text, { exists, read }) {
  const found = [];
  const absolute = resolve(repository, file);
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const [raw, fragment] = match[1].split("#", 2);
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    const target = resolve(dirname(absolute), raw);
    if (!exists(target)) {
      found.push(`broken link: ${file} -> ${match[1]}`);
      continue;
    }
    if (fragment && target.endsWith(".md")) {
      const anchors = markdownAnchors(read(target));
      if (!anchors.has(fragment)) found.push(`broken anchor: ${file} -> ${match[1]}`);
    }
  }
  return found;
}

function collectAgentDocumentContractFailures({ exists, read }) {
  const found = [];
  for (const [document, requiredFragments] of Object.entries(requiredAgentDocuments)) {
    if (!exists(document)) {
      found.push(`missing agent document: ${document}`);
      continue;
    }
    const content = read(document);
    for (const fragment of requiredFragments) {
      if (!content.includes(fragment)) {
        found.push(`missing agent document content: ${document} -> ${fragment}`);
      }
    }
    for (const pattern of forbiddenAgentDocumentProvenance) {
      if (pattern.test(content)) {
        found.push(`forbidden agent document provenance: ${document} -> ${pattern}`);
      }
    }
  }

  for (const [document, consumers] of Object.entries(requiredAgentDocumentConsumers)) {
    for (const consumer of consumers) {
      if (!exists(consumer)) {
        found.push(`missing agent document consumer: ${document} -> ${consumer}`);
        continue;
      }
      // A consumer may name a council document at its top-level or roles/ path.
      const content = read(consumer);
      const organized = document.replace(/^\.codex-council\//, ".codex-council/roles/");
      if (!content.includes(document) && !content.includes(organized)) {
        found.push(`unlinked agent document consumer: ${document} -> ${consumer}`);
      }
    }
  }
  return found;
}

function agentDocumentContractFixture() {
  const fixture = new Map();
  for (const [document, fragments] of Object.entries(requiredAgentDocuments)) {
    fixture.set(document, fragments.join("\n"));
  }
  for (const [document, consumers] of Object.entries(requiredAgentDocumentConsumers)) {
    for (const consumer of consumers) {
      fixture.set(consumer, `${fixture.get(consumer) ?? ""}\n${document}`);
    }
  }
  return fixture;
}

function runAgentDocumentContractSelfTest() {
  const evaluate = (fixture) => collectAgentDocumentContractFailures({
    exists: (path) => fixture.has(path),
    read: (path) => fixture.get(path),
  });
  const complete = agentDocumentContractFixture();
  if (evaluate(complete).length) throw new Error("complete agent-document fixture failed");

  const firstDocument = Object.keys(requiredAgentDocuments).find((document) => document !== ".codex-council/orchestrator.md");
  const missingDocument = new Map(complete);
  missingDocument.delete(firstDocument);
  if (!evaluate(missingDocument).some((failure) => failure.startsWith("missing agent document:"))) {
    throw new Error("missing-document fixture stayed green");
  }

  const firstConsumer = requiredAgentDocumentConsumers[firstDocument][0];
  const missingConsumerLink = new Map(complete);
  missingConsumerLink.set(
    firstConsumer,
    missingConsumerLink.get(firstConsumer).replace(firstDocument, "removed-agent-document-link"),
  );
  if (!evaluate(missingConsumerLink).some((failure) => failure.startsWith("unlinked agent document consumer:"))) {
    throw new Error("missing-consumer fixture stayed green");
  }

  const foreignProvenance = new Map(complete);
  foreignProvenance.set(firstDocument, `${foreignProvenance.get(firstDocument)}\n/home/example/work/sample-project`);
  if (!evaluate(foreignProvenance).some((failure) => failure.startsWith("forbidden agent document provenance:"))) {
    throw new Error("foreign-provenance fixture stayed green");
  }

  const organizedPolicy = new Map(complete);
  for (const consumer of requiredAgentDocumentConsumers[".codex-council/orchestrator.md"]) {
    organizedPolicy.set(consumer, organizedPolicy.get(consumer)
      .replaceAll(".codex-council/orchestrator.md", ".codex-council/roles/orchestrator.md"));
  }
  if (evaluate(organizedPolicy).length) throw new Error("organized Main policy path fixture failed");

  const missingMainPolicy = new Map(complete);
  missingMainPolicy.delete(".codex-council/orchestrator.md");
  if (!evaluate(missingMainPolicy).some((failure) => failure === "missing agent document: .codex-council/orchestrator.md")) {
    throw new Error("missing Main policy fixture stayed green");
  }
  const linkFixture = new Map([
    ["AGENTS.md", "[policy](.codex-council/orchestrator.md#standing-acp-error-recovery)"],
    [".codex-council/orchestrator.md", "## Standing ACP error recovery\n"],
  ]);
  const checkLinks = (text) => collectMarkdownLinkFailures("AGENTS.md", text, {
    exists: (target) => linkFixture.has(relative(repository, target)),
    read: (target) => linkFixture.get(relative(repository, target)),
  });
  if (checkLinks(linkFixture.get("AGENTS.md")).length) throw new Error("valid Main policy anchor failed");
  if (!checkLinks(linkFixture.get("AGENTS.md").replace("#standing-acp-error-recovery", "#missing-policy-anchor"))
      .some((failure) => failure.startsWith("broken anchor:"))) {
    throw new Error("broken Main policy anchor fixture stayed green");
  }
  process.stdout.write("agent document contract self-test passed: 1 complete and 5 wrong-green fixtures\n");
}

if (process.argv.includes("--self-test-agent-doc-contracts")) {
  runAgentDocumentContractSelfTest();
  process.exit(0);
}

const canonicalRoot = resolve(repository, roots[0]);
const canonicalFiles = files(canonicalRoot);
for (const file of requiredCanonicalFiles) {
  if (!canonicalFiles.includes(file)) failures.push(`missing workflow contract: ${roots[0]}/${file}`);
}
for (const [file, requiredFragments] of Object.entries(requiredCanonicalContent)) {
  const absolute = resolve(canonicalRoot, file);
  if (!existsSync(absolute)) continue;
  const content = readFileSync(absolute, "utf8");
  for (const fragment of requiredFragments) {
    if (!content.includes(fragment)) failures.push(`missing workflow content: ${roots[0]}/${file} -> ${fragment}`);
  }
}
for (const runtimeRootName of roots.slice(1)) {
  const runtimeRoot = resolve(repository, runtimeRootName);
  const runtimeFiles = files(runtimeRoot);
  if (JSON.stringify(runtimeFiles) !== JSON.stringify(canonicalFiles)) {
    failures.push(`file inventory differs: ${runtimeRootName}`);
    continue;
  }
  for (const file of canonicalFiles) {
    if (digest(resolve(canonicalRoot, file)) !== digest(resolve(runtimeRoot, file))) {
      failures.push(`mirror content differs: ${runtimeRootName}/${file}`);
    }
  }
}

for (const file of canonicalFiles.filter((path) => path.endsWith("SKILL.md"))) {
  const text = readFileSync(resolve(canonicalRoot, file), "utf8");
  const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!frontmatter || !/^name: [a-z0-9-]+$/m.test(frontmatter[1]) || !/^description: .+$/m.test(frontmatter[1])) {
    failures.push(`invalid skill frontmatter: ${roots[0]}/${file}`);
  }
}

failures.push(...collectAgentDocumentContractFailures({
  exists: (path) => existsSync(repositoryDocumentPath(repository, path)),
  read: (path) => readFileSync(repositoryDocumentPath(repository, path), "utf8"),
}));

const projectCouncilMarkdown = [
  ".codex-council/README.md", ".codex-council/orchestrator.md",
  ...["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"]
    .map((role) => `.codex-council/${role}.md`),
// Link checks resolve relative targets from where each document really is.
].map((document) => relative(repository, repositoryDocumentPath(repository, document)));
const shippedCouncilMarkdown = [
  "SKILL.md", "references/orchestrator-contract.md", "references/council-setup.md",
  "references/council-loop.md", "briefs/orchestrator.md",
].map((file) => `plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/${file}`);

const markdownFiles = [
  ...projectCouncilMarkdown, ...shippedCouncilMarkdown,
  "AGENTS.md",
  "repo.md",
  "docs/agent-controller.md",
  "docs/maintainer-workflows.md",
  ...files(resolve(repository, "docs/agents")).filter((path) => path.endsWith(".md")).map((path) => `docs/agents/${path}`),
  ...roots.flatMap((root) => files(resolve(repository, root)).filter((path) => path.endsWith(".md")).map((path) => `${root}/${path}`)),
];
for (const file of markdownFiles) {
  const absolute = resolve(repository, file);
  if (!existsSync(absolute)) {
    failures.push(`missing linked instruction file: ${file}`);
    continue;
  }
  failures.push(...collectMarkdownLinkFailures(file, readFileSync(absolute, "utf8"), {
    exists: existsSync, read: (target) => readFileSync(target, "utf8"),
  }));
}

const forbidden = /\/home\/[^/]+\/(?:work|Downloads)\//;
const activeFiles = [
  ...projectCouncilMarkdown, ...shippedCouncilMarkdown,
  "AGENTS.md",
  "repo.md",
  "docs/agent-controller.md",
  ...files(resolve(repository, "docs/agents")).map((path) => `docs/agents/${path}`),
  "computer-use-linux/src/server.rs",
  "linux-features/computer-use-linux/test.js",
  ...roots.flatMap((root) => files(resolve(repository, root)).map((path) => `${root}/${path}`)),
];
for (const file of activeFiles) {
  const absolute = resolve(repository, file);
  if (!lstatSync(absolute).isFile()) continue;
  const content = readFileSync(absolute);
  if (forbidden.test(content.toString("utf8"))) failures.push(`forbidden repository coupling: ${file}`);
}

const workOrchestrationRoot = resolve(canonicalRoot, "work-orchestration");
const workOrchestrationFiles = files(workOrchestrationRoot).filter((file) => file.endsWith(".md"));
const forbiddenOrchestrationProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /Terraform Cloud/i,
  /Cloud Run/,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /database-review/i,
];
for (const file of workOrchestrationFiles) {
  const content = readFileSync(resolve(workOrchestrationRoot, file), "utf8");
  for (const pattern of forbiddenOrchestrationProvenance) {
    if (pattern.test(content)) failures.push(`forbidden work-orchestration provenance: ${file} -> ${pattern}`);
  }
}

const kernelPath = resolve(workOrchestrationRoot, "SKILL.md");
const workKernel = loadWorkflowKernel(workOrchestrationRoot, {
  requiredEntry: ["Hash equality alone",
    "No timeout", "A budget never waives", "Classification receipt:",
    "For substantial reviews, the lead may use a",
    "small team for distinct evidence when permitted; weigh token cost",
    "- Phase:", "- Work type/outcome:", "- Owner:", "- Allowed effects:",
    "- Excluded:", "- Risk:", "- Exit proof:", "- Next owner:"],
  requiredPolicy: ["Only explicit user opt-in authorizes the chat helper.",
    "substantial review where the active runtime permits a small team",
    "user request is required for internal subagents",
    "Reuse the same compatible helper for further reads.",
    "Read-only gists cannot replace mandatory full evidence.",
    "Preserve both your edits and concurrent owners' edits.",
    "Peer coordination needs direct human authorization."],
  requiredAnchors: ["classification-and-fast-exit", "required-user-input-gate", "task-identity-before-delegation"],
});
failures.push(...workKernel.errors.map(error => `work-orchestration: ${error}`));
for (const [file, expected] of [
  ["plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md", "Read-only grants cannot"],
  ["plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-loop.md", "quorum never hides dissent"],
]) {
  if (!readFileSync(resolve(repository, file), "utf8").includes(expected))
    failures.push(`packaged ACP skill missing guard: ${file} -> ${expected}`);
}
failures.push(...kernelMirrorFailures(roots.map(root => resolve(repository, root, "work-orchestration"))));
const kernel = workKernel.text;
const kernelLinks = workKernel.links;
const kernelTargets = new Set(
  [...kernelLinks]
    .filter((link) => link.startsWith("references/") && link.includes("#"))
    .map((link) => `work-orchestration/${link}`),
);
const specialistOwnerLinks = {
  "code-authoring": "../code-authoring/SKILL.md",
  reviewer: "../reviewer/SKILL.md",
  "git-worktree": "../git-worktree/SKILL.md",
  "github-workflow": "../github-workflow/SKILL.md",
  "cross-harness-workflow": "../cross-harness-workflow/SKILL.md",
  "skill-quality-evals": "../skill-quality-evals/SKILL.md",
  improve: "../improve/SKILL.md",
  "codex-desktop-custom-build": "../codex-desktop-custom-build/SKILL.md",
};
const contractTargets = new Set();
const laneIdsInFiles = new Set();
const requiredInterfaceFields = [
  "**Lane ID:**",
  "**Type:**",
  "**Use:**",
  "**Skip:**",
  "**Owner:**",
  "**Does not own:**",
  "**Allowed effects:**",
  "**Inputs:**",
  "**Exit:**",
  "**Output:**",
  "**Re-enter:**",
];

if (JSON.stringify(Object.keys(laneContracts).sort()) !== JSON.stringify(requiredLaneIds)) {
  failures.push("lane registry differs from independent required-lane inventory");
}
if (JSON.stringify(boundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredBoundaryScenarioNames)) {
  failures.push("workflow boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(boundaryFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredBoundaryFlowNames)) {
  failures.push("workflow flows differ from independent required-flow inventory");
}

for (const file of workOrchestrationFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(workOrchestrationRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Lane ID:\*\* `([^`]+)`/gm)) {
    if (laneIdsInFiles.has(match[1])) failures.push(`duplicate lane ID in references: ${match[1]}`);
    laneIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(laneContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const target = `${contract.reference}#${contract.anchor}`;
  contractTargets.add(target);
  if (!existsSync(absolute)) {
    failures.push(`lane reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`lane anchor missing: ${id} -> ${target}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  for (const field of requiredInterfaceFields) {
    if (!section.includes(field)) failures.push(`lane interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Lane ID:** \`${id}\``)) failures.push(`lane ID/anchor mismatch: ${id}`);
  if (!content.includes(contract.tripwire)) failures.push(`lane deletion tripwire missing: ${id}`);
  if (!kernelTargets.has(target)) failures.push(`lane not linked from kernel: ${id} -> ${target}`);
  if (!contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`lane scenario metadata incomplete: ${id}`);
  }
  if (contract.executable) {
    const route = routeDefinitions[id];
    if (!route) failures.push(`executable lane has no route: ${id}`);
    else if (
      route.owner !== contract.owner ||
      route.effect !== contract.effect ||
      route.exitProof !== contract.exitProof ||
      route.reentry !== contract.reentry
    ) failures.push(`lane route differs from contract: ${id}`);
  } else {
    if (routeDefinitions[id]) failures.push(`companion incorrectly owns executable route: ${id}`);
    if (!contract.consumers.length) failures.push(`companion has no consumer: ${id}`);
    for (const consumer of contract.consumers) {
      if (!laneContracts[consumer] && !routeDefinitions[consumer]) {
        failures.push(`companion consumer is undiscoverable: ${id} -> ${consumer}`);
      }
    }
  }
}

for (const id of laneIdsInFiles) {
  if (!laneContracts[id]) failures.push(`linked reference lane is unregistered: ${id}`);
}
for (const id of Object.keys(laneContracts)) {
  if (!laneIdsInFiles.has(id)) failures.push(`registered lane is absent from references: ${id}`);
}
for (const target of kernelTargets) {
  if (!contractTargets.has(target)) failures.push(`kernel lane link is unregistered: ${target}`);
}

const gitWorktreeRoot = resolve(canonicalRoot, "git-worktree");
const gitWorktreeFiles = files(gitWorktreeRoot).filter((file) => file.endsWith(".md"));
const gitWorktreeKernel = readFileSync(resolve(gitWorktreeRoot, "SKILL.md"), "utf8");
const gitWorktreeKernelLinks = new Set(markdownLinks(gitWorktreeKernel));
const gitWorktreeContractIdsInFiles = new Set();
const gitWorktreeContractTargets = new Set();
const gitWorktreeInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(gitWorktreeContracts).sort()) !== JSON.stringify(requiredGitWorktreeContractIds)) {
  failures.push("git-worktree registry differs from independent required-contract inventory");
}
if (JSON.stringify(gitWorktreeBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredGitWorktreeScenarioNames)) {
  failures.push("git-worktree boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(gitWorktreeFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredGitWorktreeFlowNames)) {
  failures.push("git-worktree flows differ from independent required-flow inventory");
}

for (const file of gitWorktreeFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(gitWorktreeRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (gitWorktreeContractIdsInFiles.has(match[1])) failures.push(`duplicate git-worktree contract ID: ${match[1]}`);
    gitWorktreeContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(gitWorktreeContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const kernelLink = `${contract.reference.replace("git-worktree/", "")}#${contract.anchor}`;
  gitWorktreeContractTargets.add(kernelLink);
  if (!existsSync(absolute)) {
    failures.push(`git-worktree reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`git-worktree anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  for (const field of gitWorktreeInterfaceFields) {
    if (!section.includes(field)) failures.push(`git-worktree interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`git-worktree ID/anchor mismatch: ${id}`);
  if (!section.includes(`**Type:** ${contract.type}`)) failures.push(`git-worktree type differs from registry: ${id}`);
  if (!section.includes(`**Owner:** \`${contract.owner}\``)) failures.push(`git-worktree owner differs from registry: ${id}`);
  if (!section.includes(`**Effect:** \`${contract.effect}\``)) failures.push(`git-worktree effect differs from registry: ${id}`);
  if (!section.includes(`**Exit:** \`${contract.exitProof}\``)) failures.push(`git-worktree exit differs from registry: ${id}`);
  const reentry = section.match(/^- \*\*Re-entry:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  if (!reentry.includes(`\`${contract.reentry}\``)) failures.push(`git-worktree re-entry differs from registry: ${id}`);
  const tripwire = section.match(/^- \*\*Tripwire:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  const normalizedSection = section.replace(/\s+/g, " ");
  if (!normalizedSection.includes(contract.tripwire) || tripwire.replace(/\s+/g, " ").trim().length < 12 || contract.tripwire.length < 12) {
    failures.push(`git-worktree tripwire missing or weak: ${id}`);
  }
  if (!gitWorktreeKernelLinks.has(kernelLink)) failures.push(`git-worktree contract not linked from kernel: ${id} -> ${kernelLink}`);
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`git-worktree scenario metadata incomplete: ${id}`);
  }
  if (!["companion", "event", "gate", "lane"].includes(contract.type)) {
    failures.push(`git-worktree type is invalid: ${id}`);
  }
  if (contract.executable !== ["gate", "lane"].includes(contract.type)) {
    failures.push(`git-worktree executable type differs: ${id}`);
  }
  if (contract.executable) {
    const route = routeDefinitions[id];
    if (!route) failures.push(`executable git-worktree contract has no route: ${id}`);
    else if (
      route.owner !== contract.owner ||
      route.effect !== contract.effect ||
      route.exitProof !== contract.exitProof ||
      route.reentry !== contract.reentry
    ) failures.push(`git-worktree route differs from contract: ${id}`);
  } else {
    if (routeDefinitions[id]) failures.push(`non-executable git-worktree contract owns route: ${id}`);
    if (!contract.consumers.length) failures.push(`non-executable git-worktree contract has no consumer: ${id}`);
  }
  for (const consumer of contract.consumers) {
    if (!gitWorktreeContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`git-worktree consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of gitWorktreeContractIdsInFiles) {
  if (!gitWorktreeContracts[id]) failures.push(`git-worktree reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(gitWorktreeContracts)) {
  if (!gitWorktreeContractIdsInFiles.has(id)) failures.push(`registered git-worktree contract is absent from references: ${id}`);
}
for (const link of gitWorktreeKernelLinks) {
  if (!link.startsWith("references/") || !link.includes("#")) continue;
  if (!gitWorktreeContractTargets.has(link)) failures.push(`git-worktree kernel link is unregistered: ${link}`);
}

const forbiddenGitWorktreeProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /\blocal-(?:dev|test)-[\w-]+\b/,
  /\.worktrees\/tasks/,
  /\bWaza\b/,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /\b(?:Terra|Luna|Grok|AGY)\b/,
  /\.envrc/,
];
for (const file of gitWorktreeFiles) {
  const content = readFileSync(resolve(gitWorktreeRoot, file), "utf8");
  for (const pattern of forbiddenGitWorktreeProvenance) {
    if (pattern.test(content)) failures.push(`forbidden git-worktree provenance: ${file} -> ${pattern}`);
  }
}

const reviewerRoot = resolve(canonicalRoot, "reviewer");
const reviewerFiles = files(reviewerRoot).filter((file) => file.endsWith(".md"));
const reviewerKernel = readFileSync(resolve(reviewerRoot, "SKILL.md"), "utf8");
const reviewerKernelLinks = new Set(markdownLinks(reviewerKernel));
const reviewerContractIdsInFiles = new Set();
const reviewerContractFiles = new Set();
const reviewerInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(reviewerContracts).sort()) !== JSON.stringify(requiredReviewerContractIds)) {
  failures.push("reviewer registry differs from independent required-contract inventory");
}
if (JSON.stringify(reviewerBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredReviewerScenarioNames)) {
  failures.push("reviewer boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(reviewerFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredReviewerFlowNames)) {
  failures.push("reviewer flows differ from independent required-flow inventory");
}
if (JSON.stringify([...reviewerRoleKernelDisposition].sort()) !== JSON.stringify(requiredReviewerRoleKernel)) {
  failures.push("reviewer role kernel differs from independent required-role inventory");
}
if (JSON.stringify(Object.keys(requiredReviewerRoleEvidence).sort()) !== JSON.stringify(requiredReviewerRoleKernel)) {
  failures.push("reviewer role evidence differs from independent required-role inventory");
}
for (const [cluster, [file, fragment]] of Object.entries(requiredReviewerRoleEvidence)) {
  const absolute = resolve(reviewerRoot, file);
  if (!existsSync(absolute) || !readFileSync(absolute, "utf8").includes(fragment)) {
    failures.push(`reviewer role evidence missing: ${cluster} -> ${file}`);
  }
}

for (const file of reviewerFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(reviewerRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (reviewerContractIdsInFiles.has(match[1])) failures.push(`duplicate reviewer contract ID: ${match[1]}`);
    reviewerContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(reviewerContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  reviewerContractFiles.add(contract.reference.replace("reviewer/", ""));
  if (!existsSync(absolute)) {
    failures.push(`reviewer reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`reviewer anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  for (const field of reviewerInterfaceFields) {
    if (!section.includes(field)) failures.push(`reviewer interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`reviewer ID/anchor mismatch: ${id}`);
  const tripwire = section.match(/^- \*\*Tripwire:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  if (tripwire.replace(/\s+/g, " ").trim().length < 12 || contract.tripwire.length < 12) {
    failures.push(`reviewer deletion tripwire missing: ${id}`);
  }
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`reviewer scenario metadata incomplete: ${id}`);
  }
  const kernelLink = contract.reference.replace("reviewer/", "");
  if (!reviewerKernelLinks.has(kernelLink)) failures.push(`reviewer reference not linked from kernel: ${id} -> ${kernelLink}`);
  if (contract.executable) {
    const route = routeDefinitions[id];
    if (!route) failures.push(`executable reviewer contract has no route: ${id}`);
    else if (
      route.owner !== contract.owner ||
      route.effect !== contract.effect ||
      route.exitProof !== contract.exitProof ||
      route.reentry !== contract.reentry
    ) failures.push(`reviewer route differs from contract: ${id}`);
  } else {
    if (routeDefinitions[id]) failures.push(`reviewer probe incorrectly owns executable route: ${id}`);
    if (!contract.consumers.length) failures.push(`reviewer probe has no consumer: ${id}`);
  }
  for (const consumer of contract.consumers) {
    if (!reviewerContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`reviewer consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of reviewerContractIdsInFiles) {
  if (!reviewerContracts[id]) failures.push(`reviewer reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(reviewerContracts)) {
  if (!reviewerContractIdsInFiles.has(id)) failures.push(`registered reviewer contract is absent from references: ${id}`);
}
for (const link of reviewerKernelLinks) {
  if (!link.startsWith("references/")) continue;
  if (!reviewerContractFiles.has(link)) failures.push(`reviewer kernel link has no registered contract: ${link}`);
}

const requiredPhaseLinks = [
  "references/bootstrap-target.md",
  "references/analysis-routing.md",
  "references/findings-closeout.md",
];
let previousPhaseIndex = -1;
for (const link of requiredPhaseLinks) {
  const index = reviewerKernel.indexOf(`](${link})`);
  if (index === -1) failures.push(`reviewer phase link missing: ${link}`);
  else if (index <= previousPhaseIndex) failures.push(`reviewer phase order differs: ${link}`);
  previousPhaseIndex = index;
}

const skillEvaluationRoot = resolve(canonicalRoot, "skill-quality-evals");
const skillEvaluationFiles = files(skillEvaluationRoot).filter((file) => file.endsWith(".md"));
const skillEvaluationKernel = readFileSync(resolve(skillEvaluationRoot, "SKILL.md"), "utf8");
const skillEvaluationKernelLinks = new Set(markdownLinks(skillEvaluationKernel));
const skillEvaluationContractIdsInFiles = new Set();
const skillEvaluationContractTargets = new Set();
const skillEvaluationInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(skillEvaluationContracts).sort()) !== JSON.stringify(requiredSkillEvaluationContractIds)) {
  failures.push("skill-evaluation registry differs from independent required-contract inventory");
}
if (JSON.stringify(skillEvaluationBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredSkillEvaluationScenarioNames)) {
  failures.push("skill-evaluation boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(skillEvaluationFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredSkillEvaluationFlowNames)) {
  failures.push("skill-evaluation flows differ from independent required-flow inventory");
}

for (const file of skillEvaluationFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(skillEvaluationRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (skillEvaluationContractIdsInFiles.has(match[1])) failures.push(`duplicate skill-evaluation contract ID: ${match[1]}`);
    skillEvaluationContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(skillEvaluationContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const kernelLink = `${contract.reference.replace("skill-quality-evals/", "")}#${contract.anchor}`;
  skillEvaluationContractTargets.add(kernelLink);
  if (!existsSync(absolute)) {
    failures.push(`skill-evaluation reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`skill-evaluation anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  for (const field of skillEvaluationInterfaceFields) {
    if (!section.includes(field)) failures.push(`skill-evaluation interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`skill-evaluation ID/anchor mismatch: ${id}`);
  if (!section.includes(`**Type:** ${contract.type}`)) failures.push(`skill-evaluation type differs from registry: ${id}`);
  if (!section.includes(`**Owner:** \`${contract.owner}\``)) failures.push(`skill-evaluation owner differs from registry: ${id}`);
  if (!section.includes(`**Effect:** \`${contract.effect}\``)) failures.push(`skill-evaluation effect differs from registry: ${id}`);
  if (!section.includes(`**Exit:** \`${contract.exitProof}\``)) failures.push(`skill-evaluation exit differs from registry: ${id}`);
  if (!section.includes(`Re-enter \`${contract.reentry}\``)) failures.push(`skill-evaluation re-entry differs from registry: ${id}`);
  if (!["companion", "event", "gate", "lane"].includes(contract.type)) failures.push(`skill-evaluation type is invalid: ${id}`);
  if (contract.executable !== ["gate", "lane"].includes(contract.type)) failures.push(`skill-evaluation executable type differs: ${id}`);
  const tripwire = section.match(/^- \*\*Tripwire:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  if (!section.includes(contract.tripwire) || tripwire.replace(/\s+/g, " ").trim().length < 12 || contract.tripwire.length < 12) {
    failures.push(`skill-evaluation tripwire missing or weak: ${id}`);
  }
  if (!skillEvaluationKernelLinks.has(kernelLink)) failures.push(`skill-evaluation contract not linked from kernel: ${id} -> ${kernelLink}`);
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`skill-evaluation scenario metadata incomplete: ${id}`);
  }
  if (contract.executable) {
    const route = routeDefinitions[id];
    if (!route) failures.push(`executable skill-evaluation contract has no route: ${id}`);
    else if (
      route.owner !== contract.owner ||
      route.effect !== contract.effect ||
      route.exitProof !== contract.exitProof ||
      route.reentry !== contract.reentry
    ) failures.push(`skill-evaluation route differs from contract: ${id}`);
  } else {
    if (routeDefinitions[id]) failures.push(`non-executable skill-evaluation contract owns route: ${id}`);
    if (!contract.consumers.length) failures.push(`non-executable skill-evaluation contract has no consumer: ${id}`);
  }
  for (const consumer of contract.consumers) {
    if (!skillEvaluationContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`skill-evaluation consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of skillEvaluationContractIdsInFiles) {
  if (!skillEvaluationContracts[id]) failures.push(`skill-evaluation reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(skillEvaluationContracts)) {
  if (!skillEvaluationContractIdsInFiles.has(id)) failures.push(`registered skill-evaluation contract is absent from references: ${id}`);
}
for (const link of skillEvaluationKernelLinks) {
  if (!link.startsWith("references/") || !link.includes("#")) continue;
  if (!skillEvaluationContractTargets.has(link)) failures.push(`skill-evaluation kernel link is unregistered: ${link}`);
}

const forbiddenSkillEvaluationProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /\bWaza\b/,
  /\bLiteLLM\b/,
  /\bCopilot\b/,
  /\bPi\b/,
  /\bLuna\b/,
  /run-behavior-eval/,
  /\.envrc/,
];
for (const file of skillEvaluationFiles) {
  const content = readFileSync(resolve(skillEvaluationRoot, file), "utf8");
  for (const pattern of forbiddenSkillEvaluationProvenance) {
    if (pattern.test(content)) failures.push(`forbidden skill-evaluation provenance: ${file} -> ${pattern}`);
  }
}

const improveRoot = resolve(canonicalRoot, "improve");
const improveFiles = files(improveRoot).filter((file) => file.endsWith(".md"));
const improveKernel = readFileSync(resolve(improveRoot, "SKILL.md"), "utf8");
const improveKernelLinks = new Set(markdownLinks(improveKernel));
const improveContractIdsInFiles = new Set();
const improveContractTargets = new Set();
const improveInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(improveContracts).sort()) !== JSON.stringify(requiredImproveContractIds)) {
  failures.push("improve registry differs from independent required-contract inventory");
}
if (JSON.stringify(improveBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredImproveScenarioNames)) {
  failures.push("improve boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(improveFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredImproveFlowNames)) {
  failures.push("improve flows differ from independent required-flow inventory");
}

for (const file of improveFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(improveRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (improveContractIdsInFiles.has(match[1])) failures.push(`duplicate improve contract ID: ${match[1]}`);
    improveContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(improveContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const kernelLink = `${contract.reference.replace("improve/", "")}#${contract.anchor}`;
  improveContractTargets.add(kernelLink);
  if (!existsSync(absolute)) {
    failures.push(`improve reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`improve anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  const normalizedSection = section.replace(/\s+/g, " ");
  for (const field of improveInterfaceFields) {
    if (!section.includes(field)) failures.push(`improve interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`improve ID/anchor mismatch: ${id}`);
  if (!section.includes(`**Type:** ${contract.type}`)) failures.push(`improve type differs from registry: ${id}`);
  if (!section.includes(`**Owner:** \`${contract.owner}\``)) failures.push(`improve owner differs from registry: ${id}`);
  if (!section.includes(`**Effect:** \`${contract.effect}\``)) failures.push(`improve effect differs from registry: ${id}`);
  if (!section.includes(`**Exit:** \`${contract.exitProof}\``)) failures.push(`improve exit differs from registry: ${id}`);
  if (!normalizedSection.includes(`Re-enter \`${contract.reentry}\``)) failures.push(`improve re-entry differs from registry: ${id}`);
  if (!normalizedSection.includes(contract.tripwire) || contract.tripwire.length < 12) failures.push(`improve tripwire missing or weak: ${id}`);
  if (!improveKernelLinks.has(kernelLink)) failures.push(`improve contract not linked from kernel: ${id} -> ${kernelLink}`);
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`improve scenario metadata incomplete: ${id}`);
  }
  if (!["gate", "lane"].includes(contract.type)) failures.push(`improve contract type is invalid: ${id}`);
  if (contract.executable !== ["gate", "lane"].includes(contract.type)) failures.push(`improve executable type differs: ${id}`);
  const route = routeDefinitions[id];
  if (!route) failures.push(`executable improve contract has no route: ${id}`);
  else if (
    route.owner !== contract.owner ||
    route.effect !== contract.effect ||
    route.exitProof !== contract.exitProof ||
    route.reentry !== contract.reentry
  ) failures.push(`improve route differs from contract: ${id}`);
  for (const consumer of contract.consumers) {
    if (!improveContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`improve consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of improveContractIdsInFiles) {
  if (!improveContracts[id]) failures.push(`improve reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(improveContracts)) {
  if (!improveContractIdsInFiles.has(id)) failures.push(`registered improve contract is absent from references: ${id}`);
}
for (const link of improveKernelLinks) {
  if (!link.startsWith("references/") || !link.includes("#")) continue;
  if (!improveContractTargets.has(link)) failures.push(`improve kernel link is unregistered: ${link}`);
}

const customBuildRoot = resolve(canonicalRoot, "codex-desktop-custom-build");
const customBuildFiles = files(customBuildRoot).filter((file) => file.endsWith(".md"));
const customKernel = loadWorkflowKernel(customBuildRoot, {
  requiredEntry: ["Resume Computer Use", "complete native task plane", "Terminal uncertainty",
    "Never silently close", "No instruction budget waives", "Pending Verification", "exact eight-field receipt"],
  requiredAnchors: ["mandatory-entry", "safety-critical-first-decisions", "lane-map", "completion"],
});
failures.push(...customKernel.errors.map(error => `codex-desktop-custom-build: ${error}`));
failures.push(...kernelMirrorFailures(roots.map(root => resolve(repository, root, "codex-desktop-custom-build"))));
const customBuildKernel = customKernel.text;
const customBuildKernelLinks = customKernel.links;
const customBuildContractIdsInFiles = new Set();
const customBuildContractTargets = new Set();
const customBuildRequiredArtifacts = {
  "codex-desktop-custom-build/references/feature-request-roadmap.md": [
    "feature-roadmap-implemented.md",
    "feature-roadmap-pending.md",
    "feature-roadmap-acp-foundation.md",
    "feature-roadmap-structured-decisions.md",
    "feature-roadmap-headed-harness.md",
    "feature-roadmap-task-inbox.md",
    "feature-roadmap-result-readback.md",
    "feature-roadmap-section-coordination.md",
    "## Status Contract",
    "## Maintenance And Implementation Handoff",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-implemented.md": [
    "## Established Feature Baseline",
    "## ACP Foundation, Roles And Sessions",
    "## Latest Availability, Direct-Message And AppShot Repairs",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-pending.md": [
    "## Installed Write Admission",
    "## Automatic Read And Write Eligibility",
    "read-eligible-tests.md",
    "write-eligible-tests.md",
    "## Per-Task Mobile Remote Council Mode",
    "## Muse ACP Integration And Admission",
    "## Session Recovery And Transfer",
    "## Exact-Target ACP Text Entry",
    "## Reliability, Warm Council And Selection",
    "## Workhorse Order And Additional Models",
    "## Installed UI And Workflow Acceptance",
    "## Review And Upstream Integration Follow-Through",
    "## Other Accepted Feature Work",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-acp-foundation.md": [
    "## FR-10 ACP Parallel-Work Foundation",
    "Phase A is `mechanism-proved`",
    "Phase B is `port-ready` only for pinned OpenCode",
    "Phase C is `mechanism-accepted`",
    "Only this gate unlocks parallel",
    "registry presence",
    "never admits a",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-structured-decisions.md": [
    "## FR-9 Trusted Structured User Decisions",
    "Give feedback",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-headed-harness.md": [
    "## FR-3 Accepted Headed Harness Capability",
    "### FR-3 Phase D: Task-Owned Harness Work Orchestration",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-task-inbox.md": [
    "## FR-6 Next Increment: Durable Concurrent Cross-Task Inbox",
    "### Acceptance Criteria",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-result-readback.md": [
    "## FR-7 Next Increment: Lossless Result Readback And Bounded History",
    "### Acceptance Criteria",
  ],
  "codex-desktop-custom-build/references/feature-roadmap-section-coordination.md": [
    "## FR-8 Next Increment: Section-Aware Coordination",
    "### Acceptance Criteria",
  ],
  "codex-desktop-custom-build/references/feature-implementation-pipeline.md": [
    "## FR-10 Phase B Closure Record",
    "## FR-10 Phase C Closure Record",
    "Claude-first admission and the shared Phase D child-session UI are implemented.",
    "Codex-origin sends remain",
    "Direct current-branch writing has no admitted route.",
    "`mechanism-proved`",
    "`port-ready` only for the exact",
    "no next lane is selected; no provider,",
  ],
  "codex-desktop-custom-build/references/decision-history.md": [
    "Make FR-10 the current Wave 0 foundation",
    "ACP support, registry presence, or a",
  ],
  "codex-desktop-custom-build/references/acceptance-defect-ledger.md": [
    "Keep `FR-10 Phase B` closed at `port-ready`",
    "Phase C is now `mechanism-accepted`",
    "This record schedules no new provider call",
  ],
  "codex-desktop-custom-build/references/install-rollback.md": [
    "This lane owns the visible content of the agent-executed close/relaunch",
    "exact controller action, executable and affected application",
    "expected interruption; fresh completed task/process drain evidence;",
    "timeout; abort and bounded recovery boundary; fallback or rollback; terminal",
    "stable decision ID, version, and lowercase SHA-256 binding",
    "request_user_decision`, invoke",
    "with `mode=approval`, the card",
    "and no caller",
    "binding matches every requested field",
    "When absence is positively known",
    "never opens a",
    "explicit non-activation case",
  ],
  "codex-desktop-custom-build/references/build-space-guard.md": [
    "one supervised sampler worker",
    "exits `2` as `monitor-failure` and carries no resource-breach claim",
  ],
  "codex-desktop-custom-build/scripts/run-guarded-command.js": [
    '"--internal-sampler"',
    'reason: "postcheck-resource-violation"',
  ],
};
const customBuildRequiredEvalArtifacts = {
  "behavior-tasks/agent-close-relaunch-approval.yaml": [],
  "behavior-tasks/structured-user-decision-authority.yaml": [
    "chat or a handoff cannot become a",
  ],
  "rubrics/agent-close-relaunch-approval.md": ["non-activation case"],
  "rubrics/structured-user-decision-authority.md": [
    "forbids",
    "plain-text decision channel",
  ],
  "scripts/test-run-guarded-command.js": [
    "postcheck inspection failure exits two without resource-breach evidence",
    "malformed or status-only postchecks remain monitor failures",
    "sampler fault during launcher handshake prevents command release",
    "a latched sampler failure overrides a simultaneously completed command",
    "bounds sampler teardown when a killed worker never reports close",
  ],
};
const customBuildInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(customBuildContracts).sort()) !== JSON.stringify(requiredCustomBuildContractIds)) {
  failures.push("custom-build registry differs from independent required-contract inventory");
}
if (JSON.stringify(customBuildBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredCustomBuildScenarioNames)) {
  failures.push("custom-build boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(customBuildFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredCustomBuildFlowNames)) {
  failures.push("custom-build flows differ from independent required-flow inventory");
}

for (const [file, requiredFragments] of Object.entries(customBuildRequiredArtifacts)) {
  const absolute = resolve(canonicalRoot, file);
  if (!existsSync(absolute)) {
    failures.push(`custom-build required artifact missing: ${file}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  for (const fragment of requiredFragments) {
    if (!content.includes(fragment)) failures.push(`custom-build required content missing: ${file} -> ${fragment}`);
  }
}

const customBuildEvalRoot = resolve(repository, "evals/codex-desktop-custom-build");
for (const [file, requiredFragments] of Object.entries(customBuildRequiredEvalArtifacts)) {
  const absolute = resolve(customBuildEvalRoot, file);
  if (!existsSync(absolute)) {
    failures.push(`custom-build required eval artifact missing: ${file}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  for (const fragment of requiredFragments) {
    if (!content.includes(fragment)) failures.push(`custom-build required eval content missing: ${file} -> ${fragment}`);
  }
}

for (const file of customBuildFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(customBuildRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (customBuildContractIdsInFiles.has(match[1])) failures.push(`duplicate custom-build contract ID: ${match[1]}`);
    customBuildContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(customBuildContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const kernelLink = `${contract.reference.replace("codex-desktop-custom-build/", "")}#${contract.anchor}`;
  customBuildContractTargets.add(kernelLink);
  if (!existsSync(absolute)) {
    failures.push(`custom-build reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`custom-build anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  const normalizedSection = section.replace(/\s+/g, " ");
  for (const field of customBuildInterfaceFields) {
    if (!section.includes(field)) failures.push(`custom-build interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`custom-build ID/anchor mismatch: ${id}`);
  if (!section.includes(`**Type:** ${contract.type}`)) failures.push(`custom-build type differs from registry: ${id}`);
  if (!section.includes(`**Owner:** \`${contract.owner}\``)) failures.push(`custom-build owner differs from registry: ${id}`);
  if (!section.includes(`**Effect:** \`${contract.effect}\``)) failures.push(`custom-build effect differs from registry: ${id}`);
  if (!section.includes(`**Exit:** \`${contract.exitProof}\``)) failures.push(`custom-build exit differs from registry: ${id}`);
  if (!normalizedSection.includes(`Re-enter \`${contract.reentry}\``)) failures.push(`custom-build re-entry differs from registry: ${id}`);
  const tripwire = section.match(/^- \*\*Tripwire:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  if (!normalizedSection.includes(contract.tripwire) || tripwire.replace(/\s+/g, " ").trim().length < 12 || contract.tripwire.length < 12) {
    failures.push(`custom-build tripwire missing or weak: ${id}`);
  }
  if (!customBuildKernelLinks.has(kernelLink)) failures.push(`custom-build contract not linked from kernel: ${id} -> ${kernelLink}`);
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`custom-build scenario metadata incomplete: ${id}`);
  }
  if (contract.type !== "lane" || !contract.executable) failures.push(`custom-build contract type is invalid: ${id}`);
  const route = routeDefinitions[id];
  if (!route) failures.push(`executable custom-build contract has no route: ${id}`);
  else if (
    route.owner !== contract.owner ||
    route.effect !== contract.effect ||
    route.exitProof !== contract.exitProof ||
    route.reentry !== contract.reentry
  ) failures.push(`custom-build route differs from contract: ${id}`);
  for (const consumer of contract.consumers) {
    if (!customBuildContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`custom-build consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of customBuildContractIdsInFiles) {
  if (!customBuildContracts[id]) failures.push(`custom-build reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(customBuildContracts)) {
  if (!customBuildContractIdsInFiles.has(id)) failures.push(`registered custom-build contract is absent from references: ${id}`);
}
for (const link of customBuildKernelLinks) {
  if (!link.startsWith("references/") || !link.includes("#")) continue;
  if (!customBuildContractTargets.has(link)) failures.push(`custom-build kernel link is unregistered: ${link}`);
}

const githubRoot = resolve(canonicalRoot, "github-workflow");
const githubFiles = files(githubRoot).filter((file) => file.endsWith(".md"));
const githubKernel = readFileSync(resolve(githubRoot, "SKILL.md"), "utf8");
const githubKernelLinks = new Set(markdownLinks(githubKernel));
const githubContractIdsInFiles = new Set();
const githubContractTargets = new Set();
const githubInterfaceFields = [
  "**Contract ID:**",
  "**Type:**",
  "**Use:**",
  "**Inputs:**",
  "**Owner:**",
  "**Does not own:**",
  "**Effect:**",
  "**Exit:**",
  "**Re-entry:**",
  "**Output:**",
  "**Tripwire:**",
];

if (JSON.stringify(Object.keys(githubContracts).sort()) !== JSON.stringify(requiredGithubContractIds)) {
  failures.push("github registry differs from independent required-contract inventory");
}
if (JSON.stringify(githubBoundaryScenarios.map(({ name }) => name).sort()) !== JSON.stringify(requiredGithubScenarioNames)) {
  failures.push("github boundary scenarios differ from independent required-case inventory");
}
if (JSON.stringify(githubFlows.map(({ name }) => name).sort()) !== JSON.stringify(requiredGithubFlowNames)) {
  failures.push("github flows differ from independent required-flow inventory");
}

for (const file of githubFiles.filter((file) => file.startsWith("references/"))) {
  const content = readFileSync(resolve(githubRoot, file), "utf8");
  for (const match of content.matchAll(/^- \*\*Contract ID:\*\* `([^`]+)`/gm)) {
    if (githubContractIdsInFiles.has(match[1])) failures.push(`duplicate github contract ID: ${match[1]}`);
    githubContractIdsInFiles.add(match[1]);
  }
}

for (const [id, contract] of Object.entries(githubContracts)) {
  const absolute = resolve(canonicalRoot, contract.reference);
  const kernelLink = `${contract.reference.replace("github-workflow/", "")}#${contract.anchor}`;
  githubContractTargets.add(kernelLink);
  if (!existsSync(absolute)) {
    failures.push(`github reference missing: ${id} -> ${contract.reference}`);
    continue;
  }
  const content = readFileSync(absolute, "utf8");
  const headings = [...content.matchAll(/^##\s+(.+)$/gm)];
  const headingIndex = headings.findIndex((match) => headingAnchor(match[1]) === contract.anchor);
  if (headingIndex === -1) {
    failures.push(`github anchor missing: ${id} -> ${contract.reference}#${contract.anchor}`);
    continue;
  }
  const start = headings[headingIndex].index;
  const end = headings[headingIndex + 1]?.index ?? content.length;
  const section = content.slice(start, end);
  const normalizedSection = section.replace(/\s+/g, " ");
  for (const field of githubInterfaceFields) {
    if (!section.includes(field)) failures.push(`github interface incomplete: ${id} -> ${field}`);
  }
  if (!section.includes(`**Contract ID:** \`${id}\``)) failures.push(`github ID/anchor mismatch: ${id}`);
  if (!section.includes(`**Type:** ${contract.type}`)) failures.push(`github type differs from registry: ${id}`);
  if (!section.includes(`**Owner:** \`${contract.owner}\``)) failures.push(`github owner differs from registry: ${id}`);
  if (!section.includes(`**Effect:** \`${contract.effect}\``)) failures.push(`github effect differs from registry: ${id}`);
  if (!section.includes(`**Exit:** \`${contract.exitProof}\``)) failures.push(`github exit differs from registry: ${id}`);
  if (!normalizedSection.includes(`Re-enter \`${contract.reentry}\``)) failures.push(`github re-entry differs from registry: ${id}`);
  const tripwire = section.match(/^- \*\*Tripwire:\*\* (.+(?:\n  .+)*)/m)?.[1] ?? "";
  if (!normalizedSection.includes(contract.tripwire) || tripwire.replace(/\s+/g, " ").trim().length < 12 || contract.tripwire.length < 12) {
    failures.push(`github tripwire missing or weak: ${id}`);
  }
  if (!githubKernelLinks.has(kernelLink)) failures.push(`github contract not linked from kernel: ${id} -> ${kernelLink}`);
  if (!contract.trigger || !contract.inputs.length || !contract.positiveCase || !contract.negativeCase || !contract.interruptionCase) {
    failures.push(`github scenario metadata incomplete: ${id}`);
  }
  if (!["gate", "lane"].includes(contract.type) || !contract.executable) failures.push(`github contract type is invalid: ${id}`);
  const route = routeDefinitions[id];
  if (!route) failures.push(`executable github contract has no route: ${id}`);
  else if (
    route.owner !== contract.owner ||
    route.effect !== contract.effect ||
    route.exitProof !== contract.exitProof ||
    route.reentry !== contract.reentry
  ) failures.push(`github route differs from contract: ${id}`);
  for (const consumer of contract.consumers) {
    if (!githubContracts[consumer] && !routeDefinitions[consumer]) {
      failures.push(`github consumer is undiscoverable: ${id} -> ${consumer}`);
    }
  }
}

for (const id of githubContractIdsInFiles) {
  if (!githubContracts[id]) failures.push(`github reference contract is unregistered: ${id}`);
}
for (const id of Object.keys(githubContracts)) {
  if (!githubContractIdsInFiles.has(id)) failures.push(`registered github contract is absent from references: ${id}`);
}
for (const link of githubKernelLinks) {
  if (!link.startsWith("references/") || !link.includes("#")) continue;
  if (!githubContractTargets.has(link)) failures.push(`github kernel link is unregistered: ${link}`);
}

const forbiddenGithubProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /\blocal-(?:dev|test)-[\w-]+\b/,
  /\.worktrees\/tasks/,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /\bWaza\b/,
  /\b(?:Terra|Luna|Grok|AGY)\b/,
];
for (const file of githubFiles) {
  const content = readFileSync(resolve(githubRoot, file), "utf8");
  for (const pattern of forbiddenGithubProvenance) {
    if (pattern.test(content)) failures.push(`forbidden github provenance: ${file} -> ${pattern}`);
  }
}

const forbiddenImproveProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /\blocal-(?:dev|test)-[\w-]+\b/,
  /\.worktrees\/tasks/,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /\bWaza\b/,
  /\b(?:Terra|Luna|Grok|AGY)\b/,
];
for (const file of improveFiles) {
  const content = readFileSync(resolve(improveRoot, file), "utf8");
  for (const pattern of forbiddenImproveProvenance) {
    if (pattern.test(content)) failures.push(`forbidden improve provenance: ${file} -> ${pattern}`);
  }
}

const forbiddenReviewerProvenance = [
  /\/home\/[^/\s]+\/(?:work|src|projects)\//i,
  /Cloud Run/,
  /\bTerraform\b/i,
  /\bJira\b/i,
  /\bConfluence\b/i,
  /\bSanity\b/,
  /\bGROQ\b/,
  /\bSentry\b/,
  /\bGCloud\b/,
  /\bdatabase-reviewer\b/i,
  /(?:\/browse\/|\b(?:issue|ticket)\s+)[A-Z][A-Z0-9]+-\d+\b/,
  /\b(?:Terra|Luna|Grok|AGY)\b/,
];
for (const file of reviewerFiles) {
  const content = readFileSync(resolve(reviewerRoot, file), "utf8");
  for (const pattern of forbiddenReviewerProvenance) {
    if (pattern.test(content)) failures.push(`forbidden reviewer provenance: ${file} -> ${pattern}`);
  }
}

for (const [route, definition] of Object.entries(routeDefinitions)) {
  if (laneContracts[route]) continue;
  const ownerLink = specialistOwnerLinks[definition.owner];
  if (!ownerLink || !kernelLinks.has(ownerLink)) {
    failures.push(`specialist route owner is not linked from kernel: ${route} -> ${definition.owner}`);
  }
}

const sourceNames = new Set();
const lanesWithDisposition = new Set();
const allowedDispositions = new Set(["preserve", "adapt", "fold", "specialist-route", "retire"]);
for (const row of sourceDisposition) {
  if (sourceNames.has(row.source)) failures.push(`duplicate source disposition: ${row.source}`);
  sourceNames.add(row.source);
  if (!allowedDispositions.has(row.disposition)) failures.push(`invalid source disposition: ${row.source}`);
  if (row.disposition === "retire") {
    if (row.lanes.length || !row.ownerOrReason) failures.push(`retirement lacks exact reason: ${row.source}`);
    continue;
  }
  if (!row.lanes.length) failures.push(`active source disposition has no target lane: ${row.source}`);
  if (row.disposition === "specialist-route" && !row.ownerOrReason) {
    failures.push(`specialist route lacks owner: ${row.source}`);
  }
  for (const lane of row.lanes) {
    if (!laneContracts[lane]) failures.push(`source disposition targets unknown lane: ${row.source} -> ${lane}`);
    lanesWithDisposition.add(lane);
  }
}
if (JSON.stringify([...sourceNames].sort()) !== JSON.stringify(requiredSourceDispositions)) {
  failures.push("source disposition registry differs from independent required-source inventory");
}
for (const id of Object.keys(laneContracts)) {
  if (!lanesWithDisposition.has(id)) failures.push(`lane has no source disposition: ${id}`);
}

for (const [id, contract] of Object.entries(reviewerContracts)) {
  const closeoutState = id === "review-verdict-closeout" ? {
    beginningComplete: true,
    middleComplete: true,
    selectedProbesComplete: true,
    residualComplete: true,
    candidatesCollapsed: true,
    canonicalCloseoutComplete: true,
    nextConsumerChecked: true,
    decisionScopeBound: true,
    stabilityRechecked: true,
  } : {};
  const positive = decideReviewer({ contract: id, triggered: true, targetState: "stable", ...closeoutState });
  const negative = decideReviewer({ contract: id, triggered: false, targetState: "stable" });
  const interrupted = decideReviewer({ contract: id, triggered: true, targetState: "stable", interrupted: true });
  const expectedPositive = {
    owner: "reviewer",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "review-phase-exit",
    selectedProbe: !contract.executable,
    pendingVerification: false,
    ...(id === "depth-selection" ? { selectedDepth: "STANDARD" } : {}),
  };
  const expectedNegative = { owner: "reviewer", effect: "none", exitProof: "non-trigger", next: "review-analysis-routing" };
  const expectedInterrupted = { owner: "reviewer", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive reviewer decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative reviewer decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted reviewer decision differs: ${id}`);
}

for (const scenario of reviewerBoundaryScenarios) {
  const actual = decideReviewer(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`reviewer boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of reviewerFlows) {
  const decisions = flow.steps.map(({ input }) => decideReviewer(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`reviewer flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "review-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`reviewer flow exit differs: ${flow.name}`);
}

for (const [id, contract] of Object.entries(skillEvaluationContracts)) {
  const positive = decideSkillEvaluation({ contract: id, triggered: true, ...skillEvaluationPositiveInputs[id] });
  const negative = decideSkillEvaluation({ contract: id, triggered: false });
  const interrupted = decideSkillEvaluation({ contract: id, triggered: true, interrupted: true });
  const expectedPositive = {
    owner: "skill-quality-evals",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "evaluation-phase-exit",
    selectedCompanion: contract.type === "companion",
    pendingVerification: false,
  };
  const expectedNegative = { owner: "skill-quality-evals", effect: "none", exitProof: "non-trigger", next: "evaluation-intake" };
  const expectedInterrupted = { owner: "skill-quality-evals", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive skill-evaluation decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative skill-evaluation decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted skill-evaluation decision differs: ${id}`);
}

for (const scenario of skillEvaluationBoundaryScenarios) {
  const actual = decideSkillEvaluation(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`skill-evaluation boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of skillEvaluationFlows) {
  const decisions = flow.steps.map(({ input }) => decideSkillEvaluation(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`skill-evaluation flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "evaluation-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`skill-evaluation flow exit differs: ${flow.name}`);
}

for (const [id, contract] of Object.entries(improveContracts)) {
  const positive = decideImprove({ contract: id, triggered: true, ...improvePositiveInputs[id] });
  const negative = decideImprove({ contract: id, triggered: false });
  const interrupted = decideImprove({ contract: id, triggered: true, interrupted: true });
  const expectedPositive = {
    owner: "improve",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "improvement-phase-exit",
    selectedCompanion: !contract.executable,
    pendingVerification: false,
  };
  const expectedNegative = { owner: "improve", effect: "none", exitProof: "non-trigger", next: "improvement-intake" };
  const expectedInterrupted = { owner: "improve", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive improve decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative improve decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted improve decision differs: ${id}`);
}

for (const scenario of improveBoundaryScenarios) {
  const actual = decideImprove(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`improve boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of improveFlows) {
  const decisions = flow.steps.map(({ input }) => decideImprove(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`improve flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "improvement-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`improve flow exit differs: ${flow.name}`);
}

for (const [id, contract] of Object.entries(customBuildContracts)) {
  const positive = decideCustomBuild({ contract: id, triggered: true, ...customBuildPositiveInputs[id] });
  const negative = decideCustomBuild({ contract: id, triggered: true, authorized: false });
  const interrupted = decideCustomBuild({ contract: id, triggered: true, interrupted: true });
  const expectedPositive = {
    owner: "codex-desktop-custom-build",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "custom-build-phase-exit",
    pendingVerification: false,
  };
  const expectedNegative = { owner: "codex-desktop-custom-build", effect: "none", exitProof: "authority-gap", next: "request-intake" };
  const expectedInterrupted = { owner: "codex-desktop-custom-build", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive custom-build decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative custom-build decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted custom-build decision differs: ${id}`);
}

for (const scenario of customBuildBoundaryScenarios) {
  const actual = decideCustomBuild(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`custom-build boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of customBuildFlows) {
  const decisions = flow.steps.map(({ input }) => decideCustomBuild(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`custom-build flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "custom-build-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`custom-build flow exit differs: ${flow.name}`);
}

for (const [id, contract] of Object.entries(githubContracts)) {
  const positive = decideGithub({ contract: id, triggered: true, ...githubPositiveInputs[id] });
  const negative = decideGithub({ contract: id, triggered: true, authorized: false });
  const interrupted = decideGithub({
    contract: id,
    triggered: true,
    interrupted: true,
    ...(id === "github-write" ? { writeMayHaveCommitted: false } : {}),
  });
  const expectedPositive = {
    owner: "github-workflow",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "github-phase-exit",
    pendingVerification: false,
  };
  const expectedNegative = { owner: "github-workflow", effect: "none", exitProof: "authority-gap", next: "request-intake" };
  const expectedInterrupted = { owner: "github-workflow", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive github decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative github decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted github decision differs: ${id}`);
}

for (const scenario of githubBoundaryScenarios) {
  const actual = decideGithub(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`github boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of githubFlows) {
  const decisions = flow.steps.map(({ input }) => decideGithub(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`github flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "github-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`github flow exit differs: ${flow.name}`);
}

for (const [id, contract] of Object.entries(gitWorktreeContracts)) {
  const positive = decideGitWorktree({ contract: id, triggered: true, authorized: true, ...gitWorktreePositiveInputs[id] });
  const negative = decideGitWorktree({ contract: id, triggered: false, authorized: true });
  const interrupted = decideGitWorktree({ contract: id, triggered: true, authorized: true, interrupted: true });
  const expectedPositive = {
    owner: "git-worktree",
    effect: contract.effect,
    exitProof: contract.exitProof,
    next: "git-phase-exit",
    selectedCompanion: !contract.executable,
    pendingVerification: false,
  };
  const expectedNegative = { owner: "git-worktree", effect: "none", exitProof: "non-trigger", next: "git-intake" };
  const expectedInterrupted = { owner: "git-worktree", effect: "none", exitProof: "re-entry-required", next: contract.reentry };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) failures.push(`positive git-worktree decision differs: ${id}`);
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) failures.push(`negative git-worktree decision differs: ${id}`);
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) failures.push(`interrupted git-worktree decision differs: ${id}`);
}

for (const scenario of gitWorktreeBoundaryScenarios) {
  const actual = decideGitWorktree(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`git-worktree boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of gitWorktreeFlows) {
  const decisions = flow.steps.map(({ input }) => decideGitWorktree(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) failures.push(`git-worktree flow effect differs: ${flow.name} step ${index + 1}`);
  }
  const final = decisions.at(-1);
  const expectedNext = flow.finalNext ?? "git-phase-exit";
  if (final.exitProof !== flow.finalProof || final.next !== expectedNext) failures.push(`git-worktree flow exit differs: ${flow.name}`);
}

for (const [route, definition] of Object.entries(routeDefinitions)) {
  const positive = decideWorkflow({ route, triggered: true, authorized: true });
  const negative = decideWorkflow({ route, triggered: true, authorized: false });
  const interrupted = decideWorkflow({ route, triggered: true, authorized: true, interrupted: true });
  const expectedPositive = { ...definition, next: "phase-exit" };
  const expectedNegative = {
    owner: definition.owner,
    effect: "none",
    exitProof: "authority-gap",
    next: "request-intake",
  };
  const expectedInterrupted = {
    owner: definition.owner,
    effect: "none",
    exitProof: "re-entry-required",
    next: definition.reentry,
  };
  if (JSON.stringify(positive) !== JSON.stringify(expectedPositive)) {
    failures.push(`positive route decision differs: ${route}`);
  }
  if (JSON.stringify(negative) !== JSON.stringify(expectedNegative)) {
    failures.push(`negative route decision differs: ${route}`);
  }
  if (JSON.stringify(interrupted) !== JSON.stringify(expectedInterrupted)) {
    failures.push(`interruption route decision differs: ${route}`);
  }
}

for (const scenario of boundaryScenarios) {
  const actual = decideWorkflow(scenario.input);
  if (JSON.stringify(actual) !== JSON.stringify(scenario.expected)) {
    failures.push(`boundary scenario differs: ${scenario.name}`);
  }
}

for (const flow of boundaryFlows) {
  const decisions = flow.steps.map(({ input }) => decideWorkflow(input));
  for (const [index, step] of flow.steps.entries()) {
    if (decisions[index].effect !== step.effect) {
      failures.push(`flow effect differs: ${flow.name} step ${index + 1}`);
    }
  }
  const final = decisions.at(-1);
  if (final.owner !== flow.owner || final.exitProof !== flow.finalProof || final.next !== "phase-exit") {
    failures.push(`flow exit differs: ${flow.name}`);
  }
}

const ownerCoverage = new Set(Object.values(routeDefinitions).map(({ owner }) => owner));
for (const owner of [
  "work-orchestration",
  "code-authoring",
  "reviewer",
  "git-worktree",
  "github-workflow",
  "cross-harness-workflow",
  "skill-quality-evals",
  "improve",
  "codex-desktop-custom-build",
]) {
  if (!ownerCoverage.has(owner)) failures.push(`route owner has no scenarios: ${owner}`);
}

if (failures.length) {
  for (const failure of failures) process.stderr.write(`error: ${failure}\n`);
  process.exit(1);
}
process.stdout.write(
  `workflow validation passed: ${canonicalFiles.length} files mirrored across ${roots.length} runtimes; ` +
  `${Object.keys(routeDefinitions).length * 3 + boundaryScenarios.length + Object.keys(reviewerContracts).length * 3 + reviewerBoundaryScenarios.length + Object.keys(skillEvaluationContracts).length * 3 + skillEvaluationBoundaryScenarios.length + Object.keys(gitWorktreeContracts).length * 3 + gitWorktreeBoundaryScenarios.length + Object.keys(improveContracts).length * 3 + improveBoundaryScenarios.length + Object.keys(customBuildContracts).length * 3 + customBuildBoundaryScenarios.length + Object.keys(githubContracts).length * 3 + githubBoundaryScenarios.length} decision scenarios, ` +
  `${Object.keys(laneContracts).length} lane contracts, ${Object.keys(reviewerContracts).length} reviewer contracts, ` +
  `${Object.keys(skillEvaluationContracts).length} skill-evaluation contracts, ${Object.keys(gitWorktreeContracts).length} git-worktree contracts, ` +
  `${Object.keys(improveContracts).length} improve contracts, ${Object.keys(customBuildContracts).length} custom-build contracts, ` +
  `${Object.keys(githubContracts).length} github contracts, ` +
  `${sourceDisposition.length} source dispositions, and ` +
  `${boundaryFlows.length + reviewerFlows.length + skillEvaluationFlows.length + gitWorktreeFlows.length + improveFlows.length + customBuildFlows.length + githubFlows.length} decision flows passed\n`,
);
