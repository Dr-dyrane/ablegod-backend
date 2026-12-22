
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root=path.resolve(__dirname,"..");
const express = require(path.join(root,"node_modules/express"));
const request = require(path.join(root,"node_modules/supertest"));
const jsonwebtoken = require(path.join(root,"node_modules/jsonwebtoken"));
const Module = require("module");
const api=path.join(root,"api");
const User = require(path.join(api,"models/user.js"));


const BlogPost=require(path.join(api,"models/blog.js"));
process.env.JWT_SECRET = "only-studio-fixture";
process.env.ABLEGOD_AI_ENABLED = "true";
process.env.AUTHOR_STUDIO_DOCUMENTS="1";
process.env.ABLEGOD_STUDIO_PAID_ENABLED = "true";
process.env.ABLEGOD_STUDIO_PAID_REQUEST_LIMIT = "2";
process.env.ANTHROPIC_API_KEY = "fixture-provider-key";
const users = [new User({id:"author-A",role:"author",status:"active"}),new User({id:"author-B",role:"author",status:"active"}),new User({id:"admin",role:"admin",status:"active"}),new User({id:"member",role:"user",status:"active"})];
User.findOne = async (q) => users.find(u=>u.id===q.id);
User.find = async () => users;
const record = {id:123,status:"draft",studioOwnerId:"author-A",studioDocument:{schemaVersion:1,documentId:"123",revision:5,blocks:[{id:"a",type:"paragraph",data:{text:"A long paragraph.  "}},{id:"rich",type:"paragraph",data:{text:"<b>private marketing copy</b>"}}]}};
BlogPost.findOne = (q) => ({select(){return this},maxTimeMS(){return this},lean:async()=>q.id===record.id && record.status===q.status && (!q.studioOwnerId||q.studioOwnerId===record.studioOwnerId)?record:null});
let reservations = {used:0, requests:[]};
const preferences=new Map();
BlogPost.db.collection = (name) => {if(name==="studio_editorial_guidelines")return {findOne:async(q)=>preferences.get(q._id)||null,updateOne:async(q,v)=>{preferences.set(q._id,v.$set);return {modifiedCount:1}}};assert.equal(name,"studio_ai_budget");return { async updateOne(q,v,options) {if(options?.upsert)return {modifiedCount:0}; if(reservations.used>=q.used.$lt||reservations.requests.includes(q.requests.$ne))return {modifiedCount:0};reservations.used+=v.$inc.used;reservations.requests.push(v.$push.requests);return {modifiedCount:1}; } }};
const requests=[];
let providerMode = "ok";
const axiosMock = {async post(url,payload,config){requests.push({url,payload,config});if(providerMode==="timeout")throw Object.assign(new Error("private fixture"),{code:"ECONNABORTED"});return {data:{stop_reason:"end_turn",content:[{type:"text",text:"A tighter paragraph."}]}};}};
const libModule={exports:require(path.join(api,"lib/studioEditorial.js"))};
require("axios").post=axiosMock.post;
const routeMod={exports:require(path.join(api,"routes/studioEditorial.js"))};
const app=express();app.use(express.json());app.use("/api/ai/studio",routeMod.exports);
const token = sub => "Bearer "+jsonwebtoken.sign({sub,role:"admin"},process.env.JWT_SECRET);
const base={requestId:"r1",documentId:"123",revision:5,blockId:"a",action:"review"};
const send=(body,sub="author-A")=>request(app).post("/api/ai/studio/proposals").set("Authorization",token(sub)).send(body);
test("status needs authenticated author or admin and doesn't reveal keys",async()=>{
 await request(app).get("/api/ai/studio/capabilities").expect(401);
 await request(app).get("/api/ai/studio/capabilities").set("Authorization",token("member")).expect(403);
 const r = await request(app).get("/api/ai/studio/capabilities").set("Authorization",token("author-A")).expect(200);
 assert.equal(r.body.generation.state,"available");assert.equal(r.headers["cache-control"],"no-store");assert.equal(JSON.stringify(r.body).includes("fixture-provider-key"),false);
});
test("author cannot access another owner's draft; admin can; stale revision and extra text denied",async()=>{
 await send(base,"author-B").expect(404);
 await send({...base,revision:4}).expect(409);
 await send({...base,text:"never trust client text"}).expect(400);
 const r=await send(base,"admin").expect(200);assert.equal(r.body.proposal.notes[0].code,"trailing-space");assert.equal(requests.length,0);
});
test("free proposals bind exact revision and block; no implicit writes/spend",async()=>{
 const r=await send({...base,action:"tidy-spacing"}).expect(200);
 assert.deepEqual(r.body.proposal.operations,[{op:"replace-block-text",blockId:"a",format:"plain-text",text:"A long paragraph."}]);
 assert.equal(r.body.proposal.revision,5);assert.equal(record.studioDocument.blocks[0].data.text,"A long paragraph.  ");
 await send({...base,blockId:"rich"}).expect(422);
 assert.equal(requests.length,0);
});
test("explicit paid action, configured caps, replay blocked, bounded request, provider timeout sanitized",async()=>{
 const paid={...base,action:"tighten",confirmSpend:true};
 await send({...paid,confirmSpend:false}).expect(400);
 process.env.ABLEGOD_STUDIO_PAID_ENABLED = "false";await send(paid).expect(503);
 process.env.ABLEGOD_STUDIO_PAID_ENABLED = "true";
 const result=await send(paid).expect(200);assert.equal(result.body.proposal.operations[0].text,"A tighter paragraph.");
 assert.equal(requests[0].url,"https://api.anthropic.com/v1/messages");assert.equal(requests[0].payload.max_tokens,320);
 assert.equal(requests[0].payload.messages[0].content,record.studioDocument.blocks[0].data.text);
 await send(paid).expect(429);
 providerMode="timeout";const timedout=await send({...paid,requestId:"r2"}).expect(504);
 assert.equal(JSON.stringify(timedout.body).includes("private fixture"),false);
 await send({...paid,requestId:"r3"}).expect(429);assert.equal(requests.length,2);assert.equal(reservations.used,2);
});
test("cancel before generator result doesn't return an applyable proposal",async()=>{
 const abort=new AbortController();
 let release;let started=false;
 const s=libModule.exports.makeStudioEditorial({readDraft: async()=>({ownerId:"author-A",status:"draft",document:record.studioDocument}),generate:async()=>{started=true;return new Promise(r=>{release=r;});},reservePaid:async()=>true,approvedLimit:1});
 const awaited=s.propose({...base,action:"tighten",confirmSpend:true},{id:"author-A",role:"author"},abort.signal);
 await new Promise(r=>setImmediate(r));assert.equal(started,true);abort.abort();release("late content");
 const returned=await awaited;assert.equal(returned.body.code,"STUDIO_CANCELLED");assert.equal(returned.body.proposal,undefined);
});


