const test=require("node:test"),assert=require("node:assert/strict");
const {randomUUID}=require("crypto");
const {makeAssistantChat,validateOutput,makeAnthropicAssistant,keyFor}=require("../api/lib/assistantChat");
const staff={id:"a",role:"author"},member={id:"b",role:"user"};
function fixture({max=2,output,fail=false}={}){
 let spends=0,generated=0;const rows=new Map(),spent=new Set();
 const store={claim:async({id,owner,area,requestId})=>{const row=rows.get(id)||{owner,area,turns:[],seen:new Set()};if(row.lock||row.seen.has(requestId))return null;row.lock=requestId;row.seen.add(requestId);rows.set(id,row);return row;},
 complete:async({id,owner,requestId,turns})=>{const r=rows.get(id);if(r.owner!==owner||r.lock!==requestId)return false;r.turns.push(...turns);delete r.lock;return true},
 release:async({id,requestId})=>{const row=rows.get(id);if(row?.lock===requestId)delete row.lock}};
 const reserve=async({actorId,requestId,limit})=>{const k=actorId+requestId;if(spends>=limit||spent.has(k))return false;spent.add(k);spends++;return true};
 const generate=async({purpose,history,signal})=>{generated++;if(fail)throw Error("secret");if(output)return output;if(purpose==="draft")return JSON.stringify({text:"Note",title:"Title",body:"Post text"});return JSON.stringify({text:"turn "+history.length});};
 return {service:makeAssistantChat({store,reserve,generate,limit:max}),rows,spends:()=>spends,generated:()=>generated};
}
const input=(area="workspace",purpose="chat",extra={})=>({area,purpose,conversationId:randomUUID(),requestId:randomUUID(),message:"Hello",consent:true,...extra});
test("workspace role gate, invalid consent and unknown fields fail before cost",async()=>{const f=fixture();assert.equal((await f.service.turn(input(),member)).status,403);assert.equal((await f.service.turn(input("stream","draft"),member)).status,400);assert.equal((await f.service.turn(input("workspace","chat",{consent:false}),staff)).status,400);assert.equal((await f.service.turn(input("workspace","chat",{tool:"publish"}),staff)).status,400);assert.equal(f.spends(),0);});
test("multi-turn scoping and shared cap",async()=>{const f=fixture();const a=input();assert.equal((await f.service.turn(a,staff)).body.text,"turn 0");const b={...a,requestId:randomUUID(),message:"Continue"};assert.equal((await f.service.turn(b,staff)).body.text,"turn 2");assert.equal((await f.service.turn(input("stream"),member)).status,429);assert.equal(f.generated(),2);assert.notEqual(keyFor(staff,"stream",a.conversationId),keyFor(member,"stream",a.conversationId));assert.notEqual(keyFor(staff,"stream",a.conversationId),keyFor(staff,"workspace",a.conversationId));});
test("duplicate request cannot cause duplicate paid call",async()=>{const f=fixture();const a=input();const [x,y]=await Promise.all([f.service.turn(a,staff),f.service.turn(a,staff)]);assert.deepEqual([x.status,y.status].sort(),[200,409]);assert.equal(f.spends(),1);});
test("provider output may not choose actions or inject unknown fields",()=>{assert.equal(validateOutput('{"text":"hi","tool":"publish"}',"chat"),null);assert.equal(validateOutput('{"text":"hi","title":"X","body":"Y"}',"chat"),null);assert.deepEqual(validateOutput('{"text":"hello","title":"X","body":"Y"}',"draft").proposal,{kind:"draft",title:"X",body:"Y"});assert.equal(validateOutput('{"text":"hello","url":"https://x"}',"cover"),null);});
test("failed provider request is not refunded or replayed",async()=>{const f=fixture({fail:true});const a=input();const x=await f.service.turn(a,staff);assert.equal(x.status,503);assert.doesNotMatch(JSON.stringify(x),/secret/);assert.equal((await f.service.turn(a,staff)).status,409);assert.equal(f.spends(),1);});
test("cancelled before reservation consumes no budget",async()=>{const f=fixture();const c=new AbortController();c.abort();assert.equal((await f.service.turn(input(),staff,c.signal)).status,499);assert.equal(f.spends(),0);});
test("provider adapter uses bounded persona and no tools",async()=>{let captured;const generate=makeAnthropicAssistant(async(url,payload,options)=>{captured={url,payload,options};return {data:{stop_reason:"end_turn",content:[{type:"text",text:'{"text":"A thought"}'}]}}},"test-key");await generate({area:"sanctuary",purpose:"chat",history:[],message:"Reflect"});assert.equal(captured.payload.model,"claude-haiku-5-5");assert.match(captured.payload.system,/not clergy/);assert.equal(captured.payload.tools,undefined);assert.equal(captured.options.maxRedirects,0);});
test("HTTP route: feature gate, real JWT role, explicit consent, Mongo owner scopes and deletion",async()=>{
 const express=require("express"),request=require("supertest"),jwt=require("jsonwebtoken"),User=require("../api/models/user"),axios=require("axios");
 Object.assign(process.env,{JWT_SECRET:"synthetic-assist-only",ABLEGOD_AI_ENABLED:"true",ABLEGOD_ASSISTANT_CHAT_ENABLED:"true",ABLEGOD_STUDIO_PAID_ENABLED:"true",ABLEGOD_STUDIO_PAID_REQUEST_LIMIT:"2",ANTHROPIC_API_KEY:"synthetic-provider"});
 const users=[{id:"author",role:"author",status:"active"},{id:"member",role:"user",status:"active"}];
 User.findOne=async q=>users.find(u=>u.id===q.id);User.find=async()=>users;
 let used=0,calls=0;const rows=new Map(),budget=new Set();
 User.db.collection=name=>name==="studio_ai_budget"?{updateOne:async(q,v,opt)=>{if(opt?.upsert)return {modifiedCount:0};const k=q.requests.$ne;if(used>=q.used.$lt||budget.has(k))return {modifiedCount:0};budget.add(k);used++;return {modifiedCount:1};}}:{
 updateOne:async(q,v,opt)=>{if(opt?.upsert){if(!rows.has(q._id))rows.set(q._id,{_id:q._id,owner:q.owner,area:q.area,...v.$setOnInsert});return {modifiedCount:0}}const row=rows.get(q._id);if(!row||row.owner!==q.owner||row.area!==q.area||row.lock?.requestId!==q["lock.requestId"])return {modifiedCount:0};if(v.$push)row.turns.push(...v.$push.turns.$each);delete row.lock;return {modifiedCount:1}},
 findOneAndUpdate:async(q,v)=>{const row=rows.get(q._id);if(!row||row.owner!==q.owner||row.area!==q.area||row.lock||row.seen.includes(q.seen.$ne))return null;row.lock=v.$set.lock;row.seen.push(...v.$push.seen.$each);return row},
 findOne:async q=>{const row=rows.get(q._id);return row?.owner===q.owner&&row.area===q.area?row:null},
 deleteOne:async q=>{const row=rows.get(q._id);if(row?.owner===q.owner&&row.area===q.area&&(!row.lock||row.lock.until<=q.$or[1]["lock.until"].$lte)){rows.delete(q._id);return {deletedCount:1}}return {deletedCount:0}}
 };
 axios.post=async(_url,payload)=>{calls++;assert.equal(payload.messages.at(-1).role,"user");return {data:{stop_reason:"end_turn",content:[{type:"text",text:'{"text":"Private synthetic reply"}'}]}}};
 const app=express();app.use(express.json());app.use("/ai/assistant",require("../api/routes/assistantChat"));
 const bearer=id=>"Bearer "+jwt.sign({sub:id,role:"admin"},process.env.JWT_SECRET);
 const get=(path,id)=>request(app).get("/ai/assistant"+path).set("Authorization",bearer(id));
 const post=(body,id)=>request(app).post("/ai/assistant/turn").set("Authorization",bearer(id)).send(body);
 await request(app).get("/ai/assistant/capabilities").expect(401);
 const cap=await get("/capabilities","member").expect(200);assert.deepEqual(cap.body.areas,["stream","sanctuary"]);assert.equal(cap.headers["cache-control"],"no-store");
 await post(input(),"member").expect(403);const a=input("stream");await post({...a,consent:false},"member").expect(400);
 await post(a,"member").expect(200);await post(a,"member").expect(409);
 const path="/stream/"+a.conversationId;
 assert.equal((await get(path,"member").expect(200)).body.turns.length,2);assert.deepEqual((await get(path,"author").expect(200)).body.turns,[]);
 // Resetting a fresh scoped chat succeeds without deleting another owner's turns.
 await request(app).delete("/ai/assistant"+path).set("Authorization",bearer("author")).expect(200);
 assert.equal((await get(path,"member").expect(200)).body.turns.length,2);
 const absentPath="/stream/"+randomUUID();
 await request(app).delete("/ai/assistant"+absentPath).set("Authorization",bearer("member")).expect(200);
 const row=rows.get(keyFor(users[1],"stream",a.conversationId));
 row.lock={requestId:randomUUID(),until:new Date(Date.now()+60000)};
 const busy=await request(app).delete("/ai/assistant"+path).set("Authorization",bearer("member")).expect(409);
 assert.match(busy.body.message,/reply is still running/);
 assert.equal((await get(path,"member").expect(200)).body.turns.length,2);
 row.lock.until=new Date(Date.now()-1000);
 await request(app).delete("/ai/assistant"+path).set("Authorization",bearer("member")).expect(200);
 assert.deepEqual((await get(path,"member").expect(200)).body.turns,[]);
 await request(app).delete("/ai/assistant"+path).set("Authorization",bearer("member")).expect(200);
 process.env.ABLEGOD_ASSISTANT_CHAT_ENABLED="false";await get("/capabilities","author").expect(404);assert.equal(calls,1);assert.equal(used,1);
});
test("page context is bounded to the authorized area; no arbitrary path or metadata enters the model",async()=>{
 const f=fixture({max:2});
 for(const page of ["workspace-editor","/user/messages/secret","stream-thread:private-id","constructor",{},null]){
   assert.equal((await f.service.turn(input("stream","chat",{page}),member)).status,400);
 }
 assert.equal(f.spends(),0);
 assert.equal((await f.service.turn(input("stream","chat",{page:"stream-feed"}),member)).status,200);
 assert.equal(f.service.capabilities(member).pageContextVersion,1);
 assert.equal((await f.service.turn(input("stream"),member)).status,200);
 assert.equal(f.spends(),2);
});
test("assistant receives actual app context and concise instructions, not unseen private data",async()=>{
 let captured;
 const generate=makeAnthropicAssistant(async(_url,payload)=>{captured=payload;return {data:{stop_reason:"end_turn",content:[{type:"text",text:'{"text":"A thought"}'}]}}},"fixture");
 await generate({area:"stream",page:"stream-thread",purpose:"chat",history:[],message:"Selected original reflection: Faith and patience."});
 assert.match(captured.system,/Chistan Writes Stream/);
 assert.match(captured.system,/Current screen \(category only\): Stream thread/);
 assert.match(captured.system,/Ask in the thread header/);
 assert.match(captured.system,/few short sentences/);
 assert.match(captured.system,/never imply access to private messages or unseen replies/);
 assert.equal(captured.messages.at(-1).content,"Selected original reflection: Faith and patience.");
 assert.equal(captured.tools,undefined);
 await generate({area:"stream",page:"stream-messages",purpose:"chat",history:[],message:"Where am I?"});
 assert.match(captured.system,/Private conversations are never read automatically/);
});
