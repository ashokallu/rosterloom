import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { withJournalLock } from './child-task-journal.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createIsolatedWorktree } from './host-isolated-worktree.mjs';

test('reply reports use the bound checkout on cold and cached reads and reject unsafe links', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-links-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  const reports = path.join(checkout, 'tmp', 'reports');
  await fs.mkdir(reports, { recursive: true });
  const report = path.join(reports, 'example.md');
  const outside = path.join(root, 'outside.md');
  await fs.writeFile(report, '# Correct report');
  await fs.writeFile(path.join(reports, 'a b.md'), 'Second report');
  await fs.writeFile(path.join(reports, 'unsafe.html'), '<script>untrusted()</script>');
  await fs.writeFile(outside, 'Outside');
  await fs.symlink(outside, path.join(reports, 'escape.md'));
  await fs.symlink(root, path.join(checkout, 'alias'));
  const rejected = ['../outside.md', '%2e%2e%2foutside.md', 'alias/outside.md', 'tmp/reports/escape.md',
    'tmp/reports/unsafe.html', 'missing.md', outside, 'file://remote/outside.md', '//remote/outside.md',
    'javascript:alert(1)', 'data:text/html,unsafe', 'https://example.org/doc.md', '#local'];
  const text = ['[report](tmp/reports/example.md)', '[second](<./tmp/reports/a b.md#part>)',
    ...rejected.map(href => `[other](${href})`)].join('\n');
  const request = { conversationId: 'parent', childId: 'child', messageId: 'reply' };
  async function preview(binding) {
    let reads = 0;
    const child = { parentTaskId: request.conversationId, childId: request.childId, status: 'succeeded',
      projectRoot: root, messages: [{ actor: 'agent', messageId: request.messageId, text }], ...binding };
    const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => ({
      ...createChildTaskStore({ rootDir: root }),
      async read() { reads++; return { child }; },
    }) });
    for (let i = 0; i < 2; i++) {
      const result = await host.previewReply(request);
      assert.equal(result.ok, true);
      const html = await fs.readFile(result.json.path, 'utf8');
      const links = new Map(JSON.parse(html.match(/id="reports">([^<]+)<\/script>/)[1]));
      if (binding.targetMode === 'isolated-worktree') {
        assert.equal(links.size, 0);
        continue;
      }
      assert.deepEqual([...links.keys()], ['tmp/reports/example.md', './tmp/reports/a%20b.md#part']);
      assert.match(links.get('./tmp/reports/a%20b.md#part'), /^report-\d+\.html#part$/);
      const file = path.join(path.dirname(result.json.path), links.get('tmp/reports/example.md'));
      const rendered = await fs.readFile(file, 'utf8');
      const encoded = JSON.parse(rendered.match(/id="source">([^<]+)<\/script>/)[1]);
      assert.equal(Buffer.from(encoded, 'base64').toString(), '# Correct report');
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }
    assert.equal(reads, 1);
  }
  const { dev, ino } = await fs.stat(checkout, { bigint: true });
  const identity = { dev: String(dev), ino: String(ino) };
  await preview({ targetMode: 'current-branch', target: checkout,
    currentCheckout: { checkoutPath: checkout, rootIdentity: `${dev}:${ino}` } });
  await preview({ targetMode: 'read-only', target: '/workspace', projectRoot: checkout });
  await preview({ targetMode: 'read-only', target: '/workspace', assignedWorkspace: { path: checkout, identity } });
  await preview({ targetMode: 'read-only', target: '/workspace',
    projectFolder: { projectRoot: root, relativePath: 'checkout', identity } });
  await preview({ targetMode: 'isolated-worktree', target: checkout, projectRoot: checkout,
    worktree: { path: checkout, lifecycleState: 'removed' } });
});

test('a cached reply drops report links once its isolated copy is no longer verified', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-retired-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'notes'), { recursive: true });
  await fs.writeFile(path.join(source, 'notes', 'report.md'), 'Report');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: source, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
  git('init', '--quiet'); git('add', '.'); git('commit', '--quiet', '-m', 'init');
  const childId = 'ct_' + '1'.repeat(32);
  const branch = `acp/child/${childId}`;
  const created = await createIsolatedWorktree({ rootDir: root, childId, sourcePath: source,
    baseHead: git('rev-parse', 'HEAD'), branch });
  const request = { conversationId: 'parent', childId, messageId: 'reply' };
  const worktree = { ...created, sourcePath: source, branch, path: created.worktreePath, lifecycleState: 'active' };
  let child, reads, failReads;
  function open(text) {
    reads = 0; failReads = false;
    child = { parentTaskId: 'parent', childId, status: 'succeeded', targetMode: 'isolated-worktree',
      target: worktree.path, projectRoot: source, worktree, messages: [{ actor: 'agent', messageId: 'reply', text }] };
    const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => ({
      ...createChildTaskStore({ rootDir: root }),
      async read() { reads++; if (failReads) throw Error('synthetic store failure'); return { child }; },
    }) });
    return async () => {
      const result = await host.previewReply(request);
      assert.equal(result.ok, true);
      const html = await fs.readFile(result.json.path, 'utf8');
      return JSON.parse(html.match(/id="reports">([^<]+)<\/script>/)[1]).length;
    };
  }
  const linked = open('[report](notes/report.md)');
  assert.deepEqual([await linked(), await linked()], [1, 1]);
  failReads = true;
  assert.equal(await linked(), 0, 'an unreadable record leaves the reply without links');
  failReads = false;
  assert.equal(await linked(), 1);
  child = { ...child, worktree: { ...worktree, lifecycleState: 'removed' } };
  assert.equal(await linked(), 0, 'the directory still exists but is retired');

  // A reply without report links keeps using its snapshot alone.
  const plain = open('No reports here');
  await plain();
  const before = reads;
  failReads = true;
  assert.equal(await plain(), 0);
  assert.equal(reads, before);
});

