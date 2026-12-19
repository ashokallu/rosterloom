"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { acpTaskInlineFactory } = require("./renderer/task-inline.js");

function makeElement(tag, text) {
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    style: { cssText: "" },
    children,
    _text: text == null ? "" : String(text),
    get textContent() {
      if (children.length === 0) return this._text;
      return children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    },
    set textContent(v) {
      children.length = 0;
      this._text = v == null ? "" : String(v);
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    appendChild(child) { children.push(child); return child; },
    append(...items) { for (const item of items) children.push(item); },
    replaceChildren(...items) { children.length = 0; this._text = ""; for (const item of items) children.push(item); },
    addEventListener() {},
  };
  return el;
}

function withFakeDocument(fn) {
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDocument;
  }
}

function makeCard(data = {}) {
  return {
    data: { childId: "synthetic-child-1", status: "running", ...data },
    allMessages: [],
    sending: false,
    sendStatus: makeElement("p"),
    followupList: makeElement("div"),
    draft: { value: "" },
    lastSentMessageId: null,
    lastSentAt: null,
    pendingUncertainDraft: null,
    retainedSend: null,
    queuedEditor: null,
  };
}

test("superseded orchestrator follow-up failure becomes historical after later direct prompt and reply", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const failedFollowUp = {
      messageId: "fu-failed-1",
      actor: "codex",
      state: "failed",
      delivery: "not-dispatched",
      text: "Check the follow-up state",
      reason: "the authenticated current checkout changed during verification",
      queuedAt: "2026-12-18T12:08:48Z",
      settledAt: "2026-12-18T12:13:57Z",
    };

    // First, before any later prompt arrives, the failure is current and red.
    const beforeSupersede = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: { schema: 1, queueLength: 0, state: "failed", items: [], recent: [failedFollowUp] },
      messages: [
        { messageId: "p-initial", actor: "codex", text: "Initial turn", createdAt: "2026-12-18T12:05:00Z" },
        { messageId: "r-initial", actor: "agent", text: "Committed", createdAt: "2026-12-18T12:13:55Z", replyToMessageId: "p-initial" },
      ],
      activity: [
        { messageId: "p-initial", stage: "complete", at: "2026-12-18T12:13:55Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, beforeSupersede);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "failed");
    assert.match(card.sendStatus.textContent, /Latest orchestrator follow-up failed: the authenticated current checkout changed during verification/);
    assert.equal(card.followupList.children.length, 1);
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), null);

    // Later direct prompt at 12:14:35 and reply at 12:17:03; child is idle waiting for follow-up.
    const afterSupersede = {
      ...beforeSupersede,
      messages: [
        ...beforeSupersede.messages,
        { messageId: "p-later", actor: "codex", text: "Proceed after commit", createdAt: "2026-12-18T12:14:35Z" },
        { messageId: "r-later", actor: "agent", text: "Done waiting", createdAt: "2026-12-18T12:17:03Z", replyToMessageId: "p-later" },
      ],
      activity: [
        ...beforeSupersede.activity,
        { messageId: "p-later", stage: "response-observed", at: "2026-12-18T12:17:02Z" },
        { messageId: "p-later", stage: "complete", at: "2026-12-18T12:17:03Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, afterSupersede);

    // Banner is no longer red failed; reflects the newer reply and marks prior failure historical.
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "reply");
    assert.doesNotMatch(card.sendStatus.textContent, /Latest orchestrator follow-up failed/);
    assert.match(card.sendStatus.textContent, /Latest orchestrator follow-up reply received\./);
    assert.match(card.sendStatus.textContent, /historical/i);

    // Historical failure receipt remains visible in the follow-up list without active red error styling.
    assert.equal(card.followupList.children.length, 1);
    const row = card.followupList.children[0];
    assert.equal(row.getAttribute("data-acp-followup-historical"), "true");
    assert.equal(row.getAttribute("data-acp-followup-reason"), "the authenticated current checkout changed during verification");
    assert.doesNotMatch(row.style.cssText, /#ef4444/);
    assert.match(row.textContent, /Follow-up failed: the authenticated current checkout changed during verification \(historical\)/);
    assert.match(row.textContent, /Check the follow-up state/);

    // Subsequent idle poll does not flap back to red failed.
    updateSendStatusOnDetail({}, card, afterSupersede);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "reply");
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), "true");
  });
});

