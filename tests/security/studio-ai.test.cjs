/* Isolated characterization: actual Express router, Mongoose schema, JWT auth.
 * Database and every external provider request are intercepted. No live calls.
 * Run: node --test tests/ai-security.cjs (candidate by default), BASELINE=1 for old code.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const root = process.env.STUDIO_BACKEND_ROOT ? path.resolve(process.env.STUDIO_BACKEND_ROOT) : path.resolve(__dirname, '../..');
const ENV_SECRET = 'sk-fixture-env-NOT-A-REAL-KEY';
const ADMIN_SECRET = 'sk-fixture-admin-NOT-A-REAL-KEY';
const OWN_SECRET = 'sk-fixture-author-NOT-A-REAL-KEY';
const OTHER_SECRET = 'anthropic-fixture-admin-NOT-A-REAL-KEY';
const PASS_SENTINEL = 'fixture-not-a-real-password';
const RESET_SENTINEL = 'fixture-not-a-real-reset-token';
const TEST_KEY = 'sk-fixture-explicit-key-NOT-A-REAL-KEY';
const JWT_SECRET = 'studio-fixture-local-only';
const SENSITIVE = [ENV_SECRET, ADMIN_SECRET, OWN_SECRET, OTHER_SECRET, PASS_SENTINEL, RESET_SENTINEL, TEST_KEY];
process.env.JWT_SECRET = JWT_SECRET;
process.env.ABLEGOD_AI_ENABLED = 'true';
process.env.OPENAI_API_KEY = ENV_SECRET;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CLOUDINARY_URL;
delete process.env.CLOUDINARY_CLOUD_NAME;
delete process.env.CLOUDINARY_API_KEY;
delete process.env.CLOUDINARY_API_SECRET;

const User = require(path.join(root,'api/models/user.js'));
const records = [
  new User({id:'admin-1', username:'admin', role:'admin', status:'active', password:PASS_SENTINEL,
    password_reset_token_hash:RESET_SENTINEL, ai_settings:{openai_key:ADMIN_SECRET,anthropic_key:OTHER_SECRET}}),
  new User({id:'author-1',username:'author', role:'author',status:'active', password:PASS_SENTINEL,
    ai_settings:{openai_key:OWN_SECRET}}),
  new User({id:'member-1',username:'member',role:'user',status:'active',password:PASS_SENTINEL}),
  new User({id:'inactive-1',username:'inactive',role:'author',status:'inactive'})
];
const find = query => {
  if (query.role === 'admin') return records.find(u=>u.role==='admin' && u.status==='active');
  if (query.id) return records.find(u=>u.id===String(query.id));
  if (query.$or) return records.find(u=>query.$or.some(q=>q.id !== undefined && u.id===String(q.id)));
  return null;
};
const thenable = (data) => ({sort(){return this},limit(){return this},select(){return this},lean(){return this},maxTimeMS(){return this},exec:async()=>data,then(resolve,reject){return Promise.resolve(data).then(resolve,reject)}});
User.findOne = q=>thenable(find(q));
User.find = ()=>thenable(records);
User.findOneAndUpdate=async(q,updates)=>{
  const record=find(q); if(!record) return null;
  const changes=updates.$set??updates; for(const [field,val] of Object.entries(changes))record.set(field,val);
  return record;
};
User.countDocuments=async()=>0;
User.prototype.save=async function(){return this};
const originalModel=mongoose.model.bind(mongoose);
mongoose.model=(name,...params)=>['StreamPost','StreamReply','StreamReaction'].includes(name) ? {find:()=>thenable([])} : originalModel(name,...params);
const originalLoad=Module._load;
Module._load=function(id,parent,isMain){
  if(parent?.filename.startsWith(root)){
    if(id==='../models/streamPost')return {countDocuments:async()=>0};
    if(id==='../models/follow')return {};
  }
  return originalLoad.apply(this,arguments);
};
const providerCalls=[];
let failProvider=false;
function mockProvider(...args) {
 providerCalls.push(args[0]);
 if(failProvider) return Promise.reject(Object.assign(new Error('Rejected '+TEST_KEY),{response:{status:429,data:{error:{message:'Quota exceeded '+TEST_KEY}}}}));
 return Promise.resolve({data:{choices:[{message:{content:'fixture suggestion'}}],content:[{text:'fixture suggestion'}]}});
}
axios.post=mockProvider; axios.get=mockProvider;
const router=require(path.join(root,'api/routes/ai.js'));
const userRouter=require(path.join(root,'api/routes/user.js'));
const app=express(); app.use(express.json()); app.use('/api/ai',router);app.use('/api/users',userRouter);
function actor(id,role='user'){return 'Bearer '+jwt.sign({sub:id,role,capabilities:[]},JWT_SECRET);}
const admin=actor('admin-1','admin'), author=actor('author-1','author'), member=actor('member-1');
function safe(value) {
 const serialized=JSON.stringify(value);
 for(const item of SENSITIVE)assert.ok(!serialized.includes(item),'response/log contained a fixture secret');
}
test('GET /settings redacts own and inherited keys, retains configuration booleans',async()=>{
 const response=await request(app).get('/api/ai/settings').set('Authorization',author).expect(200);
 safe(response.body);
 assert.equal(response.body.status.has_openai_key,true);
 assert.equal(response.body.status.has_anthropic_key,true);
 assert.equal(response.body.settings.has_openai_key,true);
 assert.equal(response.body.settings.has_anthropic_key,false);
 assert.equal(response.body.effective_settings.has_anthropic_key,true);
});
test('member without personal keys can see status but never admin/env keys',async()=>{
 const response=await request(app).get('/api/ai/settings').set('Authorization',member).expect(200);
 safe(response.body);
 assert.equal(response.body.settings.has_openai_key,false);
 assert.equal(response.body.status.has_openai_key,true);
});
test('PUT /settings omitting blank credential preserves own key; explicit update response redacted',async()=>{
 const response=await request(app).put('/api/ai/settings').set('Authorization',author).send({enable_writing_assistant:false}).expect(200);
 safe(response.body); assert.equal(records[1].ai_settings.openai_key,OWN_SECRET);
 assert.equal(response.body.settings.enable_writing_assistant,false);
 records[1].ai_settings.enable_writing_assistant=true;
 const changed=await request(app).put('/api/ai/settings').set('Authorization',author).send({openai_key:TEST_KEY}).expect(200);
 safe(changed.body); assert.equal(records[1].ai_settings.openai_key,TEST_KEY);
 records[1].ai_settings.openai_key=OWN_SECRET;
});
test('unauthenticated AI requests rejected before provider; inactive rejected; member analytics forbidden',async()=>{
 const before=providerCalls.length;
 await request(app).get('/api/ai/settings').expect(401);
 await request(app).post('/api/ai/writing-assistant').send({prompt:'fixture'}).expect(401);
 await request(app).post('/api/ai/image-gen').send({prompt:'fixture'}).expect(401);
 await request(app).post('/api/ai/test-connection').send({provider:'openai'}).expect(401);
 await request(app).get('/api/ai/settings').set('Authorization',actor('inactive-1','author')).expect(403);
 await request(app).get('/api/ai/analytics').set('Authorization',member).expect(403);
 assert.equal(providerCalls.length,before);
});
test('feature flag off prevents action before provider',async()=>{
 const before=providerCalls.length;process.env.ABLEGOD_AI_ENABLED='false';
 try{await request(app).post('/api/ai/writing-assistant').set('Authorization',author).send({prompt:'fixture'}).expect(503);}finally{process.env.ABLEGOD_AI_ENABLED='true'}
 assert.equal(providerCalls.length,before);
});
test('explicit supported member action remains available without exposing credentials',async()=>{
 const before=providerCalls.length;
 const r=await request(app).post('/api/ai/writing-assistant').set('Authorization',member).send({prompt:'fixture',context:'sample'}).expect(200);
 assert.equal(r.body.suggestion,'fixture suggestion');safe(r.body);assert.equal(providerCalls.length,before+1);
});
test('connection test cannot exercise inherited provider on non-admin without own key; explicit supplied test remains',async()=>{
 const before=providerCalls.length;
 await request(app).post('/api/ai/test-connection').set('Authorization',member).send({provider:'openai'}).expect(400);
 assert.equal(providerCalls.length,before);
 const r=await request(app).post('/api/ai/test-connection').set('Authorization',author).send({provider:'openai',openai_key:TEST_KEY}).expect(200);
 safe(r.body); assert.equal(providerCalls.length,before+1);
});
test('provider error response and server log do not echo fake key',async()=>{
 failProvider=true;const logs=[];const prior=console.error;const priorWarn=console.warn;
 console.error=(...args)=>logs.push(args);console.warn=(...args)=>logs.push(args);
 try{
  const writing=await request(app).post('/api/ai/writing-assistant').set('Authorization',author).send({prompt:'fixture'}).expect(500);
  const connection=await request(app).post('/api/ai/test-connection').set('Authorization',author).send({provider:'openai',openai_key:TEST_KEY}).expect(502);
  safe(writing.body);safe(connection.body);safe(logs);
 }finally{failProvider=false;console.error=prior;console.warn=priorWarn;}
});
test('generic user API and model JSON do not serialize credentials/password/reset data',async()=>{
 safe(records[0].toJSON());
 assert.equal(records[0].ai_settings.openai_key,ADMIN_SECRET,'server-side credential stays available');
 safe((await request(app).get('/api/users/author-1/profile').set('Authorization',author).expect(200)).body);
 safe((await request(app).get('/api/users/').set('Authorization',admin).expect(200)).body);
 safe((await request(app).get('/api/users/admin-1').set('Authorization',admin).expect(200)).body);
});
test('self profile rejects cross-role and privileged field updates; legitimate edit still works',async()=>{
 await request(app).put('/api/users/admin-1/profile').set('Authorization',member).send({bio:'fixture'}).expect(403);
 await request(app).put('/api/users/member-1/profile').set('Authorization',member).send({role:'admin'}).expect(400);
 await request(app).put('/api/users/member-1/profile').set('Authorization',member).send({$set:{role:'admin'}}).expect(400);
 assert.equal(records[2].role,'user');
 const r=await request(app).put('/api/users/member-1/profile').set('Authorization',member).send({bio:'fixture profile',first_name:'Sample'}).expect(200);
 safe(r.body);assert.equal(records[2].bio,'fixture profile');
});
test('env fallback only exposes booleans',async()=>{
 const prev=records[0].ai_settings.openai_key; records[0].ai_settings.openai_key='';
 try{const r=await request(app).get('/api/ai/settings').set('Authorization',member).expect(200);safe(r.body);assert.equal(r.body.status.has_openai_key,true);}
 finally{records[0].ai_settings.openai_key=prev;}
});
test('existing Workspace self password and admin account edit remain supported',async()=>{
 const prior=records[1].password;
 const r=await request(app).put('/api/users/author-1/profile').set('Authorization',author).send({password:'fixture-new-password'}).expect(200);
 safe(r.body); assert.ok(await require('bcryptjs').compare('fixture-new-password',records[1].password));
 records[1].password=prior;
 const adminResult=await request(app).put('/api/users/member-1/profile').set('Authorization',admin).send({name:'Sample Writer',username:'sample_writer',role:'author',status:'active'}).expect(200);
 assert.equal(records[2].role,'author');assert.equal(records[2].first_name,'Sample');safe(adminResult.body);records[2].role='user';
});
test('unexpected AI fields are rejected; one user cannot mutate another’s provider',async()=>{
 const previous=records[0].ai_settings.openai_key;
 await request(app).put('/api/ai/settings').set('Authorization',member).send({user_id:'admin-1',openai_key:TEST_KEY}).expect(400);
 await request(app).put('/api/ai/settings').set('Authorization',member).send({openai_key:{value:TEST_KEY}}).expect(400);
 await request(app).put('/api/ai/settings').set('Authorization',member).send([]).expect(400);
 assert.equal(records[0].ai_settings.openai_key,previous);
 const r=await request(app).get('/api/ai/settings').set('Authorization',member).expect(200);assert.equal(r.headers['cache-control'],'no-store');safe(r.body);
});
test('image and scripture failure paths redact provider secrets with all provider transport mocked',async()=>{
 failProvider=true;
 const saved={error:console.error,warn:console.warn,info:console.info};
 const logs=[];for (const key of Object.keys(saved)) console[key]=(...args)=>logs.push(args);
 try{
  const image=await request(app).post('/api/ai/image-gen').set('Authorization',member).send({prompt:'fixture scene'}).expect(500);safe(image.body);
  const verse=await request(app).post('/api/ai/bible-verse-suggestion').set('Authorization',member).send({content:'fixture hope'}).expect(200);safe(verse.body);
  assert.equal(verse.body._ai_failed,true);
  safe(logs);
 }finally{failProvider=false;Object.assign(console,saved);}
});
