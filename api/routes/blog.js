// api/routes/blog.js
const express = require("express");
const router = express.Router();
const BlogPost = require("../models/blog");
const Subscriber = require("../models/subscriber");
const { sendNewsletterEmail } = require("../../utils/mailer");
const { authenticateOptional, requireAdminOrAuthor } = require("../middleware/auth");
const { PUBLISHED, PUBLIC_BLOG_FIELDS, blogReadScope, readSearchText, readTagFilter, keywordFilter } = require("../lib/blogReadPolicy");

const { studioRoutes } = require("./studioDocuments");
const { canUseStudio, InvalidDocument, isStudioId, normalizeDraftMetadata } = require("../lib/studioDocument");
router.use(studioRoutes(BlogPost, requireAdminOrAuthor));

const postFields = ["id", "title", "excerpt", "content", "category", "subcategory", "date", "readTime",
	"comments", "image", "videoUrl", "featuredImageMeta", "author", "status", "likes", "downloads", "tags"];
function legacyPayload(body) {
	const result = Object.fromEntries(postFields.filter(key => Object.hasOwn(body ?? {}, key)).map(key => [key, body[key]]));
	if (Object.hasOwn(result,"featuredImageMeta")) {
		Object.assign(result, normalizeDraftMetadata({featuredImageMeta:result.featuredImageMeta,
			...(Object.hasOwn(result,"image") ? {image:result.image} : {})},false));
	}
	return result;
}
function findLegacyWriteTarget(id) {
	return BlogPost.findOne({id:Number(id)}).select("+studioOwnerId +studioDocument +studioSavedAt");
}
function legacyWriteMatches(post) {
	return {_id:post._id, status:post.status === undefined ? {$exists:false} : {$eq:post.status},
		...(post.studioDocument ?
			{"studioDocument.revision":post.studioDocument.revision} : {studioDocument:{$exists:false}})};
}
function legacyWriteAllowed(post, actor) {
	return (!post.studioOwnerId && !post.studioDocument) || canUseStudio(post, actor);
}

const isStreamPostPayload = (payload = {}) => {
	try {
		const subcategory = String(payload.subcategory || "").trim().toLowerCase();
		if (subcategory === "stream") return true;

		const category = String(payload.category || "").trim().toLowerCase();
		if (category.includes("stream")) return true;

		const tags = Array.isArray(payload.tags) ? payload.tags : [];
		return tags.some((tag) => String(tag || "").trim().toLowerCase() === "stream");
	} catch {
		return false;
	}
};

async function dispatchNewsletterToSubscribers({
	subscribers,
	title,
	excerpt,
	postUrl,
	image,
	req,
}) {
	if (!Array.isArray(subscribers) || subscribers.length === 0) {
		return { delivered: 0, failed: 0 };
	}

	const sendResults = await Promise.allSettled(
		subscribers.map((subscriber) =>
			sendNewsletterEmail(
				subscriber.email,
				title,
				excerpt,
				postUrl,
				image,
				req
			)
		)
	);

	const delivered = sendResults.filter((result) => result.status === "fulfilled").length;
	const failed = sendResults.length - delivered;
	if (failed > 0) {
		console.warn(`[newsletter] Delivery failures detected: ${failed}/${sendResults.length}`);
	}
	return { delivered, failed };
}

// Routes
router.get("/", authenticateOptional, async (req, res) => {
	try {
		const scope = blogReadScope(req, res);
		const q = readSearchText(req.query.q);
		if (q === null) {
			return res.status(400).json({ error: "Invalid search query" });
		}
		const posts = await BlogPost.find({ ...scope.filter, ...keywordFilter(q) }, scope.select);
		res.json(posts);
	} catch (error) {
		console.error("Error fetching posts:", error);
		res.status(500).json({ error: "Error fetching posts" });
	}
});

