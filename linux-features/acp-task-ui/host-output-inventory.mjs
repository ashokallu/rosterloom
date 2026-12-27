// Compare real committed, index and working bytes to an attested staged baseline.
// Read-only Git commands never refresh the real index; hashing uses bounded buffers.
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { openVerifiedRoot, openVerifiedRelative } from './host-input-staging.mjs';
const exec = promisify(execFile);
const ENV = () => {
  const env={...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_COUNT:'0'};
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_CONFIG_PARAMETERS'])delete env[key];
  return env;
};
const args = (root,rest) => ['--literal-pathspecs','-C',root,'-c','core.fsmonitor=false',...rest];
async function git(root,rest) {
  const {stdout}=await exec('git',args(root,rest),{env:ENV(),maxBuffer:8*1024*1024,encoding:'buffer',timeout:30_000});
  return new TextDecoder('utf-8',{fatal:true}).decode(stdout);
}
const splitZ = text => text.split('\0').filter(Boolean);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const safe = name => typeof name === 'string' && name && !name.includes('\\') && name.split('/').every(p=>p && p!=='.' && p!=='..' && p.toLowerCase()!=='.git');
const scoped = (name,scopes) => !scopes || scopes.some(p=>p==="." || name===p || name.startsWith(p.replace(/\/$/,'')+'/'));
async function hashObject(root,oid) {
  const child=spawn('git',args(root,['cat-file','blob',oid]),{env:ENV(),stdio:['ignore','pipe','pipe']});
  const sha=createHash('sha256'); let bytes=0,problem=null,stderr='';
  const completed=new Promise((resolve,reject)=>{
    child.once('error',reject); child.once('close',code=>code===0 && !problem ? resolve() : reject(problem ?? new Error(`git cat-file failed (${code}): ${stderr}`)));
  });
  const timer=setTimeout(()=>{problem=new Error('inventory object read timed out');child.kill();},30_000);
  child.stderr.on('data',b=>{if(stderr.length<1024) stderr+=b.toString().slice(0,1024-stderr.length);});
  child.stdout.on('data',b=>{bytes+=b.length;if(bytes>512*1024*1024){problem=new Error('inventory object exceeds 512 MiB');child.kill();}else sha.update(b);});
  try {await completed;return {sha256:sha.digest('hex'),bytes};} finally {clearTimeout(timer);}
}
async function indexIdentity(root) {
  const value=await git(root,['ls-files','--stage','-z']);
  return hash(value);
}
async function working(rootHandle,name,objectFormat) {
  let opened;
  try {opened=await openVerifiedRelative(rootHandle,name);} catch(e) {
    if(e.code==='ENOENT') return {kind:'deleted'};
    if(['ELOOP','ENOTDIR'].includes(e.code)) return {kind:'unsupported',reason:'symlink'};
    throw e;
  }
  try {
    const before=await opened.handle.stat({bigint:true});
    if(!before.isFile()) return {kind:'unsupported',reason:'special-file'};
    if(before.size>512n*1024n*1024n) return {kind:'unsupported',reason:'file-limit'};
    const sha=createHash('sha256'),blob=createHash(objectFormat);blob.update(`blob ${before.size}\0`);
    const buffer=Buffer.alloc(64*1024);let position=0;
    while(true){const {bytesRead}=await opened.handle.read(buffer,0,buffer.length,position);if(!bytesRead)break;position+=bytesRead;if(position>512*1024*1024)return {kind:'unsupported',reason:'file-limit'};sha.update(buffer.subarray(0,bytesRead));blob.update(buffer.subarray(0,bytesRead));}
    const after=await opened.handle.stat({bigint:true});
    if(before.dev!==after.dev || before.ino!==after.ino || before.size!==after.size || before.mtimeNs!==after.mtimeNs || before.ctimeNs!==after.ctimeNs || BigInt(position)!==before.size) return {kind:'unstable'};
    return {kind:'file',sha256:sha.digest('hex'),gitOid:blob.digest('hex'),bytes:position,mode:(before.mode&0o111n)?'100755':'100644'};
  } finally {await opened.handle.close();for(const h of opened.parents.reverse())await h.close();}
}
async function tree(root,revision) {
  const rows=new Map();
  for(const item of splitZ(await git(root,['ls-tree','-r','-z',revision]))){const tab=item.indexOf('\t');const [mode,type,oid]=item.slice(0,tab).split(' ');rows.set(item.slice(tab+1),{mode,type,oid});}
  return rows;
}
async function index(root) {
  const rows=new Map();
  for(const item of splitZ(await git(root,['ls-files','--stage','-z']))){const tab=item.indexOf('\t');const [mode,oid,stage]=item.slice(0,tab).split(' ');const name=item.slice(tab+1);const entries=rows.get(name)??[];entries.push({mode,oid,stage:Number(stage)});rows.set(name,entries);}
  return rows;
}
async function dirtyNames(root,head) {
  const result=new Set();
  for(const flags of [['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',head],['diff','--cached','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',head],['ls-files','--others','--exclude-standard','-z']]) for(const name of splitZ(await git(root,flags)))result.add(name);
  return result;
}
// The ignored set is enumerated with collapsed directories, so a checkout with
// a large ignored tree costs one entry instead of one entry per file. Each
// ignored directory is covered by a metadata digest: every entry below it is
// hashed by relative path, type, mode, size, inode and both timestamps.
const IGNORED_ENTRY_BUDGET=1_000_000;
const IGNORED_WALK_BUDGET_MS=30_000;
// The metadata digest of one ignored directory. The walk follows no symlink,
// crosses no device, and stops at a directory that owns a Git repository:
// Git treats that directory as an opaque entry and the inventory reports it
// as unsupported. Exceeding the entry or time budget refuses the coverage.
export async function ignoredDirectoryCoverage(root,name,{entryBudget=IGNORED_ENTRY_BUDGET,timeBudgetMs=IGNORED_WALK_BUDGET_MS}={}){
  if(typeof name!=='string'||!safe(name)||!path.isAbsolute(root))throw new Error('invalid ignored-file path');
  const rows=[],nested=[];
  let count=0;
  const deadline=Date.now()+timeBudgetMs;
  const walk=async(current,device)=>{
    const absolute=path.join(root,current);
    let entries;
    try{entries=await readdir(absolute,{withFileTypes:true});}catch{throw new Error('ignored-file coverage could not be read');}
    entries.sort((left,right)=>left.name<right.name?-1:left.name>right.name?1:0);
    // A directory that owns a Git repository is not this inventory's to walk.
    if(entries.some(entry=>entry.name==='.git')){nested.push(current);return;}
    for(const entry of entries){
      if(++count>entryBudget)throw new Error('ignored-file coverage exceeds the supported entry budget');
      if(Date.now()>deadline)throw new Error('ignored-file coverage exceeds the supported time budget');
      const child=current?`${current}/${entry.name}`:entry.name;
      let info;
      try{info=await lstat(path.join(root,child),{bigint:true});}catch{throw new Error('ignored-file coverage could not be read');}
      const type=info.isSymbolicLink()?'link':info.isDirectory()?'dir':info.isFile()?'file':'other';
      rows.push([child,type,info.mode,info.size,info.ino,info.mtimeNs,info.ctimeNs].join('\0'));
      // A directory on another device is a mount point, not part of this tree.
      if(type!=='dir'||info.dev!==device)continue;
      await walk(child,device);
    }
  };
  const info=await lstat(path.join(root,name),{bigint:true});
  await walk(name,info.dev);
  rows.sort();
  return {digest:hash(rows.join('\n')),entries:rows.length,nested};
}
// Without complete coverage, ignored names matter only below an allowed prefix.
// Listing every ignored file otherwise fails on large scratch for no evidence.
// With a prefix this returns every ignored path; the caller applies the scope.
async function ignoredPathsIfAnyPrefix(root,prefixes){
  if(!prefixes?.length)return [];
  return splitZ(await git(root,['ls-files','--others','-i','--exclude-standard','-z']));
}
async function ignoredInventory(root){
  const entries=splitZ(await git(root,['ls-files','--others','-i','--exclude-standard','--directory','--no-empty-directory','-z']));
  const paths=[],directories=new Map();
  let bytes=0n;
  for(const entry of entries){
    const directory=entry.endsWith('/'),name=directory?entry.slice(0,-1):entry;
    if(!safe(name))throw new Error('invalid ignored-file path');
    const info=await lstat(path.join(root,name),{bigint:true});
    if(directory && info.isDirectory()){
      const coverage=await ignoredDirectoryCoverage(root,name);
      for(const nested of coverage.nested)paths.push(nested);
      paths.push(name);
      directories.set(name,{digest:coverage.digest,entries:coverage.entries});
      continue;
    }
    if(!info.isFile() || info.size>8n*1024n*1024n || (bytes+=info.size)>64n*1024n*1024n)
      throw new Error('ignored-file coverage contains unsupported or oversized content');
    paths.push(name);
  }
  return {paths,directories};
}
export async function captureBaseline(root,{inputDigests={},ignoredPrefixes=[],paths=[]}={}) {
  const opened=await openVerifiedRoot(root);
  try {
    const head=(await git(root,['rev-parse','HEAD'])).trim(),before=await indexIdentity(root),format=(await git(root,['rev-parse','--show-object-format'])).trim();
    const names=await dirtyNames(root,head);for(const name of paths) names.add(name);
    const ignored=await ignoredInventory(root),ignoredPaths=ignored.paths,ignoredSet=new Set(ignoredPaths);
    for(const name of ignoredPaths)names.add(name);
    const states={};for(const name of [...names].sort()){
      if(!safe(name))throw new Error('invalid baseline path');
      // An ignored directory is covered by its metadata digest, so its
      // contents never have to be read one file at a time.
      const directory=ignored.directories.get(name)??null;
      states[name]=directory
        ? {kind:'ignored-directory',sha256:directory.digest,bytes:directory.entries,mode:null}
        : await working(opened.handle,name,format);
      // A Git-reported ignored nested repository is visible but cannot be
      // attested by this inventory. Retain that fact so a follow-up can run;
      // acceptance still fails even if the directory later disappears.
      const ignoredDirectory=ignoredSet.has(name) && states[name].kind==='unsupported' && states[name].reason==='special-file';
      if(states[name].kind==='unstable' || states[name].kind==='unsupported' && !ignoredDirectory)
        throw new Error('baseline has unstable or unsupported input');
    }
    const cached=await index(root),indexStates={};for(const name of names)indexStates[name]=cached.get(name)??null;
    if(before!==await indexIdentity(root) || head!==(await git(root,['rev-parse','HEAD'])).trim())throw new Error('baseline changed during capture');
    return {schema:1,head,states,indexStates,inputDigests:{...inputDigests},ignoredPrefixes:[...ignoredPrefixes],
      ignoredPaths,ignoredCoverage:'complete',rootIdentity:opened.identity};
  } finally {await opened.handle.close();}
}
export async function inventoryCheckout(root,baseline,{
  scopePrefixes=null,writerActive=false,commitsAllowed=false,incomingHead=null,includeObservationDigest=false,
}={}) {
  if(baseline?.schema!==1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseline.head??''))return {ok:false,complete:false,reason:'invalid-baseline'};
  const opened=await openVerifiedRoot(root);
  try {
    if(baseline.rootIdentity && baseline.rootIdentity!==opened.identity)return {ok:false,complete:false,reason:'root-changed'};
    const before=await indexIdentity(root),head=(await git(root,['rev-parse','HEAD'])).trim(),format=(await git(root,['rev-parse','--show-object-format'])).trim();
    const [baseTree,headTree,cached]=await Promise.all([tree(root,baseline.head),tree(root,head),index(root)]);
    const incomingPaths = new Set();
    let incomingTree = null, commonTree = null;
    if (incomingHead !== null) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(incomingHead))
        return {ok:false,complete:false,reason:'invalid-incoming-head'};
      const common = (await git(root,['merge-base','--all',baseline.head,incomingHead])).trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(common))
        return {ok:false,complete:false,reason:'ambiguous-incoming-base'};
      await git(root,['merge-base','--is-ancestor',incomingHead,head]);
      [incomingTree,commonTree] = await Promise.all([tree(root,incomingHead),tree(root,common)]);
      for (const name of splitZ(await git(root,['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',common,incomingHead])))
        incomingPaths.add(name);
    }
    const names=await dirtyNames(root,baseline.head);for(const name of Object.keys(baseline.states??{}))names.add(name);
    for (const name of incomingPaths) names.add(name);
    for(const name of splitZ(await git(root,['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',baseline.head,head])))names.add(name);
    const currentIgnored=baseline.ignoredCoverage==='complete' ? await ignoredInventory(root)
      : {paths:await ignoredPathsIfAnyPrefix(root,baseline.ignoredPrefixes),directories:new Map()};
    const ignoredSet=new Set([...(baseline.ignoredPaths??[]),...currentIgnored.paths]);
    if(baseline.ignoredCoverage==='complete')for(const name of currentIgnored.paths)names.add(name);
    else if((baseline.ignoredPrefixes??[]).length)for(const name of currentIgnored.paths)if(scoped(name,baseline.ignoredPrefixes))names.add(name);
    if(names.size>16384)return {ok:false,complete:false,reason:'entry-limit',count:names.size};
    const changes=[],unsupported=[],outsidePaths=[],checks=new Map(),objects=new Map();let unstable=writerActive;
    const materialize=async value=>{if(!value)return null;if((value.type && value.type!=='blob') || !['100644','100755'].includes(value.mode))return {...value,unsupported:true};if(!objects.has(value.oid))objects.set(value.oid,await hashObject(root,value.oid));return {...value,...objects.get(value.oid)};};
    for(const name of [...names].sort()) {
      if(!safe(name)){unsupported.push({path:name,kind:'invalid-path'});continue;}
      const directory=currentIgnored.directories.get(name)??null;
      const current=directory===null
        ? await working(opened.handle,name,format)
        : {kind:'ignored-directory',sha256:directory.digest,bytes:directory.entries,mode:null};
      checks.set(name,current);
      if(current.kind==='unsupported'){unsupported.push({path:name,...current});if(!scoped(name,scopePrefixes))outsidePaths.push(name);continue;}
      if(current.kind==='unstable'){unstable=true;continue;}
      if(baseline.states?.[name]?.kind==='unsupported')
        unsupported.push({path:name,kind:'baseline-unsupported',reason:baseline.states[name].reason});
      const previous=baseTree.get(name)??null,committed=headTree.get(name)??null,indexRows=cached.get(name)??null;
      const input=baseline.states?.[name];
      const incoming=incomingTree?.get(name)??null;
      const savedIndex=baseline.indexStates?.[name];
      // An incoming commit can absorb a pre-existing edit without changing
      // its bytes or mode. Never absorb a distinct staged version, a conflict,
      // ignored scratch, or a writer commit relative to the common ancestor.
      const absorbed = incomingPaths.has(name) && incoming?.type === 'blob' &&
        input?.kind === 'file' && input.gitOid === incoming.oid && input.mode === incoming.mode &&
        !ignoredSet.has(name) && savedIndex?.length === 1 && savedIndex[0].stage === 0 &&
        [previous, incoming].some(entry => entry?.oid === savedIndex[0].oid && entry.mode === savedIndex[0].mode);
      const fromIncoming=incomingPaths.has(name) && (absorbed || !Object.hasOwn(baseline.states??{},name)) &&
        JSON.stringify(previous)===JSON.stringify(commonTree.get(name)??null);
      const original=fromIncoming ? incoming : previous;
      const baselineIndex=!fromIncoming && Object.hasOwn(baseline.indexStates??{},name)
        ? savedIndex : original?[{mode:original.mode,oid:original.oid,stage:0}]:null;
      const workChanged=input ? current.kind!==input.kind || current.sha256!==input.sha256 || current.mode!==input.mode : current.kind==='deleted' ? original!==null : !original || current.gitOid!==original.oid || current.mode!==original.mode;
      const headChanged=JSON.stringify(original)!==JSON.stringify(committed),indexChanged=JSON.stringify(baselineIndex)!==JSON.stringify(indexRows);
      if(!workChanged && !headChanged && !indexChanged)continue;
      if(!scoped(name,scopePrefixes) || (baseline.ignoredCoverage==='complete' && ignoredSet.has(name) && !scoped(name,baseline.ignoredPrefixes??[])))outsidePaths.push(name);
      const rows=[];for(const entry of indexRows??[])rows.push(await materialize(entry));
      const commitState=await materialize(committed);
      if(rows.some(row=>row.unsupported)||commitState?.unsupported)unsupported.push({path:name,kind:'unsupported-git-object'});
      changes.push({path:name,kind:current.kind==='deleted'?'deleted':!original?'untracked':'changed',sha256:current.sha256??null,bytes:current.bytes??0,mode:current.mode??null,
        working:current,index:rows,committed:commitState,inputOverlay:!!baseline.inputDigests?.[name]});
    }
    const observedNames=await dirtyNames(root,baseline.head);for(const name of Object.keys(baseline.states??{}))observedNames.add(name);
    for (const name of incomingPaths) observedNames.add(name);
    for(const name of splitZ(await git(root,['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',baseline.head,head])))observedNames.add(name);
    const finalIgnored=baseline.ignoredCoverage==='complete' ? await ignoredInventory(root)
      : {paths:await ignoredPathsIfAnyPrefix(root,baseline.ignoredPrefixes),directories:new Map()};
    if(baseline.ignoredCoverage==='complete')for(const name of finalIgnored.paths)observedNames.add(name);
    else if((baseline.ignoredPrefixes??[]).length)for(const name of finalIgnored.paths)if(scoped(name,baseline.ignoredPrefixes))observedNames.add(name);
    if(JSON.stringify([...names].sort())!==JSON.stringify([...observedNames].sort()))unstable=true;
    for(const [name,record] of checks){
      const directory=currentIgnored.directories.get(name)??null;
      if(directory!==null){
        let current=null;
        try{const coverage=await ignoredDirectoryCoverage(root,name);current={kind:'ignored-directory',sha256:coverage.digest,bytes:coverage.entries,mode:null};}catch{current=null;}
        if(JSON.stringify(current)!==JSON.stringify(record))unstable=true;
        continue;
      }
      if(JSON.stringify(await working(opened.handle,name,format))!==JSON.stringify(record))unstable=true;
    }
    if(before!==await indexIdentity(root) || head!==(await git(root,['rev-parse','HEAD'])).trim())unstable=true;
    const verify=await openVerifiedRoot(root);try{if(verify.identity!==opened.identity)unstable=true;}finally{await verify.handle.close();}
    const commits=(await git(root,['rev-list','--reverse',`${baseline.head}..${head}`,
      ...(incomingHead === null ? [] : ['^' + incomingHead])])).trim().split('\n').filter(Boolean);
    const outside=commitsAllowed?[]:[...commits];
    if(scopePrefixes)for(const commit of commits){const paths=splitZ(await git(root,['diff-tree','--root','--no-commit-id','--name-only','-r','-z',commit]));if(paths.some(name=>!scoped(name,scopePrefixes))){if(!outside.includes(commit))outside.push(commit);}}
    const stable=!unstable && unsupported.length===0;
    const complete=stable && outside.length===0 && outsidePaths.length===0;
    const snapshot={base:baseline.head,head,scope:scopePrefixes,ignoredPrefixes:baseline.ignoredPrefixes??[],commits,changes};
    const digest=complete?hash(JSON.stringify(snapshot)):null;
    // Record shared-checkout observations separately from write-scope acceptance.
    const observationDigest=includeObservationDigest && stable
      ? (digest??hash(JSON.stringify({...snapshot,outsideEffectCeiling:outside,outsideScope:outsidePaths})))
      : null;
    return {ok:true,complete,unstable,acceptanceSnapshot:complete,head,baseHead:baseline.head,commits,outsideEffectCeiling:outside,
      scope:{prefixes:scopePrefixes??["."],ignoredPrefixes:baseline.ignoredPrefixes??[]},changes,unsupported,outsideScope:outsidePaths,digest,
      ...(includeObservationDigest?{observationDigest}:{}),nonempty:changes.length>0||commits.length>0};
  } finally {await opened.handle.close();}
}
