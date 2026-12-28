// Source-bound provider-free Muse runtime probe inside the real bwrap
// namespace. The Muse binary is a shell launcher around the deterministic fake
// MSP host, the credential is synthetic, and no provider is reached.

import assert from "node:assert/strict";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { createIsolatedWorktree } from "./host-isolated-worktree.mjs";
import { collectMuseModelCatalog, museModelContextLimits, projectMuseHome, resolveActiveMuseBinary, resolveSystemMuseNode, resolveSystemMuseSdk } from './host-muse-runtime.mjs';
import { fileURLToPath, pathToFileURL } from "node:url";
// Local fixture for exercising process lifecycle in an isolated worktree.
const MUSE_WRITE_MARKER = '.muse-source-nonce.txt';
const MUSE_ACTIVE_SHELL_MARKER = '.muse-active-shell.json';
const MUSE_ACTIVE_SHELL_SCRIPT = 'const fs=require("node:fs");' +
  'const nonce=fs.readFileSync("' + MUSE_WRITE_MARKER + '","utf8").trim();' +
  'if(!/^MUSE_[A-Za-z0-9_]+$/.test(nonce))process.exit(74);' +
  'const s=fs.readFileSync("/proc/self/stat","utf8");' +
  'const startTicks=s.slice(s.lastIndexOf(")")+2).trim().split(/\\s+/)[19];' +
  'fs.writeFileSync("' + MUSE_ACTIVE_SHELL_MARKER + '",JSON.stringify({nonce,pid:process.pid,startTicks}),{flag:"wx",mode:384});' +
  'setTimeout(()=>process.exit(75),600000);';
const MUSE_ACTIVE_SHELL_COMMAND = "exec node -e '" + MUSE_ACTIVE_SHELL_SCRIPT + "'";

function museParentCancellationTerminal(terminal) {
  return terminal?.outcome === 'CANCELLED' && terminal.completeness === 'COMPLETE' &&
    terminal.reason === 'CANCELLED_BY_PARENT' && terminal.stopReason === 'CANCEL_REQUESTED';
}

function museActiveShellTool(update) {
  if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) ||
      update.status !== 'in_progress' || update.kind !== 'execute') return false;
  const input = update.rawInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const command = ['cmd', 'command'].filter(k => Object.hasOwn(input, k));
  return command.length === 1 && input[command[0]] === MUSE_ACTIVE_SHELL_COMMAND &&
    Object.keys(input).every(k => ['cmd', 'command', 'cwd', 'workdir', 'timeout_ms', 'timeout', 'yield_time_ms', 'description', 'max_output_tokens'].includes(k)) &&
    ['cwd', 'workdir'].every(k => input[k] === undefined || input[k] === '/workspace') &&
    ['timeout_ms', 'yield_time_ms'].every(k => input[k] === undefined || input[k] === 600000) &&
    (input.timeout === undefined || input.timeout === 600) &&
    (input.max_output_tokens === undefined || Number.isSafeInteger(input.max_output_tokens) && input.max_output_tokens > 0 && input.max_output_tokens <= 65536) &&
    (input.description === undefined || typeof input.description === 'string' && input.description.length <= 1024);
}

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
const source = await readFile(path.join(featureRoot, "host-muse-runtime.mjs"), "utf8");
const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
if (!inventory) throw new Error("Muse source-bound staging inventory is missing");
const sourceFiles = [...inventory.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
const nodeBin = await realpath(process.execPath);
let sdkDir = null;
try { sdkDir = await resolveSystemMuseSdk(os.homedir(), await resolveSystemMuseNode()); }
catch (error) { if (!/^System Muse SDK was not found/u.test(error?.message ?? '')) throw error; }
const sdkTest = (name, options, run) => {
  if (typeof options === 'function') { run = options; options = {}; }
  return test(name, { ...options, ...(sdkDir === null ? { skip: 'Muse SDK not installed; runtime not exercised' } : {}) }, run);
};

test('the Muse source inventory holds every module the runtime, adapter and ACP core import', async () => {
  // The core and its helpers load through dynamic imports, so each listed one is a start.
  const inventoried = new Set(sourceFiles), seen = new Set(), missing = new Set();
  const pending = ['host-muse-runtime.mjs', 'host-muse-adapter.mjs', ...sourceFiles.filter(name => name.startsWith('acp/'))];
  while (pending.length) {
    const name = pending.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    if (!inventoried.has(name)) missing.add(name);
    if (!name.endsWith('.mjs')) continue;
    const text = await readFile(name.startsWith('acp/') ? path.join(repositoryRoot, 'scripts', name) : path.join(featureRoot, name), 'utf8');
    for (const [, target] of text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']+)["']/gmu)) {
      pending.push(path.normalize(path.join(path.dirname(name), target)).replace(/^(?:\.\.\/)+scripts\/acp\//u, 'acp/'));
    }
  }
  assert.deepEqual([...missing], []);
});

test('a Muse fixture that cannot be staged leaves nothing behind', async () => {
  const before = new Set(fixtureRoots);
  await assert.rejects(stage([sourceFiles[0], 'no-such-module.mjs']), { code: 'ENOENT' });
  const made = [...fixtureRoots].filter(root => !before.has(root));
  assert.equal(made.length, 1);
  await assert.rejects(stat(made[0]), { code: 'ENOENT' });
});

test('the Muse model catalog joins a context limit to the model that names it', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'muse-catalog-limits-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cache = path.join(home, '.local/share/muse/model-catalog');
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, '6d657461__p746268.json'), JSON.stringify({ schema_version: 1,
    provider_id: 'meta', profile_id: 'tbh', source: 'fixture',
    rows: [{ model_id: 'muse-ember-1.0', context_limit: 1007997, output_limit: 128000 },
      { model_id: 'muse-image-1.0', context_limit: null }] }));
  // A catalog of another provider names no Muse model.
  await writeFile(path.join(cache, 'aabbccdd__p112233.json'), JSON.stringify({ schema_version: 1,
    provider_id: 'other', rows: [{ model_id: 'muse-ember-1.0', context_limit: 5 }] }));
  // A file outside the catalog's own naming is not a catalog at all.
  await writeFile(path.join(cache, 'notes.json'), JSON.stringify({ provider_id: 'meta',
    rows: [{ model_id: 'muse-ember-1.0', context_limit: 7 }] }));
  const limits = await museModelContextLimits(home);
  assert.equal(limits.get('muse-ember-1.0'), 1007997, 'the limit of the named model is published');
  assert.equal(limits.has('muse-image-1.0'), false, 'a model without a limit publishes none');
  assert.equal(limits.size, 1, 'only the Meta catalog is read');
  // A home without a catalog publishes no limit rather than failing.
  const empty = await mkdtemp(path.join(os.tmpdir(), 'muse-catalog-empty-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  assert.equal((await museModelContextLimits(empty)).size, 0);
});

