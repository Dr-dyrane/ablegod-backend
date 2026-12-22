"use strict";

const express = require("express");
const axios = require("axios");
const BlogPost = require("../models/blog");
const { requireAdminOrAuthor } = require("../middleware/auth");
const { isAiEnabled } = require("../config/launchPolicy");
const { makeStudioEditorial, makeAnthropicStudioGenerator, makeStudioPaidLedger } = require("../lib/studioEditorial");

const {makeStudioImageCandidate,makeStudioImageLedger}=require("../lib/studioImageCandidate");
const {makeStudioOpenAIImageGenerator,makeStudioCloudinaryPrivateStore}=require("../lib/studioOpenAIImage");
const {v2:cloudinary}=require("cloudinary");
const {makeStudioGuidelines,validateGuidelines}=require("../lib/studioGuidelines");
const {makeStudioPrivateImageTransform}=require("../lib/studioPrivateImageTransform");
const router = express.Router();
router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
});
router.use((_req,res,next)=>{if(process.env.AUTHOR_STUDIO_DOCUMENTS!=="1")return res.status(404).json({error:"Not found"});next();});
router.use(...requireAdminOrAuthor);

async function readDraft(documentId, { actor, signal }) {
    if (!/^[1-9]\d{0,15}$/.test(documentId) || !Number.isSafeInteger(Number(documentId)) || signal?.aborted) return null;
    const filter = { id: Number(documentId), status: "draft" };
    if (actor.role !== "admin") filter.studioOwnerId = String(actor.id);
    const draft = await BlogPost.findOne(filter).select("id status title category image +studioOwnerId +studioDocument").maxTimeMS(3000).lean();
    return draft ? { ownerId: draft.studioOwnerId, status: draft.status, title: draft.title, category: draft.category, image: draft.image, document: draft.studioDocument } : null;
}

function guidelinesService(){return makeStudioGuidelines(BlogPost.db.collection("studio_editorial_guidelines"));}
function service(stream=false) {
    const key = process.env.ANTHROPIC_API_KEY?.trim();
    const configuredLimit = process.env.ABLEGOD_STUDIO_PAID_REQUEST_LIMIT || "";
    const limit = /^[1-9]\d?$/.test(configuredLimit) ? Number(configuredLimit) : 0;
    const enabled = isAiEnabled() && process.env.ABLEGOD_STUDIO_PAID_ENABLED === "true" && key && limit > 0 && limit <= 20;
    return makeStudioEditorial({
        readDraft,
        readGuidelines:ownerId=>guidelinesService().read(ownerId),
        approvedLimit: enabled ? limit : 0,
        generate: enabled ? makeAnthropicStudioGenerator(axios.post, key,{stream}) : undefined,
        reservePaid: enabled ? makeStudioPaidLedger(BlogPost.db.collection("studio_ai_budget")) : undefined,
    });
}

