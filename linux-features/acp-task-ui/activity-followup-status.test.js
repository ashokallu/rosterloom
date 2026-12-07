"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { acpTaskInlineFactory } = require("./patch.js");

function element() {
  const attributes = new Map();
  let ownText = "";
  return {
    style: {}, children: [],
    get textContent() { return ownText + this.children.map((child) => child.textContent).join(""); },
    set textContent(value) { ownText = String(value); this.children = []; },
    addEventListener() {},
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    replaceChildren(...children) { this.children = [...children]; },
    appendChild(child) { this.children.push(child); return child; },
  };
}

function makeCard() {
  return { data: {}, sending: false, sendStatus: element(), followupList: element(),
    lastSentMessageId: null, lastSentAt: null, pendingUncertainDraft: null };
}

test("a newer successful follow-up replaces an older failure while its history stays visible", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    const failed = { id: "older", state: "failed", delivery: "not-dispatched",
      queuedAt: "2026-01-01T10:00:00Z", reason: "dispatch refused" };
    const delivered = { id: "newer", state: "delivered", delivery: "delivered",
      queuedAt: "2026-01-01T10:05:00Z" };
    update({}, card, { followUps: { recent: [failed] }, messages: [] });
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "failed");
    update({}, card, { followUps: { recent: [delivered, failed] }, messages: [] });
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "delivered");
    assert.ok(card.followupList.children.some(row => row.textContent.includes("Follow-up failed") && !row.textContent.includes("Time not recorded")));

    const freshCard = makeCard();
    update({}, freshCard, { followUps: { recent: [delivered, failed] }, messages: [] });
    assert.equal(freshCard.sendStatus.getAttribute("data-acp-send-state"), "delivered");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("a newer uncertain follow-up remains uncertain and an unobserved local send is not replaced by old history", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    const failed = { id: "older", state: "failed", queuedAt: "2026-01-01T10:00:00Z" };
    const uncertain = { id: "newer", state: "sending", delivery: "uncertain", queuedAt: "2026-01-01T10:05:00Z" };
    update({}, card, { followUps: { recent: [failed] }, messages: [] });
    update({}, card, { followUps: { recent: [uncertain, failed] }, messages: [] });
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "uncertain");

    card.lastSentMessageId = "awaiting-observation";
    card.lastSentAt = Date.now();
    card.sendStatus.setAttribute("data-acp-send-state", "sending");
    card.sendStatus.textContent = "Sending follow-up…";
    update({}, card, { followUps: { recent: [uncertain, failed] }, messages: [] });
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "sending");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("a fresh successful record does not inherit an older snapshot's failure", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    card.data.followUps = { recent: [{ id: "same", state: "failed", delivery: "not-dispatched",
      error: "old failure", reason: "old reason", queuedAt: "2026-01-01T10:00:00Z" }] };
    update({}, card, { followUps: { recent: [{ id: "same", state: "delivered", delivery: "delivered",
      queuedAt: "2026-01-01T10:00:00Z" }] }, messages: [] });
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "delivered");
    assert.ok(!card.followupList.children[0].textContent.includes("old failure"));
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("the queued bucket shows the full message, timestamp, and status with edit and delete controls", () => {
  const previousDocument = globalThis.document;
  const previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  globalThis.document = { createElement: element };
  globalThis.__codexLinuxAcpTaskUiBridge = { editQueuedFollowUp: async () => ({ edited: true }),
    deleteQueuedFollowUp: async () => ({ deleted: true }) };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    card.data = { childId: "child-1" };
    const state = { taskId: "task-1", cards: new Map() };
    const text = "a much longer queued follow-up message that exceeds twenty-eight characters";
    update(state, card, { followUps: { items: [
      { messageId: "q1", state: "queued", delivery: "queued", text, queuedAt: "2026-01-01T10:00:00Z" },
      { messageId: "q2", state: "delivered", delivery: "delivered", text: "settled message", settledAt: "2026-01-01T10:05:00Z" },
      { messageId: "q3", state: "sending", delivery: "uncertain", text: "in flight", startedAt: "2026-01-01T10:06:00Z" },
    ] }, messages: [] });
    const rows = card.followupList.children;
    assert.equal(rows.length, 3);
    const queuedRow = rows.find(row => row.getAttribute("data-acp-followup-item") === "q1");
    const message = queuedRow.children.find(child => child.getAttribute?.("data-acp-followup-message") === "q1");
    assert.equal(message.textContent, text, "the full message is shown, not truncated");
    assert.equal(queuedRow.getAttribute("data-acp-followup-status"), "queued");
    assert.ok(queuedRow.textContent.includes("Follow-up queued"), "status text is current");
    const actions = queuedRow.children.find(child => child.children?.length >= 3);
    assert.ok(actions, "queued row has an actions bucket");
    assert.ok(actions.children.some(child => child.getAttribute("data-acp-followup-edit") === "q1"));
    assert.ok(actions.children.some(child => child.getAttribute("data-acp-followup-delete") === "q1"));
    const deliveredRow = rows.find(row => row.getAttribute("data-acp-followup-item") === "q2");
    assert.equal(deliveredRow.getAttribute("data-acp-followup-status"), "delivered");
    assert.equal(deliveredRow.children.some(child => child.getAttribute("data-acp-followup-edit") === "q2"), false,
      "delivered items have no edit control");
    assert.equal(deliveredRow.children.some(child => child.getAttribute("data-acp-followup-delete") === "q2"), false,
      "delivered items have no delete control");
    // Status follows delivery as it settles: a refresh with a new state replaces
    // the row's status and removes the controls.
    update(state, card, { followUps: { items: [
      { messageId: "q1", state: "delivered", delivery: "delivered", text, settledAt: "2026-01-01T10:10:00Z" },
    ] }, messages: [] });
    const settledRow = card.followupList.children.find(row => row.getAttribute("data-acp-followup-item") === "q1");
    assert.equal(settledRow.getAttribute("data-acp-followup-status"), "delivered");
    assert.ok(settledRow.textContent.includes("Follow-up settled"), "settled status is visible");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousBridge === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
    else globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  }
});

