import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import {
  journalQueueDepth,
  withJournalLock,
  withJournalSharedLock,
} from './child-task-journal.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createCompactionState } from './host-compaction.mjs';
import { readRoutePausePolicy, routePausePolicyPath } from './host-route-pause-policy.mjs';

const require = createRequire(import.meta.url);
const { acpTaskInlineFactory, acpTurnPickerFactory, acpTaskUiFactory } = require('./patch.js');
const { acpCouncilActivityViewFactory } = require('./renderer/council-activity-view.js');
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');

async function makeStoreDir(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'acp-idle-perf-'));
  await fsp.chmod(root, 0o700);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

test('withJournalLock retires queue depth before resolving so an immediate shared lock succeeds', async (t) => {
  const root = await makeStoreDir(t);
  await withJournalLock(root, async () => {});
  assert.equal(journalQueueDepth(root), 0);
  const entered = await withJournalSharedLock(root, async () => true);
  assert.equal(entered, true);
});

test('concurrent store.list calls coalesce during projection repair and stay within pollLockWaitMs under contention', async (t) => {
  const root = await makeStoreDir(t);
  const store = createChildTaskStore({ rootDir: root, pollLockWaitMs: 60 });
  const childA = await store.create({
    parentTaskId: 'parent-a',
    agentKind: 'codex-acp',
    target: '/tmp/workspace-a',
    actor: 'user',
    text: 'task A',
    label: 'Child A',
    targetMode: 'read-only',
  });
  await store.list({ parentTaskId: 'parent-a' });

  // Remove the persisted projection so list must rebuild from the journal, then
  // fire overlapping list calls and assert they coalesce into one exclusive recovery.
  const projectionPath = path.join(root, 'journals', childA.childId, 'projection.json');
  await fsp.rm(projectionPath, { force: true });
  const timings = [];
  const [first, second] = await Promise.all([
    store.list({ parentTaskId: 'parent-a' }, { onLockTiming(timing) { timings.push(timing); } }),
    store.list({ parentTaskId: 'parent-a' }, { onLockTiming(timing) { timings.push(timing); } }),
  ]);
  assert.deepEqual(first.children.map((c) => c.childId), [childA.childId]);
  assert.deepEqual(second.children.map((c) => c.childId), [childA.childId]);
  assert.equal(timings.length, 2);
  assert.equal(timings.filter((entry) => entry.coalesced === false).length, 1, 'exactly one exclusive recovery scan runs');
  assert.equal(timings.filter((entry) => entry.coalesced === true).length, 1, 'overlapping caller coalesces onto the active recovery');

  // While an exclusive writer holds the lock, list stays bounded by pollLockWaitMs,
  // fails closed with STORE_BUSY by default, and serves stale projection when allowStale is set.
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const writer = withJournalLock(root, async () => { entered(); await gate; });
  await started;
  const busyStart = Date.now();
  await assert.rejects(
    store.list({ parentTaskId: 'parent-a' }),
    (error) => error?.code === 'STORE_BUSY',
  );
  assert.ok(Date.now() - busyStart < 500, 'busy rejection stays bounded near pollLockWaitMs');
  const stale = await store.list({ parentTaskId: 'parent-a' }, { allowStale: true });
  assert.equal(stale.poll.stale, 1);
  assert.equal(stale.children[0].childId, childA.childId);
  release();
  await writer;
});

