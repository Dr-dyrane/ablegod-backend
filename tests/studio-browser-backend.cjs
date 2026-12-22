/** Local-only HTTP fixture for the actual Studio handlers + real Mongo. Provider and
 * publication transports are stubbed; the route itself is real. */
const express=require("express"),mongoose=require("mongoose"),jwt=require("jsonwebtoken"),axios=require("axios"),Module=require("module");
const assert=require("node:assert/strict");
const BlogPost=require("../api/models/blog"),User=require("../api/models/user");
const {studioRoutes}=require("../api/routes/studioDocuments"),{requireAdminOrAuthor}=require("../api/middleware/auth");
const uri=process.env.STUDIO_MONGO_URI;
assert.match(uri||"",/^mongodb:\/\/127\.0\.0\.1:\d+\/studio_qa_[a-z0-9]+$/);
process.env.JWT_SECRET="studio-browser-local-only";process.env.AUTHOR_STUDIO_DOCUMENTS="1";process.env.ABLEGOD_AI_ENABLED="true";process.env.ABLEGOD_STUDIO_PAID_ENABLED="true";process.env.ABLEGOD_STUDIO_PAID_REQUEST_LIMIT="10";process.env.ANTHROPIC_API_KEY="synthetic-only-no-real-key";
const actor={id:"601",username:"fixture-author",name:"Fixture",email:"fixture@example.invalid",role:"author",status:"active"};
axios.post=async(url,payload)=>{assert.equal(url,"https://api.anthropic.com/v1/messages");assert.equal(payload.max_tokens,320);
 if(payload.stream){const {Readable}=require("node:stream");const events=[{type:"message_start",message:{content:[]}},{type:"content_block_start",index:0,content_block:{type:"text",text:""}},{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"Polished fixture sentence."}},{type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:"end_turn"}},{type:"message_stop"}];return {data:Readable.from(events.map(e=>Buffer.from("data: "+JSON.stringify(e)+"\n\n")))};}
 return {data:{stop_reason:"end_turn",content:[{type:"text",text:"Polished fixture sentence."}]}};};
axios.get=async()=>{throw Error("Unexpected external provider call")};
const app=express();app.use(express.json());
app.post("/api/auth/login",(_req,res)=>res.json({success:true,user:actor,token:jwt.sign({sub:actor.id,role:"author"},process.env.JWT_SECRET)}));
app.get("/api/auth/me",(_req,res)=>res.json({success:true,user:actor}));
app.use("/api/posts",studioRoutes(BlogPost,requireAdminOrAuthor));
app.use("/api/ai/studio",require("../api/routes/studioEditorial"));
app.get("/api/posts",async(_req,res)=>res.json(await BlogPost.find({}).lean()));
app.get("/api/posts/:id",async(req,res)=>res.json(await BlogPost.findOne({id:Number(req.params.id)}).lean()));
// The production legacy status handler was tested separately (including newsletter stub).
// This browser fixture persists only the explicit status in isolated Mongo.
app.put("/api/posts/:id",...requireAdminOrAuthor,async(req,res)=>{
 const r=await BlogPost.findOneAndUpdate({id:Number(req.params.id),status:"draft",studioOwnerId:actor.id,"studioDocument.revision":req.body.studioExpectedRevision},{ $set:{status:"pending_review"} },{new:true});
 if(!r||req.body.status!=="pending_review")return res.status(409).json({error:"Conflict"});
 return res.json(r);
});
app.get("/api/*",(_req,res)=>res.json([]));
(async()=>{await mongoose.connect(uri);await User.create(actor);app.listen(4183,"127.0.0.1",()=>console.log("STUDIO_BROWSER_BACKEND_READY"));})().catch(e=>{console.error(e.message);process.exitCode=1});
