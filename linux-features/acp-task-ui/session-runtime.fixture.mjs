// Shared check for adapters that cannot prove a runtime update.
//
// Such an adapter reports, for one session, the runtime it was launched from
// and the one installed now, and the host refuses a follow-up when they differ.
// The adapter refuses too, because the installation can change after the host
// looked. Adopting the new runtime for later sessions must not rebind an open
// one, so the check lets the adapter adopt it first.
import assert from "node:assert/strict";

export const CHANGED_RUNTIME = "e".repeat(64);

export async function assertRuntimeChangeStopsSession(adapter, { childId, sessionId, jobId, ...request }, { change, prompts }) {
  const before = await adapter.sessionRuntime(childId);
  assert.match(before.launched, /^[0-9a-f]{64}$/u);
  assert.equal(before.installed, before.launched, "an unchanged runtime is reported as such");
  assert.equal(await adapter.sessionRuntime(`${childId}-unknown`), null);
  const sent = prompts();
  await change(CHANGED_RUNTIME);
  for (const adopted of [false, true]) {
    if (adopted) await Promise.resolve().then(() => adapter.discoverModelOptions()).catch(() => {});
    const after = await adapter.sessionRuntime(childId);
    assert.equal(after.launched, before.launched, "a session keeps the runtime it was launched from");
    assert.notEqual(after.installed, after.launched);
  }
  await assert.rejects(adapter.sendMessage({ childId, sessionId, jobId, text: "must not be sent", ...request }));
  assert.equal(prompts(), sent, "no prompt reached the agent");
}
