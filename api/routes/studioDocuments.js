const express = require("express");
const { InvalidDocument, validateAndRender, legacyToken, canUseStudio, normalizeDraftMetadata, isStudioId, studioMongoId } = require("../lib/studioDocument");

const privateStudio = (req, res, next) => {
	res.vary("Authorization");
	res.set("Cache-Control", "private, no-store");
	if (process.env.AUTHOR_STUDIO_DOCUMENTS !== "1") {
		return res.status(404).json({error:"Not found"});
	}
	next();
};
const validId = (id) => /^\d{1,16}$/.test(id) && Number.isSafeInteger(Number(id)) && Number(id) > 0;
const conflict = (res) => res.status(409).json({
	code:"STUDIO_REVISION_CONFLICT",
	error:"The draft changed. Reload it before saving again."
});

function studioRoutes(BlogPost, requireAdminOrAuthor) {
	const router = express.Router();
	const projection = "+studioOwnerId +studioDocument +studioSavedAt";
	const readDraft = (req, history = false) => BlogPost.findOne({
		id:Number(req.params.id), status:req.auth.user.role === "admin" ? {$in:["draft","pending_review"]} : "draft"
	}).select(projection + (history ? " +studioHistory" : "")).lean();
	const readPublished = (req) => BlogPost.findOne({
		id:Number(req.params.id),status:"published","studioDocument.revision":{$gte:1}
	}).select(projection).lean();
	const updateMatch = (draft, actor) => ({
		_id:draft._id,
		status:draft.status,
		...(actor.role === "admin" ? {} : {studioOwnerId:String(actor.id)}),
		...(draft.studioDocument ? {"studioDocument.revision":draft.studioDocument.revision} : {studioDocument:{$exists:false}}),
		content:draft.content === undefined ? {$exists:false} : {$eq:draft.content},
	});
	const documentUpdate = (draft, set) => {
		const update = {$set:{...set,studioSavedAt:new Date()}};
		if (draft.studioDocument) {
			update.$push = {studioHistory:{$each:[{
				revision:draft.studioDocument.revision,
				document:draft.studioDocument,
				savedAt:draft.studioSavedAt ?? null
			}],$slice:-20}};
		}
		return update;
	};
	const created = (req, res, post) => {
		if (post.status !== "draft" || !canUseStudio(post, req.auth.user) ||
			post.studioOwnerId !== String(req.auth.user.id) ||
			post.studioRequestId !== req.body.requestId) return conflict(res);
		return res.json({id:post.id,document:post.studioDocument,content:post.content,replayed:true});
	};
	router.post("/studio", privateStudio, ...requireAdminOrAuthor, async (req, res, next) => {
		try {
			const {document:submitted,requestId,metadata} = req.body ?? {};
			const id = submitted?.documentId;
			if (typeof id !== "string" || !validId(id) || !isStudioId(id) || submitted.revision !== 0 ||
				typeof requestId !== "string" || !/^[\w-]{12,80}$/.test(requestId)) {
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT",error:"Invalid draft request"});
			}
			const ownerId = String(req.auth.user.id);
			const read = () => BlogPost.findOne({id:Number(id)}).select(projection + " +studioRequestId").lean();
			const existing = await read();
			if (existing) return created(req,res,existing);
			const {document,content} = validateAndRender(submitted,id);
			const fields = normalizeDraftMetadata(metadata,true);
			try {
				await BlogPost.create({
					...fields,
					_id:studioMongoId(id),id:Number(id),status:"draft",content,
					date:new Date().toISOString(),author:"ableGod Team",
					studioOwnerId:ownerId,studioDocument:document,studioRequestId:requestId,studioSavedAt:new Date()
				});
			} catch (error) {
				if (error?.code !== 11000) throw error;
				const competing = await read();
				return competing ? created(req,res,competing) : conflict(res);
			}
			return res.status(201).json({id:Number(id),document,content,replayed:false});
		} catch (error) {
			if (error instanceof InvalidDocument)
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT",error:error.message});
			return next(error);
		}
	});
	router.get("/:id/studio", privateStudio, ...requireAdminOrAuthor, async (req, res, next) => {
		try {
			if (!validId(req.params.id)) return res.status(404).json({error:"Draft not found"});
			const draft = await readDraft(req) ?? await readPublished(req);
			if (!draft || !canUseStudio(draft, req.auth.user)) return res.status(404).json({error:"Draft not found"});
			const document = draft.studioDocument ?? null;
			res.json({id:draft.id, document, content:draft.content ?? "", ...(document ? {} : {legacyToken:legacyToken(draft)})});
		} catch (error) { next(error); }
	});
	router.put("/:id/studio", privateStudio, ...requireAdminOrAuthor, async (req, res, next) => {
		try {
			if (!validId(req.params.id)) return res.status(404).json({error:"Draft not found"});
			const draft = await readDraft(req);
			const actor = req.auth.user;
			if (!draft || !canUseStudio(draft, actor)) return res.status(404).json({error:"Draft not found"});
			const { document: submitted, legacyToken: submittedLegacy } = req.body ?? {};
			if (!submitted || !Number.isSafeInteger(submitted.revision)) {
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT", error:"Invalid document envelope"});
			}
			const previous = draft.studioDocument;
			if (submitted.revision !== (previous?.revision ?? 0) ||
				(!previous && submittedLegacy !== legacyToken(draft))) return conflict(res);
			const {document, content} = validateAndRender(submitted, String(draft.id));
			const set = {...normalizeDraftMetadata(req.body.metadata, false), studioDocument:document, content};
			if (!previous) set.studioLegacyOriginal = {content:draft.content ?? null};
			const updated = await BlogPost.updateOne(updateMatch(draft,actor), documentUpdate(draft,set), {runValidators:true});
			if (!updated.matchedCount) return conflict(res);
			return res.json({id:draft.id, document, content});
		} catch (error) {
			if (error instanceof InvalidDocument)
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT", error:error.message});
			return next(error);
		}
	});
	router.post("/:id/studio/update-published", privateStudio, ...requireAdminOrAuthor, async (req,res,next) => {
		try {
			if (!validId(req.params.id)) return res.status(404).json({error:"Post not found"});
			const post = await readPublished(req);
			const actor = req.auth.user;
			if (!post?.studioDocument || !canUseStudio(post,actor)) return res.status(404).json({error:"Post not found"});
			const {document:submitted,expectedRevision,metadata,confirmLive} = req.body ?? {};
			if (confirmLive !== true || !Number.isSafeInteger(expectedRevision) ||
				expectedRevision < 1 || expectedRevision !== submitted?.revision) {
				return res.status(422).json({code:"STUDIO_LIVE_CONFIRMATION_REQUIRED",error:"Confirm updating the live post with its current revision"});
			}
			if (post.studioDocument.revision !== expectedRevision) return conflict(res);
			const {document,content} = validateAndRender(submitted,String(post.id));
			const set = {...normalizeDraftMetadata(metadata,false),studioDocument:document,content};
			const updated = await BlogPost.updateOne(updateMatch(post,actor),documentUpdate(post,set),{runValidators:true});
			if (!updated.matchedCount) return conflict(res);
			return res.json({id:post.id,document,content});
		} catch (error) {
			if (error instanceof InvalidDocument)
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT",error:error.message});
			return next(error);
		}
	});
	router.get("/:id/studio/revisions", privateStudio, ...requireAdminOrAuthor, async (req, res, next) => {
		try {
			if (!validId(req.params.id)) return res.status(404).json({error:"Draft not found"});
			const draft = await readDraft(req,true);
			if (!draft || !canUseStudio(draft, req.auth.user)) return res.status(404).json({error:"Draft not found"});
			const revisions = (draft.studioHistory ?? []).slice(-20).reverse().map(({revision,savedAt}) => ({
				revision,savedAt:savedAt ?? null
			}));
			return res.json({id:draft.id,revision:draft.studioDocument?.revision ?? 0,revisions});
		} catch (error) { return next(error); }
	});
	router.post("/:id/studio/restore", privateStudio, ...requireAdminOrAuthor, async (req, res, next) => {
		try {
			if (!validId(req.params.id)) return res.status(404).json({error:"Draft not found"});
			const draft = await readDraft(req,true);
			const actor = req.auth.user;
			if (!draft || !canUseStudio(draft, actor)) return res.status(404).json({error:"Draft not found"});
			const {revision,restoreRevision} = req.body ?? {};
			if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(restoreRevision) ||
				restoreRevision < 1 || restoreRevision >= revision) {
				return res.status(422).json({code:"STUDIO_INVALID_REVISION",error:"Choose an earlier draft version"});
			}
			if (draft.studioDocument?.revision !== revision) return conflict(res);
			const snapshot = (draft.studioHistory ?? []).find(entry => entry.revision === restoreRevision);
			if (!snapshot) return res.status(404).json({error:"Draft version not found"});
			const {document,content} = validateAndRender({...snapshot.document,revision},String(draft.id));
			const updated = await BlogPost.updateOne(updateMatch(draft,actor), documentUpdate(draft,{studioDocument:document,content}), {runValidators:true});
			if (!updated.matchedCount) return conflict(res);
			return res.json({id:draft.id,document,content});
		} catch (error) {
			if (error instanceof InvalidDocument)
				return res.status(422).json({code:"STUDIO_INVALID_DOCUMENT",error:"This earlier version could not be restored"});
			return next(error);
		}
	});
	return router;
}
module.exports = {studioRoutes};
