const test=require("node:test");
const assert=require("node:assert/strict");
const mongoose=require("mongoose"),express=require("express"),request=require("supertest"),jwt=require("jsonwebtoken");
const BlogPost=require("../api/models/blog"),User=require("../api/models/user");
const {studioRoutes}=require("../api/routes/studioDocuments"),{requireAdminOrAuthor}=require("../api/middleware/auth");
const {makeStudioPaidLedger}=require("../api/lib/studioEditorial");
const uri=process.env.STUDIO_MONGO_URI;
if(!/^mongodb:\/\/127\.0\.0\.1:\d+\/studio_qa_[a-z0-9]+$/.test(uri||""))throw Error("Explicit isolated Mongo fixture URI required");
process.env.JWT_SECRET="studio-local-mongo-fixture";process.env.AUTHOR_STUDIO_DOCUMENTS="1";process.env.ABLEGOD_STUDIO_PAID_ENABLED="false";process.env.ABLEGOD_AI_ENABLED="true";
const app=express();app.use(express.json());app.use("/api/posts",studioRoutes(BlogPost,requireAdminOrAuthor));app.use("/api/ai/studio",require("../api/routes/studioEditorial"));
const token=id=>"Bearer "+jwt.sign({sub:id},process.env.JWT_SECRET);
let postId="4000000000000123";
const doc=(revision,text)=>({schemaVersion:1,documentId:postId,revision,blocks:[{id:"paragraph-1",type:"paragraph",data:{text}}]});
const actor="author-a",other="author-b",admin="admin-a";
const write=(method,path,data,who=actor)=>request(app)[method](path).set("Authorization",token(who)).send(data);
const endpoint="/api/posts/"+postId+"/studio";
test.before(async()=>{await mongoose.connect(uri,{serverSelectionTimeoutMS:3000});await User.create([{id:actor,role:"author",status:"active"},{id:other,role:"author",status:"active"},{id:admin,role:"admin",status:"active"},{id:"member",role:"user",status:"active"}]);});
test.after(async()=>{await mongoose.disconnect();});
test("real Mongo: atomic draft creation, private fields, owner and duplicate request",async()=>{
 const payload={document:doc(0,"First paragraph."),requestId:"local-fixture-studio-1",metadata:{title:"Fixture title",category:"faith",featuredImageMeta:{alt:"ignored",caption:"caption",decorative:true},image:"https://example.invalid/studio.jpg"}};
 const all=await Promise.all([write("post","/api/posts/studio",payload),write("post","/api/posts/studio",payload)]);
 assert.deepEqual(all.map(r=>r.status).sort(),[200,201]);assert.equal(await BlogPost.countDocuments({id:Number(postId)}),1);
 const pub=await BlogPost.findOne({id:Number(postId)}).lean();
 assert.equal(pub.status,"draft");assert.equal(pub.studioDocument,undefined);assert.equal(pub.featuredImageMeta.alt,"");
 assert.equal((await request(app).get(endpoint).set("Authorization",token(other))).status,404);
 assert.equal((await request(app).get(endpoint).set("Authorization",token("member"))).status,403);
 const own=await request(app).get(endpoint).set("Authorization",token(actor)).expect(200);assert.equal(own.body.document.revision,1);
});
test("real Mongo: concurrent CAS, restore, and explicitly confirmed live update",async()=>{
 const responses=await Promise.all([write("put",endpoint,{document:doc(1,"One.  ")}),write("put",endpoint,{document:doc(1,"Two.  ")})]);
 assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
 const stored=await BlogPost.findOne({id:Number(postId)}).select("+studioDocument +studioHistory +studioOwnerId").lean();
 assert.equal(stored.studioDocument.revision,2);assert.equal(stored.studioHistory[0].document.blocks[0].data.text,"First paragraph.");
 const staged=await write("post","/api/ai/studio/proposals",{requestId:"review1",documentId:postId,revision:2,blockId:"paragraph-1",action:"tidy-spacing"}).expect(200);
 assert.equal(staged.body.proposal.operations[0].format,"plain-text");
 const restored=await write("post",endpoint+"/restore",{revision:2,restoreRevision:1}).expect(200);
 assert.equal(restored.body.document.revision,3);assert.equal(restored.body.content,"<p>First paragraph.</p>");
 const current=await BlogPost.findOne({id:Number(postId)}).select("+studioDocument +studioHistory").lean();
 assert.equal(current.studioHistory.length,2);
 // Fixture-only status transition; deliberately bypass any real newsletter path.
 await BlogPost.updateOne({id:Number(postId)},{$set:{status:"published"}});
 await write("post",endpoint+"/update-published",{document:doc(3,"Updated."),expectedRevision:3}).expect(422);
 await write("post",endpoint+"/update-published",{document:doc(3,"Updated."),expectedRevision:3,confirmLive:true}).expect(200);
 const publicPost=await BlogPost.findOne({id:Number(postId)}).lean();assert.equal(publicPost.status,"published");assert.equal(publicPost.content,"<p>Updated.</p>");assert.equal(publicPost.studioDocument,undefined);
});
test("real Mongo: paid ledger atomic cap and duplicate request, no provider call",async()=>{
 const ledger=makeStudioPaidLedger(mongoose.connection.collection("studio_ai_budget"));
 const attempts=await Promise.all(Array.from({length:12},(_,i)=>ledger({actorId:actor,requestId:"fixture-"+(i%4),limit:2})));
 assert.equal(attempts.filter(Boolean).length,2);
 const record=await mongoose.connection.collection("studio_ai_budget").findOne({_id:"studio-anthropic-pilot-v1"});assert.equal(record.used,2);assert.equal(record.requests.length,2);
 const caps=await request(app).get("/api/ai/studio/capabilities").set("Authorization",token(actor)).expect(200);assert.equal(caps.body.generation.state,"unavailable");assert.equal(caps.body.imageGeneration.state,"unavailable");
});
test("real Mongo: author-only writing preferences persist independently and never expose another owner",async()=>{
 const alice={voice:"warm",spelling:"uk",sentenceLength:"concise"};
 const bob={voice:"direct",spelling:"us",sentenceLength:"preserve"};
 const path="/api/ai/studio/guidelines";
 await Promise.all([write("put",path,alice,actor).expect(200),write("put",path,bob,other).expect(200)]);
 const a=await request(app).get(path).set("Authorization",token(actor)).expect(200);
 const b=await request(app).get(path).set("Authorization",token(other)).expect(200);
 assert.deepEqual(a.body.guidelines,alice);assert.deepEqual(b.body.guidelines,bob);
 await write("put",path,{...alice,ownerId:other},actor).expect(400);
 await request(app).get(path).set("Authorization",token("member")).expect(403);
});
test("real Mongo: generated cover record survives save, fresh crop proof, and private retention",async()=>{
 const axios=require("axios"),{v2:cloudinary}=require("cloudinary"),prevPost=axios.post,prevUpload=cloudinary.uploader.upload_stream;
 const id="4000000000000124",endpoint="/api/ai/studio/image-candidates",draftPath="/api/posts/"+id+"/studio";
 let generated=0,uploaded=0;
 const flags={AUTHOR_STUDIO_OPENAI_API_KEY:"fixture-image-key",ABLEGOD_STUDIO_IMAGE_ENABLED:"true",ABLEGOD_STUDIO_IMAGE_REQUEST_LIMIT:"1",CLOUDINARY_CLOUD_NAME:"fixture",CLOUDINARY_API_KEY:"fixture-api-key",CLOUDINARY_API_SECRET:"fixture-api-secret"};
 const originalEnv=Object.fromEntries(Object.keys(flags).map(k=>[k,process.env[k]]));
 Object.assign(process.env,flags);
 try{
  axios.post=async()=>{generated++;return {data:{data:[{b64_json:Buffer.from([255,216,255,0,0,0,0,0,0,0,255,217]).toString("base64")}]}}};
  cloudinary.uploader.upload_stream=(opt,cb)=>({on(){},end(){uploaded++;cb(null,{public_id:opt.public_id,type:"authenticated",resource_type:"image",format:"jpg",version:123,width:1536,height:1024})}});
  const initial={...doc(0,"Fixture cover."),documentId:id};
  await write("post","/api/posts/studio",{document:initial,requestId:"fixture-private-cover-record",metadata:{title:"Cover record fixture",category:"faith"}}).expect(201);
  const original=(await write("post",endpoint,{requestId:"fixture-private-img",documentId:id,revision:1,confirmSpend:true}).expect(200)).body.candidate;
  const cropped=(await write("post",endpoint+"/transform",{cropToken:original.cropToken,documentId:id,revision:1,aspect:"4:5",turns:1}).expect(200)).body.candidate;
  await write("put",draftPath,{document:{...initial,revision:1},metadata:{image:cropped.url,featuredImageMeta:{alt:"Fixture image",caption:"Fixture caption",decorative:false}}}).expect(200);
  process.env.ABLEGOD_STUDIO_IMAGE_ENABLED="false";
  const fresh=(await write("post",endpoint+"/reopen",{documentId:id,revision:2}).expect(200)).body.candidate;
  assert.equal(fresh.url,original.url);assert.equal(fresh.savedUrl,cropped.url);assert.equal(fresh.aspect,"4:5");assert.equal(fresh.turns,1);
  await write("post",endpoint+"/reopen",{documentId:id,revision:2},other).expect(404);
  const reset=(await write("post",endpoint+"/transform",{cropToken:fresh.cropToken,documentId:id,revision:2,aspect:"Original",turns:0}).expect(200)).body.candidate;
  assert.equal(reset.url,original.url);assert.equal(generated,1);assert.equal(uploaded,1);
  const records=mongoose.connection.collection("studio_private_assets");
  assert.equal(await records.countDocuments({documentId:id}),1);
  const before=await records.findOne({documentId:id});assert.equal(before.variants.length,2);
  // Replacing the current cover does not delete prior private artwork; this
  // preserves older exports, device drafts, and references for explicit review.
  await write("put",draftPath,{document:{...initial,revision:2},metadata:{image:"https://example.invalid/replacement.jpg"}}).expect(200);
  await write("post",endpoint+"/reopen",{documentId:id,revision:3}).expect(404);
  assert.equal(await records.countDocuments({documentId:id}),1);
  assert.equal(generated,1);assert.equal(uploaded,1);
 }finally{axios.post=prevPost;cloudinary.uploader.upload_stream=prevUpload;for(const [k,v] of Object.entries(originalEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v}}
});