test("uncertain earlier follow-up delivery stays visible and is never demoted by a later prompt", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-uncertain-1",
          actor: "codex",
          state: "interrupted-uncertain",
          delivery: "uncertain",
          text: "Ambiguous write follow-up",
          reason: "host restarted during dispatch",
          queuedAt: "2026-12-18T12:08:48Z",
          settledAt: "2026-12-18T12:13:57Z",
        }],
      },
      messages: [
        { messageId: "p-later", actor: "codex", text: "Later prompt", createdAt: "2026-12-18T12:14:35Z" },
        { messageId: "r-later", actor: "agent", text: "Later reply", createdAt: "2026-12-18T12:17:03Z", replyToMessageId: "p-later" },
      ],
      activity: [
        { messageId: "p-later", stage: "complete", at: "2026-12-18T12:17:03Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, detail);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "uncertain");
    assert.match(card.sendStatus.textContent, /delivery uncertain/);
    assert.equal(card.followupList.children.length, 1);
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), null);
  });
});

test("later superseding prompt with unconfirmed delivery keeps uncertainty visible instead of claiming reply", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "working" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-failed-2",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "Earlier failed follow-up",
          reason: "the authenticated current checkout changed during verification",
          queuedAt: "2026-12-18T12:08:48Z",
          settledAt: "2026-12-18T12:13:57Z",
        }],
      },
      messages: [
        { messageId: "p-later-uncertain", actor: "codex", text: "Retry cleanly", createdAt: "2026-12-18T12:14:35Z" },
      ],
      activity: [
        { messageId: "p-later-uncertain", stage: "local-write-unconfirmed", at: "2026-12-18T12:14:36Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, detail);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "uncertain");
    assert.match(card.sendStatus.textContent, /delivery uncertain/i);
    assert.match(card.sendStatus.textContent, /historical/i);
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), "true");
  });
});

test("later superseding prompt delivered to local transport shows delivered rather than stale failure", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "working" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-failed-3",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "Earlier failed follow-up",
          reason: "host rejected follow-up",
          queuedAt: "2026-12-18T12:08:48Z",
          settledAt: "2026-12-18T12:13:57Z",
        }],
      },
      messages: [
        { messageId: "p-later-sent", actor: "codex", text: "Fresh prompt", createdAt: "2026-12-18T12:14:35Z" },
      ],
      activity: [
        { messageId: "p-later-sent", stage: "local-write-complete", at: "2026-12-18T12:14:36Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, detail);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "delivered");
    assert.match(card.sendStatus.textContent, /delivered to local transport; provider receipt unconfirmed/i);
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), "true");
  });
});

test("failed follow-up without parseable timestamp fails closed and is not superseded by unprovably ordered prompts", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-failed-notime",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "No timestamp receipt",
          reason: "checkout changed",
        }],
      },
      messages: [
        { messageId: "p-only", actor: "codex", text: "Prompt", createdAt: "2026-12-18T12:14:35Z" },
        { messageId: "r-only", actor: "agent", text: "Reply", createdAt: "2026-12-18T12:17:03Z", replyToMessageId: "p-only" },
      ],
      activity: [
        { messageId: "p-only", stage: "complete", at: "2026-12-18T12:17:03Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, detail);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "failed");
    assert.equal(card.followupList.children[0].getAttribute("data-acp-followup-historical"), null);
  });
});

test("cascade-failed follow-up queue rows are not falsely marked historical (Finding 3)", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [
          {
            messageId: "fu-cascade-2",
            actor: "codex",
            state: "failed",
            delivery: "not-dispatched",
            text: "Second queued follow-up",
            reason: "an earlier queued follow-up failed; this message was not dispatched",
            queuedAt: "2026-12-18T12:09:00.000Z",
            settledAt: "2026-12-18T12:13:57.005Z",
          },
          {
            messageId: "fu-root-1",
            actor: "codex",
            state: "failed",
            delivery: "not-dispatched",
            text: "First queued follow-up",
            reason: "the authenticated current checkout changed during verification",
            queuedAt: "2026-12-18T12:08:48.000Z",
            settledAt: "2026-12-18T12:13:57.000Z",
          },
        ],
      },
      messages: [
        { messageId: "p-initial", actor: "codex", text: "Initial turn", createdAt: "2026-12-18T12:05:00.000Z" },
        { messageId: "r-initial", actor: "agent", text: "Done", createdAt: "2026-12-18T12:13:55.000Z", replyToMessageId: "p-initial" },
      ],
      activity: [
        { messageId: "p-initial", stage: "complete", at: "2026-12-18T12:13:55.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, card, detail);
    assert.equal(card.sendStatus.getAttribute("data-acp-send-state"), "failed");
    assert.equal(card.followupList.children.length, 2);
    for (const row of card.followupList.children) {
      assert.equal(row.getAttribute("data-acp-followup-historical"), null);
      assert.match(row.style.cssText, /#ef4444/);
      assert.doesNotMatch(row.textContent, /\(historical\)/);
    }
  });
});