router.post("/", ...requireAdminOrAuthor, async (req, res) => {
	try {
		const payload = legacyPayload(req.body);
		if (isStudioId(payload.id)) return res.status(422).json({error:"Reserved Studio post ID"});
		const newPost = new BlogPost({...payload, studioOwnerId:String(req.auth.user.id)});
		const savedPost = await newPost.save();

		// ✅ Only send newsletter if status is explicitly 'published'
		if (req.body.status === 'published' && !isStreamPostPayload(req.body)) {
			const { title, excerpt, image } = req.body;
			const postUrl = `https://www.chistanwrites.blog/blog/${savedPost.id}`;

			// ✅ Get all subscriber emails from your database
			const subscribers = await Subscriber.find({ status: "active" });

			// ✅ Send newsletter and capture partial failures without crashing post creation
			await dispatchNewsletterToSubscribers({
				subscribers,
				title,
				excerpt,
				postUrl,
				image,
				req,
			});
		}

		res.status(201).json(savedPost);
	} catch (error) {
		if (error instanceof InvalidDocument) return res.status(422).json({error:error.message});
		console.error("Error creating post:", error);
		res.status(500).json({ error: "Error creating post" });
	}
});

router.get("/subcategory/:subcategory", authenticateOptional, async (req, res) => {
	const { subcategory } = req.params;
		const scope = blogReadScope(req, res);
	try {
		const posts = await BlogPost.find({ ...scope.filter, subcategory }, scope.select);
		res.json(posts);
	} catch (error) {
		console.error("Error fetching posts by subcategory:", error);
		res.status(500).json({ error: "Error fetching posts by subcategory" });
	}
});

router.put("/:id", ...requireAdminOrAuthor, async (req, res) => {
	try {
		const post = await findLegacyWriteTarget(req.params.id);
		if (!post || !legacyWriteAllowed(post, req.auth.user)) {
			return res.status(404).json({ error: "Post not found" });
		}
		const payload = legacyPayload(req.body);
		if (isStudioId(payload.id) && Number(payload.id) !== post.id) return res.status(422).json({error:"Reserved Studio post ID"});
		const previousStatus = post.status;
		if (post.studioDocument && Object.hasOwn(payload,"status") && payload.status !== previousStatus &&
			req.body?.studioExpectedRevision !== post.studioDocument.revision) {
			return res.status(409).json({code:"STUDIO_REVISION_CONFLICT",error:"Reload the current Studio revision before changing the post status."});
		}
		if (post.studioDocument && ((Object.hasOwn(payload, "content") && payload.content !== post.content) ||
			(Object.hasOwn(payload, "id") && Number(payload.id) !== post.id))) {
			return res.status(409).json({code:"STUDIO_CANONICAL_CONTENT", error:"Use Studio to edit this draft’s content."});
		}
		if (post.studioDocument) { delete payload.content; delete payload.id; }
		const updatedPost = await BlogPost.findOneAndUpdate(legacyWriteMatches(post), {
			$set:post.studioDocument ? {...payload,studioSavedAt:new Date()} : payload,
			...(post.studioDocument ? {
				$inc:{"studioDocument.revision":1},
				$push:{studioHistory:{$each:[{
					revision:post.studioDocument.revision,
					document:post.studioDocument,
					savedAt:post.studioSavedAt ?? null
				}],$slice:-20}},
			} : {}),
		}, {new:true});
		if (!updatedPost) return res.status(409).json({code:"STUDIO_REVISION_CONFLICT", error:"Reload the post before updating it."});

		// ✅ Check if post is being published for the first time or re-published from a non-published state
		const newsletterPayload = {
			...(updatedPost && typeof updatedPost.toObject === "function"
				? updatedPost.toObject()
				: updatedPost || {}),
			...payload,
		};
		if (
			previousStatus !== 'published' &&
			payload.status === 'published' &&
			!isStreamPostPayload(newsletterPayload)
		) {
			const { title, excerpt, image } = updatedPost;
			const postUrl = `https://www.chistanwrites.blog/blog/${updatedPost.id}`;

			const subscribers = await Subscriber.find({ status: "active" });

			await dispatchNewsletterToSubscribers({
				subscribers,
				title,
				excerpt,
				postUrl,
				image,
				req,
			});
		}

		res.json(updatedPost);
	} catch (error) {
		if (error instanceof InvalidDocument) return res.status(422).json({error:error.message});
		console.error("Error updating post:", error);
		res.status(500).json({ error: "Error updating post" });
	}
});