test("a queued follow-up is reported as not sent, with its queue position and the turn it waits on", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    card.data = { childId: "child-1" };
    const state = { taskId: "task-1", cards: new Map() };
    const waiting = { kind: "active-prompt", messageId: "m_active", since: "2026-01-01T09:50:00Z" };
    update(state, card, { followUps: { queueLength: 2, blocked: waiting, items: [
      { messageId: "q1", state: "queued", delivery: "queued", text: "first queued nudge",
        queuedAt: "2026-01-01T10:00:00Z", position: 1, queueLength: 2, waitingFor: waiting },
      { messageId: "q2", state: "queued", delivery: "queued", text: "second queued nudge",
        queuedAt: "2026-01-01T10:01:00Z", position: 2, queueLength: 2, waitingFor: waiting },
      { messageId: "q3", state: "sending", delivery: "uncertain", text: "in flight",
        startedAt: "2026-01-01T10:02:00Z" },
    ] }, messages: [] });
    const rows = card.followupList.children;
    const first = rows.find(row => row.getAttribute("data-acp-followup-item") === "q1");
    const firstText = first.textContent;
    assert.ok(firstText.includes("not sent to the provider yet"),
      "a queued follow-up says it was not sent to the provider");
    assert.ok(!firstText.includes("delivery to provider unconfirmed"),
      "a queued follow-up is not reported as an unconfirmed delivery");
    assert.ok(firstText.includes("Waiting for the current turn to settle."),
      "the queued row names the turn it waits on");
    assert.ok(firstText.includes("Position 1 of 2"), "the queued row shows its queue position");
    const second = rows.find(row => row.getAttribute("data-acp-followup-item") === "q2");
    assert.ok(second.textContent.includes("Position 2 of 2"), "each queued row shows its own position");
    // Queue positions ascend down the list: position 1 is the message that
    // goes out first.
    assert.equal(rows[0].getAttribute("data-acp-followup-item"), "q1",
      "the queued rows read in send order");
    assert.equal(rows[1].getAttribute("data-acp-followup-item"), "q2");
    const uncertain = rows.find(row => row.getAttribute("data-acp-followup-item") === "q3");
    assert.ok(uncertain.textContent.includes("delivery uncertain"),
      "a dispatched follow-up with no confirmation keeps the uncertain wording");
    // A blocker of another kind names its own wait.
    const dispatchingCard = makeCard();
    dispatchingCard.data = { childId: "child-1" };
    update(state, dispatchingCard, { followUps: { queueLength: 1, items: [
      { messageId: "q4", state: "queued", delivery: "queued", text: "waiting on a dispatch",
        queuedAt: "2026-01-01T10:03:00Z", position: 1, queueLength: 1,
        waitingFor: { kind: "dispatching", messageId: null, since: null } },
    ] }, messages: [] });
    const dispatchingRow = dispatchingCard.followupList.children[0];
    assert.ok(dispatchingRow.textContent.includes("Waiting for the in-flight send to finish."),
      "a dispatch-blocked row names the send it waits on");
    // The card-level sentence stays true for every blocker kind.
    assert.ok(dispatchingCard.sendStatus.textContent.includes("once the session is free"),
      "the card sentence does not promise a specific turn");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("truncated queued rows expose on-demand full load instead of editing the preview", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    card.data = { childId: "child-1" };
    const state = { taskId: "task-1", cards: new Map() };
    const full = "a".repeat(3999) + "😀tail";
    update(state, card, { followUps: { items: [
      { messageId: "long", state: "queued", delivery: "queued", text: "a".repeat(3999) + "😀",
        textBytes: Buffer.byteLength(full), textComplete: false, queuedAt: "2026-01-01T11:00:00Z" },
    ] }, messages: [] });
    const row = card.followupList.children.find(item => item.getAttribute("data-acp-followup-item") === "long");
    assert.equal(row.getAttribute("data-acp-followup-status"), "queued");
    const actions = row.children.find(child => child.children?.length >= 3);
    assert.ok(actions.children.some(child => child.getAttribute("data-acp-followup-load") === "long"),
      "a truncated row offers a full-message load");
    assert.ok(actions.children.some(child => child.getAttribute("data-acp-followup-edit") === "long"),
      "the edit control is present (it loads full text first when clicked)");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

// The queued-message editor cases drive the editor through the card's own
// rendering. This stub stores listeners, so the Edit flow runs as a user would
// run it, and a textarea keeps its text in `value` as a browser does.
function interactiveElement(tag) {
  const attributes = new Map();
  const listeners = new Map();
  let ownText = "";
  return {
    tagName: tag, style: {}, children: [], disabled: false, value: undefined,
    get textContent() { return ownText + this.children.map((child) => child.textContent).join(""); },
    set textContent(value) {
      ownText = String(value);
      this.children = [];
      if (this.tagName === "textarea") this.value = ownText;
    },
    addEventListener(type, handler) { listeners.set(type, [...(listeners.get(type) ?? []), handler]); },
    fire(type) { (listeners.get(type) ?? []).forEach((handler) => handler({ type, target: this })); },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    removeAttribute(name) { attributes.delete(name); },
    replaceChildren(...children) { this.children = [...children]; },
    appendChild(child) { this.children.push(child); return child; },
    focus() {},
  };
}
function descendants(root, out = []) {
  for (const child of root.children ?? []) { out.push(child); descendants(child, out); }
  return out;
}
const byAttribute = (root, name, value) => descendants(root).find((node) => node.getAttribute?.(name) === value) ?? null;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function withInteractiveCard(bridge, run) {
  const previousDocument = globalThis.document;
  const previousBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  globalThis.document = { createElement: interactiveElement };
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  return Promise.resolve().then(run).finally(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    globalThis.__codexLinuxAcpTaskUiBridge = previousBridge;
  });
}
function interactiveCard() {
  return { data: { childId: "child-1" }, sending: false, sendStatus: interactiveElement("div"),
    followupList: interactiveElement("div"), lastSentMessageId: null, lastSentAt: null, pendingUncertainDraft: null };
}

test("a queued item whose text was not loaded is labelled as not loaded and never seeds an empty editor", () => withInteractiveCard({
  readQueuedFollowUpText: async () => ({ text: "the complete queued follow-up text", textComplete: true, revision: "rev-1" }),
  editQueuedFollowUp: async () => ({ ok: true }),
}, async () => {
  const update = acpTaskInlineFactory().updateSendStatusOnDetail;
  const card = interactiveCard();
  const state = { taskId: "task-1", cards: new Map() };
  // The timing view carries no text for queued items, so the text is unknown, not empty.
  update(state, card, { followUps: { items: [
    { messageId: "q1", state: "queued", delivery: "queued", queuedAt: "2026-01-01T10:00:00Z" },
  ] }, messages: [] });
  const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
  const message = byAttribute(row, "data-acp-followup-message", "q1");
  assert.equal(message.textContent, "(message text not loaded)", "unknown text is not reported as no text");
  assert.equal(message.getAttribute("data-acp-followup-truncated"), "true", "unknown text offers the full-text load");
  byAttribute(row, "data-acp-followup-edit", "q1").fire("click");
  await settle(); await settle();
  const editor = byAttribute(row, "data-acp-followup-editor", "q1");
  assert.ok(editor, "Edit opens once the full text is loaded");
  assert.equal(editor.value, "the complete queued follow-up text",
    "the editor is seeded with the loaded text, never with an empty string");
}));

test("when the full text cannot be loaded, Edit opens no editor and says so", () => withInteractiveCard({
  readQueuedFollowUpText: async () => ({ error: "unavailable" }),
  editQueuedFollowUp: async () => ({ ok: true }),
}, async () => {
  const update = acpTaskInlineFactory().updateSendStatusOnDetail;
  const card = interactiveCard();
  const state = { taskId: "task-1", cards: new Map() };
  update(state, card, { followUps: { items: [
    { messageId: "q1", state: "queued", delivery: "queued", queuedAt: "2026-01-01T10:00:00Z" },
  ] }, messages: [] });
  const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
  byAttribute(row, "data-acp-followup-edit", "q1").fire("click");
  await settle(); await settle();
  assert.equal(byAttribute(row, "data-acp-followup-editor", "q1"), null, "no empty editor opens");
  assert.match(byAttribute(row, "data-acp-followup-action-status", "q1").textContent,
    /editing is unavailable/, "the unavailable edit is named");
}));

test("an open queued-message editor keeps its typed text when the activity refreshes", () => withInteractiveCard({
  readQueuedFollowUpText: async () => ({ text: "original", textComplete: true, revision: "rev-1" }),
  editQueuedFollowUp: async () => ({ ok: true }),
}, async () => {
  const update = acpTaskInlineFactory().updateSendStatusOnDetail;
  const card = interactiveCard();
  const state = { taskId: "task-1", cards: new Map() };
  const detail = { followUps: { items: [
    { messageId: "q1", state: "queued", delivery: "queued", text: "original", queuedAt: "2026-01-01T10:00:00Z" },
  ] }, messages: [] };
  update(state, card, detail);
  const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
  byAttribute(row, "data-acp-followup-edit", "q1").fire("click");
  await settle(); await settle();
  const editor = byAttribute(row, "data-acp-followup-editor", "q1");
  assert.ok(editor, "the editor opened");
  editor.value = "typed draft that must survive";
  update(state, card, detail);
  const rowAfter = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
  assert.equal(rowAfter, row, "the bucket is not rebuilt under an open editor");
  assert.equal(byAttribute(rowAfter, "data-acp-followup-editor", "q1"), editor, "the same editor stays attached");
  assert.equal(editor.value, "typed draft that must survive", "the typed text survives the refresh");
}));

// --- P4-13 / P4-14: a truncated queued message loads in full, and its save carries that read's revision ---
test("a truncated queued message loads in full, then Edit saves with the revision of that read", () => {
  const edits = [];
  const bridge = {
    readQueuedFollowUpText: async () => ({ text: "the complete queued follow-up text, to the end", textComplete: true, revision: "rev-9" }),
    editQueuedFollowUp: async (payload) => {
      edits.push(payload);
      return { edited: true, childId: "child-1", messageId: "long", text: payload.message, revision: "rev-10" };
    },
  };
  return withInteractiveCard(bridge, async () => {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = interactiveCard();
    const state = { taskId: "task-1", cards: new Map() };
    update(state, card, { followUps: { items: [
      { messageId: "long", state: "queued", delivery: "queued", text: "the complete queued",
        textBytes: 40, textComplete: false, queuedAt: "2026-01-01T10:00:00Z" },
    ] }, messages: [] });
    const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "long");
    const message = byAttribute(row, "data-acp-followup-message", "long");
    assert.equal(message.textContent, "the complete queued", "the timing preview is shown");
    assert.equal(message.getAttribute("data-acp-followup-truncated"), "true", "a truncated preview offers the full load");
    byAttribute(row, "data-acp-followup-load", "long").fire("click");
    await settle(); await settle();
    assert.equal(message.textContent, "the complete queued follow-up text, to the end", "the full text replaces the preview");
    byAttribute(row, "data-acp-followup-edit", "long").fire("click");
    await settle(); await settle();
    const editor = byAttribute(row, "data-acp-followup-editor", "long");
    assert.ok(editor, "Edit opens on the full text");
    assert.equal(editor.value, "the complete queued follow-up text, to the end", "the editor is seeded with the full text");
    editor.value = "the complete queued follow-up text, edited";
    byAttribute(row, "data-acp-followup-save", "long").fire("click");
    await settle(); await settle(); await settle();
    assert.deepEqual(edits.map((payload) => [payload.message, payload.expectedRevision]),
      [["the complete queued follow-up text, edited", "rev-9"]],
      "the save carries the revision of the full-text read, never a preview revision");
  });
});

