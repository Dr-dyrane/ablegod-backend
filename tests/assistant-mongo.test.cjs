const test=require("node:test"),assert=require("node:assert/strict"),mongoose=require("mongoose"),{randomUUID}=require("node:crypto");
const {makeAssistantChat,mongoConversationStore,keyFor}=require("../api/lib/assistantChat");
const {makeStudioPaidLedger}=require("../api/lib/studioEditorial");
test("real loopback Mongo: atomic conversation claim, shared global budget, scoped history and deletion",async()=>{
 const uri=process.env.ASSISTANT_TEST_MONGO_URI||"";
 assert.match(uri,/^mongodb:\/\/127\.0\.0\.1:\d+\/assistant_fixture_[a-z0-9]+$/);
 const conn=await mongoose.createConnection(uri,{serverSelectionTimeoutMS:3500}).asPromise();
 try{
 const collection=conn.collection("assistant_conversations"),ledger=conn.collection("studio_ai_budget"),reserve=makeStudioPaidLedger(ledger);
 const author={id:"fixture-A",role:"author"},member={id:"fixture-B",role:"user"};
 const store=mongoConversationStore(collection);let calls=0;
 const app=makeAssistantChat({store,reserve,limit:3,generate:async({history})=>{calls++;return JSON.stringify({text:"Fixture "+history.length})}});
 const conversationId=randomUUID(),base={area:"workspace",purpose:"chat",conversationId,requestId:randomUUID(),message:"One",consent:true};
 // Existing paid Studio consumes one slot. Assistant must share, not reset, that limit.
 assert.equal(await reserve({actorId:author.id,requestId:randomUUID(),limit:3}),true);
 const [a,b]=await Promise.all([app.turn(base,author),app.turn(base,author)]);
 assert.deepEqual([a.status,b.status].sort(),[200,409]);assert.equal(calls,1);
 const second=await app.turn({...base,requestId:randomUUID(),message:"Two"},author);assert.equal(second.status,200);assert.equal(second.body.text,"Fixture 2");
 assert.equal((await app.turn({...base,requestId:randomUUID()},author)).status,429);assert.equal(calls,2);
 const id=keyFor(author,"workspace",conversationId);
 assert.equal((await store.read({id,owner:author.id,area:"workspace"})).length,4);
 assert.deepEqual(await store.read({id,owner:member.id,area:"workspace"}),[]);
 assert.equal(await store.remove({id,owner:member.id,area:"workspace"}),true);
 assert.equal((await store.read({id,owner:author.id,area:"workspace"})).length,4);
 const fresh=keyFor(author,"workspace",randomUUID());
 assert.equal(await store.remove({id:fresh,owner:author.id,area:"workspace"}),true);
 await collection.updateOne({_id:id},{$set:{lock:{requestId:randomUUID(),until:new Date(Date.now()+60000)}}});
 assert.equal(await store.remove({id,owner:author.id,area:"workspace"}),false);
 assert.equal((await store.read({id,owner:author.id,area:"workspace"})).length,4);
 await collection.updateOne({_id:id},{$set:{"lock.until":new Date(Date.now()-1000)}});
 assert.equal(await store.remove({id,owner:author.id,area:"workspace"}),true);
 assert.equal(await store.remove({id,owner:author.id,area:"workspace"}),true);
 assert.equal((await ledger.findOne({_id:"studio-anthropic-pilot-v1"})).used,3);
 }finally{await conn.dropDatabase();await conn.close();}
});