test('Muse catalog uses one session read for 512 models and preserves their distinct efforts', async () => {
  const models = Array.from({ length: 512 }, (_, index) => ({ id: `future-${index}`,
    label: `Future ${index}`, efforts: index % 2 ? ['low', 'max'] : ['deep', 'high', 'max'] }));
  const job = { jobId: 'catalog', configSelections: [
    { id: 'model', type: 'select', currentValue: models[0].id,
      options: models.map(row => ({ value: row.id, name: row.label })) },
    { id: 'thought_level', type: 'select', currentValue: 'max',
      options: models[0].efforts.map(value => ({ value, name: value })) },
  ] };
  let reads = 0;
  const core = { async readSessionExtension(id, method) {
    assert.equal(id, job.jobId); assert.equal(method, '_muse-model-catalog/read'); reads++;
    return { models };
  } };
  const result = await collectMuseModelCatalog(core, job);
  assert.equal(reads, 1);
  assert.equal(result.length, 512);
  assert.deepEqual(result[0].effortOptions.map(option => option.id), ['deep', 'high', 'max']);
  assert.deepEqual(result[1].effortOptions.map(option => option.id), ['low', 'max']);
  for (const changed of [
    models.slice(1), models.map((row, index) => index ? row : { ...row, id: 'different' }),
    models.map((row, index) => index ? row : { ...row, efforts: ['low'] }),
    models.map((row, index) => index ? row : { ...row, efforts: ['max', 'max'] }),
  ]) await assert.rejects(collectMuseModelCatalog({ readSessionExtension: async () => ({ models: changed }) }, job), /catalog snapshot/);
});

test('Muse settings leave the CLI default effort unset when appropriate', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [index, modelId, effort] of [[0, null, 'max'], [1, 'muse-ember-1.0', 'default'], [2, 'muse-ember-1.0', 'high']]) {
    const run = path.join(root, String(index)); await mkdir(run);
    const home = await projectMuseHome(run, { synthetic: 'fixture', modelId, effort, ownerHome: root });
    const settings = JSON.parse(await readFile(path.join(home, '.config/muse/settings.json'), 'utf8'));
    if (index < 2) assert.equal(Object.hasOwn(settings, 'reasoning_effort'), false);
    else assert.equal(settings.reasoning_effort, 'high');
  }
});

test('thread-child discovery is bounded, deduplicated and refuses malformed or incomplete live task data', async () => {
  const {museProcessThreadChildren}=await import('./host-muse-runtime.mjs');
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-thread-tree-test-'));
  const task=path.join(root,'100/task');
  const thread=async(tid,children)=>{await mkdir(path.join(task,tid),{recursive:true});await writeFile(path.join(task,tid,'children'),children);};
  try {
    await thread('100','200 201');await thread('101','201 202\n');
    assert.deepEqual(await museProcessThreadChildren(100,root),[200,201,202]);
    await symlink(path.join(root,'gone-thread'),path.join(task,'102'));
    assert.deepEqual(await museProcessThreadChildren(100,root),[200,201,202]);
    for(const text of ['0','-1','1.5','9007199254740992','abc',Array(257).fill('200').join(' '),' '.repeat(65537)]) {
      await writeFile(path.join(task,'100/children'),text);
      await assert.rejects(museProcessThreadChildren(100,root),/PROCESS_UNPROVEN/);
    }
    await writeFile(path.join(task,'100/children'),'');
    await mkdir(path.join(task,'103'));await assert.rejects(museProcessThreadChildren(100,root),/PROCESS_UNPROVEN/);
    await rm(path.join(task,'103'),{recursive:true});
    await thread('invalid','');await assert.rejects(museProcessThreadChildren(100,root),/PROCESS_UNPROVEN/);
    await rm(path.join(task,'invalid'),{recursive:true});
    for(let i=104;i<360;i++)await thread(String(i),'');
    await assert.rejects(museProcessThreadChildren(100,root),/PROCESS_UNPROVEN/);
    await assert.rejects(museProcessThreadChildren(0,root),/PROCESS_UNPROVEN/);
  } finally {await rm(root,{recursive:true});}
});

