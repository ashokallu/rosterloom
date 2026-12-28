import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,chmod,truncate} from 'node:fs/promises';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {sha256,declaredFieldDigests,requestDigest,readVersionedRecord,INPUT_LIMITS,serializedPromptExceeds,NATIVE_PROMPT_CHAR_LIMIT,SERIALIZED_PROMPT_BYTE_LIMIT} from './host-release-contracts.mjs';
import {transitionSendIntent,decideSendIntent,publicView} from './host-send-intent.mjs';
import {freezeInputs,loadFrozenInputs,verifyFrozenSources,stageFrozenInputs,verifyHarnessView,attestPreparedInputView} from './host-input-staging.mjs';
import {collectPromptResult,assemblePages,pageText} from './host-complete-result.mjs';
import {captureBaseline,inventoryCheckout} from './host-output-inventory.mjs';
import {createChildTaskStore} from './child-task-store-v2.mjs';
import {createChildTaskStore as priorReader} from './test-fixtures/store-before-release-contracts.mjs';
const scratch=fileURLToPath(new URL('../../tmp/acp/scratch/release-hardening/',import.meta.url));
async function fixture(t){await mkdir(scratch,{recursive:true});const root=await mkdtemp(path.join(scratch,'case-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
const git=(root,...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'});
const claim=()=>{const fields=declaredFieldDigests({message:'task',completion:'settled'});return {intentId:'intent',parentTaskId:'parent',fieldDigests:fields,requestDigest:requestDigest(fields),at:'now'};};
test('intent terminal immutability, retirement authority and future schema execution hold',()=>{
 const {record}=decideSendIntent(null,claim(),{bootId:'one'});
 const settled=transitionSendIntent(record,{settled:true,receipt:{ok:true},at:'later'});
 assert.throws(()=>transitionSendIntent(settled,{receipt:{ok:false}}),{code:'CONFLICT'});
 assert.throws(()=>transitionSendIntent(settled,{retire:true,authorized:false}),{code:'CONFLICT'});
 assert.throws(()=>transitionSendIntent(record,{retire:true,authorized:true}),{code:'CONFLICT'});
 assert.throws(()=>decideSendIntent({...record,schema:7},claim(),{bootId:'two'}),{code:'CONTRACT_UNSUPPORTED'});
 assert.equal(publicView({...record,schema:7}).schema,7);
 assert.equal(publicView({...record,schema:7}).executable,false);
 for(const key of ['sourceBaseHead','configurationDigest','briefRevision','catalogRevision','runtimeRevision','completion','resumeChildId','refreshWorkspace','projectFolderScope']) {
   assert.notEqual(requestDigest(declaredFieldDigests({[key]:'one'})),requestDigest(declaredFieldDigests({[key]:'two'})),key);
 }
 const marker=transitionSendIntent(record,{contactPossible:true});
 assert.equal(decideSendIntent(marker,claim(),{bootId:'two'}).view.held,true);
 assert.equal(decideSendIntent(marker,claim(),{bootId:'one'}).view.disposition,'same-operation');
});
test('target binding supports exact Linux paths and SHA-1/SHA-256 commits without granting transfer',()=>{
 for(const length of [40,64])assert.equal(readVersionedRecord('target-binding',{schema:1,creatorPath:'/project/tmp/worktrees/ct_one',branch:'acp/child/one',baseHead:'a'.repeat(length),ownerEpoch:1}).executable,true);
 assert.equal(readVersionedRecord('target-binding',{schema:1,creatorPath:'relative',branch:'main',baseHead:'a'.repeat(40),ownerEpoch:1}).held,true);
});
test('input custody survives source deletion, handles empty files and rejects corrupt custody',async t=>{
 const root=await fixture(t),source=path.join(root,'source'),custody=path.join(root,'custody');await mkdir(source);await writeFile(path.join(source,'zero'),'');
 const frozen=await freezeInputs({sourceRoot:source,custodyRoot:custody,entries:[{source:'zero',destination:'zero',purpose:'working-baseline'}]});assert.equal(frozen.ok,true);
 await rm(path.join(source,'zero'));const recovered=await loadFrozenInputs({custodyRoot:custody,manifest:frozen.manifest});assert.equal(recovered.ok,true);assert.equal(recovered.contents.get('zero').length,0);
 assert.equal((await verifyFrozenSources(frozen)).ok,false);
 await chmod(path.join(custody,sha256('')),0o600);await writeFile(path.join(custody,sha256('')),'changed');
 assert.equal((await loadFrozenInputs({custodyRoot:custody,manifest:frozen.manifest})).ok,false);
});
test('tracked input overlays require an unchanged clone preimage, verify guest bytes and preserve modes',async t=>{
 const root=await fixture(t),source=path.join(root,'source'),target=path.join(root,'target');await mkdir(source);await mkdir(target);
 await writeFile(path.join(source,'entry'),'dirty source');await chmod(path.join(source,'entry'),0o755);await writeFile(path.join(target,'entry'),'committed');
 git(target,'init','-q','-b','main');git(target,'add','.');git(target,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','base');
 const baseline=await captureBaseline(target,{paths:['entry']});const frozen=await freezeInputs({sourceRoot:source,entries:[{source:'entry',destination:'entry',purpose:'working-baseline'}]});
 const staged=await stageFrozenInputs({targetRoot:target,manifest:frozen.manifest,contents:frozen.contents,overlayBaseline:baseline.states});assert.equal(staged.ok,true);
 assert.equal(await readFile(path.join(target,'entry'),'utf8'),'dirty source');
 const view=await verifyHarnessView({targetRoot:target,guestRoot:target,manifest:frozen.manifest,staged:staged.staged});assert.equal(view.guestVerified,true);
 await writeFile(path.join(target,'entry'),'agent output');
 assert.equal((await stageFrozenInputs({targetRoot:target,manifest:frozen.manifest,contents:frozen.contents,overlayBaseline:baseline.states})).ok,false);
 assert.equal((await verifyHarnessView({targetRoot:target,guestRoot:source,manifest:frozen.manifest,staged:staged.staged})).ok,false);
});
test('input traversal refuses symlink ancestors and mixed artifact/source declarations',async t=>{
 const root=await fixture(t);await mkdir(path.join(root,'dir'));await writeFile(path.join(root,'dir','input'),'x');await symlink('dir',path.join(root,'alias'));
 assert.equal((await freezeInputs({sourceRoot:root,entries:[{source:'alias/input',destination:'out',purpose:'working-baseline'}]})).ok,false);
 assert.equal((await freezeInputs({sourceRoot:root,entries:[{source:'dir/input',artifactSha256:sha256('x'),artifactChildId:'ct_one',artifactBytes:1,destination:'out',purpose:'working-baseline'}]})).reason,'source');
});
test('complete collection traverses durable history beyond the current preview and verifies advertised identity',async t=>{
 const root=await fixture(t),store=createChildTaskStore({rootDir:root});const created=await store.create({parentTaskId:'parent',agentKind:'fixture',targetMode:'read-only',target:'/workspace',actor:'codex',text:'task'});
 const text='large 😀 result\n'.repeat(12000),parts=pageText(text,1000);let ordinal=0;
 for(const part of parts)await store.appendEvidence({childId:created.childId,kind:'chunk',promptMessageId:created.messageId,jobId:'core:job-1',fragments:[{ordinal:ordinal++,text:part.text,sha256:sha256(part.text)}]});
 await store.appendEvidence({childId:created.childId,kind:'turn-final',promptMessageId:created.messageId,jobId:'core:job-1',complete:true,sha256:sha256(text),fragments:ordinal,bytes:Buffer.byteLength(text),finalMessageId:'reply'});
 await store.recordActivity({childId:created.childId,messageId:created.messageId,stage:'complete'});
 const child=(await store.read({childId:created.childId})).child;const result=await collectPromptResult(store,child);
 assert.equal(result.complete,true,result.reason);assert.equal(result.body,text);assert.equal(result.sha256,sha256(text));assert.equal(result.bytes,Buffer.byteLength(text));
 const partial=await collectPromptResult(store,{...child,durableOutput:{...child.durableOutput,partial:true}});assert.equal(partial.verdict,false);assert.equal(partial.body,text);
 const corrupt=await collectPromptResult(store,{...child,durableOutput:{...child.durableOutput,sha256:'0'.repeat(64)}});assert.equal(corrupt.verdict,false);assert.equal(corrupt.body,text);
 assert.equal(assemblePages(pageText('x'),{remoteComplete:true}).reason,'missing-identity');
 await store.appendMessage({childId:created.childId,messageId:'followup',actor:'codex',text:'next task'});
 await store.appendEvidence({childId:created.childId,kind:'chunk',promptMessageId:'followup',jobId:'core:job-2',fragments:[{ordinal:0,text:'next',sha256:sha256('next')}]});
 await store.appendEvidence({childId:created.childId,kind:'turn-final',promptMessageId:'followup',jobId:'core:job-2',complete:true,sha256:sha256('next'),bytes:4,fragments:1,finalMessageId:'next-reply'});
 await store.recordActivity({childId:created.childId,messageId:'followup',stage:'complete'});
 const newer=(await store.read({childId:created.childId})).child;
 const previous=await collectPromptResult(store,newer,{promptMessageId:created.messageId});assert.equal(previous.complete,true,previous.reason);assert.equal(previous.body,text);assert.equal(previous.identity.promptId,created.messageId);
 assert.equal((await collectPromptResult(store,newer,{promptMessageId:'missing'})).complete,false);
});
test('inventory preserves committed, index and working identities, commit ceiling, modes, and live instability',async t=>{
 const root=await fixture(t);git(root,'init','-q','-b','main');await writeFile(path.join(root,'file'),'base');git(root,'add','.');git(root,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','base');const baseline=await captureBaseline(root);
 await writeFile(path.join(root,'file'),'committed');git(root,'add','.');git(root,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','writer commit');
 await writeFile(path.join(root,'file'),'index');git(root,'add','.');await writeFile(path.join(root,'file'),'working');await chmod(path.join(root,'file'),0o755);
 const before=await readFile(path.join(root,'.git/index'));const report=await inventoryCheckout(root,baseline);const row=report.changes.find(r=>r.path==='file');
 assert.equal(row.committed.sha256,sha256('committed'));assert.equal(row.index[0].sha256,sha256('index'));assert.equal(row.working.sha256,sha256('working'));assert.equal(row.mode,'100755');assert.equal(report.outsideEffectCeiling.length,1);assert.equal(report.acceptanceSnapshot,false);
 assert.deepEqual(await readFile(path.join(root,'.git/index')),before);
 const permitted=await inventoryCheckout(root,baseline,{commitsAllowed:true});assert.equal(permitted.complete,true);
 assert.equal((await inventoryCheckout(root,baseline,{commitsAllowed:true,writerActive:true})).complete,false);
});

for(const mode of ['matching edit','mode-only difference','ignored path','conflicted index'])
test('inventory absorbs only an exact incoming edit: '+mode,async t=>{
 const root=await fixture(t),file=path.join(root,'file'),ignored=mode==='ignored path';
 const commit=(...args)=>git(root,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm',...args);
 git(root,'init','-q','-b','main');git(root,'config','core.fileMode','true');
 if(ignored)await writeFile(path.join(root,'.gitignore'),'file\n');else await writeFile(file,'base');
 await writeFile(path.join(root,'other'),'base');git(root,'add','.');commit('base');
 git(root,'checkout','-q','-b','incoming');await writeFile(file,'incoming');git(root,'add','-f','file');commit('incoming');
 const incomingHead=git(root,'rev-parse','HEAD').trim();git(root,'checkout','-q','main');
 // The writer already holds the incoming bytes before the repair starts.
 await writeFile(file,'incoming');
 if(mode==='mode-only difference')await chmod(file,0o755);
 if(mode==='conflicted index'){
  const oid=git(root,'rev-parse','HEAD:file').trim();
  execFileSync('git',['-C',root,'update-index','--index-info'],{input:'0 '+'0'.repeat(40)+'\tfile\n'+
   [1,2,3].map(stage=>`100644 ${oid} ${stage}\tfile\n`).join('')});
 }
 const baseline=await captureBaseline(root);
 git(root,'reset','-q','--hard',incomingHead);
 // The repair kept the writer's own mode, which the incoming commit never had.
 if(mode==='mode-only difference')await chmod(file,0o755);
 const report=await inventoryCheckout(root,baseline,{incomingHead,scopePrefixes:['other']});
 const absorbed=mode==='matching edit';
 assert.deepEqual(report.changes.map(row=>row.path),absorbed?[]:['file']);
 assert.deepEqual(report.outsideScope,absorbed?[]:['file']);
 assert.equal(report.complete,absorbed);
});

test('inventory rejects out-of-scope effects and ignores ambient Git index routing',async t=>{
 const root=await fixture(t);git(root,'init','-q','-b','main');await mkdir(path.join(root,'owned'));await writeFile(path.join(root,'owned/file'),'base');await writeFile(path.join(root,'outside'),'base');git(root,'add','.');git(root,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','base');
 const baseline=await captureBaseline(root);await writeFile(path.join(root,'outside'),'changed');await writeFile(path.join(root,'owned/file'),'owned');
 const alternate=path.join(root,'unrelated-index'),saved=process.env.GIT_INDEX_FILE;process.env.GIT_INDEX_FILE=alternate;
 try{const report=await inventoryCheckout(root,baseline,{scopePrefixes:['owned']});assert.deepEqual(report.outsideScope,['outside']);assert.equal(report.acceptanceSnapshot,false);assert.equal(report.changes.find(c=>c.path==='owned/file').index[0].sha256,sha256('base'));}finally{if(saved===undefined)delete process.env.GIT_INDEX_FILE;else process.env.GIT_INDEX_FILE=saved;}
});

test('inventory scopes match exact files or directory boundaries, not filename stems',async t=>{
 const root=await fixture(t);git(root,'init','-q','-b','main');
 await mkdir(path.join(root,'owned'));await mkdir(path.join(root,'owned-more'));
 for(const p of ['owned/host-pi-adapter.mjs','owned/host-pi-runtime.mjs','owned-more/file'])await writeFile(path.join(root,p),'base');
 git(root,'add','.');git(root,'-c','user.name=Fixture','-c','user.email=f@example.invalid','commit','-qm','base');
 const baseline=await captureBaseline(root);
 for(const p of ['owned/host-pi-adapter.mjs','owned/host-pi-runtime.mjs','owned-more/file'])await writeFile(path.join(root,p),'changed');
 const stem=await inventoryCheckout(root,baseline,{scopePrefixes:['owned/host-pi-']});
 assert.equal(stem.outsideScope.length,3);assert.equal(stem.complete,false);
 const file=await inventoryCheckout(root,baseline,{scopePrefixes:['owned/host-pi-adapter.mjs']});
 assert.deepEqual(file.outsideScope,['owned-more/file','owned/host-pi-runtime.mjs']);
 const directory=await inventoryCheckout(root,baseline,{scopePrefixes:['owned']});
 assert.deepEqual(directory.outsideScope,['owned-more/file']);
 const allowed=await inventoryCheckout(root,baseline,{scopePrefixes:['owned','owned-more/file']});
 assert.equal(allowed.complete,true);assert.deepEqual(allowed.outsideScope,[]);
});

test('prepared inputs are checked in the actual owned sandbox before provider initialization',async t=>{
 try{execFileSync('/usr/bin/bwrap',['--unshare-all','--ro-bind','/','/','/bin/true'],{stdio:'pipe'});}catch{throw Object.assign(new Error('Required prepared-input guest proof unavailable: bubblewrap and unprivileged namespaces must be available; installed acceptance remains pending'),{code:'GUEST_PROOF_UNAVAILABLE'});}
 const root=await fixture(t),source=path.join(root,'source'),target=path.join(root,'target');await mkdir(source);await mkdir(target);
 await writeFile(path.join(source,'input'),'evidence');git(target,'init','-q','-b','main');
 const frozen=await freezeInputs({sourceRoot:source,entries:[{source:'input',destination:'input',purpose:'working-baseline'}]});
 const staged=await stageFrozenInputs({targetRoot:target,manifest:frozen.manifest,contents:frozen.contents});assert.equal(staged.ok,true);
 const child=spawn('/usr/bin/bwrap',['--die-with-parent','--unshare-all','--new-session','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--proc','/proc','--dev','/dev','--bind',target,'/workspace','--ro-bind',path.join(target,'.git'),'/workspace/.git','--chdir','/workspace','/bin/sh','-c','echo READY; read finish'],{stdio:['pipe','pipe','pipe']});
 const done=once(child,'exit');let errors='';child.stderr.on('data',b=>errors+=b);try{
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('sandbox did not start: '+errors)),3000);child.stdout.once('data',()=>{clearTimeout(timer);resolve();});child.once('error',reject);});
  const view=await attestPreparedInputView(child.pid,target,{manifest:frozen.manifest,staged:staged.staged});assert.equal(view.guestVerified,true);
  await writeFile(path.join(target,'input'),'mutated');await assert.rejects(attestPreparedInputView(child.pid,target,{manifest:frozen.manifest,staged:staged.staged}),/verification failed/);
 }finally{child.stdin.end('done\n');await done;}
});

test('reader-first journal records preserve prior read/list and survive old-reader writes and reopen',async t=>{
 const root=await fixture(t),current=createChildTaskStore({rootDir:root});const args={parentTaskId:'parent',agentKind:'fixture',targetMode:'read-only',target:'/workspace',actor:'codex',text:'task'};
 const first=await current.create(args);await current.create(args);
 await current.appendEvidence({childId:first.childId,kind:'dispatch-operation',schema:1,intentId:'intent',operationId:'operation',parentTaskId:'parent',state:'preparing',delivery:'not-dispatched',requestDigest:'a'.repeat(64)});
 for(const kind of ['dispatch-operation','input-manifest','result-edition','target-binding','release-record'])await current.appendEvidence({childId:first.childId,kind,schema:99});
 const prior=priorReader({rootDir:root});assert.equal((await prior.read({childId:first.childId})).child.messages[0].text,'task');assert.equal((await prior.list({parentTaskId:'parent'})).children.length,2);
 await prior.appendMessage({childId:first.childId,messageId:'old-reader-message',actor:'agent',text:'visible after rollback'});
 const reopened=(await createChildTaskStore({rootDir:root}).read({childId:first.childId})).child;
 for(const view of Object.values(reopened.releaseContracts)){assert.equal(view.executable,false);assert.equal(view.held,true);}
 assert.equal(reopened.messages.at(-1).text,'visible after rollback');
});

test('cold contract reads stay bounded and permit another child append after legacy writes',async t=>{
 const root=await fixture(t),store=createChildTaskStore({rootDir:root});
 const args={parentTaskId:'parent',agentKind:'fixture',targetMode:'read-only',target:'/workspace',actor:'codex',text:'task'};
 const first=await store.create(args),other=await store.create(args);
 await store.appendEvidence({childId:first.childId,kind:'dispatch-operation',schema:99});
 for(let i=0;i<120;i++)await store.appendEvidence({childId:first.childId,kind:'lease',ordinal:i});
 await priorReader({rootDir:root}).appendMessage({childId:first.childId,messageId:'rollback-write',actor:'agent',text:'old reader'});
 let frames=0;const original=fs.open;
 const mock=t.mock.method(fs,'open',async(...args)=>{
  if(String(args[0]).includes(path.join('history',first.childId))&&/\d{12}\.json$/.test(String(args[0]))){
   frames++;assert.ok(frames<=40,'cold read must not replay ordinary journal frames');
  }
  return original(...args);
 });
 try{
  const cold=createChildTaskStore({rootDir:root});
  const [read,append]=await Promise.all([cold.read({childId:first.childId}),cold.appendEvidence({childId:other.childId,kind:'lease',ordinal:1})]);
  assert.equal(read.child.releaseContracts['dispatch-operation'].held,true);
  assert.equal(read.child.messages.at(-1).text,'old reader');assert.equal(append.durable,true);
  assert.ok(frames<40,`bounded frame reads: ${frames}`);
 }finally{mock.mock.restore();}
});

test('contract index recovers reservations before and after journal publication and rejects corrupt references',async t=>{
 const root=await fixture(t);let mode;
 const store=createChildTaskStore({rootDir:root,fault:async point=>{if(point===mode)throw new Error('injected interruption');}});
 const created=await store.create({parentTaskId:'parent',agentKind:'fixture',targetMode:'read-only',target:'/workspace',actor:'codex',text:'task'});
 await store.appendEvidence({childId:created.childId,kind:'dispatch-operation',schema:99});
 mode='contract-index-prepared';await assert.rejects(store.appendEvidence({childId:created.childId,kind:'dispatch-operation',schema:98}),/injected/);
 let cold=createChildTaskStore({rootDir:root});assert.equal((await cold.read({childId:created.childId})).child.releaseContracts['dispatch-operation'].schema,99);
 // A rollback writer can claim the reserved sequence without committing the contract.
 await priorReader({rootDir:root}).appendMessage({childId:created.childId,messageId:'old-after-reservation',actor:'agent',text:'still old'});
 assert.equal((await createChildTaskStore({rootDir:root}).read({childId:created.childId})).child.releaseContracts['dispatch-operation'].schema,99);
 mode='published';await assert.rejects(store.appendEvidence({childId:created.childId,kind:'dispatch-operation',schema:97}),/injected/);
 await priorReader({rootDir:root}).appendMessage({childId:created.childId,messageId:'old-after-commit',actor:'agent',text:'rollback'});
 cold=createChildTaskStore({rootDir:root});assert.equal((await cold.read({childId:created.childId})).child.releaseContracts['dispatch-operation'].schema,97);
 const file=path.join(root,'contract-index',created.childId+'.json'),index=JSON.parse(await readFile(file,'utf8'));
 index.refs['dispatch-operation']={seq:1,evidenceId:'0'.repeat(64)};await writeFile(file,JSON.stringify(index));
 await assert.rejects(createChildTaskStore({rootDir:root}).read({childId:created.childId}),{code:'STORE_CORRUPT'});
});

test('input resource bounds hold at the actual byte/entry/manifest boundaries before custody',async t=>{
 const root=await fixture(t),large=path.join(root,'large');await writeFile(large,'');await truncate(large,INPUT_LIMITS.maxEntryBytes);await writeFile(path.join(root,'one'),'x');
 const entry=(destination,source='large')=>({source,destination,purpose:'working-baseline'});
 assert.equal((await freezeInputs({sourceRoot:root,entries:[entry('a')]})).ok,true);
 await truncate(large,INPUT_LIMITS.maxEntryBytes+1);const over=await freezeInputs({sourceRoot:root,entries:[entry('a')]});assert.equal(over.reason,'oversize');assert.equal(over.beforeContact,true);
 await truncate(large,INPUT_LIMITS.maxEntryBytes);const four=[0,1,2,3].map(i=>entry('total-'+i));assert.equal((await freezeInputs({sourceRoot:root,entries:four})).ok,true);
 assert.equal((await freezeInputs({sourceRoot:root,entries:[...four,entry('extra','one')]})).reason,'oversize-total');
 const bytes=Buffer.from('x'),hash=sha256(bytes);let entries=Array.from({length:INPUT_LIMITS.maxEntries},(_,i)=>({artifactChildId:'source',artifactSha256:hash,artifactBytes:1,destination:'d'+String(i).padStart(3,'0'),purpose:'working-baseline'}));
 const freeze=()=>freezeInputs({sourceRoot:root,entries,readArtifact:async()=>bytes});
 const small=await freeze();assert.equal(small.ok,true);assert.equal((await freezeInputs({sourceRoot:root,entries:[...entries,{...entries[0],destination:'extra'}]})).reason,'too-many-entries');
 let remaining=INPUT_LIMITS.maxManifestBytes-Buffer.byteLength(JSON.stringify(small.manifest));
 for(const row of entries){const n=Math.min(508,remaining);row.destination+='a'.repeat(n);remaining-=n;}
 assert.equal(remaining,0);const exact=await freeze();assert.equal(exact.ok,true,exact.reason);assert.equal(Buffer.byteLength(JSON.stringify(exact.manifest)),INPUT_LIMITS.maxManifestBytes);
 const row=entries.find(e=>e.destination.length<512);row.destination+='a';assert.equal((await freeze()).reason,'manifest-oversize');
});

test('conservative prompt limits include JSON escaping and accept exact boundaries',()=>{
 assert.equal(serializedPromptExceeds('a'.repeat(NATIVE_PROMPT_CHAR_LIMIT)).ok,true);
 assert.equal(serializedPromptExceeds('a'.repeat(NATIVE_PROMPT_CHAR_LIMIT+1)).reason,'native-char-limit');
 const room=SERIALIZED_PROMPT_BYTE_LIMIT-Buffer.byteLength(JSON.stringify({message:''}));const value='€'.repeat(Math.floor(room/3))+'a'.repeat(room%3);
 assert.equal(Buffer.byteLength(JSON.stringify({message:value})),SERIALIZED_PROMPT_BYTE_LIMIT);assert.equal(serializedPromptExceeds(value).ok,true);
 assert.equal(serializedPromptExceeds(value+'a').reason,'serialized-byte-limit');assert.equal(serializedPromptExceeds('\0'.repeat(20000)).reason,'serialized-byte-limit');
});
