"use strict";
const express=require("express");
const axios=require("axios");
const User=require("../models/user");
const {authenticate}=require("../middleware/auth");
const {isAiEnabled}=require("../config/launchPolicy");
const {makeStudioPaidLedger}=require("../lib/studioEditorial");
const {makeAssistantChat,mongoConversationStore,makeAnthropicAssistant,allowed,keyFor}=require("../lib/assistantChat");
const router=express.Router();
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
router.use((_req,res,next)=>{res.set("Cache-Control","no-store");next()});
router.use((_req,res,next)=>process.env.ABLEGOD_ASSISTANT_CHAT_ENABLED==="true"&&isAiEnabled()?next():res.status(404).json({success:false,message:"Not found"}));
router.use(authenticate);
const store=()=>mongoConversationStore(User.db.collection("assistant_conversations"));
function service(){
  const key=process.env.ANTHROPIC_API_KEY?.trim(),raw=process.env.ABLEGOD_STUDIO_PAID_REQUEST_LIMIT||"";
  const limit=/^[1-9]\d?$/.test(raw)?Number(raw):0;
  const enabled=process.env.ABLEGOD_STUDIO_PAID_ENABLED==="true"&&key&&limit>0&&limit<=20;
  return makeAssistantChat({store:store(),limit:enabled?limit:0,reserve:enabled?makeStudioPaidLedger(User.db.collection("studio_ai_budget")):undefined,generate:enabled?makeAnthropicAssistant(axios.post,key):undefined});
}
router.get("/capabilities",(req,res)=>res.json(service().capabilities(req.auth.user)));
router.post("/turn",async(req,res)=>{
  const controller=new AbortController(),cancel=()=>controller.abort();
  req.once("aborted",cancel);res.once("close",cancel);
  if(req.aborted||res.destroyed)controller.abort();
  try{const result=await service().turn(req.body,req.auth.user,controller.signal);if(!controller.signal.aborted&&!res.destroyed)res.status(result.status).json(result.body);}
  finally{req.off("aborted",cancel);res.off("close",cancel);}
});
router.get("/:area/:conversationId",async(req,res)=>{
  const {area,conversationId}=req.params,actor=req.auth.user;
  if(!allowed(actor,area)||!UUID.test(conversationId))return res.status(404).json({success:false,message:"Not found"});
  try{res.json({success:true,turns:await store().read({id:keyFor(actor,area,conversationId),owner:String(actor.id),area})});}
  catch{res.status(503).json({success:false,message:"Conversation unavailable."});}
});
router.delete("/:area/:conversationId",async(req,res)=>{
  const {area,conversationId}=req.params,actor=req.auth.user;
  if(!allowed(actor,area)||!UUID.test(conversationId))return res.status(404).json({success:false,message:"Not found"});
  try{const deleted=await store().remove({id:keyFor(actor,area,conversationId),owner:String(actor.id),area});res.status(deleted?200:409).json({success:deleted,message:deleted?"Conversation cleared.":"A reply is still running. Wait a moment before starting fresh."});}
  catch{res.status(503).json({success:false,message:"Conversation unavailable."});}
});
module.exports=router;