// The Studio-specific credential can never power the old public AI route.
// Configured does not mean funded or verified. No billable calls unless the
// separately approved flag and small global request cap are both present.
// Keep private generated assets and their bounded signed variants indexed by
// the issuing draft. No TTL or automatic deletion: published posts, retained
// revisions, and device recovery may still reference the asset.
function privateAssetRegistry(){
    const collection=BlogPost.db.collection("studio_private_assets");
    const options={maxTimeMS:2900,writeConcern:{w:"majority"}};
    return {
      recordCandidate:async({signal,...record})=>{
        if(signal?.aborted)return false;
        const result=await collection.insertOne({_id:record.publicId,...record,createdAt:new Date(),variants:[{url:record.originalUrl,aspect:"Original",turns:0}]},options);
        return result.acknowledged===true;
      },
      findSavedAsset:async({documentId,url,signal})=>signal?.aborted?null:collection.findOne({documentId,"variants.url":url},{maxTimeMS:2900}),
      recordVariant:async({documentId,requestId,publicId,variant,signal})=>{
        if(signal?.aborted)return false;
        const result=await collection.updateOne({_id:publicId,documentId,requestId},{$addToSet:{variants:variant}},options);
        return result.matchedCount===1;
      },
    };
}
function privateCropService(){
    const cloudName=process.env.CLOUDINARY_CLOUD_NAME?.trim(),apiKey=process.env.CLOUDINARY_API_KEY?.trim(),apiSecret=process.env.CLOUDINARY_API_SECRET?.trim();
    if(!cloudName||!apiKey||!apiSecret)return null;
    try{
      const registry=privateAssetRegistry();
      cloudinary.config({cloud_name:cloudName,api_key:apiKey,api_secret:apiSecret,secure:true});
      const crop=makeStudioPrivateImageTransform({secret:apiSecret,cloudName,cloudinary,readDraft,...registry});
      return {...crop,recordCandidate:registry.recordCandidate,storePermanent:makeStudioCloudinaryPrivateStore(cloudinary,{cloudName,apiKey,apiSecret})};
    }catch{return null;}
}
function imageService(){
    const key=process.env.AUTHOR_STUDIO_OPENAI_API_KEY?.trim();
    const rawLimit=process.env.ABLEGOD_STUDIO_IMAGE_REQUEST_LIMIT||"";
    const limit=/^[1-9]$|^10$/.test(rawLimit)?Number(rawLimit):0;
    if(!isAiEnabled()||process.env.ABLEGOD_STUDIO_IMAGE_ENABLED!=="true"||!key||!limit)return makeStudioImageCandidate();
    try{
      const crop=privateCropService();if(!crop)return makeStudioImageCandidate();
      return makeStudioImageCandidate({enabled:true,approvedLimit:limit,readDraft,
        generate:makeStudioOpenAIImageGenerator(axios.post,key),
        reserve:makeStudioImageLedger(BlogPost.db.collection("studio_image_budget")),
        storePermanent:crop.storePermanent,recordCandidate:crop.recordCandidate,
        assetOrigin:"https://res.cloudinary.com",issueTransform:crop.issue,
      });
    }catch{return makeStudioImageCandidate();}
}
router.get("/guidelines",async(req,res)=>{
    try{res.json({success:true,guidelines:await guidelinesService().read(req.auth.user.id)});}
    catch{res.status(503).json({success:false,message:"Writing preferences are unavailable."});}
});
router.put("/guidelines",async(req,res)=>{
    const clean=validateGuidelines(req.body);
    if(!clean)return res.status(400).json({success:false,message:"Choose supported writing preferences."});
    try{const guidelines=await guidelinesService().save(req.auth.user.id,clean);if(!guidelines)return res.status(400).json({success:false,message:"Could not save preferences."});res.json({success:true,guidelines});}
    catch{res.status(503).json({success:false,message:"Could not save writing preferences."});}
});
router.get("/capabilities", (_req, res) => res.json({...service().capabilities(),streaming:true,imageGeneration:imageService().capabilities()}));
router.post("/image-candidates",async(req,res)=>{
    if(req.aborted||res.destroyed)return;
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    req.once("aborted",cancel);res.once("close",cancel);
    try{
        const result=await imageService().propose(req.body,req.auth.user,controller.signal);
        if(!controller.signal.aborted&&!res.destroyed)res.status(result.status).json(result.body);
    }catch{
        if(!controller.signal.aborted&&!res.destroyed)res.status(503).json({success:false,code:"STUDIO_IMAGE_UNAVAILABLE",message:"Draft image generation is temporarily unavailable."});
    }finally{req.off("aborted",cancel);res.off("close",cancel);}
});
router.post("/image-candidates/transform",async(req,res)=>{
    if(req.aborted||res.destroyed)return;
    const controller=new AbortController(),cancel=()=>controller.abort();
    req.once("aborted",cancel);res.once("close",cancel);
    try{
        const service=privateCropService();
        if(!service?.transform)return res.status(503).json({success:false,code:"STUDIO_IMAGE_UNAVAILABLE",message:"Private image preparation is unavailable."});
        const result=await service.transform(req.body,req.auth.user,controller.signal);
        if(!controller.signal.aborted&&!res.destroyed)res.status(result.status).json(result.body);
    }catch{if(!controller.signal.aborted&&!res.destroyed)res.status(502).json({success:false,code:"STUDIO_CROP_FAILED",message:"Could not prepare the private crop. Your draft is unchanged."});}
    finally{req.off("aborted",cancel);res.off("close",cancel);}
});
router.post("/image-candidates/reopen",async(req,res)=>{
    if(req.aborted||res.destroyed)return;
    const controller=new AbortController(),cancel=()=>controller.abort();
    req.once("aborted",cancel);res.once("close",cancel);
    try{
        const service=privateCropService();
        if(!service?.reopen)return res.status(503).json({success:false,code:"STUDIO_IMAGE_UNAVAILABLE",message:"Private image preparation is unavailable."});
        const result=await service.reopen(req.body,req.auth.user,controller.signal);
        if(!controller.signal.aborted&&!res.destroyed)res.status(result.status).json(result.body);
    }catch{if(!controller.signal.aborted&&!res.destroyed)res.status(502).json({success:false,code:"STUDIO_CROP_FAILED",message:"Could not reopen the private crop. Your draft is unchanged."});}
    finally{req.off("aborted",cancel);res.off("close",cancel);}
});
router.post("/proposals/stream",async(req,res)=>{
    if(req.aborted||res.destroyed)return;
    const controller=new AbortController(),cancel=()=>controller.abort();
    req.once("aborted",cancel);res.once("close",cancel);
    res.set({"Content-Type":"application/x-ndjson; charset=utf-8","X-Accel-Buffering":"no","Cache-Control":"no-store"});
    res.flushHeaders();
    const write=value=>{if(!controller.signal.aborted&&!res.destroyed)res.write(JSON.stringify(value)+"\n");};
    try{
        const result=await service(true).propose(req.body,req.auth.user,controller.signal,text=>write({type:"delta",text}));
        write({type:"result",status:result.status,body:result.body});
    }catch{write({type:"result",status:503,body:{success:false,code:"STUDIO_EDITORIAL_UNAVAILABLE",message:"Editorial assistance is temporarily unavailable."}});}
    finally{req.off("aborted",cancel);res.off("close",cancel);if(!controller.signal.aborted&&!res.destroyed)res.end();}
});
router.post("/proposals", async (req, res) => {
    if (req.aborted || res.destroyed) return;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    req.once("aborted", cancel);
    res.once("close", cancel);
    try {
        const { status, body } = await service().propose(req.body, req.auth.user, controller.signal);
        if (!controller.signal.aborted) res.status(status).json(body);
    } catch {
        if (!controller.signal.aborted) res.status(503).json({ success: false, code: "STUDIO_EDITORIAL_UNAVAILABLE", message: "Editorial assistance is temporarily unavailable." });
    } finally {
        req.off("aborted", cancel);
        res.off("close", cancel);
    }
});

module.exports = router;