test('only included reports use the reply link allowance', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-allowance-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const names = Array.from({ length: 40 }, (_, i) => `report-${i}.md`);
  for (const name of names) await fs.writeFile(path.join(root, name), name);
  const unusable = Array.from({ length: 40 }, (_, i) =>
    [`https://example.org/${i}.md`, `../up-${i}.md`, `/abs-${i}.md`, `bad%-${i}.md`, `missing-${i}.md`]).flat();
  const text = [...unusable, ...names].map(href => `[x](${href})`).join('\n');
  const child = { parentTaskId: 'parent', childId: 'child', status: 'succeeded', targetMode: 'read-only',
    target: '/workspace', projectRoot: root, messages: [{ actor: 'agent', messageId: 'reply', text }] };
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => ({
    ...createChildTaskStore({ rootDir: root }), async read() { return { child }; },
  }) });
  const result = await host.previewReply({ conversationId: 'parent', childId: 'child', messageId: 'reply' });
  assert.equal(result.ok, true);
  const html = await fs.readFile(result.json.path, 'utf8');
  const links = JSON.parse(html.match(/id="reports">([^<]+)<\/script>/)[1]).map(([href]) => href);
  assert.deepEqual(links, names.slice(0, 32));
});

test('reply reports stay inside the launched folder and refuse a replaced workspace', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-scope-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const folder = path.join(project, 'packages', 'app');
  const text = '[inside](notes/report.md)\n[outside](packages/app/notes/report.md)\n[parent](private.md)';
  const request = { conversationId: 'parent', childId: 'child', messageId: 'reply' };
  async function populate() {
    await fs.mkdir(path.join(folder, 'notes'), { recursive: true });
    await fs.mkdir(path.join(project, 'notes'));
    await fs.writeFile(path.join(folder, 'notes', 'report.md'), 'Folder report');
    await fs.writeFile(path.join(project, 'notes', 'report.md'), 'Project report');
    await fs.writeFile(path.join(project, 'private.md'), 'Outside the folder');
  }
  async function identityOf(target) {
    const { dev, ino } = await fs.stat(target, { bigint: true });
    return { dev: String(dev), ino: String(ino) };
  }
  function open(binding) {
    let reads = 0;
    const child = { parentTaskId: request.conversationId, childId: request.childId, status: 'succeeded',
      target: '/workspace', projectRoot: project,
      messages: [{ actor: 'agent', messageId: request.messageId, text }], ...binding };
    const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => ({
      ...createChildTaskStore({ rootDir: root }),
      async read() { reads++; return { child }; },
    }) });
    return { reads: () => reads, async reports() {
      const result = await host.previewReply(request);
      assert.equal(result.ok, true);
      const html = await fs.readFile(result.json.path, 'utf8');
      const links = JSON.parse(html.match(/id="reports">([^<]+)<\/script>/)[1]);
      return Promise.all(links.map(async ([href, name]) => {
        const rendered = await fs.readFile(path.join(path.dirname(result.json.path), name), 'utf8');
        return [href, Buffer.from(JSON.parse(rendered.match(/id="source">([^<]+)<\/script>/)[1]), 'base64').toString()];
      }));
    } };
  }
  for (const targetMode of ['read-only', 'current-branch']) {
    await populate();
    const bound = { targetMode, projectFolder: { projectRoot: project, relativePath: 'packages/app',
      rootIdentity: await identityOf(project), identity: await identityOf(folder) } };
    const scoped = open(bound);
    const whole = targetMode === 'read-only' ? open({ targetMode }) : null;
    for (let i = 0; i < 2; i++) assert.deepEqual(await scoped.reports(), [['notes/report.md', 'Folder report']]);
    if (whole) assert.equal((await whole.reports()).length, 3);
    // Another directory now occupies the same pathname, as after a re-clone.
    await fs.rename(project, path.join(root, `moved-${targetMode}`));
    await populate();
    assert.deepEqual(await scoped.reports(), [], 'a cached snapshot does not follow the replacement');
    assert.equal(scoped.reads(), 1);
    assert.deepEqual(await open(bound).reports(), [], 'a cold read does not follow the replacement');
    if (whole) {
      assert.deepEqual(await whole.reports(), []);
      assert.equal(whole.reads(), 1);
    }
    await fs.rm(project, { recursive: true });
  }
});

