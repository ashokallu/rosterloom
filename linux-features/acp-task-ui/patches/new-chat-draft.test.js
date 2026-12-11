"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { descriptor } = require("./new-chat-draft.js");

const source = [
  'const route={E:path=>path};',
  'function start(router,t,events){const{onFreshChatDraftCreated:f,onNavigate:b}=t;',
  'const H=router.prepareNavigation((0,route.E)("/"),t);(false||null!=H)&&((b?.(),t?.codexAppMode!=null)?events.push("mode"):void 0,H())}',
  'globalThis.entry={startNewConversation:start};',
].join("");

test("ACP draft resets before a prepared New chat navigation commits", () => {
  assert.ok(descriptor.assetMatch(source));
  const patched = descriptor.apply(source);
  assert.notEqual(patched, source);
  assert.ok(descriptor.assetMatch(patched));
  assert.equal(descriptor.apply(patched), patched);
  const events = [];
  const context = { __codexLinuxAcpTurnPicker: { beginNewChatDraft: () => events.push("reset") } };
  vm.runInNewContext(patched, context);
  const router = { prepareNavigation: () => () => events.push("navigate") };
  context.entry.startNewConversation(router, {}, events);
  context.entry.startNewConversation({ prepareNavigation: () => null }, {}, events);
  assert.deepEqual(events, ["reset", "navigate"]);
});

test("ACP draft reset skips ambiguous navigation matches", t => {
  const warn = t.mock.method(console, "warn", () => {});
  const ambiguous = source + source;
  assert.equal(descriptor.assetMatch(ambiguous), false);
  assert.equal(descriptor.apply(ambiguous), ambiguous);
  assert.equal(warn.mock.callCount(), 1);
});

test("ACP draft reset ignores assets that only reference the navigation helpers", () => {
  const references = 'globalThis.entry={onFreshChatDraftCreated:noop,startNewConversation:noop};';
  assert.equal(descriptor.assetMatch(references), false);
});