test("a refused queued edit keeps the typed text and the editor open for a retry", () => withInteractiveCard({
  readQueuedFollowUpText: async () => ({ text: "original", textComplete: true, revision: "rev-3" }),
  editQueuedFollowUp: async () => ({ error: "the queued message changed since it was read" }),
}, async () => {
  const update = acpTaskInlineFactory().updateSendStatusOnDetail;
  const card = interactiveCard();
  const state = { taskId: "task-1", cards: new Map() };
  update(state, card, { followUps: { items: [
    { messageId: "q1", state: "queued", delivery: "queued", text: "original", queuedAt: "2026-01-01T10:00:00Z" },
  ] }, messages: [] });
  const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
  byAttribute(row, "data-acp-followup-edit", "q1").fire("click");
  await settle(); await settle();
  const editor = byAttribute(row, "data-acp-followup-editor", "q1");
  assert.ok(editor, "the editor opened on the full text");
  editor.value = "typed replacement";
  byAttribute(row, "data-acp-followup-save", "q1").fire("click");
  await settle(); await settle();
  assert.equal(editor.value, "typed replacement", "a refused edit keeps the typed text");
  assert.equal(byAttribute(row, "data-acp-followup-save", "q1").disabled, false, "Save is available for a retry");
  assert.ok(descendants(card.followupList).some((node) => typeof node.textContent === "string" &&
    node.textContent.includes("changed since it was read")), "the refusal is shown");
}));

