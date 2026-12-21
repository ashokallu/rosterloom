// Full result custody is distinct from a bounded projection and from delivery.
import { sha256 } from './host-release-contracts.mjs';
const INLINE_BYTES=6000,MAX_BYTES=16*1024*1024;
export function isPreWritePromptRefusal(result) {
  const terminal = result?.terminalSummary;
  return result?.turnComplete === false && result.sessionClosed === false && result.sessionRetained === true &&
    terminal?.outcome === "BLOCKED" && terminal.completeness === "COMPLETE" &&
    terminal.reason === "PROMPT_PRE_WRITE_REFUSED" && terminal.failure?.code === "PROMPT_PRE_WRITE_REFUSED";
}

export function pageText(text,pageUnits=16000) {
  if(typeof text!=='string'||!Number.isSafeInteger(pageUnits)||pageUnits<1)throw new TypeError('text and a positive UTF-16 page bound required');
  const pages=[];let offset=0;
  while(offset<text.length){let end=Math.min(offset+pageUnits,text.length);if(end<text.length&&high(text.charCodeAt(end-1)))end--;if(end===offset)end=Math.min(offset+2,text.length);pages.push({offset,offsetUnit:'utf16-code-units',text:text.slice(offset,end),nextOffset:end<text.length?end:null});offset=end;}
  if(!pages.length)pages.push({offset:0,offsetUnit:'utf16-code-units',text:'',nextOffset:null});
  return pages;
}
const high=c=>c>=0xD800&&c<=0xDBFF,low=c=>c>=0xDC00&&c<=0xDFFF;
function validUnicode(text){for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);if(high(c)){if(!low(text.charCodeAt(++i)))return false;}else if(low(c))return false;}return true;}
function fail(reason,body='',extra={}) {return {ok:false,complete:false,verdict:false,partial:true,reason,delivery:'partial',body,sha256:sha256(body),bytes:Buffer.byteLength(body),textRetained:true,...extra};}
export function assemblePages(pages,{promptId,remoteComplete=false,expectedSha256=null,expectedBytes=null}={}) {
  let body='',cursor=0;const seen=new Set();
  if(!Array.isArray(pages)||!pages.length)return fail('missing-page');
  for(let i=0;i<pages.length;i++){
    const p=pages[i];
    if(!p||!Number.isSafeInteger(p.offset)||p.offset<0||typeof p.text!=='string'||(p.offsetUnit!==undefined&&p.offsetUnit!=='utf16-code-units'))return fail('malformed-page',body);
    if(p.promptId!==undefined&&p.promptId!==promptId)return fail('wrong-prompt',body);
    if(seen.has(p.offset))return fail('duplicate-page',body);seen.add(p.offset);
    if(p.offset!==cursor)return fail(p.offset>cursor?'missing-page':'overlap',body);
    body+=p.text;cursor+=p.text.length;
    if(body.length>MAX_BYTES)return fail('result-limit',body.slice(0,MAX_BYTES/4));
    if(p.nextOffset!==(i===pages.length-1?null:cursor))return fail('missing-page',body);
  }
  if(!validUnicode(body))return fail('unicode',body);
  const bytes=Buffer.byteLength(body),digest=sha256(body);
  if(remoteComplete&&(!/^[a-f0-9]{64}$/.test(expectedSha256??'')||!Number.isSafeInteger(expectedBytes)||expectedBytes<0))return fail('missing-identity',body);
  if(expectedSha256!==null&&digest!==expectedSha256)return fail('digest-mismatch',body,{sha256:digest,bytes});
  if(expectedBytes!==null&&bytes!==expectedBytes)return fail('length-mismatch',body,{sha256:digest,bytes});
  if(bytes>MAX_BYTES)return fail("result-limit",body);
  const complete=remoteComplete===true;
  return {ok:true,complete,verdict:complete&&bytes<=INLINE_BYTES,partial:!complete,promptId:promptId??null,sha256:digest,bytes,byteUnit:'utf8-bytes',offsetUnit:'utf16-code-units',
    delivery:!complete?'partial':bytes<=INLINE_BYTES?'verified-delivered':'reference-only',inlineDelivered:complete&&bytes<=INLINE_BYTES,requiresArtifactRead:bytes>INLINE_BYTES,text:bytes<=INLINE_BYTES?body:undefined,body,textRetained:true};
}
// Follow the actual immutable journal pages, never the bounded current-message tail.
export async function collectPromptResult(store,child,{promptMessageId=null}={}) {
  if(promptMessageId!==null && (typeof promptMessageId!=="string" || !/^[A-Za-z0-9:._-]{1,256}$/.test(promptMessageId)))return fail("invalid-prompt-selector");
  const prompt=promptMessageId ? {messageId:promptMessageId} : (child.messages??[]).findLast(m=>m.actor!=='agent');
  if(!prompt)return fail('missing-prompt');
  let output=child.durableOutput?.promptMessageId===prompt.messageId?child.durableOutput:null;
  let remoteComplete=child.lastActivity?.messageId===prompt.messageId&&child.lastActivity?.stage==='complete'&&output?.partial===false&&output?.finalObserved===true&&child.lastFailure?.promptMessageId!==prompt.messageId;
  const assignment=child.continuity?.history?.findLast(row=>row.messageId===prompt.messageId);
  const identity={childId:child.childId,promptId:prompt.messageId,providerBinding:child.binding??null,role:assignment?.role??null,
    phaseId:assignment?.phaseId??null,sourceRevision:assignment?.sourceRevision??null,inputsDigest:child.releaseContracts?.['input-manifest']?.inputsDigest??null,historyHead:child.historyHead??null};
  if(typeof store.readHistory!=='function'||!child.historyHead)return {...fail('history-unavailable'),identity};
  const frames=[],seen=new Set();let before=child.historyHead.seq+1,found=false;
  while(before!==null){
    if(seen.has(before))return {...fail('repeated-history-page'),identity};seen.add(before);
    const page=await store.readHistory({childId:child.childId,beforeSeq:before,limit:128});
    if(!Array.isArray(page.entries)||page.entries.length===0)return {...fail('missing-history-page'),identity};
    for(const frame of [...page.entries].reverse()){
      if(frame.seq>=before)return {...fail('history-order'),identity};
      frames.push(frame);
      if(frame.body.messages?.some(m=>m.messageId===prompt.messageId&&m.actor!=='agent')){found=true;break;}
    }
    if(found)break;
    if(page.nextBeforeSeq!==null&&(!Number.isSafeInteger(page.nextBeforeSeq)||page.nextBeforeSeq>=before))return {...fail('history-order'),identity};
    before=page.nextBeforeSeq;
  }
  if(!found)return {...fail('missing-prompt-history'),identity};
  let body='',ordinal=0,seenPrompt=false,failed=false,metadataConflict=false,pending=null;const messages=[];
  for(const frame of frames.reverse()){
    const event=frame.body;
    // A legacy reader can write a final without knowing about a newer pending
    // character. Validate the selected turn's own history, even when another
    // prompt has since replaced the child's current output projection.
    if(event.kind==='output-pending'&&event.promptMessageId===prompt.messageId){
      if(pending||typeof event.jobId!=='string'||!event.jobId||event.ordinal!==ordinal||typeof event.text!=='string'||event.text.length!==1||
        !high(event.text.charCodeAt(0))||sha256(event.text)!==event.sha256)
        return {...fail('pending-output-conflict',body),identity};
      pending=event;
    }
    if(event.kind==='turn-final'&&event.promptMessageId===prompt.messageId){if(pending)return {...fail('pending-output-character',body),identity};if(output?.finalObserved&&(output.sha256!==event.sha256||output.bytes!==event.bytes||output.partial!==(event.complete!==true)))metadataConflict=true;output={...event,finalObserved:true,partial:event.complete!==true};remoteComplete=event.complete===true;}
    if(event.kind==='turn-failure'&&event.promptMessageId===prompt.messageId)failed=true;
    if(event.kind==='chunk'&&event.promptMessageId===prompt.messageId){
      if(output&&event.jobId!==output.jobId)return {...fail('wrong-job',body),identity};
      if(pending){
        const first=event.fragments?.[0];
        if(event.jobId!==pending.jobId||first?.ordinal!==pending.ordinal||typeof first.text!=='string'||
          !first.text.startsWith(pending.text)||!low(first.text.charCodeAt(1)))
          return {...fail('pending-output-conflict',body),identity};
        pending=null;
      }
      for(const part of event.fragments??[]){if(part.ordinal!==ordinal++||sha256(part.text)!==part.sha256)return {...fail('fragment-integrity',body),identity};body+=part.text;}
    }
    for(const message of event.messages??[]){if(message.actor!=='agent')seenPrompt=message.messageId===prompt.messageId;else if(seenPrompt)messages.push(message.text);}
    if(body.length>MAX_BYTES)return {...fail('result-limit'),identity};
  }
  if(pending)return {...fail('pending-output-character',body),identity};
  // Legacy complete message records are evidence, but without advertised full
  // integrity they remain partial rather than being upgraded by a new hash.
  if(ordinal===0)body=messages.join('');
  if(metadataConflict)return {...fail("result-identity-conflict",body),identity};
  if(failed)remoteComplete=false;
  identity.jobId=output?.jobId??null;
  const assembled=assemblePages(pageText(body).map(p=>({...p,promptId:prompt.messageId})),{promptId:prompt.messageId,remoteComplete,
    expectedSha256:output?.sha256??null,expectedBytes:output?.finalObserved?output.bytes:null});
  const current=(await store.read({childId:child.childId})).child;
  if(current.historyHead?.hash!==child.historyHead.hash){
    // A later prompt appends frames after the snapshot head. That cannot touch an
    // exact historical reply: every frame read above is at or before the
    // snapshot head, and the journal is hash-chained. Accept growth only when
    // the snapshot's own head frame is still the same frame in the live chain;
    // any rewrite, truncation or fork is still history-changed.
    let intact=false;
    try{
      const tip=await store.readHistory({childId:child.childId,beforeSeq:child.historyHead.seq+1,limit:1});
      const frame=tip?.entries?.at(-1);
      intact=Number.isSafeInteger(current.historyHead?.seq)&&current.historyHead.seq>child.historyHead.seq&&
        frame?.seq===child.historyHead.seq&&frame.hash===child.historyHead.hash;
    }catch{intact=false;}
    if(!intact)return {...fail('history-changed',body),identity};
  }
  return {...assembled,identity};
}
export function resultEdition(assembled,identity) {return {schema:1,kind:'result-edition',...identity,sha256:assembled.sha256??null,bytes:assembled.bytes??null,complete:assembled.complete===true,
  verdict:assembled.verdict===true,delivery:assembled.delivery??'unavailable',reason:assembled.reason??null};}
