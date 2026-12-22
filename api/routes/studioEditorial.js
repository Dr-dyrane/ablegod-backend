"use strict";

const express = require("express");
const axios = require("axios");
const BlogPost = require("../models/blog");
const { requireAdminOrAuthor } = require("../middleware/auth");
const { isAiEnabled } = require("../config/launchPolicy");
const { makeStudioEditorial, makeAnthropicStudioGenerator, makeStudioPaidLedger } = require("../lib/studioEditorial");

const {makeStudioImageCandidate}=require("../lib/studioImageCandidate");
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
    const draft = await BlogPost.findOne(filter).select("id status title category +studioOwnerId +studioDocument").maxTimeMS(3000).lean();
    return draft ? { ownerId: draft.studioOwnerId, status: draft.status, title: draft.title, category: draft.category, document: draft.studioDocument } : null;
}

function service() {
    const key = process.env.ANTHROPIC_API_KEY?.trim();
    const configuredLimit = process.env.ABLEGOD_STUDIO_PAID_REQUEST_LIMIT || "";
    const limit = /^[1-9]\d?$/.test(configuredLimit) ? Number(configuredLimit) : 0;
    const enabled = isAiEnabled() && process.env.ABLEGOD_STUDIO_PAID_ENABLED === "true" && key && limit > 0 && limit <= 20;
    return makeStudioEditorial({
        readDraft,
        approvedLimit: enabled ? limit : 0,
        generate: enabled ? makeAnthropicStudioGenerator(axios.post, key) : undefined,
        reservePaid: enabled ? makeStudioPaidLedger(BlogPost.db.collection("studio_ai_budget")) : undefined,
    });
}

// No image-capable funded provider was established. Expose a truthful disabled capability
// rather than reuse the legacy fallback or the Anthropic text budget.
const imageService=()=>makeStudioImageCandidate();
router.get("/capabilities", (_req, res) => res.json({...service().capabilities(),imageGeneration:imageService().capabilities()}));
router.post("/image-candidates",async(req,res)=>{
    if(req.aborted||res.destroyed)return;
    const result=await imageService().propose(req.body,req.auth.user);
    if(!res.destroyed)res.status(result.status).json(result.body);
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