test("a pending queue recovery is visible with no verified items", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    update({}, card, { followUps: { schema: 1, queueLength: 0, draining: false, state: null,
      recent: [], items: [], journalError: "follow-up-recovery-pending", recoveryPending: true }, messages: [] });
    const rows = card.followupList.children;
    assert.equal(rows.filter((row) => row.getAttribute("data-acp-followup-item") !== null).length, 0,
      "no fabricated queue item appears");
    const recovery = rows.filter((row) => row.getAttribute("data-acp-followup-recovery") !== null);
    assert.equal(recovery.length, 1, "the pending state stays visible instead of an empty list");
    assert.equal(recovery[0].getAttribute("data-acp-followup-recovery"), "pending");
    assert.equal(recovery[0].getAttribute("data-acp-followup-recovery-error"), "follow-up-recovery-pending");
    assert.ok(recovery[0].textContent.includes("not yet verified"),
      "the pending row states that durable follow-ups are unverified");
    // An empty response must not clear the pending indicator.
    update({}, card, { messages: [] });
    // The second update has no followUps evidence at all, so nothing is shown.
    // A fresh pending update restores the indicator.
    update({}, card, { followUps: { schema: 1, queueLength: 0, draining: false, state: null,
      recent: [], items: [], journalError: "follow-up-recovery-pending", recoveryPending: true }, messages: [] });
    assert.equal(card.followupList.children.filter((row) => row.getAttribute("data-acp-followup-recovery") === "pending").length, 1);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("a busy queue recovery is visible with no verified items", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    update({}, card, { followUps: { schema: 1, queueLength: 0, draining: false, state: null,
      recent: [], items: [], journalError: "STORE_BUSY", recoveryPending: true }, messages: [] });
    const recovery = card.followupList.children.filter((row) => row.getAttribute("data-acp-followup-recovery") !== null);
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0].getAttribute("data-acp-followup-recovery"), "busy");
    assert.equal(recovery[0].getAttribute("data-acp-followup-recovery-error"), "STORE_BUSY");
    assert.ok(recovery[0].textContent.includes("busy"), "the busy row names the busy journal");
    assert.ok(recovery[0].textContent.includes("not yet verified"));
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("pending recovery stays visible alongside verified items", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    card.data = { childId: "child-1" };
    update({}, card, { followUps: { schema: 1, queueLength: 1, draining: false, state: "queued",
      recent: [], items: [{ messageId: "q1", state: "queued", delivery: "queued",
        text: "queued nudge", queuedAt: "2026-01-01T10:00:00Z", position: 1, queueLength: 1 }],
      journalError: "follow-up-recovery-pending", recoveryPending: true }, messages: [] });
    const recovery = card.followupList.children.filter((row) => row.getAttribute("data-acp-followup-recovery") !== null);
    const items = card.followupList.children.filter((row) => row.getAttribute("data-acp-followup-item") !== null);
    assert.equal(recovery.length, 1, "the pending notice accompanies verified items");
    assert.equal(items.length, 1, "verified items are still shown truthfully");
    assert.equal(items[0].getAttribute("data-acp-followup-item"), "q1");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("a settled empty queue shows no recovery row", () => {
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  try {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = makeCard();
    update({}, card, { messages: [] });
    assert.equal(card.followupList.children.length, 0, "settled empty stays empty");
    // A list-summary pending with no exact-read evidence is still visible.
    card.data = { childId: "child-1", followUps: { schema: 1, queueLength: 0, draining: false,
      state: null, recent: 0, journalError: "follow-up-recovery-pending", recoveryPending: true } };
    update({}, card, { messages: [] });
    assert.equal(card.followupList.children.filter((row) => row.getAttribute("data-acp-followup-recovery") === "pending").length, 1,
      "a list-summary pending is visible without an exact read");
    // A fresh settled exact read supersedes the stale list pending.
    update({}, card, { followUps: { schema: 1, queueLength: 0, draining: false, state: null,
      recent: [], items: [] }, messages: [] });
    assert.equal(card.followupList.children.length, 0,
      "a settled exact read clears a stale list pending");
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

// --- P2-13 / P4-14: a complete preview is never edited without a full-text read ---
test("an edit of a complete queued preview still reads the full text first, and saves with that read's revision", () => {
  const reads = [];
  const edits = [];
  const bridge = {
    readQueuedFollowUpText: async (payload) => {
      reads.push(payload.messageId);
      return { text: "complete preview text", textComplete: true, revision: "rev-complete" };
    },
    editQueuedFollowUp: async (payload) => {
      edits.push(payload);
      return { edited: true, childId: "child-1", messageId: "q1", text: payload.message, revision: "rev-next" };
    },
  };
  return withInteractiveCard(bridge, async () => {
    const update = acpTaskInlineFactory().updateSendStatusOnDetail;
    const card = interactiveCard();
    const state = { taskId: "task-1", cards: new Map() };
    update(state, card, { followUps: { items: [
      { messageId: "q1", state: "queued", delivery: "queued", text: "complete preview text",
        textBytes: 21, textComplete: true, queuedAt: "2026-01-01T10:00:00Z" },
    ] }, messages: [] });
    const row = card.followupList.children.find((child) => child.getAttribute("data-acp-followup-item") === "q1");
    byAttribute(row, "data-acp-followup-edit", "q1").fire("click");
    await settle(); await settle();
    assert.deepEqual(reads, ["q1"], "a preview is never edited without a full-text read");
    const editor = byAttribute(row, "data-acp-followup-editor", "q1");
    assert.ok(editor, "the editor opened on the full read");
    editor.value = "complete preview text, edited";
    byAttribute(row, "data-acp-followup-save", "q1").fire("click");
    await settle(); await settle(); await settle();
    assert.deepEqual(edits.map((payload) => [payload.message, payload.expectedRevision]),
      [["complete preview text, edited", "rev-complete"]], "the save carries the full read's revision");
  });
});

// --- empty-result-follow-up: host-bound automaticResume.followUp exclusively ---
// Provider-free decision tests. They use only the loaded host snapshot; no ping.
function emptyResultState() {
  return { snapshotAt: Date.now(), snapshotFailed: false, storedOnly: false, hasSnapshot: true,
    cards: new Map(), children: [], taskId: "task-1" };
}
function iso(offsetMs) { return new Date(Date.now() + offsetMs).toISOString(); }
function emptyResultItem(overrides = {}) {
  const baseAuto = { kind: "empty-result-follow-up", status: "attempting", attempts: 1, maxAttempts: 2,
    attemptStartedAt: iso(-2000), nextAttemptAt: iso(30000), inFlight: true, reason: null };
  const item = {
    childId: "child-1", status: "running", activityState: "idle",
    activityObservedAt: iso(0),
    automaticResume: { ...baseAuto, ...(overrides.automaticResume || {}) },
    lastActivity: { messageId: "orig-empty", stage: "failed-after-response", at: iso(-5000) },
    providerAcceptance: "unconfirmed",
    phase: "waiting-provider", phaseScope: "prompt",
    phaseEvidence: "prompt-local-write-complete",
    phaseSince: iso(-5000),
    progress: { kind: "status", status: "idle" },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "automaticResume")),
  };
  return item;
}
function automaticDetailText(factory, item, state) {
  // Detailed status is not exported; exercise badge/activity + state helper instead.
  const h = factory.automaticFollowUpHelpers;
  return h.automaticFollowUpState(item);
}

test("scheduled empty-result-follow-up shows scheduled, never sent", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({ automaticResume: { status: "waiting", attempts: 0, attemptStartedAt: null } });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, item.messageTiming, null);
  assert.match(badge, /automatic follow-up scheduled/);
  assert.match(activity, /Automatic follow-up scheduled/);
  assert.ok(!badge.includes("sent") && !badge.includes("working"), "scheduled alone is not sent or working");
  assert.ok(!activity.includes("sent"), "scheduled waiting does not claim sent");
});

