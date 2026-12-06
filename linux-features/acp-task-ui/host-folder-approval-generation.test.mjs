// Contract for the folder approval generation across the production chain:
// native origin check -> main bridge options -> runtime wrapper -> service.
import assert from "node:assert/strict";
import test from "node:test";
import { planFolderApprovalForHost } from "./host-runtime.mjs";
import { projectFolderApprovalGeneration } from "./host-project-folder-launch.mjs";

const GEN = "sha256:" + "c".repeat(64);
const tuple = { threadId: "t", turnId: "u", relativePath: "backend", targetMode: "read-only",
  agentKind: "pi", modelId: "m", effortId: "e" };

test("the runtime wrapper forwards a generation only for an explicit generation request", () => {
  const wrapped = planFolderApprovalForHost(() => GEN);
  assert.equal(wrapped({}, { wantGeneration: true }), GEN);
  assert.equal(wrapped({}, {}), false, "a digest string is never a boolean approval");
  assert.equal(planFolderApprovalForHost(() => true)({}, {}), true);
  assert.equal(planFolderApprovalForHost(() => "sha256:short")({}, { wantGeneration: true }), false);
  assert.equal(planFolderApprovalForHost(() => 1)({}, { wantGeneration: true }), false);
  assert.equal(planFolderApprovalForHost(undefined)({}, { wantGeneration: true }), false);
});

test("the launch helper needs a well-formed generation from the real wrapper", () => {
  assert.equal(projectFolderApprovalGeneration(tuple, planFolderApprovalForHost(() => GEN)), GEN);
  assert.equal(projectFolderApprovalGeneration(tuple, planFolderApprovalForHost(() => true)), null,
    "a plain boolean cannot stand in for a generation");
  assert.equal(projectFolderApprovalGeneration({ ...tuple, relativePath: "/abs" }, planFolderApprovalForHost(() => GEN)), null);
});