test("writing preferences are private, validated and owner scoped, no generation",async()=>{
 const custom={voice:"warm",spelling:"uk",sentenceLength:"concise"};
 await request(app).get("/api/ai/studio/guidelines").expect(401);
 await request(app).get("/api/ai/studio/guidelines").set("Authorization",token("member")).expect(403);
 await request(app).put("/api/ai/studio/guidelines").set("Authorization",token("author-A")).send({...custom,ownerId:"author-B"}).expect(400);
 const saved=await request(app).put("/api/ai/studio/guidelines").set("Authorization",token("author-A")).send(custom).expect(200);
 assert.deepEqual(saved.body.guidelines,custom);
 assert.deepEqual((await request(app).get("/api/ai/studio/guidelines").set("Authorization",token("author-A")).expect(200)).body.guidelines,custom);
 assert.deepEqual((await request(app).get("/api/ai/studio/guidelines").set("Authorization",token("author-B")).expect(200)).body.guidelines,{voice:"preserve",spelling:"preserve",sentenceLength:"preserve"});
});
test("image candidate and private crop routes bind actor, exact saved revision and real SDK URL; no provider traffic",async()=>{
 const {v2:cloudinary}=require("cloudinary");
 const JPEG=Buffer.from([255,216,255,0,0,0,0,0,0,0,255,217]);
 const previousCollection=BlogPost.db.collection,previousPost=require("axios").post,previousUpload=cloudinary.uploader.upload_stream;
 let providerCalls=0,uploadCalls=0,used=0; let assetRecord;
 try{
  const endpoint="/api/ai/studio/image-candidates";
  const body={requestId:"fixture-image-0001",documentId:"123",revision:5,confirmSpend:true};
  await request(app).post(endpoint).set("Authorization",token("author-A")).send(body).expect(503);
  Object.assign(process.env,{AUTHOR_STUDIO_OPENAI_API_KEY:"fixture-image-key",ABLEGOD_STUDIO_IMAGE_ENABLED:"true",ABLEGOD_STUDIO_IMAGE_REQUEST_LIMIT:"1",CLOUDINARY_CLOUD_NAME:"fixture",CLOUDINARY_API_KEY:"fake-key",CLOUDINARY_API_SECRET:"fake-secret"});
  // The fake authorized draft deliberately has a real title only in this test.
  record.title="A studio announcement";
  BlogPost.db.collection=name=>name==="studio_private_assets"?{
    async insertOne(value){assetRecord=value;return {acknowledged:true}},
    async findOne(q){return assetRecord?.documentId===q.documentId&&assetRecord.variants.some(v=>v.url===q["variants.url"])?assetRecord:null},
    async updateOne(q,v){if(assetRecord?._id!==q._id||assetRecord.documentId!==q.documentId||assetRecord.requestId!==q.requestId)return {matchedCount:0};assetRecord.variants.push(v.$addToSet.variants);return {matchedCount:1}}
  }:name==="studio_image_budget"?{async updateOne(q,v,opt){if(opt.upsert)return {modifiedCount:0};if(used>=1)return {modifiedCount:0};used++;return {modifiedCount:1};}}:previousCollection(name);
  require("axios").post=async(url,body,config)=>{providerCalls++;assert.equal(url,"https://api.openai.com/v1/images/generations");assert.equal(body.n,1);assert.equal(config.maxRedirects,0);return {data:{data:[{b64_json:JPEG.toString("base64")}]}};};
  cloudinary.uploader.upload_stream=(opt,cb)=>({on(){},end(){uploadCalls++;assert.equal(opt.type,"authenticated");cb(null,{public_id:opt.public_id,type:"authenticated",resource_type:"image",format:"jpg",version:123,width:1536,height:1024});}});
  await request(app).post(endpoint).set("Authorization",token("author-B")).send(body).expect(404);
  assert.equal(providerCalls,0);
  const result=await request(app).post(endpoint).set("Authorization",token("author-A")).send(body).expect(200);
  assert.equal(providerCalls,1);assert.equal(uploadCalls,1);
  const c=result.body.candidate;assert.equal(typeof c.cropToken,"string");assert.match(c.url,/\/image\/authenticated\/s--/);assert.equal(new URL(c.url).search,"");
  const crop={cropToken:c.cropToken,documentId:"123",revision:5,aspect:"1:1",turns:1};
  await request(app).post(endpoint+"/transform").set("Authorization",token("author-B")).send(crop).expect(404);
  const variant=await request(app).post(endpoint+"/transform").set("Authorization",token("author-A")).send(crop).expect(200);
  assert.match(variant.body.candidate.url,/\/a_90\/c_crop,g_center,h_1024,w_1024\//);
  assert.equal(providerCalls,1);assert.equal(uploadCalls,1);assert.equal(record.studioDocument.revision,5);
  record.image=variant.body.candidate.url;
  record.studioDocument.revision=6;
  process.env.ABLEGOD_STUDIO_IMAGE_ENABLED="false";
  await request(app).post(endpoint+"/reopen").set("Authorization",token("author-B")).send({documentId:"123",revision:6}).expect(404);
  await request(app).post(endpoint+"/reopen").set("Authorization",token("author-A")).send({documentId:"123",revision:5}).expect(409);
  const reopened=(await request(app).post(endpoint+"/reopen").set("Authorization",token("author-A")).send({documentId:"123",revision:6}).expect(200)).body.candidate;
  assert.equal(reopened.savedUrl,record.image);assert.equal(reopened.url,c.url);assert.equal(reopened.turns,1);assert.equal(reopened.aspect,"1:1");
  const reset=(await request(app).post(endpoint+"/transform").set("Authorization",token("author-A")).send({cropToken:reopened.cropToken,documentId:"123",revision:6,aspect:"Original",turns:0}).expect(200)).body.candidate;
  assert.equal(reset.url,c.url);assert.equal(providerCalls,1);assert.equal(uploadCalls,1);
 }finally{
  BlogPost.db.collection=previousCollection;require("axios").post=previousPost;cloudinary.uploader.upload_stream=previousUpload;delete record.title;delete record.image;record.studioDocument.revision=5;
  for(const k of ["AUTHOR_STUDIO_OPENAI_API_KEY","ABLEGOD_STUDIO_IMAGE_ENABLED","ABLEGOD_STUDIO_IMAGE_REQUEST_LIMIT","CLOUDINARY_CLOUD_NAME","CLOUDINARY_API_KEY","CLOUDINARY_API_SECRET"])delete process.env[k];
 }
});
test("actual authenticated streaming route emits deltas and final typed result with one reservation",async()=>{
 const {Readable}=require("node:stream");
 const prev=require("axios").post;const previous=reservations;reservations={used:0,requests:[]};let calls=0;
 try{
  require("axios").post=async(_url,payload,opts)=>{
   calls++;assert.equal(payload.stream,true);assert.equal(opts.responseType,"stream");
   const events=[{type:"message_start",message:{content:[]}},{type:"content_block_start",index:0,content_block:{type:"text",text:""}},{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"A tighter "}},{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"paragraph."}},{type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:"end_turn"}},{type:"message_stop"}];
   return {data:Readable.from(events.map(e=>Buffer.from("data: "+JSON.stringify(e)+"\n\n")))};
  };
  const path="/api/ai/studio/proposals/stream",body={...base,requestId:"fixture-stream",action:"tighten",confirmSpend:true};
  await request(app).post(path).send(body).expect(401);
  await request(app).post(path).set("Authorization",token("member")).send(body).expect(403);
  const response=await request(app).post(path).set("Authorization",token("author-A")).send(body).expect(200);
  assert.match(response.headers["content-type"],/application\/x-ndjson/);
  const events=response.text.trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.slice(0,-1).map(x=>x.text),["A tighter ","paragraph."]);
  const final=events.at(-1);assert.equal(final.status,200);assert.equal(final.body.proposal.operations[0].text,"A tighter paragraph.");
  assert.equal(calls,1);assert.equal(reservations.used,1);
  const replay=await request(app).post(path).set("Authorization",token("author-A")).send(body).expect(200);
  assert.equal(JSON.parse(replay.text.trim()).status,429);assert.equal(calls,1);
 }finally{require("axios").post=prev;reservations=previous;}
});