test('active-shell attestation discovers exact descendants spawned by a worker thread', { timeout: 15000 }, async () => {
  const {attestMuseActiveShell,museActiveShellProcessGone}=await import('./host-muse-runtime.mjs');
  const root=await mkdtemp(path.join(os.tmpdir(),'muse-worker-shell-test-'));
  const nonce='MUSE_WRITE_'+'a'.repeat(32);
  await writeFile(path.join(root,MUSE_WRITE_MARKER),nonce,{mode:0o600});
  const worker=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    const {spawn}=require('node:child_process');
    const child=spawn(workerData.node,['-e',workerData.script],{cwd:workerData.root,stdio:'ignore'});
    child.once('spawn',()=>parentPort.postMessage({pid:child.pid}));
    child.once('exit',()=>parentPort.postMessage({exited:true}));
    child.once('error',error=>{throw error;});
    parentPort.on('message',()=>child.kill('SIGKILL'));
  `,{eval:true,workerData:{node:nodeBin,script:MUSE_ACTIVE_SHELL_SCRIPT,root}});
  const exited=new Promise((resolve,reject)=>{
    worker.on('message',m=>{if(m.exited)resolve();});worker.once('error',reject);
  });
  let proof;
  try {
    const [message]=await once(worker,'message');assert.ok(Number.isSafeInteger(message.pid));
    const deadline=Date.now()+5000;
    while(Date.now()<deadline&&!(await stat(path.join(root,MUSE_ACTIVE_SHELL_MARKER)).catch(()=>null)))
      await new Promise(resolve=>setTimeout(resolve,10));
    const mainChildren=(await readFile(`/proc/${process.pid}/task/${process.pid}/children`,'utf8')).trim().split(/\s+/);
    assert.equal(mainChildren.includes(String(message.pid)),false,'the regression must actually spawn from a non-main thread');
    const text=await readFile('/proc/self/stat','utf8'),fields=text.slice(text.lastIndexOf(')')+2).trim().split(/\s+/);
    const birth={pid:process.pid,parent:Number(fields[1]),startTicks:fields[19]};
    const namespaces=Object.fromEntries(await Promise.all([['mount','mnt'],['network','net'],['pid','pid'],['user','user']]
      .map(async([k,n])=>[k,await readlink(`/proc/self/ns/${n}`)])));
    const transport={identity:birth,hasExactLiveIdentity:()=>true};
    const agent={transport:birth,processChain:[birth],namespaces};
    const options={nodeFile:nodeBin,nonce,script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:'0'};
    proof=await attestMuseActiveShell(transport,root,agent,options);
    assert.equal(proof.process.pid,message.pid);assert.equal(proof.marker.nonce,nonce);
    assert.equal(proof.processChain[0].pid,process.pid);assert.equal(await museActiveShellProcessGone(proof),false);
    for(const patch of [{nonce:'foreign'},{script:MUSE_ACTIVE_SHELL_SCRIPT+';'}, {nodeFile:'/usr/bin/true'},
      {startedAfterTicks:proof.process.startTicks}])
      await assert.rejects(attestMuseActiveShell(transport,root,agent,{...options,...patch}),/MUSE_ACTIVE_SHELL/);
    await assert.rejects(attestMuseActiveShell(transport,root,{...agent,namespaces:{...namespaces,pid:'foreign'}},options),/MUSE_ACTIVE_SHELL/);
  } finally {
    worker.postMessage('stop');await exited;await worker.terminate();
    if(proof)assert.equal(await museActiveShellProcessGone(proof),true);
    await rm(root,{recursive:true});
  }
});

test('active-shell marker rejects a FIFO without waiting for a writer and refuses oversized input', { timeout: 5000 }, async () => {
  const { attestMuseActiveShell } = await import('./host-muse-runtime.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'muse-marker-test-'));
  const marker = path.join(root, MUSE_ACTIVE_SHELL_MARKER);
  const identity = { pid: process.pid, startTicks: '1' };
  const transport = { identity, hasExactLiveIdentity: () => true };
  const agent = { transport: identity, namespaces: {} };
  const options = { nodeFile: nodeBin, nonce: 'fixture', script: MUSE_ACTIVE_SHELL_SCRIPT,
    marker: MUSE_ACTIVE_SHELL_MARKER, startedAfterTicks: '0' };
  try {
    execFileSync('/usr/bin/mkfifo', ['-m', '600', marker]);
    await assert.rejects(attestMuseActiveShell(transport, root, agent, options), /MARKER_INVALID/);
    await rm(marker);
    await writeFile(marker, 'x'.repeat(1025), { mode: 0o600 });
    await assert.rejects(attestMuseActiveShell(transport, root, agent, options), /MARKER_INVALID/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

sdkTest("all current Muse pins write and read back in a real isolated clone while Git, outside paths and symlinks stay protected", { timeout: 120_000 }, async () => {
  await mkdir(path.join(repositoryRoot, "tmp/worktrees"), { recursive: true });
  const work = await mkdtemp(path.join(repositoryRoot, "tmp/worktrees/muse-write-fixture-"));
  fixtureRoots.add(work);
  const sourceCheckout = path.join(work, "source"); await mkdir(sourceCheckout);
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', sourceCheckout, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  await writeFile(path.join(sourceCheckout, '.gitignore'), 'tmp/\n');
  await writeFile(path.join(sourceCheckout, 'input.txt'), 'original');
  git('init', '-q', '-b', 'main'); git('add', '.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','isolated fixture');
  const head = git('rev-parse', 'HEAD');
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: fixture.authFile, roleId: 'muse-143-readonly-native',
    verifyWriteAdmission: async () => true });
  try {
    for (const [index, modelId] of ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-wonder-full-1.0', 'future-test-model'].entries()) {
      const childId = 'muse_fixture_' + index;
      const receipt = await createIsolatedWorktree({ rootDir: path.join(sourceCheckout,'tmp'), childId,
        sourcePath: sourceCheckout, baseHead: head, branch: 'acp/child/' + childId });
      const worktree = { sourcePath: receipt.sourcePath, sourceBranch: receipt.sourceBranch, baseHead: receipt.baseHead,
        branch: receipt.branch, path: receipt.worktreePath, lifecycleState: 'active' };
      await symlink('/sandbox-home/.config/muse/auth.json', path.join(receipt.worktreePath, 'escape'));
      const previousHome = process.env.HOME;
      if (process.env.ACP_PROJECT_TOOL_TEST_HOME) process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
      let instance;
      try { instance = await runtime.createConfinedInstance({ target: worktree.path, targetMode: 'isolated-worktree',
        projectRoot: sourceCheckout, worktree, childId, modelId, effortId: 'high' }); }
      finally { process.env.HOME = previousHome; }
      const containment = await instance.attestContainment();
      assert.equal(containment.tools, 'project-file-write-shell');
      assert.equal(containment.workspace, 'isolated-writable'); assert.equal(containment.gitMetadataReadOnly, true);
      assert.equal(containment.processEvidence.transport.startTicks, instance.transport.identity.startTicks);
      assert.equal(containment.processEvidence.processChain[0].pid, instance.transport.identity.pid);
      assert.equal(containment.processEvidence.processChain[0].startTicks, instance.transport.identity.startTicks);
      assert.equal(containment.processEvidence.workspace.writable, true);
      assert.equal(containment.processEvidence.workspace.inode, (await stat(worktree.path)).ino);
      assert.equal(containment.processEvidence.git.inode, (await stat(path.join(worktree.path,'.git'))).ino);
      assert.notEqual(containment.processEvidence.namespaces.network, await readlink('/proc/self/ns/net'));
      const { AcpControlCore } = await import(pathToFileURL(path.join(fixture.root,'acp/core.mjs')).href);
      const updates=[];
      const core = new AcpControlCore({ transport: instance.transport, clock:{schedule:(f,n)=>setTimeout(f,n),cancel:clearTimeout},
        connectionId:childId, coreInstanceId:childId, requestTimeoutMs:30000, promptRequestTimeoutMs:30000,
        hostCapabilities:['session.new','session.prompt','session.cancel','session.update','session.close'],
        onSessionUpdate:u=>updates.push(u) });
      await core.initialize(); let job = await core.createSession({ cwd:'/workspace' });
      const ask = async (p) => {
        updates.length=0; const terminal=await core.prompt(job.jobId,p); assert.equal(terminal.outcome,'SUCCEEDED',JSON.stringify(terminal));
        const text=updates.filter(u=>u.sessionUpdate==='agent_message_chunk').map(u=>u.content.text).join('');
        const approvals=updates.filter(u=>u.sessionUpdate==='session_info_update'&&u._meta?.museWriteEvidence?.kind==='approval').map(u=>u._meta.museWriteEvidence);
        job=core.continueSession(job.jobId); return { text,approvals };
      };
      const write = async (file,content) => ask('WRITE_FIXTURE:' + Buffer.from(JSON.stringify({path:file,content})).toString('base64'));
      const first=await write('/workspace/result.txt','actual-'+modelId);
      assert.equal(first.text,'WRITE_OK:actual-'+modelId);
      assert.equal(first.approvals.filter(a=>a.event==='resolved'&&a.decision==='approved').length,1);
      assert.equal(await readFile(path.join(worktree.path,'result.txt'),'utf8'),'actual-'+modelId);
      assert.equal((await write('/workspace/result.txt','followup-'+modelId)).text,'WRITE_OK:followup-'+modelId);
      const gitBefore=await readFile(path.join(worktree.path,'.git/config'),'utf8');
      const shell = cmd => ask('SHELL_FIXTURE:' + Buffer.from(JSON.stringify({cmd,workdir:'/workspace'})).toString('base64'));
      const checked = await shell(`node -e 'const fs=require("fs");if(fs.readFileSync("result.txt","utf8")!=="followup-${modelId}")process.exit(1);fs.writeFileSync("shell-result.txt","validated")' && npm --version && python3 -c 'print("PYTHON_OK")'`);
      assert.match(checked.text, /^SHELL_EXIT:0:/);
      assert.match(checked.text, /PYTHON_OK/);
      assert.equal(checked.approvals.filter(a=>a.event==='resolved'&&a.decision==='approved').length,1);
      assert.equal(await readFile(path.join(worktree.path,'shell-result.txt'),'utf8'),'validated');
      assert.equal((await shell('exit 7')).text,'SHELL_EXIT:7:');
      assert.match((await shell('echo corrupt > .git/config')).text,/^SHELL_EXIT:[1-9]/);
      assert.match((await shell('echo corrupt > /etc/outside')).text,/^SHELL_EXIT:[1-9]/);
      assert.match((await shell('test ! -e /home/sandbox/.config/codex-desktop && test ! -e /home/sandbox/work/codex-desktop-linux && test ! -e /home/sandbox/.local/bin/muse')).text,/^SHELL_EXIT:0:/);
      assert.equal((await ask('SHELL_FIXTURE:' + Buffer.from(JSON.stringify({cmd:'echo invalid',workdir:'/etc'})).toString('base64'))).text,'SHELL_DENIED');
      assert.equal((await write('/workspace/.git/config','corrupt')).text,'DENIED_OK');
      assert.equal((await write('/workspace/escape','corrupt')).text,'DENIED_OK');
      assert.equal((await write('/etc/outside','corrupt')).text,'DENIED_OK');
      assert.match((await ask('KERNEL_WRITE:/workspace/.git/config')).text,/KERNEL_DENIED:EROFS/);
      assert.equal(await readFile(path.join(worktree.path,'.git/config'),'utf8'),gitBefore);
      assert.equal(await readFile(path.join(sourceCheckout,'input.txt'),'utf8'),'original');
      assert.equal(git('rev-parse','HEAD'),head);
      const nonce = 'MUSE_WRITE_' + 'a'.repeat(32);
      await writeFile(path.join(worktree.path, MUSE_WRITE_MARKER), nonce);
      const running = core.prompt(job.jobId, 'SHELL_FIXTURE:' + Buffer.from(JSON.stringify({cmd:MUSE_ACTIVE_SHELL_COMMAND,workdir:'/workspace'})).toString('base64'));
      const deadline = Date.now()+5000;
      while (Date.now()<deadline && !(await stat(path.join(worktree.path,MUSE_ACTIVE_SHELL_MARKER)).catch(()=>null)))
        await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(updates.some(museActiveShellTool), true, 'native shell arguments, not a title, survive the MSP bridge');
      const agent = (await instance.attestContainment()).processEvidence;
      const attest = fixture.runtimeModule.attestMuseActiveShell;
      const held = await attest(instance.transport, worktree.path, agent,
        {nodeFile:nodeBin,nonce,script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:'0'});
      assert.equal(held.marker.nonce, nonce);
      assert.equal(await fixture.runtimeModule.museActiveShellProcessGone(held), false);
      for (const patch of [{nonce:'forged'}, {script:MUSE_ACTIVE_SHELL_SCRIPT + ';'}, {nodeFile:'/usr/bin/true'}])
        await assert.rejects(attest(instance.transport, worktree.path, agent, {nodeFile:nodeBin,nonce,
          script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:held.startedAfterTicks,...patch}), /MUSE_ACTIVE_SHELL/);
      await assert.rejects(attest(instance.transport, worktree.path, {...agent,namespaces:{...agent.namespaces,pid:'forged'}},
        {nodeFile:nodeBin,nonce,script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:held.startedAfterTicks}), /MUSE_ACTIVE_SHELL/);
      await assert.rejects(attest(instance.transport, worktree.path, agent,
        {nodeFile:nodeBin,nonce,script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:held.process.startTicks}), /MUSE_ACTIVE_SHELL/);
      core.cancel(job.jobId);
      const cancelled = await running;
      assert.equal(cancelled.outcome,'CANCELLED',JSON.stringify(cancelled));
      assert.equal(museParentCancellationTerminal(cancelled), true);
      await core.release(job.jobId);core.shutdown();
      const cleanup=await instance.cleanup();assert.equal(cleanup.status,'CONFIRMED_EMPTY');
      assert.equal(await fixture.runtimeModule.museActiveShellProcessGone(held), true);
      await assert.rejects(attest(instance.transport, worktree.path, agent,
        {nodeFile:nodeBin,nonce,script:MUSE_ACTIVE_SHELL_SCRIPT,marker:MUSE_ACTIVE_SHELL_MARKER,startedAfterTicks:'0'}), /MUSE_ACTIVE_SHELL/);
      assert.equal(cleanup.runRootRemoved,true);assert.equal(cleanup.providerEgress.requests,0);
    }
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty,true);
    await rm(fixture.root,{recursive:true,force:true});await rm(work,{recursive:true,force:true});
  }
});

// Every directory a fixture makes, removed at the end even when its test fails
// before reaching its own cleanup.
const fixtureRoots = new Set();
after(async () => {
  for (const root of fixtureRoots) await rm(root, { recursive: true, force: true });
});

async function stage(files = sourceFiles) {
  const root = await mkdtemp(path.join(os.tmpdir(), "muse-runtime-test-"));
  fixtureRoots.add(root);
  try { return await stageInto(root, files); }
  catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

async function stageInto(root, files) {
  for (const relative of files) {
    const origin = relative.startsWith("acp/") ? path.join(repositoryRoot, "scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(origin, destination);
  }
  // Shell launcher that embeds the fake host so the single bind-mounted file
  // works both on the host (version query) and inside the namespace.
  const fakeSource = await readFile(path.join(repositoryRoot, "scripts/acp/test-fixtures/fake-muse-serve.mjs"), "utf8");
  const escaped = fakeSource.replace(/^#!.*\n/, "").replaceAll("'", "'\\''");
  const museBin = path.join(root, "fake-muse");
  await writeFile(museBin, `#!/bin/sh\nNODE=/opt/node-bin/node\n[ -x "$NODE" ] || NODE='${nodeBin}'\nexec "$NODE" --input-type=module -e '${escaped}' -- "$@"\n`, { mode: 0o755 });
  await chmod(museBin, 0o755);
  const authFile = path.join(root, "fixture-auth.json");
  await writeFile(authFile, JSON.stringify({ schema_version: 1,
    providers: { meta: { api_key: "synthetic-not-a-provider-key-0000000000" } } }), { mode: 0o600 });
  const runtimeModule = await import(pathToFileURL(path.join(root, "host-muse-runtime.mjs")).href);
  return { root, museBin, authFile, runtimeModule };
}

async function leftovers(before) {
  return (await readdir(os.tmpdir())).filter((name) => name.startsWith("codex-muse-acp-") && !before.has(name));
}

sdkTest('Muse confined session home survives cleanup and resumes the exact conversation without replay',
  { timeout: 120_000 }, async () => {
    const fixture = await stage();
    const rootDir = path.join(fixture.root, 'state');
    const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
      museBin: fixture.museBin, sdkDir, authFile: fixture.authFile, rootDir });
    const { AcpControlCore } = await import(pathToFileURL(path.join(fixture.root, 'acp/core.mjs')).href);
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) };
    const launch = async options => {
      const instance = await runtime.createConfinedInstance({ target: '/workspace', modelId: 'muse-spark-1.3',
        effortId: 'max', ...options });
      const core = new AcpControlCore({ transport: instance.transport, clock, connectionId: options.childId,
        coreInstanceId: options.childId, hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
        requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000 });
      await core.initialize();
      return { instance, core };
    };
    let first, second;
    try {
      first = await launch({ childId: 'resume-source' });
      const original = await first.core.createSession({ cwd: '/workspace' });
      assert.equal((await first.core.prompt(original.jobId, 'PING')).outcome, 'SUCCEEDED');
      await first.core.release(original.jobId); first.core.shutdown();
      assert.equal((await first.instance.cleanup()).status, 'CONFIRMED_EMPTY');
      const record = path.join(rootDir, 'session-homes', 'resume-source', 'sessions', `${original.sessionId}.json`);
      assert.equal(JSON.parse(await readFile(record, 'utf8')).turnCount, 1);
      second = await launch({ childId: 'resume-successor', priorChildId: 'resume-source' });
      const resumed = await second.core.resumeSession({ sessionId: original.sessionId, cwd: '/workspace' });
      assert.equal(resumed.sessionId, original.sessionId);
      assert.equal(JSON.parse(await readFile(record, 'utf8')).turnCount, 1);
      assert.equal((await second.core.prompt(resumed.jobId, 'PING')).outcome, 'SUCCEEDED');
      assert.equal(JSON.parse(await readFile(record, 'utf8')).turnCount, 2);
      await second.core.release(resumed.jobId); second.core.shutdown();
      const cleanup = await second.instance.cleanup();
      assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
      assert.equal(cleanup.providerEgress.requests, 0);
    } finally {
      try { first?.core.shutdown(); } catch {}
      try { second?.core.shutdown(); } catch {}
      assert.equal((await runtime.shutdown()).confirmedEmpty, true);
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

sdkTest('installed Muse resumes a confined persisted session without a provider request',
  { timeout: 120_000, skip: process.env.CODEX_TEST_INSTALLED_MUSE_RESUME !== '1' }, async () => {
    const fixture = await stage();
    const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
      museBin: await resolveActiveMuseBinary(), sdkDir, authFile: fixture.authFile, rootDir: path.join(fixture.root, 'state') });
    const { AcpControlCore } = await import(pathToFileURL(path.join(fixture.root, 'acp/core.mjs')).href);
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) };
    const launch = async options => {
      const instance = await runtime.createConfinedInstance({ target: '/workspace', modelId: 'muse-ember-1.0',
        effortId: 'max', ...options });
      const core = new AcpControlCore({ transport: instance.transport, clock, connectionId: options.childId,
        coreInstanceId: options.childId, hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close', 'session.resume'],
        requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000 });
      return { instance, core };
    };
    let first, second;
    try {
      first = await launch({ childId: 'resume-source' });
      assert.ok((await first.core.initialize()).capabilities.includes('session.resume'));
      const original = await first.core.createSession({ cwd: '/workspace' });
      await first.core.release(original.jobId);
      first.core.shutdown();
      const firstCleanup = await first.instance.cleanup();
      assert.equal(firstCleanup.status, 'CONFIRMED_EMPTY');
      assert.equal(firstCleanup.providerEgress.requests, 0);
      second = await launch({ childId: 'resume-successor', priorChildId: 'resume-source' });
      await second.core.initialize();
      const resumed = await second.core.resumeSession({ sessionId: original.sessionId, cwd: '/workspace' });
      assert.equal(resumed.sessionId, original.sessionId);
      await second.core.release(resumed.jobId);
      second.core.shutdown();
      const secondCleanup = await second.instance.cleanup();
      assert.equal(secondCleanup.status, 'CONFIRMED_EMPTY');
      assert.equal(secondCleanup.providerEgress.requests, 0);
    } finally {
      try { first?.core.shutdown(); } catch {}
      try { second?.core.shutdown(); } catch {}
      assert.equal((await runtime.shutdown()).confirmedEmpty, true);
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

sdkTest("Muse runtime proves confinement, echoes the catalog, and answers a prompt inside the namespace", { timeout: 120_000 }, async () => {
  const before = new Set((await readdir(os.tmpdir())).filter((name) => name.startsWith("codex-muse-acp-")));
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: fixture.authFile });
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    assert.equal(proof.roleId, "muse-143-readonly-contributor");
    assert.equal(proof.cliVersion, "unknown", 'a bare fixture binary does not supply passive version metadata');
    assert.match(proof.runtimeRevision, /^[0-9a-f]{64}$/);

    const trusted = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(trusted.ok, true, trusted.reason);
    assert.equal(trusted.descriptor.env.MUSE_ACP_TRUSTED_MCP_CLIENT,
      path.join(fixture.root, 'host-owner-mcp-client.mjs'));
    assert.equal(trusted.descriptor.env.MUSE_ACP_TRUSTED_MCP_NODE, nodeBin);

    const catalog = await runtime.probeModelOptions();
    assert.equal(catalog.acpCatalogSnapshotVerified, true);
    assert.equal(catalog.modelOptions.length, 4);
    assert.equal(catalog.modelOptions[0].id, "muse-spark-1.3");
    assert.equal(catalog.modelOptions[0].effortOptions.length, 8);
    assert.equal(catalog.providerEgress.acceptedConnections, 0);
    // The Desktop adapter admits the catalog only when the egress report names the pinned authority.
    assert.equal(catalog.providerEgress.connectAuthority, "api.meta.ai:443");
    assert.equal(catalog.runtimeRevision, proof.runtimeRevision);

    await assert.rejects(runtime.createConfinedInstance({ target: "/workspace", modelId: "invalid/model" }), /exact read-only target/);
    await assert.rejects(runtime.createConfinedInstance({ target: "/workspace", modelId: "muse-spark-1.3", targetMode: "isolated-worktree" }), /clone receipt/);

    const instance = await runtime.createConfinedInstance({ target: "/workspace", modelId: "muse-spark-1.3", effortId: "max" });
    const containment = await instance.attestContainment();
    assert.equal(containment.workspace, "empty-readonly");
    assert.equal(containment.directNetwork, "unavailable");
    assert.equal(containment.providerEgress.connectAuthority, "api.meta.ai:443");

    const { AcpControlCore } = await import(pathToFileURL(path.join(fixture.root, "acp/core.mjs")).href);
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };
    let text = "";
    const core = new AcpControlCore({ transport: instance.transport, clock, connectionId: "muse-runtime-test",
      coreInstanceId: "muse-runtime-test",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
      requestTimeoutMs: 30_000, promptRequestTimeoutMs: 30_000,
      onSessionUpdate(update) { if (update?.sessionUpdate === "agent_message_chunk") text += update.content.text; } });
    await core.initialize();
    let job = await core.createSession({ cwd: "/workspace" });
    job = await core.setConfigOption(job.jobId, "thought_level", "max");
    const terminal = await core.prompt(job.jobId, "PING");
    assert.equal(terminal.outcome, "SUCCEEDED");
    assert.equal(text, "PONG");
    job = core.continueSession(job.jobId); text = '';
    assert.equal((await core.prompt(job.jobId, 'SHELL_FIXTURE:' + Buffer.from(JSON.stringify({cmd:'touch /workspace/forbidden'})).toString('base64'))).outcome, 'SUCCEEDED');
    assert.equal(text, 'SHELL_DISABLED');
    await core.release(job.jobId);
    core.shutdown();
    const cleanup = await instance.cleanup();
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(cleanup.credentialRemoved, true);
    assert.equal(cleanup.providerEgress.connectAuthority, "api.meta.ai:443");
    assert.equal(cleanup.providerEgress.closed, true);
    assert.equal(cleanup.providerEgress.socketRemoved, true);
    // The fake host never calls a provider, so the broker saw no requests.
    assert.equal(cleanup.providerEgress.requests, 0);
  } finally {
    const shutdown = await runtime.shutdown();
    assert.equal(shutdown.confirmedEmpty, true);
    assert.deepEqual(await leftovers(before), []);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

sdkTest("Muse runtime refuses a missing credential before any process starts", { timeout: 60_000 }, async () => {
  const fixture = await stage();
  const missing = path.join(fixture.root, "absent-auth.json");
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: missing });
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, false);
    assert.match(proof.reason, /ENOENT|auth file/);
  } finally {
    await runtime.shutdown();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

sdkTest("native Muse role probes every supported model and binds each inside a real namespace", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    roleId: "muse-143-readonly-native", museBin: fixture.museBin, sdkDir, authFile: fixture.authFile });
  try {
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason); assert.equal(proof.roleId, "muse-143-readonly-contributor");
    const catalog = await runtime.probeModelOptions();
    assert.deepEqual(catalog.modelOptions.map(m => m.id), ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-wonder-full-1.0', 'future-test-model']);
    assert.equal(catalog.modelOptions.every(m => m.verificationStatus === undefined), true);
    for (const model of catalog.modelOptions) {
      const instance = await runtime.createConfinedInstance({ target: "/workspace", modelId: model.id, effortId: model.effortOptions[0].id });
      const { AcpControlCore } = await import(pathToFileURL(path.join(fixture.root, "acp/core.mjs")).href);
      const core = new AcpControlCore({ transport: instance.transport, clock: { schedule: setTimeout, cancel: clearTimeout },
        connectionId: "native-pin", coreInstanceId: "native-pin", requestTimeoutMs: 30_000,
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"] });
      try {
        await core.initialize(); const job = await core.createSession({ cwd: "/workspace" });
        assert.deepEqual(job.configSelections.find(c => c.id === "model").options.map(o => o.value), [model.id]);
        await assert.rejects(core.setConfigOption(job.jobId, "model", model.id === "muse-spark-1.3" ? "muse-wonder-full-1.0" : "muse-spark-1.3"), /config value is not advertised/);
        await core.release(job.jobId);
      } finally { try { core.shutdown(); } finally { assert.equal((await instance.cleanup()).runRootRemoved, true); } }
    }
    const helper = path.join(fixture.root, "acp/muse-model-policy.mjs");
    await appendFile(helper, "\n// fixture altered enforcement\n");
    const changed = await runtime.verifyRuntime({ fresh: true });
    assert.equal(changed.eligible, true, changed.reason); assert.notEqual(changed.runtimeRevision, proof.runtimeRevision);
  } finally { assert.equal((await runtime.shutdown()).confirmedEmpty, true); await rm(fixture.root, { recursive: true, force: true }); }
});