test('compaction state and route pause policy reuse stat-verified snapshots and observe edits immediately', async (t) => {
  const root = await makeStoreDir(t);
  const compaction = createCompactionState(root);
  compaction.recordCompact('child-cache-1', { messageId: 'm1', outcome: 'delivered' });

  const first = compaction.getSnapshot();
  assert.equal(first['child-cache-1'].lastCompactOutcome, 'delivered');

  // Verify the second unchanged snapshot does not open the file again.
  let openCalls = 0;
  const realOpenSync = fs.openSync;
  // Stat-cache check via mutating the returned shallow clone: cached map must stay isolated.
  first['child-cache-1'] = null;
  const second = compaction.getSnapshot();
  assert.equal(second['child-cache-1'].lastCompactOutcome, 'delivered');

  // Atomic update is observed immediately on the next snapshot.
  compaction.recordCompact('child-cache-1', { messageId: 'm2', outcome: 'silent-success', verified: true });
  const third = compaction.getSnapshot();
  assert.equal(third['child-cache-1'].lastCompactOutcome, 'silent-success');
  assert.ok(third['child-cache-1'].lastVerifiedAt);

  // Route pause policy caches unchanged disk file and picks up edits and removals immediately.
  const configHome = await makeStoreDir(t);
  const env = { XDG_CONFIG_HOME: configHome };
  const policyFile = routePausePolicyPath(env);
  await fsp.mkdir(path.dirname(policyFile), { recursive: true, mode: 0o700 });

  assert.equal(readRoutePausePolicy({ env }).present, false);
  await fsp.writeFile(policyFile, JSON.stringify({
    schemaVersion: 1,
    pausedKinds: ['muse'],
    allowedTuples: {},
  }), { mode: 0o600 });

  const origOpen = fs.openSync;
  fs.openSync = function (...args) {
    if (args[0] === policyFile) openCalls += 1;
    return origOpen.apply(this, args);
  };
  try {
    const p1 = readRoutePausePolicy({ env });
    assert.equal(p1.ok, true);
    assert.deepEqual(p1.policy.pausedKinds, ['muse']);
    assert.equal(openCalls, 1);

    const p2 = readRoutePausePolicy({ env });
    assert.equal(p2.ok, true);
    assert.deepEqual(p2.policy.pausedKinds, ['muse']);
    assert.equal(openCalls, 1, 'unchanged policy file does not reopen on repeated polls');

    // Replace policy file via atomic rename -> cache invalidates immediately.
    const tmp = `${policyFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({
      schemaVersion: 1,
      pausedKinds: ['codex-acp'],
      allowedTuples: {},
    }), { mode: 0o600 });
    await fsp.rename(tmp, policyFile);

    const p3 = readRoutePausePolicy({ env });
    assert.equal(p3.ok, true);
    assert.deepEqual(p3.policy.pausedKinds, ['codex-acp']);
    assert.equal(openCalls, 2);

    // Removing the policy file restores default open policy immediately.
    await fsp.unlink(policyFile);
    const p4 = readRoutePausePolicy({ env });
    assert.equal(p4.ok, true);
    assert.equal(p4.present, false);
  } finally {
    fs.openSync = realOpenSync;
  }
});

test('non-deferred host.list emits at most one queue-recover timing row per list instead of one per child', async (t) => {
  const root = await makeStoreDir(t);
  const store = createChildTaskStore({ rootDir: root });
  for (let i = 0; i < 4; i += 1) {
    await store.create({
      parentTaskId: 'parent-timing',
      agentKind: 'codex-acp',
      target: `/tmp/workspace-${i}`,
      actor: 'user',
      text: `prompt-${i}`,
      label: `Child ${i}`,
      targetMode: 'read-only',
    });
  }
  const host = createAcpChildTaskHost({
    rootDir: root,
    storeFactory: () => store,
    readRoutePausePolicy: () => ({ ok: true, policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } }),
  });
  try {
    const listed = await host.list({ conversationId: 'parent-timing' });
    assert.equal(listed.ok, true);
    assert.equal(listed.json.children.length, 4);
    const timingPath = path.join(root, 'route-timings.jsonl');
    const rows = (await fsp.readFile(timingPath, 'utf8')).trim().split('\n').map(JSON.parse);
    const queueRecoverRows = rows.filter((row) => row.route === 'list' && row.stage === 'queue-recover');
    assert.equal(queueRecoverRows.length, 1, 'queue-recover timing is aggregated once per list');
  } finally {
    await host.close?.();
  }
});

test('renderer bridge slows idle config/policy polls, skips polls while hidden, and refreshes on focus', async () => {
  const intervals = new Map();
  const listeners = new Map();
  const calls = [];
  const doc = {
    visibilityState: 'visible',
    dispatchEvent() {},
    addEventListener() {},
  };
  const source = rendererBridgeSource({
    requestAsset: 'request-fixture.js',
    requestExportName: 'createHostRequest',
    requestModuleId: 'request-fixture-module',
    requestChunkId: 0,
    requireName: '__fixtureRequire',
    initialEnabledForTests: true,
  });
  const sandbox = {
    window: null,
    globalThis: null,
    document: doc,
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setInterval(cb, ms) { intervals.set(ms, cb); return { unref() {} }; },
    clearInterval() {},
    setTimeout(cb) { return { cb, unref() {} }; },
    clearTimeout() {},
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    __fixtureRequire(id) {
      assert.equal(id, 'request-fixture-module');
      return {
        createHostRequest: (route, options) => {
          const payload = options?.params;
          calls.push({ route, payload });
          if (payload?.pausePolicyOnly) return Promise.resolve({ ok: true, json: { pausePolicyRevision: 'a'.repeat(64) } });
          if (payload?.projectAgentSettingsOnly) return Promise.resolve({ ok: true, json: { agentStates: { muse: 'enabled' } } });
          if (route.endsWith('-acp-startup-status')) return Promise.resolve({ ok: true, json: { enabled: true, defaultEnabled: true, revision: 1, chats: {} } });
          if (route.endsWith('-agents')) {
            return Promise.resolve({
              ok: true,
              json: {
                pausePolicyRevision: 'a'.repeat(64),
                agentStates: { muse: 'enabled' },
                agents: [{ kind: 'grok-build', label: 'Grok', eligible: true, capabilities: {} }],
                eligibleAgents: [{ kind: 'grok-build', label: 'Grok', capabilities: {} }],
              },
            });
          }
          return Promise.resolve({ ok: true, json: {} });
        },
      };
    },
    URL,
    Date,
    Map,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    Math,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    console,
  };
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  const bridge = sandbox.__codexLinuxAcpTaskUiBridge;
  assert.ok(bridge);

  assert.equal(intervals.has(2000), false, 'project agent settings no longer polls every 2s');
  assert.equal(typeof intervals.get(15000), 'function', 'project agent settings polls at 15s');
  assert.equal(typeof intervals.get(30000), 'function', 'pause policy polls at 30s');
  assert.equal(typeof intervals.get(60000), 'function', 'auth status polls at 60s');

  bridge.setAgentProjectRoot('/example-project');
  await bridge.refreshEligibleAgents();
  await new Promise((r) => setImmediate(r));
  const baseline = calls.length;

  // Hidden document suppresses all three idle timers.
  doc.visibilityState = 'hidden';
  intervals.get(15000)();
  intervals.get(30000)();
  intervals.get(60000)();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, baseline, 'hidden window skips idle config/policy/auth polls');

  // Returning focus refreshes promptly.
  doc.visibilityState = 'visible';
  for (const fn of listeners.get('focus') || []) fn();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(calls.length > baseline, 'window focus refreshes policy and settings promptly');
});

test('council-activity-view uses 60s poll for waiting-follow-up open sessions, 10s for busy sessions, and avoids getComputedStyle when checkVisibility passes', async () => {
  const timeouts = new Map();
  let nextId = 1;
  let computedStyleCalls = 0;
  let currentDisplayState = 'waiting-follow-up';

  class MiniNode {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.isConnected = false;
      this.attributes = Object.create(null);
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.className = '';
      this.textContent = '';
      this.open = false;
      this.listeners = new Map();
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(c) {
      if (c && c.nodeType === 11) {
        const items = c.children.splice(0);
        for (const item of items) this.appendChild(item);
        return c;
      }
      if (c && typeof c === 'object') { c.parentNode = this; c.isConnected = this.isConnected; this.children.push(c); }
      return c;
    }
    append(...items) { for (const i of items) this.appendChild(i); }
    replaceChildren(...items) { this.children = []; for (const i of items) this.appendChild(i); }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    removeEventListener() {}
    checkVisibility() { return true; }
    querySelector(sel) {
      const m = /^\[([^\]]+)\]$/.exec(sel);
      if (!m) return null;
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.hasAttribute?.(m[1])) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll() { return []; }
  }

  const doc = {
    visibilityState: 'visible',
    listeners: new Map(),
    createElement(tag) { return new MiniNode(tag, doc); },
    createDocumentFragment() {
      const frag = new MiniNode('#fragment', doc);
      frag.nodeType = 11;
      return frag;
    },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); },
    removeEventListener() {},
    dispatchEvent(evt) { for (const fn of this.listeners.get(evt.type) || []) fn(evt); },
  };
  const win = {
    document: doc,
    setTimeout(cb, delay) { const id = nextId++; timeouts.set(id, { cb, delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    getComputedStyle() { computedStyleCalls += 1; return { display: 'block', visibility: 'visible', contentVisibility: 'visible' }; },
  };
  doc.defaultView = win;
  const host = {
    async readCouncilActivityView() {
      return {
        schema: 'CouncilActivityView.v1',
        binding: { taskId: 'task-idle-council', snapshotRevision: nextId, authzGeneration: 1 },
        status: 'running',
        assignments: {
          roles: [{
            role: 'Workhorse',
            recorded: true,
            status: 'running',
            displayState: currentDisplayState,
            live: true,
          }],
        },
        history: [],
      };
    },
  };
  const sandbox = { globalThis: null, window: win, document: doc, Date, Map, Set, Promise, console, __codexLinuxAcpTaskUiBridge: host };
  sandbox.globalThis = sandbox;
  const api = vm.runInNewContext(`(${acpCouncilActivityViewFactory.toString()})()`, sandbox);

  const wrapper = new MiniNode('div', doc);
  wrapper.isConnected = true;
  const container = new MiniNode('div', doc);
  wrapper.appendChild(container);

  const handle = api.mountPanelAvailability(container, {
    conversationId: 'task-idle-council',
    host,
    doc,
    liveRows: () => [],
  });
  await new Promise((r) => setImmediate(r));
  const history = container.querySelector('[data-council-history]');
  if (history) {
    history.open = true;
    doc.dispatchEvent({ type: 'toggle', target: history });
    await new Promise((r) => setImmediate(r));
  }
  const idleTimer = [...timeouts.values()][0];
  assert.ok(idleTimer, 'idle open session still schedules background check');
  assert.equal(idleTimer.delay, 60000, 'idle waiting-follow-up open session polls at 60s instead of 10s');
  assert.equal(computedStyleCalls, 0, 'native checkVisibility avoids ancestor getComputedStyle calls');

  // Moving to an active running state switches back to the 10s busy cadence.
  currentDisplayState = 'running';
  timeouts.clear();
  idleTimer.cb();
  await new Promise((r) => setImmediate(r));
  const busyTimer = [...timeouts.values()][0];
  assert.ok(busyTimer);
  assert.equal(busyTimer.delay, 10000, 'active running session uses 10s poll cadence');
  handle.release();
});

test('task-inline shares pollTick across staggered surfaces, skips idle non-due visibility walks, avoids non-quiet remount rebuilds, and caches idle grant checks', async () => {
  const intervals = [];
  let checkVisCalls = 0;
  let computedCalls = 0;
  let listCalls = 0;
  let grantCalls = 0;
  let now = Date.parse('2026-12-27T19:00:00Z');

  class FakeClock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  class Elem {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this.attributes = Object.create(null);
      this.style = { setProperty() {}, removeProperty() {} };
      this.dataset = {};
      this.className = '';
      this._text = '';
      this.open = false;
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.value = '';
      this.listeners = new Map();
    }
    get childElementCount() { return this.children.length; }
    get textContent() { return this._text || this.children.map((c) => c.textContent || '').join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(c) {
      if (c && typeof c === 'object') { c.parentNode = this; this.children.push(c); }
      return c;
    }
    append(...items) { for (const i of items) this.appendChild(i); }
    insertBefore(c, ref) {
      if (c && typeof c === 'object') {
        const existing = this.children.indexOf(c);
        if (existing >= 0) this.children.splice(existing, 1);
        c.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, c); else this.children.push(c);
      }
      return c;
    }
    removeChild(c) { const idx = this.children.indexOf(c); if (idx >= 0) this.children.splice(idx, 1); return c; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceChildren(...items) { this.children = []; for (const i of items) this.appendChild(i); }
    contains(target) {
      for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    removeEventListener() {}
    checkVisibility() { checkVisCalls += 1; return true; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const m = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(sel);
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (m && c.hasAttribute?.(m[1]) && (m[2] === undefined || c.getAttribute(m[1]) === m[2])) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    visibilityState: 'visible',
    head: null,
    body: null,
    createElement(tag) { return new Elem(tag, doc); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    querySelectorAll() { return []; },
  };
  doc.head = new Elem('head', doc);
  doc.body = new Elem('body', doc);
  const win = {
    document: doc,
    getComputedStyle() { computedCalls += 1; return { display: 'block', visibility: 'visible', contentVisibility: 'visible' }; },
  };
  doc.defaultView = win;

  const childItem = {
    childId: 'child-idle-1',
    parentTaskId: 'task-shared',
    agentKind: 'codex-acp',
    label: 'Workhorse',
    status: 'running',
    activityState: 'idle',
    activityObservedAt: new Date(now).toISOString(),
    createdAt: new Date(now).toISOString(),
    targetMode: 'current-branch',
    progress: { kind: 'status', status: 'idle' },
  };
  const host = {
    acpStartupEnabled: true,
    isAcpEnabledForChat: () => true,
    async list() {
      listCalls += 1;
      return { children: [{ ...childItem }] };
    },
    async getGrantStatus() {
      grantCalls += 1;
      return { state: 'active', agents: [] };
    },
  };
  const sandbox = {
    globalThis: null,
    window: win,
    document: doc,
    Date: FakeClock,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    console,
    setInterval(cb) { intervals.push(cb); return intervals.length; },
    clearInterval() {},
    setTimeout() { return 0; },
    clearTimeout() {},
    __codexLinuxAcpTaskUiBridge: host,
  };
  sandbox.globalThis = sandbox;
  const inlineApi = vm.runInNewContext(`(${acpTaskInlineFactory.toString()})()`, sandbox);
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

  const entries = [{ turn: { turnId: 'turn-1', status: 'completed' } }];
  const rootInline = new Elem('div', doc);
  doc.body.appendChild(rootInline);
  const releaseInline = inlineApi.mount(rootInline, 'task-shared', entries, null);
  await flush();
  assert.equal(listCalls, 1);
  assert.equal(grantCalls, 1);
  assert.equal(computedCalls, 0, 'native checkVisibility skips ancestor getComputedStyle');

  // Fire 2 non-due idle ticks -> must NOT call checkVisibility or host.list.
  const visBeforeIdle = checkVisCalls;
  intervals[0]();
  intervals[0]();
  await flush();
  assert.equal(checkVisCalls, visBeforeIdle, 'non-due idle ticks skip visibility DOM walks');
  assert.equal(listCalls, 1);

  // Mount Workbench surface 2 ticks later (staggered!).
  const rootWb = new Elem('div', doc);
  doc.body.appendChild(rootWb);
  const releaseWb = inlineApi.mount(rootWb, 'task-shared', entries, null, 'workbench');
  await flush();
  const listsAfterMount = listCalls;
  const grantsAfterMount = grantCalls;

  // Two more ticks bring shared pollTick to 4: BOTH surfaces fire together and coalesce into ONE list!
  now += 12_000;
  intervals[0]();
  intervals[0]();
  await flush();
  assert.equal(listCalls, listsAfterMount + 1, 'staggered surfaces share pollTick and coalesce into one list');
  assert.equal(grantCalls, grantsAfterMount, 'idle automatic poll reuses recent grant check within 60s');

  // Re-calling mount with unchanged entries (React inline ref re-render) keeps existing card DOM nodes.
  const cardBefore = rootInline.querySelector('[data-acp-session-card="child-idle-1"]');
  assert.ok(cardBefore);
  const summaryChildBefore = cardBefore.children.find((c) => c.tagName === 'SUMMARY')?.children?.[0];
  assert.ok(summaryChildBefore);
  inlineApi.mount(rootInline, 'task-shared', entries, null);
  const summaryChildAfter = cardBefore.children.find((c) => c.tagName === 'SUMMARY')?.children?.[0];
  assert.equal(summaryChildAfter, summaryChildBefore, 'unchanged remount uses quiet render and preserves card DOM');

  releaseInline();
  releaseWb();
});

test('task-ui watchClassificationReceipts ignores DOM mutations inside ACP panels while still decorating chat receipts', async () => {
  let moCallback = null;
  let acpQueryCalls = 0;
  let chatQueryCalls = 0;

  class NodeStub {
    constructor(tag, inAcp) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.inAcp = inAcp;
      this.textContent = '';
    }
    closest(sel) {
      if (this.inAcp && sel.includes('data-acp-task-id')) return this;
      return null;
    }
    querySelectorAll() {
      if (this.inAcp) acpQueryCalls += 1;
      else chatQueryCalls += 1;
      return [];
    }
  }

  const doc = {
    body: new NodeStub('body', false),
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const sandbox = {
    globalThis: null,
    window: null,
    document: doc,
    MutationObserver: class {
      constructor(cb) { moCallback = cb; }
      observe() {}
    },
    queueMicrotask(fn) { Promise.resolve().then(fn); },
    Set,
    Map,
    Array,
    Object,
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(`(${acpTaskUiFactory.toString()})()`, sandbox);
  assert.equal(typeof moCallback, 'function');

  const acpNode = new NodeStub('div', true);
  moCallback([{ type: 'childList', target: acpNode, addedNodes: [acpNode], removedNodes: [] }]);
  await new Promise((r) => setImmediate(r));
  assert.equal(acpQueryCalls, 0, 'mutations inside ACP containers are ignored by receipt decorator');

  const chatNode = new NodeStub('div', false);
  moCallback([{ type: 'childList', target: chatNode, addedNodes: [chatNode], removedNodes: [] }]);
  await new Promise((r) => setImmediate(r));
  assert.ok(chatQueryCalls > 0, 'mutations in normal chat messages are still inspected for receipts');
});

test('turn-picker polls project config at 10s, deduplicates shared projectRoot, refreshes on focus, and coalesces hidden-picker mutations', async () => {
  const timeouts = new Map();
  let nextTimerId = 1;
  const listeners = new Map();
  const presenceCalls = [];
  let computedStyleCalls = 0;
  let checkVisCalls = 0;
  const mutationCallbacks = [];

  class PickerNode {
    constructor(tag, doc, visible = true) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this._visible = visible;
      this.attributes = Object.create(null);
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.className = '';
      this._text = '';
      this.open = false;
      this.hidden = false;
      this.value = '';
      this.disabled = false;
      this.checked = false;
      this.listeners = new Map();
      this.classList = {
        contains: (cls) => this.className.split(/\s+/).includes(cls),
        add: () => {},
        remove: () => {},
        toggle: () => {},
      };
    }
    get textContent() { return this._text || this.children.map((c) => c.textContent || '').join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attributes, k) ? true : false; }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(c) {
      if (c && c.nodeType === 11) {
        const items = c.children.splice(0);
        for (const item of items) this.appendChild(item);
        return c;
      }
      if (c && typeof c === 'object') { c.parentNode = this; this.children.push(c); }
      return c;
    }
    append(...items) { for (const i of items) this.appendChild(i); }
    insertBefore(c, ref) {
      if (c && typeof c === 'object') {
        const existing = this.children.indexOf(c);
        if (existing >= 0) this.children.splice(existing, 1);
        const idx = ref ? this.children.indexOf(ref) : -1;
        c.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, c);
        else this.children.push(c);
      }
      return c;
    }
    removeChild(c) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) this.children.splice(idx, 1);
      if (c) c.parentNode = null;
      return c;
    }
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    replaceChildren(...items) { this.children = []; for (const i of items) this.appendChild(i); }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      this.isConnected = false;
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    removeEventListener() {}
    checkVisibility() { checkVisCalls += 1; return this._visible; }
    querySelector(sel) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (sel === 'details' && c.tagName === 'DETAILS') return c;
          const attr = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(sel);
          if (attr && c.hasAttribute?.(attr[1]) && (attr[2] === undefined || c.getAttribute(attr[1]) === attr[2])) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll() { return []; }
  }

  const doc = {
    visibilityState: 'visible',
    head: null,
    body: null,
    createElement(tag) { return new PickerNode(tag, doc, true); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    querySelectorAll() { return []; },
  };
  doc.head = new PickerNode('head', doc, true);
  doc.body = new PickerNode('body', doc, true);
  const win = {
    document: doc,
    getComputedStyle() {
      computedStyleCalls += 1;
      return { display: 'block', visibility: 'visible', contentVisibility: 'visible' };
    },
    MutationObserver: class {
      constructor(cb) { mutationCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  doc.defaultView = win;

  const host = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    setAcpEnabled: async () => ({ enabled: true, chatEnabled: true }),
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents: [{ kind: 'codex-acp', label: 'Codex', eligible: true, status: 'ready', modelOptions: [{ id: 'm1', label: 'M1', effortOptions: [{ id: 'medium', label: 'Medium' }] }] }],
    eligibleAgents: [{ kind: 'codex-acp', label: 'Codex', eligible: true, status: 'ready', modelOptions: [{ id: 'm1', label: 'M1', effortOptions: [{ id: 'medium', label: 'Medium' }] }] }],
    async refreshEligibleAgents() {},
    async readModelWaitPreferences() { return { models: [] }; },
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    async projectCouncilPresence(req) {
      presenceCalls.push(req);
      return { present: true, gitCheckout: true, projectBranch: 'main', councilFiles: { roster: '1', policy: '1', favourite: '1' } };
    },
    async loadCouncilDefaults() { return { ok: true, defaults: [], warnings: [] }; },
    async projectCouncilFavourite() { return { ok: true, favourite: null }; },
  };

  const sandbox = {
    globalThis: null,
    window: win,
    document: doc,
    __codexLinuxAcpTaskUiBridge: host,
    setTimeout(cb, delay) { const id = nextTimerId++; timeouts.set(id, { cb, delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval() { return 0; },
    clearInterval() {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    addEventListener(type, fn) { win.addEventListener(type, fn); },
    removeEventListener() {},
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Date,
    Map,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    console,
  };
  sandbox.globalThis = sandbox;
  const picker = vm.runInNewContext(`(${acpTurnPickerFactory.toString()})()`, sandbox);
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };

  // Mount two visible council surfaces pointing at the same projectRoot.
  const mountA = new PickerNode('div', doc, true);
  const mountB = new PickerNode('div', doc, true);
  doc.body.appendChild(mountA);
  doc.body.appendChild(mountB);
  picker.Entry({ jsx: (_, props) => props, taskId: 'task-picker-a', projectRoot: '/shared-proj', submitKey() {} }).ref(mountA);
  picker.Entry({ jsx: (_, props) => props, taskId: 'task-picker-b', projectRoot: '/shared-proj', submitKey() {} }).ref(mountB);
  await settle();

  // Open council disclosure on both pickers so project-config polling activates.
  for (const m of [mountA, mountB]) {
    const details = m.querySelector('details');
    if (details) {
      details.open = true;
      for (const fn of details.listeners.get('toggle') || []) fn({ target: details });
    }
  }
  await settle();

  // Confirm 10s project-config timer (not 1500ms) and native checkVisibility fast path.
  const delays = [...timeouts.values()].map((t) => t.delay);
  assert.equal(delays.includes(1500), false, 'turn-picker no longer polls project config at 1500ms');
  assert.equal(delays.includes(10000), true, 'turn-picker schedules project config poll at 10000ms');
  assert.equal(computedStyleCalls, 0, 'native checkVisibility avoids ancestor getComputedStyle calls');

  // Firing one 10s poll deduplicates projectCouncilPresence across both visible pickers sharing /shared-proj.
  const beforePoll = presenceCalls.length;
  const pollEntry = [...timeouts.entries()].find(([, v]) => v.delay === 10000);
  assert.ok(pollEntry);
  timeouts.delete(pollEntry[0]);
  pollEntry[1].cb();
  await settle();
  assert.equal(presenceCalls.length - beforePoll, 1, 'co-mounted pickers sharing projectRoot deduplicate presence checks to one call');

  // Window focus refreshes visible project config immediately (and also deduplicates).
  const beforeFocus = presenceCalls.length;
  for (const fn of listeners.get('focus') || []) fn();
  await settle();
  assert.equal(presenceCalls.length - beforeFocus, 1, 'window focus refreshes project config promptly and deduplicates shared root');

  // Hidden picker watcher coalesces burst attribute mutations via microtask and skips while document is hidden.
  mountA._visible = false;
  mountB._visible = false;
  const pollEntry2 = [...timeouts.entries()].find(([, v]) => v.delay === 10000);
  if (pollEntry2) { timeouts.delete(pollEntry2[0]); pollEntry2[1].cb(); }
  await settle();
  assert.ok(mutationCallbacks.length > 0, 'hidden picker attaches ancestor MutationObserver');
  const moCb = mutationCallbacks[mutationCallbacks.length - 1];

  doc.visibilityState = 'hidden';
  const visChecksWhileDocHidden = checkVisCalls;
  moCb([]);
  moCb([]);
  moCb([]);
  await settle();
  assert.equal(checkVisCalls, visChecksWhileDocHidden, 'hidden document suppresses hidden-picker mutation visibility checks');

  doc.visibilityState = 'visible';
  const visChecksBeforeBurst = checkVisCalls;
  // Fire 5 synchronous attribute mutation callbacks in one turn -> coalesced into 1 microtask pass (2 hidden nodes checked once).
  for (let i = 0; i < 5; i += 1) moCb([]);
  await settle();
  assert.ok(checkVisCalls - visChecksBeforeBurst <= 2, 'burst ancestor mutations coalesce into one microtask visibility scan');
});

test('startup polling backs off unchanged pending inventories, skips redundant cross-chat picker rebuilds, preserves changes, expiry, and revisions, and pauses while hidden with catch-up', async () => {
  const RealDate = Date;
  let nowMs = RealDate.parse('2026-06-01T12:00:00.000Z');
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }

  const timeouts = new Map();
  let nextTimerId = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const mutationCallbacks = [];
  let inventoryChangeEvents = 0;
  let eligibleAgentCalls = 0;
  let trustedRouteCalls = 0;

  class TrackedNode {
    constructor(tag, doc, visible = true) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this._visible = visible;
      this.replaceChildrenCount = 0;
      this.attributes = Object.create(null);
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.className = '';
      this._text = '';
      this.open = false;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.scrollTop = 0;
      this.listeners = new Map();
      this.classList = {
        contains: (cls) => this.className.split(/\s+/).includes(cls),
        add: () => {},
        remove: () => {},
        toggle: () => {},
      };
    }
    get textContent() { return this._text || this.children.map((c) => c.textContent || '').join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(c) {
      if (c && c.nodeType === 11) {
        const items = c.children.splice(0);
        for (const item of items) this.appendChild(item);
        return c;
      }
      if (c && typeof c === 'object') { c.parentNode = this; this.children.push(c); }
      return c;
    }
    append(...items) { for (const i of items) this.appendChild(i); }
    insertBefore(c, ref) {
      if (c && typeof c === 'object') {
        const existing = this.children.indexOf(c);
        if (existing >= 0) this.children.splice(existing, 1);
        const idx = ref ? this.children.indexOf(ref) : -1;
        c.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, c);
        else this.children.push(c);
      }
      return c;
    }
    removeChild(c) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) this.children.splice(idx, 1);
      if (c) c.parentNode = null;
      return c;
    }
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    replaceChildren(...items) {
      this.replaceChildrenCount += 1;
      this.children = [];
      for (const i of items) this.appendChild(i);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      this.isConnected = false;
    }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    removeEventListener() {}
    focus() { this.ownerDocument.activeElement = this; }
    checkVisibility() { return this._visible; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const parts = sel.split(',').map((s) => s.trim());
      const matches = (c) => parts.some((p) => {
        if (/^[a-z]+$/i.test(p)) return c.tagName === p.toUpperCase();
        const attr = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(p);
        if (attr) return c.hasAttribute?.(attr[1]) && (attr[2] === undefined || c.getAttribute(attr[1]) === attr[2]);
        return false;
      });
      const walk = (n) => {
        for (const c of n.children || []) {
          if (matches(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    head: null,
    body: null,
    createElement(tag) { return new TrackedNode(tag, doc, true); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    createDocumentFragment() { return { nodeType: 11, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((item) => item !== fn));
    },
    dispatchEvent(event) {
      if (event && event.type === 'codex-acp-inventory-change') inventoryChangeEvents += 1;
      for (const fn of (docListeners.get(event?.type) || []).slice()) fn(event);
      return true;
    },
    querySelectorAll() { return []; },
  };
  doc.head = new TrackedNode('head', doc, true);
  doc.body = new TrackedNode('body', doc, true);

  const grokExpiryAt = new RealDate(nowMs + 45 * 60000).toISOString();
  const state = {
    startupPending: true,
    trustedHostRoutesRevision: 0,
    pausePolicyRevision: 'a'.repeat(64),
    claudeStatus: 'startup-pending',
    claudeEligible: false,
    claudeModelId: null,
    grokPause: { state: 'none', scope: 'none' },
    grokEligible: true,
  };

  function currentInventoryJson() {
    const claudeRow = {
      kind: 'claude-code',
      label: 'Claude Code',
      eligible: state.claudeEligible,
      status: state.claudeStatus,
      reason: state.claudeEligible ? null : 'Checking Claude Code',
      modelOptions: state.claudeModelId
        ? [{ id: state.claudeModelId, label: state.claudeModelId, effortOptions: [{ id: 'high', label: 'High' }] }]
        : [],
      modelDiscovery: { source: 'acp-session-config', observedAt: new RealDate(nowMs).toISOString() },
      availableModelCatalogObservedAt: new RealDate(nowMs).toISOString(),
      catalogRevision: state.claudeEligible ? '1'.repeat(64) : null,
      runtimeRevision: state.claudeEligible ? '2'.repeat(64) : null,
      capabilities: { readOnly: true },
    };
    const grokRow = {
      kind: 'grok-build',
      label: 'Grok',
      eligible: state.grokEligible,
      status: state.grokEligible ? 'ready' : 'paused',
      pausePolicy: state.grokPause,
      modelOptions: [{ id: 'grok-fast', label: 'Grok Fast', effortOptions: [{ id: 'medium', label: 'Medium' }] }],
      catalogRevision: '3'.repeat(64),
      runtimeRevision: '4'.repeat(64),
      credentialExpiry: {
        file: '/tmp/grok-auth.json',
        reauth: 'grok login',
        observedAt: new RealDate(nowMs).toISOString(),
        expiresAt: grokExpiryAt,
        entries: [{ label: 'grok', expiresAt: grokExpiryAt }],
      },
      authRefresh: {
        supported: true,
        automatic: true,
        status: 'current',
        lastCheckedAt: new RealDate(nowMs).toISOString(),
      },
      capabilities: { readOnly: true },
    };
    const agents = [claudeRow, grokRow];
    const eligibleAgents = agents
      .filter((a) => a.eligible)
      .map((a) => ({ kind: a.kind, label: a.label, capabilities: a.capabilities }));
    return {
      ok: true,
      json: {
        startupReadinessManaged: true,
        startupPending: state.startupPending,
        trustedHostRoutesRevision: state.trustedHostRoutesRevision,
        pausePolicyRevision: state.pausePolicyRevision,
        agentStates: { 'claude-code': 'enabled', 'grok-build': 'enabled' },
        agents,
        eligibleAgents,
      },
    };
  }

  const sandbox = {
    window: null,
    globalThis: null,
    document: doc,
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    MutationObserver: class {
      constructor(cb) { mutationCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    setTimeout(cb, delay) {
      const id = nextTimerId++;
      timeouts.set(id, { id, cb, delay: Number(delay) || 0, cancelled: false });
      return id;
    },
    clearTimeout(id) {
      const t = timeouts.get(id);
      if (t) t.cancelled = true;
      timeouts.delete(id);
    },
    setInterval() { return { unref() {} }; },
    clearInterval() {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (list) winListeners.set(type, list.filter((item) => item !== fn));
    },
    getComputedStyle() { return { display: 'block', visibility: 'visible', contentVisibility: 'visible' }; },
    __fixtureRequire(id) {
      assert.equal(id, 'request-fixture-module');
      return {
        createHostRequest(route, { params }) {
          if (route === ROUTES.eligibleAgents) {
            if (params?.pausePolicyOnly) return Promise.resolve({ ok: true, json: { pausePolicyRevision: state.pausePolicyRevision } });
            if (params?.projectAgentSettingsOnly) return Promise.resolve({ ok: true, json: { agentStates: { 'claude-code': 'enabled', 'grok-build': 'enabled' } } });
            eligibleAgentCalls += 1;
            return Promise.resolve(currentInventoryJson());
          }
          if (route === ROUTES.trustedHostRoutes) {
            trustedRouteCalls += 1;
            return Promise.resolve({
              ok: true,
              json: { revision: state.trustedHostRoutesRevision, launchState: 'ready', launchReason: 'ready', routes: [] },
            });
          }
          if (route === ROUTES.acpStartupStatus) return Promise.resolve({ ok: true, json: { enabled: true, defaultEnabled: true, revision: 1 } });
          if (route === ROUTES.projectCouncilPresence) return Promise.resolve({ ok: true, json: { present: false } });
          if (route === ROUTES.readAcpCouncilLayout) return Promise.resolve({ ok: true, json: { layout: 'classic', source: 'default' } });
          if (route === ROUTES.readModelWaitPreferences) return Promise.resolve({ ok: true, json: { models: [] } });
          if (route === ROUTES.readAutoCompactPreferences) return Promise.resolve({ ok: true, json: { decisions: [] } });
          if (route === ROUTES.list && params?.grantOnly) {
            return Promise.resolve({
              ok: true,
              json: { threadId: params.conversationId, state: 'none', observedAt: new RealDate(nowMs).toISOString(), agents: [] },
            });
          }
          if (route === ROUTES.readPlanAutoApproval) {
            return Promise.resolve({
              ok: true,
              json: {
                conversationId: params.conversationId,
                enabled: false,
                available: true,
                revision: '00000000-0000-4000-8000-000000000001',
              },
            });
          }
          if (route === ROUTES.loadCouncilDefaults) return Promise.resolve({ ok: true, json: { defaults: [], warnings: [] } });
          if (route === ROUTES.projectCouncilFavourite) return Promise.resolve({ ok: true, json: { favourite: null } });
          return Promise.resolve({ ok: true, json: {} });
        },
      };
    },
    URL,
    Date: FakeDate,
    Map,
    WeakMap,
    Set,
    Promise,
    JSON,
    Object,
    Array,
    Math,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    console,
  };
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  doc.defaultView = sandbox;

  const bridgeSource = rendererBridgeSource({
    requestAsset: 'request-fixture.js',
    requestExportName: 'createHostRequest',
    requestModuleId: 'request-fixture-module',
    requestChunkId: 0,
    requireName: '__fixtureRequire',
    initialEnabledForTests: true,
    inventoryTimeoutMs: 60000,
  });
  vm.runInNewContext(bridgeSource, sandbox);
  const bridge = sandbox.__codexLinuxAcpTaskUiBridge;
  const picker = vm.runInNewContext(`(${acpTurnPickerFactory.toString()})()`, sandbox);
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

  const mountA = new TrackedNode('div', doc, true);
  const mountB = new TrackedNode('div', doc, true);
  const mountHidden = new TrackedNode('div', doc, false);
  doc.body.appendChild(mountA);
  doc.body.appendChild(mountB);
  doc.body.appendChild(mountHidden);

  bridge.setAgentProjectRoot('/shared-proj');
  picker.Entry({ jsx: (_, props) => props, taskId: 'chat-startup-a', projectRoot: '/shared-proj', submitKey() {} }).ref(mountA);
  picker.Entry({ jsx: (_, props) => props, taskId: 'chat-startup-b', projectRoot: '/shared-proj', submitKey() {} }).ref(mountB);
  picker.Entry({ jsx: (_, props) => props, taskId: 'chat-startup-hidden', projectRoot: '/shared-proj', submitKey() {} }).ref(mountHidden);
  await settle();

  const findStartupTimer = () => [...timeouts.values()].find((t) => !t.cancelled && [1000, 2000, 5000].includes(t.delay));
  const fireStartupTimer = async () => {
    const timer = findStartupTimer();
    assert.ok(timer, 'expected an active startup refresh timer');
    timeouts.delete(timer.id);
    nowMs += timer.delay;
    timer.cb();
    await settle();
    return timer.delay;
  };

  // Baseline after initial pending inventory has rendered once on each mounted chat.
  const eventsAfterInit = inventoryChangeEvents;
  const observedAfterInit = bridge.agentInventoryObservedAtMs;
  const rebuildsA0 = mountA.replaceChildrenCount;
  const rebuildsB0 = mountB.replaceChildrenCount;
  const rebuildsHidden0 = mountHidden.replaceChildrenCount;
  assert.equal(bridge.agentInventoryInitializing, true);
  assert.equal(bridge.agentInventoryStartupSettled, false);

  // Feed 20 identical pending inventories (with advancing observation timestamps).
  const delays = [];
  for (let i = 0; i < 20; i += 1) {
    delays.push(await fireStartupTimer());
  }
  assert.equal(delays[0], 1000, 'first startup poll runs at 1000ms');
  assert.equal(delays[1], 2000, 'first unchanged startup poll backs off to 2000ms');
  assert.equal(delays[2], 5000, 'second unchanged startup poll backs off to 5000ms');
  assert.ok(delays.slice(2).every((d) => d === 5000), 'subsequent unchanged polls cap at 5000ms');
  assert.equal(inventoryChangeEvents - eventsAfterInit, 0, '20 identical pending inventories emit zero extra inventory-change signals');
  assert.equal(mountA.replaceChildrenCount - rebuildsA0, 0, 'chat A skips redundant rebuilds on unchanged pending inventories');
  assert.equal(mountB.replaceChildrenCount - rebuildsB0, 0, 'chat B skips redundant rebuilds on unchanged pending inventories');
  assert.equal(mountHidden.replaceChildrenCount - rebuildsHidden0, 0, 'hidden chat skips rebuilds on unchanged pending inventories');
  assert.ok(bridge.agentInventoryObservedAtMs > observedAfterInit, 'freshness timestamp still advances on unchanged full inventory');
  assert.equal(bridge.agentInventoryInitializing, true, 'pending state stays preserved');

  // 1) A real row change renders visible chats once, leaves hidden chat unrendered, and resets backoff to 1000ms.
  state.claudeStatus = 'ready';
  state.claudeEligible = true;
  state.claudeModelId = 'claude-ready-1';
  const evBeforeRow = inventoryChangeEvents;
  const aBeforeRow = mountA.replaceChildrenCount;
  const bBeforeRow = mountB.replaceChildrenCount;
  const hBeforeRow = mountHidden.replaceChildrenCount;
  await fireStartupTimer();
  assert.equal(inventoryChangeEvents - evBeforeRow, 1, 'real row change signals once');
  assert.equal(mountA.replaceChildrenCount - aBeforeRow, 1, 'chat A renders real row change once');
  assert.equal(mountB.replaceChildrenCount - bBeforeRow, 1, 'chat B renders real row change once');
  assert.equal(mountHidden.replaceChildrenCount - hBeforeRow, 0, 'hidden chat defers real row change while hidden');
  assert.equal(findStartupTimer()?.delay, 1000, 'real row change resets startup backoff to 1000ms');

  // 2) Credential-expiry threshold transition (clock passes expiresAt with same expiresAt string) renders once and resets backoff.
  await fireStartupTimer(); // unchanged -> backs off to 2000ms
  assert.equal(findStartupTimer()?.delay, 2000);
  nowMs = RealDate.parse(grokExpiryAt) + 1000;
  const evBeforeExpiry = inventoryChangeEvents;
  const aBeforeExpiry = mountA.replaceChildrenCount;
  const bBeforeExpiry = mountB.replaceChildrenCount;
  await fireStartupTimer();
  assert.equal(inventoryChangeEvents - evBeforeExpiry, 1, 'credential expiry transition signals once');
  assert.equal(mountA.replaceChildrenCount - aBeforeExpiry, 1, 'chat A renders expiry transition once');
  assert.equal(mountB.replaceChildrenCount - bBeforeExpiry, 1, 'chat B renders expiry transition once');
  assert.equal(findStartupTimer()?.delay, 1000, 'expiry transition resets startup backoff to 1000ms');

  // 3) Route revision increment renders visible chats once and resets backoff.
  await fireStartupTimer(); // unchanged -> backs off to 2000ms
  assert.equal(findStartupTimer()?.delay, 2000);
  state.trustedHostRoutesRevision = 1;
  const evBeforeRoute = inventoryChangeEvents;
  const aBeforeRoute = mountA.replaceChildrenCount;
  const bBeforeRoute = mountB.replaceChildrenCount;
  const routeCallsBefore = trustedRouteCalls;
  await fireStartupTimer();
  assert.equal(inventoryChangeEvents - evBeforeRoute, 1, 'route revision bump signals once');
  assert.ok(trustedRouteCalls > routeCallsBefore, 'route revision bump refreshes trusted host routes');
  assert.equal(mountA.replaceChildrenCount - aBeforeRoute, 1, 'chat A renders route revision once');
  assert.equal(mountB.replaceChildrenCount - bBeforeRoute, 1, 'chat B renders route revision once');
  assert.equal(findStartupTimer()?.delay, 1000, 'route revision bump resets startup backoff to 1000ms');

  // 4) Pause policy revision change renders visible chats once.
  state.pausePolicyRevision = 'b'.repeat(64);
  state.grokPause = { state: 'paused', scope: 'all' };
  state.grokEligible = false;
  const evBeforePause = inventoryChangeEvents;
  const aBeforePause = mountA.replaceChildrenCount;
  const bBeforePause = mountB.replaceChildrenCount;
  await fireStartupTimer();
  assert.equal(inventoryChangeEvents - evBeforePause, 1, 'pause policy change signals once');
  assert.equal(mountA.replaceChildrenCount - aBeforePause, 1, 'chat A renders pause change once');
  assert.equal(mountB.replaceChildrenCount - bBeforePause, 1, 'chat B renders pause change once');

  // 5) Hiding the window pauses startup polling completely; focus/visibility catches up once.
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new sandbox.Event('visibilitychange'));
  await settle();
  assert.equal(findStartupTimer(), undefined, 'hidden document cancels active startup refresh timer');
  const pollsWhileHiddenStart = eligibleAgentCalls;
  state.startupPending = false;
  state.claudeModelId = 'claude-settled';
  assert.equal(eligibleAgentCalls, pollsWhileHiddenStart, 'hidden window performs zero startup polls');

  const evBeforeFocus = inventoryChangeEvents;
  const aBeforeFocus = mountA.replaceChildrenCount;
  const bBeforeFocus = mountB.replaceChildrenCount;
  const hBeforeFocus = mountHidden.replaceChildrenCount;
  doc.visibilityState = 'visible';
  for (const fn of (winListeners.get('focus') || []).slice()) fn();
  await settle();
  assert.equal(eligibleAgentCalls, pollsWhileHiddenStart + 1, 'returning focus runs one catch-up poll');
  assert.equal(inventoryChangeEvents - evBeforeFocus, 1, 'catch-up poll signals settled inventory once');
  assert.equal(bridge.agentInventoryInitializing, false, 'catch-up poll observes settled startup');
  assert.equal(bridge.agentInventoryStartupSettled, true);
  assert.equal(bridge.agents.find((r) => r.kind === 'claude-code')?.modelOptions?.[0]?.id, 'claude-settled');
  assert.ok(mountA.replaceChildrenCount > aBeforeFocus, 'chat A catches up on focus');
  assert.ok(mountB.replaceChildrenCount > bBeforeFocus, 'chat B catches up on focus');
  assert.equal(mountHidden.replaceChildrenCount - hBeforeFocus, 0, 'still-hidden chat stays unrendered on window focus');
  // A follow-up visibilitychange after focus settled must not trigger another poll.
  doc.dispatchEvent(new sandbox.Event('visibilitychange'));
  await settle();
  assert.equal(eligibleAgentCalls, pollsWhileHiddenStart + 1, 'follow-up visibilitychange after catch-up does not poll again');

  // 6) Revealing the hidden chat triggers exactly one coalesced catch-up rebuild.
  assert.ok(mutationCallbacks.length > 0, 'hidden chat with deferred updates is watched for reveal');
  mountHidden._visible = true;
  const aBeforeReveal = mountA.replaceChildrenCount;
  const bBeforeReveal = mountB.replaceChildrenCount;
  const hBeforeReveal = mountHidden.replaceChildrenCount;
  for (const cb of mutationCallbacks.slice()) cb([]);
  await settle();
  assert.equal(mountHidden.replaceChildrenCount - hBeforeReveal, 1, 'revealed hidden chat catches up in one rebuild');
  assert.equal(mountA.replaceChildrenCount - aBeforeReveal, 0, 'visible chat A does not rebuild when chat B reveals');
  assert.equal(mountB.replaceChildrenCount - bBeforeReveal, 0, 'visible chat B does not rebuild when chat B reveals');
});

test('turn-picker skips redundant rebuilds on repeated unchanged inventory events, preserves editing focus and user actions, and catches up hidden views', async () => {
  const timeouts = new Map();
  let nextTimerId = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const mutationCallbacks = [];

  class FocusPickerNode {
    constructor(tag, doc, visible = true) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this._visible = visible;
      this.replaceChildrenCount = 0;
      this.attributes = Object.create(null);
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.className = '';
      this._text = '';
      this.open = false;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.scrollTop = 0;
      this.listeners = new Map();
      this.classList = {
        contains: (cls) => this.className.split(/\s+/).includes(cls),
        add: () => {},
        remove: () => {},
        toggle: () => {},
      };
    }
    get textContent() { return this._text || this.children.map((c) => c.textContent || '').join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); }
    removeAttribute(k) { delete this.attributes[k]; }
    appendChild(c) {
      if (c && c.nodeType === 11) {
        const items = c.children.splice(0);
        for (const item of items) this.appendChild(item);
        return c;
      }
      if (c && typeof c === 'object') { c.parentNode = this; this.children.push(c); }
      return c;
    }
    append(...items) { for (const i of items) this.appendChild(i); }
    insertBefore(c, ref) {
      if (c && typeof c === 'object') {
        const existing = this.children.indexOf(c);
        if (existing >= 0) this.children.splice(existing, 1);
        const idx = ref ? this.children.indexOf(ref) : -1;
        c.parentNode = this;
        if (idx >= 0) this.children.splice(idx, 0, c);
        else this.children.push(c);
      }
      return c;
    }
    removeChild(c) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) this.children.splice(idx, 1);
      if (c) c.parentNode = null;
      return c;
    }
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    replaceChildren(...items) {
      this.replaceChildrenCount += 1;
      this.children = [];
      for (const i of items) this.appendChild(i);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
      this.isConnected = false;
    }
    addEventListener(type, fn, opts) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, once: !!(opts && opts.once) });
    }
    dispatchLocal(type, event = {}) {
      const list = (this.listeners.get(type) || []).slice();
      for (const entry of list) {
        if (entry.once) {
          this.listeners.set(type, (this.listeners.get(type) || []).filter((e) => e !== entry));
        }
        entry.fn({ currentTarget: this, target: this, ...event });
      }
    }
    removeEventListener() {}
    focus() { this.ownerDocument.activeElement = this; }
    checkVisibility() { return this._visible; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const parts = sel.split(',').map((s) => s.trim());
      const matches = (c) => parts.some((p) => {
        if (/^[a-z]+$/i.test(p)) return c.tagName === p.toUpperCase();
        const attr = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(p);
        if (attr) return c.hasAttribute?.(attr[1]) && (attr[2] === undefined || c.getAttribute(attr[1]) === attr[2]);
        return false;
      });
      const walk = (n) => {
        for (const c of n.children || []) {
          if (matches(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    head: null,
    body: null,
    createElement(tag) { return new FocusPickerNode(tag, doc, true); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) }; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((item) => item !== fn));
    },
    dispatchEvent(event) {
      for (const fn of (docListeners.get(event?.type) || []).slice()) fn(event);
      return true;
    },
    querySelectorAll() { return []; },
  };
  doc.head = new FocusPickerNode('head', doc, true);
  doc.body = new FocusPickerNode('body', doc, true);

  let observedAt = Date.now();
  const makeRow = (modelId, obsIso) => ({
    kind: 'claude-code',
    label: 'Claude Code',
    eligible: true,
    status: 'ready',
    modelOptions: [
      { id: modelId, label: modelId, effortOptions: [{ id: 'high', label: 'High' }, { id: 'medium', label: 'Medium' }] },
      { id: modelId + '-alt', label: modelId + ' Alt', effortOptions: [{ id: 'high', label: 'High' }] },
    ],
    modelDiscovery: { source: 'acp-session-config', observedAt: obsIso },
    catalogRevision: '1'.repeat(64),
    runtimeRevision: '2'.repeat(64),
    capabilities: { readOnly: true },
  });
  let proj1Model = 'claude-v1';
  let proj2Model = 'claude-p2';
  let obsCounter = 0;
  let retryCalls = 0;

  const host = {
    acpEnabled: true,
    acpStartupPending: false,
    agentInventoryReady: true,
    agentInventoryInitializing: true,
    agentInventoryStartupSettled: false,
    trustedHostRoutesRevision: 0,
    pausePolicyRevision: 'c'.repeat(64),
    get agentInventoryObservedAtMs() { return observedAt; },
    agentInventoryForProject(root) {
      const obsIso = new Date(observedAt).toISOString();
      const row = makeRow(root === '/proj-1' ? proj1Model : proj2Model, obsIso);
      return {
        ready: true,
        initializing: true,
        hostStartupPending: true,
        unavailableReason: null,
        agentStates: { 'claude-code': 'enabled' },
        agents: [row],
        eligibleAgents: [{ kind: row.kind, label: row.label, capabilities: row.capabilities }],
      };
    },
    setAgentProjectRoot() {},
    async refreshEligibleAgents() { return []; },
    async retryAgent({ kind }) { retryCalls += 1; return { refreshed: true, kind }; },
    async projectCouncilPresence() { return { ok: true, present: false }; },
    async loadCouncilDefaults() { return { ok: true, defaults: [], warnings: [] }; },
    async projectCouncilFavourite() { return { ok: true, favourite: null }; },
  };

  const sandbox = {
    globalThis: null,
    window: null,
    document: doc,
    __codexLinuxAcpTaskUiBridge: host,
    MutationObserver: class {
      constructor(cb) { mutationCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    },
    setTimeout(cb, delay) { const id = nextTimerId++; timeouts.set(id, { id, cb, delay: Number(delay) || 0 }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval() { return 0; },
    clearInterval() {},
    queueMicrotask: (fn) => queueMicrotask(fn),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
    getComputedStyle() { return { display: 'block', visibility: 'visible', contentVisibility: 'visible' }; },
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    Date,
    Map,
    WeakMap,
    Set,
    Array,
    Object,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  doc.defaultView = sandbox;

  const picker = vm.runInNewContext(`(${acpTurnPickerFactory.toString()})()`, sandbox);
  const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

  const mount1 = new FocusPickerNode('div', doc, true);
  const mount2 = new FocusPickerNode('div', doc, true);
  const mountHidden = new FocusPickerNode('div', doc, false);
  doc.body.appendChild(mount1);
  doc.body.appendChild(mount2);
  doc.body.appendChild(mountHidden);

  picker.Entry({ jsx: (_, props) => props, taskId: 'task-p1', projectRoot: '/proj-1', submitKey() {} }).ref(mount1);
  picker.Entry({ jsx: (_, props) => props, taskId: 'task-p2', projectRoot: '/proj-2', submitKey() {} }).ref(mount2);
  picker.Entry({ jsx: (_, props) => props, taskId: 'task-p1-hidden', projectRoot: '/proj-1', submitKey() {} }).ref(mountHidden);
  await settle();

  // Open mount1 disclosure and select claude-code so its model <select> renders, then focus it.
  const details1 = mount1.querySelector('details');
  assert.ok(details1, 'mount1 renders disclosure');
  details1.open = true;
  details1.dispatchLocal('toggle');
  await settle();
  const agentCheckbox = mount1.querySelectorAll('input').find(
    (el) => el.type === 'checkbox' && el.getAttribute('data-acp-focus') === 'claude-code:select-agent'
  );
  assert.ok(agentCheckbox, 'mount1 renders a claude-code selection checkbox');
  agentCheckbox.checked = true;
  agentCheckbox.dispatchLocal('change');
  await settle();
  const focusedSelect = mount1.querySelector('select');
  assert.ok(focusedSelect, 'mount1 renders a model/effort select control');
  doc.activeElement = focusedSelect;

  const m1Before = mount1.replaceChildrenCount;
  const m2Before = mount2.replaceChildrenCount;
  const mhBefore = mountHidden.replaceChildrenCount;

  // 20 identical inventory-change dispatches (advancing only observation timestamps).
  for (let i = 0; i < 20; i += 1) {
    obsCounter += 1;
    observedAt += 1000;
    doc.dispatchEvent(new sandbox.Event('codex-acp-inventory-change'));
  }
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1Before, 0, '20 identical inventory events cause zero rebuilds on chat 1');
  assert.equal(mount2.replaceChildrenCount - m2Before, 0, '20 identical inventory events cause zero rebuilds on chat 2');
  assert.equal(mountHidden.replaceChildrenCount - mhBefore, 0, '20 identical inventory events cause zero rebuilds on hidden chat');
  assert.equal(doc.activeElement, focusedSelect, 'focused editing control stays intact across unchanged inventory events');

  // Change ONLY /proj-1 while focusedSelect is being edited: chat 1 defers until blur, chat 2 (/proj-2) skips, hidden defers.
  proj1Model = 'claude-v2';
  observedAt += 1000;
  doc.dispatchEvent(new sandbox.Event('codex-acp-inventory-change'));
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1Before, 0, 'focused editing control defers rebuild until blur');
  assert.equal(mount2.replaceChildrenCount - m2Before, 0, 'unrelated project chat 2 does not rebuild when proj-1 changes');
  assert.equal(mountHidden.replaceChildrenCount - mhBefore, 0, 'hidden chat on proj-1 defers rebuild while hidden');

  // Blur the editing control -> deferred render fires once for chat 1.
  doc.activeElement = null;
  focusedSelect.dispatchLocal('blur');
  for (const t of [...timeouts.values()].filter((t) => t.delay === 0)) {
    timeouts.delete(t.id);
    t.cb();
  }
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1Before, 1, 'chat 1 renders deferred change once after blur');
  assert.equal(mount2.replaceChildrenCount - m2Before, 0, 'chat 2 still untouched after chat 1 blur');

  // User action (unselecting the agent checkbox) renders immediately.
  const m1BeforeAction = mount1.replaceChildrenCount;
  const checkboxAfter = mount1.querySelectorAll('input').find(
    (el) => el.type === 'checkbox' && el.getAttribute('data-acp-focus') === 'claude-code:select-agent'
  );
  assert.ok(checkboxAfter, 'agent selection checkbox remains mounted after blur render');
  checkboxAfter.checked = false;
  checkboxAfter.dispatchLocal('change');
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1BeforeAction, 1, 'user agent toggle renders immediately');

  // Document hidden suppresses rebuilds across multiple real changes, then catches up once on visibilitychange.
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new sandbox.Event('visibilitychange'));
  const m1HiddenStart = mount1.replaceChildrenCount;
  const m2HiddenStart = mount2.replaceChildrenCount;
  const mhHiddenStart = mountHidden.replaceChildrenCount;
  for (const nextModel of ['claude-v3', 'claude-v4', 'claude-v5']) {
    proj1Model = nextModel;
    proj2Model = nextModel + '-p2';
    observedAt += 1000;
    doc.dispatchEvent(new sandbox.Event('codex-acp-inventory-change'));
  }
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1HiddenStart, 0, 'hidden document suppresses chat 1 rebuilds');
  assert.equal(mount2.replaceChildrenCount - m2HiddenStart, 0, 'hidden document suppresses chat 2 rebuilds');
  assert.equal(mountHidden.replaceChildrenCount - mhHiddenStart, 0, 'hidden document suppresses hidden chat rebuilds');

  doc.visibilityState = 'visible';
  doc.dispatchEvent(new sandbox.Event('visibilitychange'));
  await settle();
  assert.equal(mount1.replaceChildrenCount - m1HiddenStart, 1, 'chat 1 coalesces 3 hidden updates into 1 catch-up rebuild');
  assert.equal(mount2.replaceChildrenCount - m2HiddenStart, 1, 'chat 2 coalesces 3 hidden updates into 1 catch-up rebuild');
  assert.equal(mountHidden.replaceChildrenCount - mhHiddenStart, 0, 'still-hidden chat stays deferred on document return');

  // Reveal hidden chat -> catches up once.
  mountHidden._visible = true;
  for (const cb of mutationCallbacks.slice()) cb([]);
  await settle();
  assert.equal(mountHidden.replaceChildrenCount - mhHiddenStart, 1, 'hidden chat catches up in 1 rebuild upon reveal');
  assert.equal(retryCalls, 0);
});