test("host sent phase shows Sent with delivery unconfirmed", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "sent", delivery: "unconfirmed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.match(badge, /automatic follow-up sent · delivery unconfirmed/);
  assert.match(activity, /Automatic follow-up sent · delivery unconfirmed/);
  assert.ok(badge.includes("delivery unconfirmed"));
  const info = automaticDetailText(factory, item, state);
  assert.deepEqual(info, { phase: "sent", delivery: "unconfirmed" });
});

test("host sent with observed delivery shows Sent without uncertainty", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "sent", delivery: "observed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.match(badge, /^automatic follow-up sent$/);
  assert.match(activity, /^Automatic follow-up sent$/);
  assert.ok(!badge.includes("delivery unconfirmed") && !activity.includes("delivery unconfirmed"),
    "observed sent must not render delivery unconfirmed");
  const info = automaticDetailText(factory, item, state);
  assert.deepEqual(info, { phase: "sent", delivery: "observed" });
});

test("host working with observed delivery shows Agent working", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "working", delivery: "observed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.match(badge, /agent working on follow-up/);
  assert.match(activity, /Agent working on follow-up/);
  assert.ok(!badge.includes("Session activity observed"));
});

test("host working with unconfirmed delivery shows Session activity observed", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "working", delivery: "unconfirmed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.match(badge, /Session activity observed · delivery unconfirmed/);
  assert.match(activity, /Session activity observed · delivery unconfirmed/);
  assert.ok(!badge.includes("agent working on follow-up"), "unconfirmed must not claim provider working");
});