router.delete("/:id", ...requireAdminOrAuthor, async (req, res) => {
	try {
		const post = await findLegacyWriteTarget(req.params.id);
		if (!post || !legacyWriteAllowed(post, req.auth.user)) {
			return res.status(404).json({ error: "Post not found" });
		}
		const deleted = await BlogPost.deleteOne(legacyWriteMatches(post));
		if (!deleted.deletedCount) return res.status(409).json({code:"STUDIO_REVISION_CONFLICT", error:"Reload the post before deleting it."});
		res.json({ message: "Post deleted successfully" });
	} catch (error) {
		console.error("Error deleting post:", error);
		res.status(500).json({ error: "Error deleting post" });
	}
});

// Like Route
router.post("/:id/like", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ id: Number(req.params.id) });
		if (post) {
			post.likes += 1;
			await post.save();
			res.status(200).json({ message: "Post liked successfully" });
		} else {
			res.status(404).json({ error: "Post not found" });
		}
	} catch (error) {
		console.error("Error liking blog post:", error);
		res.status(500).json({ error: "Error liking blog post" });
	}
});

router.delete("/:id/like", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ id: Number(req.params.id) });
		if (post && post.likes > 0) {
			post.likes -= 1;
			await post.save();
			res.status(200).json({ message: "Post unliked successfully" });
		} else {
			res.status(404).json({ error: "Post not found or has no likes" });
		}
	} catch (error) {
		console.error("Error unliking blog post:", error);
		res.status(500).json({ error: "Error unliking blog post" });
	}
});

// Comments Route
router.post("/:id/comments", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ id: Number(req.params.id) });
		if (post) {
			const newComment = {
				id: Date.now(),
				...req.body,
				date: new Date().toLocaleDateString(),
			};
			post.comments.push(newComment);
			await post.save();
			res.status(201).json(newComment);
		} else {
			res.status(404).json({ error: "Post not found" });
		}
	} catch (error) {
		console.error("Error adding comment to blog post:", error);
		res.status(500).json({ error: "Error adding comment to blog post" });
	}
});

router.get("/:id/downloads", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ ...PUBLISHED, id: Number(req.params.id) });
		if (post) {
			res.json({
				downloads: post.downloads || 0,
			});
		} else {
			res.status(404).json({ error: "Post not found" });
		}
	} catch (error) {
		console.error("Error fetching download count:", error);
		res.status(500).json({ error: "Error fetching download count" });
	}
});

router.post("/:id/download", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ id: Number(req.params.id) });
		if (post) {
			post.downloads += 1;
			await post.save();
			res.status(200).json({
				message: "Download tracked successfully",
				downloads: post.downloads,
			});
		} else {
			res.status(404).json({ error: "Post not found" });
		}
	} catch (error) {
		console.error("Error tracking blog post download:", error);
		res.status(500).json({ error: "Error tracking blog post download" });
	}
});

router.get("/:id/comments", async (req, res) => {
	try {
		const post = await BlogPost.findOne({ ...PUBLISHED, id: Number(req.params.id) });
		if (post) {
			res.json(post.comments);
		} else {
			res.status(404).json({ error: "Post not found" });
		}
	} catch (error) {
		console.error("Error fetching comments:", error);
		res.status(500).json({ error: "Error fetching comments" });
	}
});

router.get("/tags/:tag", async (req, res) => {
	res.set("Cache-Control", "no-store");
	try {
		const tagFilter = readTagFilter(req.params.tag);
		if (!tagFilter) return res.status(400).json({ error: "Invalid tag" });
		const posts = await BlogPost.find({ ...PUBLISHED, ...tagFilter }, PUBLIC_BLOG_FIELDS);
		res.json(posts);
	} catch (error) {
		console.error("Error fetching posts by tag:", error);
		res.status(500).json({ error: "Error fetching posts by tag" });
	}
});

router.get("/tags", async (req, res) => {
	res.set("Cache-Control", "no-store");
	try {
		const tags = await BlogPost.distinct("tags", PUBLISHED);
		res.json(tags);
	} catch (error) {
		console.error("Error fetching distinct tags:", error);
		res.status(500).json({ error: "Error fetching distinct tags" });
	}
});

router.get("/:id", authenticateOptional, async (req, res) => {
	try {
		const scope = blogReadScope(req, res);
		const post = await BlogPost.findOne({ ...scope.filter, id: Number(req.params.id) }, scope.select);
		if (!post) {
			return res.status(404).json({ error: "Post not found" });
		}
		res.json(post);
	} catch (error) {
		console.error("Error fetching post:", error);
		res.status(500).json({ error: "Error fetching post" });
	}
});

module.exports = router;