test('workbench preview opens a private copy of the exact reply, including a full artifact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'preview-parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'Explain' });
  await store.setStatus({ childId: created.childId, status: 'succeeded' });
  const short = '# Learning\n\n```mermaid\nflowchart LR\n A-->B\n```\n\n</script><script>untrusted()</script>\n';
  await store.appendMessage({ childId: created.childId, messageId: 'short', actor: 'agent', text: short });
  const full = '# Long report\n' + 'detail '.repeat(11000);
  const artifact = await store.putArtifact({ childId: created.childId, content: full });
  const artifactPath = path.join(root, 'artifacts', created.childId, artifact.sha256);
  const projected = full.slice(0, 12000) + `\n\n[Preview only. Full response: ${artifactPath}; sha256=${artifact.sha256}; bytes=${artifact.bytes}. Read and verify the artifact before relying on the complete result.]`;
  await store.appendMessage({ childId: created.childId, messageId: 'long', actor: 'agent', text: projected });
  await store.appendMessage({ childId: created.childId, messageId: 'bad-reference', actor: 'agent',
    text: projected.replace(artifactPath, '/unrelated/file') });
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => store });
  const request = { conversationId: 'preview-parent', childId: created.childId };
  const shortResult = await host.previewReply({ ...request, messageId: 'short' });
  assert.equal(shortResult.ok, true, shortResult.error);
  const html = await fs.readFile(shortResult.json.path, 'utf8');
  const embedded = /<script type="application\/json" id="source">([^<]+)<\/script>/.exec(html);
  assert.equal(Buffer.from(JSON.parse(embedded[1]), 'base64').toString('utf8'), short);
  assert.ok(!html.includes('<script>untrusted()</script>'));
  assert.equal(await fs.readFile(path.join(path.dirname(shortResult.json.path), 'ACP reply.md'), 'utf8'), short);
  assert.equal((await fs.stat(shortResult.json.path)).mode & 0o077, 0);
  const longResult = await host.previewReply({ ...request, messageId: 'long' });
  assert.equal(longResult.ok, true, longResult.error);
  assert.equal(await fs.readFile(path.join(path.dirname(longResult.json.path), 'ACP reply.md'), 'utf8'), full);
  assert.notEqual(longResult.json.path, artifactPath);
  await fs.writeFile(longResult.json.path, 'local edit');
  assert.equal((await store.readArtifact({ childId: created.childId, ...artifact })).toString(), full);
  assert.equal((await host.previewReply({ ...request, conversationId: 'another-parent', messageId: 'short' })).ok, false);
  assert.equal((await host.previewReply({ ...request, messageId: created.messageId })).ok, false);
  assert.equal((await host.previewReply({ ...request, messageId: 'bad-reference' })).ok, false);
  await fs.writeFile(artifactPath, 'corrupted artifact');
  assert.equal((await host.previewReply({ ...request, messageId: 'long' })).ok, false,
    'a cached reply never bypasses full-artifact integrity checking');
});

test('a previously displayed reply opens while unrelated journal work holds the lock', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-preview-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'preview-parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'Explain' });
  await store.setStatus({ childId: created.childId, status: 'succeeded' });
  const full = '# Full report\n' + 'detail '.repeat(11000);
  const artifact = await store.putArtifact({ childId: created.childId, content: full });
  const projected = full.slice(0, 12000) + `\n\n[Preview only. Full response: ${path.join(root, 'artifacts', created.childId, artifact.sha256)}; sha256=${artifact.sha256}; bytes=${artifact.bytes}. Read and verify the artifact before relying on the complete result.]`;
  await store.appendMessage({ childId: created.childId, messageId: 'reply', actor: 'agent', text: projected });
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => store });
  const request = { conversationId: 'preview-parent', childId: created.childId };
  const displayed = await host.read(request);
  assert.equal(displayed.ok, true, 'prime the snapshot through the same bound read as the session card');
  displayed.json.child.messages.find(message => message.messageId === 'reply').text = 'changed by caller';

  let entered, release;
  const acquired = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const held = withJournalLock(root, async () => { entered(); await gate; });
  await acquired;
  let timer;
  try {
    const result = await Promise.race([
      host.previewReply({ ...request, messageId: 'reply' }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('preview waited for the unrelated journal lock')), 3000); }),
    ]);
    assert.equal(result.ok, true, result.error);
    assert.equal(await fs.readFile(path.join(path.dirname(result.json.path), 'ACP reply.md'), 'utf8'), full,
      'the preview uses the host snapshot, not a caller-mutated read result');
    assert.equal((await host.previewReply({ ...request, conversationId: 'another-parent', messageId: 'reply' })).ok, false);
  } finally {
    clearTimeout(timer);
    release();
    await held;
  }
});