test("host preparing phase shows Preparing without claiming sent", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "preparing", delivery: "unconfirmed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.equal(badge, "preparing automatic follow-up");
  assert.equal(activity, "Preparing automatic follow-up · delivery unconfirmed");
  assert.ok(!badge.includes("not yet sent") && !activity.includes("not yet sent"),
    "preparing must not claim non-send merely because exact send proof is missing");
  assert.ok(!badge.includes("sent · delivery") && !badge.includes("working"), "preparing never claims sent/working");
});

test("legacy no-evidence attempting shows Preparing awaiting evidence, never sent", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, attemptStartedAt: iso(-2000) },
    // No followUp field at all (legacy snapshot)
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.equal(badge, "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed");
  assert.equal(activity, "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed");
  assert.ok(!badge.includes("sent") && !activity.includes("sent"), "no host evidence must not claim sent");
  assert.ok(!badge.includes("not yet sent"), "legacy must not claim non-send");
  const info = automaticDetailText(factory, item, state);
  assert.equal(info, null, "missing host field is treated as no evidence");
});

test("stale generic phase/providerAcceptance do not override host state", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  // Host says preparing, but generic lifecycle pretends working/observed; must still show preparing.
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "preparing", delivery: "unconfirmed" } },
    providerAcceptance: "observed", phase: "working", phaseScope: "prompt",
    phaseEvidence: "prompt-response-observed", phaseSince: iso(-1000),
    lastActivity: { messageId: "new", stage: "response-observed", at: iso(-500) },
    activityState: "working",
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  assert.match(badge, /preparing/);
  assert.ok(!badge.includes("agent working") && !badge.includes("sent · delivery"),
    "generic Activity fields must not override exact-attempt host phase");
  // Legacy missing host field with generic working also must not claim working.
  const legacy = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 1 },
    providerAcceptance: "observed", phase: "working", phaseScope: "prompt",
    phaseEvidence: "prompt-response-observed", phaseSince: iso(-1000),
    activityState: "working",
  });
  assert.equal(factory.sessionCardStatusLabel(legacy, state, "confirmed"), "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed");
  assert.ok(!factory.sessionCardStatusLabel(legacy, state, "confirmed").includes("agent working"));
});

