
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
BlogPost.db.collection = (name) => {assert.equal(name,"studio_ai_budget");return { async updateOne(q,v,options) {if(options?.upsert)return {modifiedCount:0}; if(reservations.used>=q.used.$lt||reservations.requests.includes(q.requests.$ne))return {modifiedCount:0};reservations.used+=v.$inc.used;reservations.requests.push(v.$push.requests);return {modifiedCount:1}; } }};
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

