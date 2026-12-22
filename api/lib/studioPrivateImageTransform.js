'use strict';
const {createHmac,timingSafeEqual}=require('node:crypto');
const ASPECTS=Object.freeze({Original:null,'1:1':1,'4:3':4/3,'4:5':.8,'16:9':16/9});
const PUBLIC_ID=/^ablegod\/studio-private\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID=/^[1-9]\d{0,15}$/,REQ=/^[A-Za-z0-9_-]{12,80}$/;
const validDimension=n=>Number.isSafeInteger(n)&&n>0&&n<=4096;
const validFields=p=>p&&typeof p.actorId==='string'&&p.actorId.length>0&&p.actorId.length<=128&&typeof p.documentId==='string'&&ID.test(p.documentId)&&Number.isSafeInteger(Number(p.documentId))&&Number.isSafeInteger(p.revision)&&p.revision>=1&&typeof p.requestId==='string'&&REQ.test(p.requestId)&&typeof p.publicId==='string'&&PUBLIC_ID.test(p.publicId)&&Number.isSafeInteger(p.version)&&p.version>0&&validDimension(p.width)&&validDimension(p.height);
function transformations(width,height,aspect,turns){
 if(!validDimension(width)||!validDimension(height)||!Object.hasOwn(ASPECTS,aspect)||!Number.isInteger(turns)||turns<0||turns>3)throw Error('Invalid crop');
 const steps=[];if(turns)steps.push({angle:turns*90});
 if(aspect!=='Original'){
  const [w,h]=turns%2?[height,width]:[width,height],ratio=ASPECTS[aspect];
  steps.push({crop:'crop',gravity:'center',width:Math.max(1,Math.floor(Math.min(w,h*ratio))),height:Math.max(1,Math.floor(Math.min(h,w/ratio)))});
 }
 return steps;
}
function makeStudioPrivateImageTransform({secret,cloudName,cloudinary,readDraft,findSavedAsset,recordVariant,now=Date.now}={}){
 if(typeof secret!=='string'||!secret||typeof cloudName!=='string'||!/^[a-z0-9_-]+$/i.test(cloudName)||!cloudinary||typeof cloudinary.url!=='function'||typeof readDraft!=='function')throw Error('Private image crop not configured');
 const mac=raw=>createHmac('sha256',secret).update('ablegod-studio-private-transform-v1:').update(raw).digest();
 const error=(status,code,message)=>({status,body:{success:false,code,message}});
 function issue({actorId,documentId,revision,requestId,publicId,version,width,height}){
  const p={actorId,documentId,revision,requestId,publicId,version,width,height,expires:now()+30*60*1000};
  if(!validFields(p))throw Error('Private crop identity not confirmed');
  const raw=Buffer.from(JSON.stringify(p)).toString('base64url');
  return raw+'.'+mac(raw).toString('base64url');
 }
 function verify(token){
  if(typeof token!=='string'||token.length>2048||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]{43}$/.test(token))return null;
  const [raw,sig]=token.split('.');const expected=mac(raw),given=Buffer.from(sig,'base64url');
  if(given.length!==expected.length||!timingSafeEqual(given,expected))return null;
  try{const p=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));return validFields(p)&&Number.isSafeInteger(p.expires)&&p.expires>=now()&&p.expires<=now()+30*60*1000?p:null;}catch{return null;}
 }
 function safeAssetUrl(value,publicId){
  try{const u=new URL(value);return u.origin==='https://res.cloudinary.com'&&u.pathname.startsWith('/'+cloudName+'/image/authenticated/s--')&&!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname.endsWith('/'+publicId+'.jpg');}catch{return false;}
 }
 // Reopen only the cover stored on the current owned draft. Records are written
 // exclusively by generation/signing, not submitted metadata or arbitrary URLs.
 async function reopen(raw,actor,signal){
  if(!actor||!['author','admin'].includes(actor.role)||!String(actor.id??''))return error(403,'STUDIO_ROLE_REQUIRED','Author or admin access is required.');
  if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['documentId','revision'].includes(k))||typeof raw.documentId!=='string'||!ID.test(raw.documentId)||!Number.isSafeInteger(raw.revision)||raw.revision<1)return error(400,'STUDIO_CROP_INVALID','Save the draft before editing the private image.');
  const missing=()=>error(404,'STUDIO_CROP_NOT_FOUND','This saved image is not available for re-cropping.');
  try{
   const d=await readDraft(raw.documentId,{actor,signal});
   if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
   if(!d||d.status!=='draft'||!String(d.ownerId??'')||(actor.role!=='admin'&&String(d.ownerId)!==String(actor.id)))return missing();
   if(d.document?.schemaVersion!==1||d.document.documentId!==raw.documentId||d.document.revision!==raw.revision)return error(409,'STUDIO_STALE_DRAFT','The saved draft changed. Reload before editing the image.');
   if(typeof d.image!=='string'||typeof findSavedAsset!=='function')return missing();
   const record=await findSavedAsset({documentId:raw.documentId,url:d.image,signal});
   if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
   const p={actorId:String(actor.id),documentId:raw.documentId,revision:raw.revision,requestId:record?.requestId,publicId:record?.publicId,version:record?.version,width:record?.width,height:record?.height};
   const variant=record?.variants?.find?.(v=>v.url===d.image);
   if(!record||record.documentId!==raw.documentId||!validFields(p)||!safeAssetUrl(record.originalUrl,p.publicId)||!variant||!safeAssetUrl(variant.url,p.publicId)||!Object.hasOwn(ASPECTS,variant.aspect)||!Number.isInteger(variant.turns)||variant.turns<0||variant.turns>3)return missing();
   return {status:200,body:{success:true,candidate:{schemaVersion:1,requestId:p.requestId,documentId:p.documentId,revision:p.revision,url:record.originalUrl,savedUrl:d.image,aspect:variant.aspect,turns:variant.turns,cropToken:issue(p)}}};
  }catch{return error(502,'STUDIO_CROP_FAILED','Could not reopen the private crop. Your draft is unchanged.');}
 }
 async function transform(raw,actor,signal){
  if(!actor||!['author','admin'].includes(actor.role)||!String(actor.id??''))return error(403,'STUDIO_ROLE_REQUIRED','Author or admin access is required.');
  if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['cropToken','documentId','revision','aspect','turns'].includes(k))||typeof raw.documentId!=='string'||!ID.test(raw.documentId)||!Number.isSafeInteger(raw.revision)||typeof raw.aspect!=='string'||!Object.hasOwn(ASPECTS,raw.aspect)||!Number.isInteger(raw.turns)||raw.turns<0||raw.turns>3)return error(400,'STUDIO_CROP_INVALID','Choose a valid crop or rotation.');
  const p=verify(raw.cropToken);
  if(!p||p.actorId!==String(actor.id)||p.documentId!==raw.documentId||p.revision!==raw.revision)return error(404,'STUDIO_CROP_NOT_FOUND','This image candidate is no longer available.');
  try{
   const draft=await readDraft(p.documentId,{actor,signal});
   if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
   if(!draft||draft.status!=='draft'||!String(draft.ownerId??'')||(actor.role!=='admin'&&String(draft.ownerId)!==String(actor.id)))return error(404,'STUDIO_CROP_NOT_FOUND','This image candidate is no longer available.');
   if(draft.document?.schemaVersion!==1||draft.document.documentId!==p.documentId||draft.document.revision!==p.revision)return error(409,'STUDIO_STALE_DRAFT','The saved draft changed. Generate a new candidate.');
   const steps=transformations(p.width,p.height,raw.aspect,raw.turns);
   const signed=cloudinary.url(p.publicId,{cloud_name:cloudName,secure:true,type:'authenticated',resource_type:'image',format:'jpg',version:p.version,sign_url:true,analytics:false,...(steps.length?{transformation:steps}:{})});
   const url=new URL(signed);
   if(!safeAssetUrl(url.href,p.publicId))throw Error('Invalid signed delivery');
   if(typeof recordVariant==='function'&&!await recordVariant({documentId:p.documentId,requestId:p.requestId,publicId:p.publicId,variant:{url:url.href,aspect:raw.aspect,turns:raw.turns},signal}))throw Error('Private crop record not confirmed');
   if(signal?.aborted)return error(409,'STUDIO_IMAGE_CANCELLED','Request cancelled.');
   return {status:200,body:{success:true,candidate:{schemaVersion:1,requestId:p.requestId,documentId:p.documentId,revision:p.revision,url:url.href}}};
  }catch{return error(502,'STUDIO_CROP_FAILED','Could not prepare the private crop. Your draft is unchanged.');}
 }
 return {issue,transform,reopen};
}
module.exports={makeStudioPrivateImageTransform,transformations};