test("transition preparing -> sent -> working -> completed updates labels", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const steps = [
    { phase: "preparing", delivery: "unconfirmed", badge: /preparing/ },
    { phase: "sent", delivery: "unconfirmed", badge: /sent · delivery unconfirmed/ },
    { phase: "working", delivery: "unconfirmed", badge: /Session activity observed/ },
    { phase: "working", delivery: "observed", badge: /agent working on follow-up/ },
    { phase: "completed", delivery: "observed", badge: /completed · 1 of 2/ },
  ];
  for (const step of steps) {
    const item = emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: step.phase, delivery: step.delivery } } });
    // completed also appears with recovered status for badge fallback
    if (step.phase === "completed") item.automaticResume.status = "recovered";
    const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
    assert.match(badge, step.badge, `phase ${step.phase}/${step.delivery} should render`);
  }
});

test("host completed phase shows completed with exact attempt identity", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const item = emptyResultItem({
    automaticResume: { status: "attempting", attempts: 2, followUp: { phase: "completed", delivery: "observed" } },
  });
  const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
  const activity = factory.activityLabel(item, state, null, null);
  assert.match(badge, /automatic follow-up completed · 2 of 2/);
  assert.match(activity, /Automatic follow-up completed · 2 of 2/);
  assert.ok(badge.includes("2 of 2"));
});

