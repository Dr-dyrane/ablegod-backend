'use strict';
const COUNT_MAX=10,BYTE_MAX=8*1024*1024;
const ID=/^[1-9]\d{0,15}$/,REQ=/^[A-Za-z0-9_-]{12,80}$/;
const reply=(status,code,message)=>({status,body:{success:false,code,message}});
const unavailable=()=>reply(503,'STUDIO_IMAGE_UNAVAILABLE','Draft image generation is not enabled. Upload or choose an image from the Media Library.');
const cancelled=()=>reply(409,'STUDIO_IMAGE_CANCELLED','Request cancelled. Your draft was not changed.');
const clean=(value,limit)=>Array.from(String(value??'').replace(/<[^<>]*>/g,' ').replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim()).slice(0,limit).join('');
function imageBrief(draft){const title=clean(draft.title,160);if(!title)return null;const headings=[];for(const block of draft.document.blocks){if(block?.type!=='header'||typeof block.data?.text!=='string')continue;const text=clean(block.data.text,100);if(text)headings.push(text);if(headings.length===3)break;}return {title,headings};}
function imageKind(bytes){if(!Buffer.isBuffer(bytes)||bytes.length<12||bytes.length>BYTE_MAX)return null;if(bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'image/jpeg';if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';return null;}
function bounded(fn,outer,timeout){const controller=new AbortController();return new Promise((resolve,reject)=>{let settled=false;const done=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);outer?.removeEventListener('abort',cancel);if(error)reject(error);else resolve(value);};const stop=code=>{controller.abort();done(Object.assign(Error(code),{code}));};const cancel=()=>stop('CANCELLED');const timer=setTimeout(()=>stop('TIMEOUT'),timeout);outer?.addEventListener('abort',cancel,{once:true});if(outer?.aborted)return cancel();Promise.resolve().then(()=>controller.signal.aborted?undefined:fn(controller.signal)).then(value=>done(null,value),error=>done(error));});}
function makeStudioImageCandidate({enabled=false,approvedLimit=0,readDraft,reserve,generate,storePermanent,assetOrigin,issueTransform,recordCandidate}={}){
 const ready=enabled===true&&Number.isSafeInteger(approvedLimit)&&approvedLimit>0&&approvedLimit<=COUNT_MAX&&[readDraft,reserve,generate,storePermanent].every(f=>typeof f==='function')&&typeof assetOrigin==='string'&&assetOrigin.startsWith('https://');
 function capabilities(){return {schemaVersion:1,state:ready?'available':'unavailable',requiresConfirmation:true,credentialVerification:'unverified',quota:'unknown'};}
 async function propose(raw,actor,signal){
  if(!actor||!['author','admin'].includes(actor.role)||!String(actor.id??''))return reply(403,'STUDIO_ROLE_REQUIRED','Author or admin access is required.');
  if(!ready)return unavailable();
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['requestId','documentId','revision','confirmSpend','visualConcept'].includes(k))||typeof raw.requestId!=='string'||!REQ.test(raw.requestId)||typeof raw.documentId!=='string'||!ID.test(raw.documentId)||!Number.isSafeInteger(Number(raw.documentId))||!Number.isSafeInteger(raw.revision)||raw.revision<1||raw.confirmSpend!==true||(raw.visualConcept!==undefined&&(typeof raw.visualConcept!=='string'||!raw.visualConcept.trim()||raw.visualConcept.length>800)))return reply(400,'STUDIO_IMAGE_INVALID','Save the current draft and confirm one image generation request.');
  const {requestId,documentId,revision}=raw;
  const eligible=d=>d&&d.status==='draft'&&String(d.ownerId??'')&&(actor.role==='admin'||String(d.ownerId)===String(actor.id))&&d.document?.schemaVersion===1&&d.document.documentId===documentId&&Array.isArray(d.document.blocks);
  const read=()=>bounded(s=>readDraft(documentId,{actor,signal:s}),signal,3300),stale=()=>reply(409,'STUDIO_STALE_DRAFT','The saved draft changed. Reload before generating another image.');
  try{
   if(signal?.aborted)return cancelled();const draft=await read();if(!eligible(draft))return reply(404,'STUDIO_DRAFT_NOT_FOUND','Draft not found.');if(draft.document.revision!==revision)return stale();
   const brief=imageBrief(draft);if(brief&&raw.visualConcept)brief.visualConcept=clean(raw.visualConcept,800);if(!brief)return reply(422,'STUDIO_IMAGE_NO_BRIEF','Save a title before generating an image.');
   const reserved=await bounded(s=>reserve({actorId:String(actor.id),requestId,limit:approvedLimit,signal:s}),signal,3300);if(!reserved)return reply(429,'STUDIO_IMAGE_CAP','This request was already used or the image generation limit has been reached.');
   const generated=await bounded(s=>generate(brief,{signal:s}),signal,45000);
   const contentType=imageKind(generated?.bytes);if(!contentType||contentType!==generated.contentType)return reply(502,'STUDIO_IMAGE_BAD_OUTPUT','No usable image came back. The draft is unchanged.');
   const current=await read();if(!eligible(current)||current.document.revision!==revision)return stale();
   const asset=await bounded(s=>storePermanent({bytes:generated.bytes,contentType,requestId,documentId,revision,actorId:String(actor.id),signal:s}),signal,6500);
   let url;try{url=new URL(String(asset?.url??''));}catch{return reply(502,'STUDIO_IMAGE_STORE','The generated image could not be saved.');}
   if(url.protocol!=='https:'||url.origin!==assetOrigin||url.username||url.password||url.search||url.hash||!url.pathname.includes('/image/authenticated/s--'))return reply(502,'STUDIO_IMAGE_STORE','The generated image could not be saved.');
   const identity={actorId:String(actor.id),documentId,revision,requestId,publicId:asset.publicId,version:asset.version,width:asset.width,height:asset.height};
   const candidate={schemaVersion:1,requestId,documentId,revision,url:url.href};
   if(typeof recordCandidate==='function'&&!await bounded(s=>recordCandidate({...identity,originalUrl:url.href,signal:s}),signal,3300))return reply(502,'STUDIO_IMAGE_STORE','The private image record could not be saved. Your draft is unchanged.');
   if(typeof issueTransform==='function')candidate.cropToken=issueTransform(identity);
   return {status:200,body:{success:true,candidate}};
  }catch(error){if(signal?.aborted||error?.code==='CANCELLED')return cancelled();if(error?.code==='TIMEOUT')return reply(504,'STUDIO_IMAGE_TIMEOUT','Image generation or storage took too long. The draft is unchanged.');if(error?.response?.status===401||error?.response?.status===403)return reply(503,'STUDIO_IMAGE_AUTH','Image provider access is not verified. The draft is unchanged.');if(error?.response?.status===402||error?.response?.status===429)return reply(429,'STUDIO_IMAGE_PROVIDER_LIMIT','Image provider rate or credit limit reached. The draft is unchanged.');return reply(502,'STUDIO_IMAGE_FAILED','Unable to prepare an image. The draft is unchanged.');}
 }
 return {capabilities,propose};
}
function makeStudioImageLedger(ledger){
 const _id='studio-image-pilot-v1',opts={writeConcern:{w:'majority'},maxTimeMS:2900};
 return async({actorId,requestId,limit,signal})=>{if(signal?.aborted||!Number.isSafeInteger(limit)||limit<1||limit>COUNT_MAX)return false;const key=JSON.stringify([actorId,requestId]);try{await ledger.updateOne({_id},{$setOnInsert:{used:0,requests:[]}},{...opts,upsert:true});}catch(error){if(error?.code!==11000)throw error;}if(signal?.aborted)return false;const result=await ledger.updateOne({_id,used:{$lt:limit},requests:{$ne:key}},{$inc:{used:1},$push:{requests:key}},opts);return result.modifiedCount===1;};
}
module.exports={makeStudioImageCandidate,makeStudioImageLedger,imageBrief};