test("a later merely queued follow-up does not downgrade an earlier failed row to historical (Finding 3)", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const card = makeCard();
    const detail = {
      status: "running",
      progress: { kind: "status", status: "working" },
      followUps: {
        schema: 1,
        queueLength: 1,
        state: "queued",
        items: [{
          messageId: "fu-queued-next",
          actor: "codex",
          state: "queued",
          delivery: "queued",
          text: "Waiting in queue",
          queuedAt: "2026-12-18T12:14:10.000Z",
        }],
        recent: [{
          messageId: "fu-failed-earlier",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "Failed earlier",
          reason: "the authenticated current checkout changed during verification",
          queuedAt: "2026-12-18T12:08:48.000Z",
          settledAt: "2026-12-18T12:13:57.000Z",
        }],
      },
      messages: [],
      activity: [],
    };
    updateSendStatusOnDetail({}, card, detail);
    const failedRow = card.followupList.children.find(
      (r) => r.getAttribute("data-acp-followup-item") === "fu-failed-earlier"
    );
    assert.ok(failedRow);
    assert.equal(failedRow.getAttribute("data-acp-followup-historical"), null);
    assert.match(failedRow.style.cssText, /#ef4444/);
  });
});

test("earlier running turn without createdAt completing after queued failure does not supersede it (Finding 4)", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();

    // Case A: earlier prompt lacks createdAt, has recorded@12:05 and complete@12:14:05 after Q1 failed@12:13:57.
    const cardA = makeCard();
    const detailA = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-failed-early",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "Queued follow-up",
          reason: "the authenticated current checkout changed during verification",
          queuedAt: "2026-12-18T12:08:48.000Z",
          settledAt: "2026-12-18T12:13:57.000Z",
        }],
      },
      messages: [
        { messageId: "p-earlier-nocreated", actor: "codex", text: "Earlier running turn" },
        { messageId: "r-earlier", actor: "agent", text: "Earlier reply", createdAt: "2026-12-18T12:14:05.000Z", replyToMessageId: "p-earlier-nocreated" },
      ],
      activity: [
        { messageId: "p-earlier-nocreated", stage: "recorded", at: "2026-12-18T12:05:00.000Z" },
        { messageId: "p-earlier-nocreated", stage: "complete", at: "2026-12-18T12:14:05.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardA, detailA);
    assert.equal(cardA.sendStatus.getAttribute("data-acp-send-state"), "failed");
    assert.equal(cardA.followupList.children[0].getAttribute("data-acp-followup-historical"), null);

    // Case B: earlier prompt lacks createdAt and only has a completion timestamp (no start event).
    const cardB = makeCard();
    const detailB = {
      ...detailA,
      activity: [
        { messageId: "p-earlier-nocreated", stage: "complete", at: "2026-12-18T12:14:05.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardB, detailB);
    assert.equal(cardB.sendStatus.getAttribute("data-acp-send-state"), "failed");
    assert.equal(cardB.followupList.children[0].getAttribute("data-acp-followup-historical"), null);

    // Case C: failed item is in messages at index 1; an earlier message at index 0 with a skewed later timestamp must not supersede it.
    const cardC = makeCard();
    const detailC = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: {
        schema: 1,
        queueLength: 0,
        state: "failed",
        items: [],
        recent: [{
          messageId: "fu-in-journal",
          actor: "codex",
          state: "failed",
          delivery: "not-dispatched",
          text: "Failed in journal",
          reason: "host rejected follow-up",
          queuedAt: "2026-12-18T12:08:48.000Z",
          settledAt: "2026-12-18T12:13:57.000Z",
        }],
      },
      messages: [
        { messageId: "p-skewed-earlier", actor: "codex", text: "Earlier in journal", createdAt: "2026-12-18T12:15:00.000Z" },
        { messageId: "fu-in-journal", actor: "codex", text: "Failed in journal", createdAt: "2026-12-18T12:13:57.000Z" },
      ],
      activity: [
        { messageId: "p-skewed-earlier", stage: "complete", at: "2026-12-18T12:15:05.000Z" },
        { messageId: "fu-in-journal", stage: "failed-unconfirmed", prelaunchInterrupted: true, at: "2026-12-18T12:13:57.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardC, detailC);
    assert.equal(cardC.sendStatus.getAttribute("data-acp-send-state"), "failed");
  });
});

test("steered superseding follow-up resolves owning turn reply and active receipt instead of staying uncertain (Finding 5)", () => {
  withFakeDocument(() => {
    const { updateSendStatusOnDetail } = acpTaskInlineFactory();
    const failedFollowUp = {
      messageId: "fu-failed-before-steer",
      actor: "codex",
      state: "failed",
      delivery: "not-dispatched",
      text: "Earlier failed follow-up",
      reason: "the authenticated current checkout changed during verification",
      queuedAt: "2026-12-18T12:08:48.000Z",
      settledAt: "2026-12-18T12:13:57.000Z",
    };

    // Active steered turn (before reply arrives): shows delivered + steered receipt, not uncertain.
    const cardActive = makeCard();
    const detailActive = {
      status: "running",
      progress: { kind: "status", status: "working" },
      followUps: { schema: 1, queueLength: 0, state: "failed", items: [], recent: [failedFollowUp] },
      messages: [
        { messageId: "p-turn2", actor: "codex", text: "Turn 2 prompt", createdAt: "2026-12-18T12:14:35.000Z" },
        { messageId: "s-turn2", actor: "codex", text: "Steered refinement", createdAt: "2026-12-18T12:15:00.000Z" },
      ],
      activity: [
        { messageId: "p-turn2", stage: "local-write-complete", at: "2026-12-18T12:14:36.000Z" },
        { messageId: "s-turn2", stage: "steered", steeredTurnMessageId: "p-turn2", at: "2026-12-18T12:15:00.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardActive, detailActive);
    assert.equal(cardActive.sendStatus.getAttribute("data-acp-send-state"), "delivered");
    assert.match(cardActive.sendStatus.textContent, /steered into active turn/i);
    assert.match(cardActive.sendStatus.textContent, /historical/i);
    assert.equal(cardActive.followupList.children[0].getAttribute("data-acp-followup-historical"), "true");

    // Completed steered turn: resolves reply through steeredTurnMessageId -> reply state with steered receipt.
    const detailCompleted = {
      ...detailActive,
      progress: { kind: "status", status: "idle" },
      messages: [
        ...detailActive.messages,
        { messageId: "r-turn2", actor: "agent", text: "Completed steered turn", createdAt: "2026-12-18T12:17:03.000Z", replyToMessageId: "p-turn2" },
      ],
      activity: [
        ...detailActive.activity,
        { messageId: "p-turn2", stage: "response-observed", at: "2026-12-18T12:17:02.000Z" },
        { messageId: "p-turn2", stage: "complete", at: "2026-12-18T12:17:03.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardActive, detailCompleted);
    assert.equal(cardActive.sendStatus.getAttribute("data-acp-send-state"), "reply");
    assert.match(cardActive.sendStatus.textContent, /\(steered\) reply received\./);
    assert.match(cardActive.sendStatus.textContent, /historical/i);
    assert.equal(cardActive.followupList.children[0].getAttribute("data-acp-followup-historical"), "true");

    // Unlinked steered prompt (missing owning turn): fails closed to uncertain.
    const cardUnlinked = makeCard();
    const detailUnlinked = {
      status: "running",
      progress: { kind: "status", status: "idle" },
      followUps: { schema: 1, queueLength: 0, state: "failed", items: [], recent: [failedFollowUp] },
      messages: [
        { messageId: "s-orphan", actor: "codex", text: "Orphan steer", createdAt: "2026-12-18T12:15:00.000Z" },
      ],
      activity: [
        { messageId: "s-orphan", stage: "steered", steeredTurnMessageId: "missing-turn", at: "2026-12-18T12:15:00.000Z" },
      ],
    };
    updateSendStatusOnDetail({}, cardUnlinked, detailUnlinked);
    assert.equal(cardUnlinked.sendStatus.getAttribute("data-acp-send-state"), "uncertain");
  });
});