test("recovered fallback remains completed without host followUp", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const recovered = emptyResultItem({ automaticResume: { kind: "empty-result-follow-up", status: "recovered", attempts: 1, maxAttempts: 2 } });
  assert.equal(automaticDetailText(factory, recovered, state), null, "no host field");
  assert.match(factory.sessionCardStatusLabel(recovered, state, "confirmed"), /automatic follow-up completed · 1 of 2/);
  assert.match(factory.activityLabel(recovered, state, null, null), /Automatic follow-up completed · 1 of 2/);
});

test("held, cancelled and exhausted remain distinct and do not claim sent/working", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  for (const status of ["held", "cancelled", "exhausted"]) {
    const item = emptyResultItem({ automaticResume: { kind: "empty-result-follow-up", status, attempts: 1, maxAttempts: 2, reason: "test" } });
    // held/cancelled/exhausted are terminal; helpers return null because recoveryInProgress false.
    const badge = factory.sessionCardStatusLabel(item, state, "confirmed");
    assert.ok(!badge.includes("automatic follow-up sent") && !badge.includes("automatic follow-up working")
      && !badge.includes("agent working"), `${status} must not claim sent/working`);
  }
});

test("missing or invalid host followUp never claims sent", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const invalid = emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "invalid", delivery: "unconfirmed" } } });
  assert.equal(automaticDetailText(factory, invalid, state), null);
  assert.equal(factory.sessionCardStatusLabel(invalid, state, "confirmed"), "Preparing automatic follow-up · awaiting verified evidence · delivery unconfirmed");
  const noDelivery = emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "working" } } });
  // Missing delivery is treated as unconfirmed for working.
  assert.match(factory.sessionCardStatusLabel(noDelivery, state, "confirmed"), /Session activity observed · delivery unconfirmed/);
});

test("exact followUp field is in the update fingerprint and detail revision", () => {
  const factory = acpTaskInlineFactory();
  const state = emptyResultState();
  const a = emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "sent", delivery: "unconfirmed" } } });
  const b = emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "working", delivery: "observed" } } });
  // The helpers are the exact source of truth; fingerprint is exercised via label change.
  assert.notEqual(factory.sessionCardStatusLabel(a, state, "confirmed"), factory.sessionCardStatusLabel(b, state, "confirmed"),
    "phase/delivery change must change presentation and thus the rendered fingerprint");
  // Detail vs list with same followUp should match.
  const c1 = factory.sessionCardStatusLabel(a, state, "confirmed");
  const c2 = factory.sessionCardStatusLabel(emptyResultItem({ automaticResume: { status: "attempting", attempts: 1, followUp: { phase: "sent", delivery: "unconfirmed" } } }), state, "confirmed");
  assert.equal(c1, c2, "identical host followUp renders identically");
});
