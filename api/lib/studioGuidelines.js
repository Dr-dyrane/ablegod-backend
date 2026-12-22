'use strict';
const DEFAULTS=Object.freeze({voice:'preserve',spelling:'preserve',sentenceLength:'preserve'});
const OPTIONS=Object.freeze({voice:['preserve','warm','direct'],spelling:['preserve','us','uk'],sentenceLength:['preserve','concise']});
function validateGuidelines(raw){
 if(!raw||Array.isArray(raw)||typeof raw!=='object'||Object.keys(raw).length!==3||Object.keys(raw).some(k=>!Object.hasOwn(OPTIONS,k)))return null;
 if(Object.keys(OPTIONS).some(k=>typeof raw[k]!=='string'||!OPTIONS[k].includes(raw[k])))return null;
 return Object.fromEntries(Object.keys(OPTIONS).map(k=>[k,raw[k]]));
}
const activeGuidelines=raw=>Object.fromEntries(Object.entries(validateGuidelines(raw)||DEFAULTS).filter(([,v])=>v!=='preserve'));
function makeStudioGuidelines(collection){
 const read=async actorId=>{
  const id=String(actorId??'');if(!id||id.length>128)throw Error('Invalid owner');
  const saved=await collection.findOne({_id:id},{projection:{_id:0,voice:1,spelling:1,sentenceLength:1},maxTimeMS:2500});
  return saved?validateGuidelines(saved)||{...DEFAULTS}:{...DEFAULTS};
 };
 const save=async(actorId,raw)=>{
  const id=String(actorId??''),safe=validateGuidelines(raw);if(!id||id.length>128||!safe)return null;
  await collection.updateOne({_id:id},{$set:safe},{upsert:true,maxTimeMS:2500,writeConcern:{w:'majority'}});
  return safe;
 };
 return {read,save};
}
module.exports={DEFAULTS,OPTIONS,validateGuidelines,activeGuidelines,makeStudioGuidelines};