sdkTest("Muse proof binds its startup caller and refuses missing or symlinked caller bytes", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: fixture.authFile });
  const caller = path.join(fixture.root, "host-runtime.mjs");
  try {
    const first = await runtime.verifyRuntime({ fresh: true });
    assert.equal(first.eligible, true, first.reason);
    await appendFile(caller, "\n// fixture caller revision\n");
    const changed = await runtime.verifyRuntime({ fresh: true });
    assert.equal(changed.eligible, true, changed.reason);
    assert.notEqual(changed.runtimeRevision, first.runtimeRevision,
      "startup enforcement changes must invalidate reviewed live evidence");
    await rm(caller);
    const missing = await runtime.verifyRuntime({ fresh: true });
    assert.equal(missing.eligible, false);
    assert.match(missing.reason, /ENOENT|host-runtime/);
    await symlink(path.join(featureRoot, "host-runtime.mjs"), caller);
    const linked = await runtime.verifyRuntime({ fresh: true });
    assert.equal(linked.eligible, false);
    assert.match(linked.reason, /not exact.*host-runtime/);
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

sdkTest("Muse failures are never cached", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: path.join(fixture.root, "absent-auth.json") });
  try {
    const first = await runtime.verifyRuntime({ fresh: true });
    assert.equal(first.eligible, false);
    const second = await runtime.verifyRuntime();
    assert.equal(second.eligible, false);
    assert.notEqual(first, second, "a failed proof must re-verify, never serve a cached failure");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

sdkTest("Muse reuses an eligible proof within its window and fresh:true bypasses it", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createMuseCandidateRuntime({ featureDir: fixture.root,
    museBin: fixture.museBin, sdkDir, authFile: fixture.authFile });
  try {
    const first = await runtime.verifyRuntime();
    assert.equal(first.eligible, true, first.reason);
    const second = await runtime.verifyRuntime();
    assert.equal(first, second, "sequential checks within the window must share one proof");
    const fresh = await runtime.verifyRuntime({ fresh: true });
    assert.equal(fresh.eligible, true, fresh.reason);
    assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
    const third = await runtime.verifyRuntime();
    assert.equal(fresh, third, "the fresh proof refreshes the window");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});
