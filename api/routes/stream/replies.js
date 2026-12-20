const { requireStreamPublishingEnabled, requireStreamReplyVisibilityEnabled } = require("../../config/launchPolicy");
const { v4: uuidv4 } = require("uuid");
const {
    StreamPost, StreamReply, StreamReaction, StreamBookmark, StreamRestream, StreamReport,
    StreamCircle, StreamCircleMember,
    Notification, User,
    serializePost, serializeReply,
    buildViewerReactionMap, getAuthDisplayName,
} = require("./_helpers");

async function getActiveCircleMembership(circleId, userId) {
    const normalizedCircleId = String(circleId || "");
    const normalizedUserId = String(userId || "");
    if (!normalizedCircleId || !normalizedUserId) return null;
    return StreamCircleMember.findOne({
        circle_id: normalizedCircleId,
        user_id: normalizedUserId,
        status: "active",
    });
}

function canAccessCircle(circle, membership, authUser) {
    if (!circle) return false;
    if (String(authUser?.role || "").toLowerCase() === "admin") return true;
    if (String(circle.visibility || "public") === "public") return true;
    return Boolean(membership);
}

function mountReplyRoutes(router, { requireFeedRead, requirePostInteract, emitNotificationEvent }) {

    // ─── GET /posts/:id/replies ───
    router.get("/posts/:id/replies", ...requireFeedRead, async (req, res) => {
        try {
            const postId = String(req.params.id || "");
            const post = await StreamPost.findOne({ id: postId });
            if (!post) return res.status(404).json({ success: false, message: "Stream post not found" });
            const postCircleId = String(post?.metadata?.circle_id || "");
            if (postCircleId) {
                const circle = await StreamCircle.findOne({ id: postCircleId });
                const membership = await getActiveCircleMembership(postCircleId, req.auth?.user?.id);
                if (!circle || !canAccessCircle(circle, membership, req.auth?.user)) {
                    return res.status(403).json({
                        success: false,
                        message: "You do not have access to replies for this post",
                    });
                }
            }

            const replies = await StreamReply.find({ post_id: postId, status: "published" }).sort({ created_at: 1 });
            const viewerReplyReactionMap = await buildViewerReactionMap({
                userId: req.auth?.user?.id, targetType: "reply",
                targetIds: replies.map((reply) => reply.id),
            });
            const viewerPostReactionMap = await buildViewerReactionMap({
                userId: req.auth?.user?.id, targetType: "post", targetIds: [post.id],
            });

            return res.json({
                success: true,
                post: serializePost(post, { viewerReaction: viewerPostReactionMap.get(String(post.id)) }),
                replies: replies.map((reply) =>
                    serializeReply(reply, { viewerReaction: viewerReplyReactionMap.get(String(reply.id)) })
                ),
            });
        } catch (error) {
            console.error("Error fetching stream replies:", error);
            return res.status(500).json({ success: false, message: "Failed to fetch replies" });
        }
    });

    // ─── POST /posts/:id/replies — Create reply ───
    router.post("/posts/:id/replies", requireStreamPublishingEnabled, ...requirePostInteract, async (req, res) => {
        try {
            const authUser = req.auth.user;
            const postId = String(req.params.id || "");
            const { content = "", parent_reply_id = null, metadata = {} } = req.body || {};
            const normalizedContent = String(content || "").trim();
            if (!normalizedContent) return res.status(400).json({ success: false, message: "content is required" });

            const post = await StreamPost.findOne({ id: postId });
            if (!post) return res.status(404).json({ success: false, message: "Stream post not found" });
            const postCircleId = String(post?.metadata?.circle_id || "");
            if (postCircleId) {
                const circle = await StreamCircle.findOne({ id: postCircleId });
                const membership = await getActiveCircleMembership(postCircleId, authUser.id);
                if (!circle || !canAccessCircle(circle, membership, authUser)) {
                    return res.status(403).json({
                        success: false,
                        message: "Join the circle before replying to this post",
                    });
                }
            }

            const now = new Date().toISOString();
            const userRecord = await User.findOne({ id: authUser.id });
            const reply = new StreamReply({
                id: uuidv4(), post_id: postId,
                parent_reply_id: parent_reply_id ? String(parent_reply_id) : null,
                author_user_id: String(authUser.id),
                author_name: getAuthDisplayName(authUser, "User"),
                author_username: String(userRecord?.username || authUser.username || authUser.email?.split("@")[0] || ""),
                author_avatar_url: String(userRecord?.avatar_url || userRecord?.avatarUrl || authUser.avatar_url || ""),
                author_role: String(authUser.role || "user"),
                content: normalizedContent, status: "published", metadata,
                created_at: now, updated_at: now,
            });

            await reply.save();
            post.reply_count = Number(post.reply_count || 0) + 1;
            post.updated_at = now;
            await post.save();

            const postAuthorId = String(post.author_user_id || "");
            if (postAuthorId && postAuthorId !== String(authUser.id)) {
                const notification = new Notification({
                    id: uuidv4(), user_id: postAuthorId, type: "comment",
                    message: `${reply.author_name} replied to your stream post`,
                    post_id: null, post_title: post.title || post.excerpt || "Stream post",
                    metadata: {
                        kind: "stream_reply", stream_post_id: post.id, reply_id: reply.id,
                        actor_user_id: String(authUser.id), actor_name: reply.author_name,
                    },
                    is_read: false, created_at: now, read_at: null,
                });
                const saved = await notification.save();
                emitNotificationEvent(saved);
            }

            return res.status(201).json({ success: true, reply: serializeReply(reply), post: serializePost(post) });
        } catch (error) {
            console.error("Error creating stream reply:", error);
            return res.status(500).json({ success: false, message: "Failed to create reply" });
        }
    });

    // ─── PATCH /posts/:postId/replies/:replyId — Edit reply ───
    router.patch("/posts/:postId/replies/:replyId", requireStreamPublishingEnabled, ...requirePostInteract, async (req, res) => {
        try {
            const authUser = req.auth.user;
            const { postId, replyId } = req.params;
            const { content, reason = "User edit" } = req.body || {};

            const reply = await StreamReply.findOne({ id: replyId, post_id: postId });
            if (!reply) return res.status(404).json({ success: false, message: "Reply not found" });
            const post = await StreamPost.findOne({ id: String(postId || "") });
            if (post) {
                const postCircleId = String(post?.metadata?.circle_id || "");
                if (postCircleId) {
                    const circle = await StreamCircle.findOne({ id: postCircleId });
                    const membership = await getActiveCircleMembership(postCircleId, authUser.id);
                    if (!circle || !canAccessCircle(circle, membership, authUser)) {
                        return res.status(403).json({
                            success: false,
                            message: "You do not have access to edit replies in this circle",
                        });
                    }
                }
            }
            if (String(reply.author_user_id) !== String(authUser.id) && authUser.role !== "admin") {
                return res.status(403).json({ success: false, message: "Unauthorized to edit this reply" });
            }

            if (!reply.edit_history) reply.edit_history = [];
            reply.edit_history.push({ content: reply.content, edited_at: new Date().toISOString(), reason });
            if (content !== undefined) reply.content = String(content).trim();
            reply.updated_at = new Date().toISOString();

            await reply.save();
            return res.json({ success: true, reply: serializeReply(reply) });
        } catch (error) {
            console.error("Error editing stream reply:", error);
            return res.status(500).json({ success: false, message: "Failed to edit reply" });
        }
    });

    // Thread presentation only. It neither removes content nor changes staff moderation.
    router.patch("/posts/:postId/replies/:replyId/visibility", requireStreamReplyVisibilityEnabled, ...requirePostInteract, async (req, res) => {
        try {
            const { postId, replyId } = req.params;
            const principal = req.auth.user;
            const principalId = String(principal?.id || "");
            const hidden = req.body?.hidden;
            if (typeof hidden !== "boolean") {
                return res.status(400).json({ success: false, message: "Choose whether to hide the reply." });
            }
            const post = await StreamPost.findOne({ id: postId, status: "published" });
            if (!post) return res.status(404).json({ success: false, message: "Stream post not found" });
            if (!principalId || String(post.author_user_id || "") !== principalId) {
                return res.status(403).json({ success: false, message: "Only the post author can change reply visibility." });
            }
            const circleId = String(post?.metadata?.circle_id || "");
            if (circleId) {
                const [circle, membership] = await Promise.all([
                    StreamCircle.findOne({ id: circleId }), getActiveCircleMembership(circleId, principalId),
                ]);
                if (!canAccessCircle(circle, membership, principal)) {
                    return res.status(403).json({ success: false, message: "You no longer have access to this circle." });
                }
            }

            const reply = await StreamReply.findOneAndUpdate({
                id: replyId, post_id: postId, status: "published",
                author_user_id: { $exists: true, $nin: [principalId, ""] },
            }, { $set: { hidden_by_post_author: hidden } }, { new: true });
            if (!reply) {
                return res.status(409).json({ success: false, message: "This reply’s visibility cannot be changed." });
            }
            return res.json({ success: true, reply: serializeReply(reply) });
        } catch (error) {
            console.error("Error changing reply visibility:", error);
            return res.status(500).json({ success: false, message: "Couldn’t change reply visibility. Try again." });
        }
    });

    // ─── DELETE /posts/:postId/replies/:replyId — Remove reply (author or admin) ───
    router.delete("/posts/:postId/replies/:replyId", ...requirePostInteract, async (req, res) => {
        try {
            const authUser = req.auth.user;
            const { postId, replyId } = req.params;
            const reply = await StreamReply.findOne({ id: replyId, post_id: postId });
            if (!reply) return res.status(404).json({ success: false, message: "Reply not found" });
            const post = await StreamPost.findOne({ id: String(postId || "") });
            if (post) {
                const postCircleId = String(post?.metadata?.circle_id || "");
                if (postCircleId) {
                    const circle = await StreamCircle.findOne({ id: postCircleId });
                    const membership = await getActiveCircleMembership(postCircleId, authUser.id);
                    if (!circle || !canAccessCircle(circle, membership, authUser)) {
                        return res.status(403).json({
                            success: false,
                            message: "You do not have access to delete replies in this circle",
                        });
                    }
                }
            }
            if (String(reply.author_user_id) !== String(authUser.id) && authUser.role !== "admin") {
                return res.status(403).json({ success: false, message: "Unauthorized to delete this reply" });
            }

            // Delete child replies (nested threads) and associated data
            const childReplyIds = (await StreamReply.find({ parent_reply_id: replyId }, { id: 1 })).map(r => r.id);
            const allReplyIds = [replyId, ...childReplyIds];
            await Promise.all([
                StreamReply.deleteMany({ id: { $in: childReplyIds } }),
                StreamReaction.deleteMany({ target_type: "reply", target_id: { $in: allReplyIds } }),
                StreamBookmark.deleteMany({ reply_id: { $in: allReplyIds } }),
                StreamRestream.deleteMany({ reply_id: { $in: allReplyIds } }),
                StreamReport.deleteMany({ target_type: "reply", target_id: { $in: allReplyIds } }),
            ]);
            await reply.deleteOne();

            // Update parent post reply count
            if (post) {
                const remainingCount = await StreamReply.countDocuments({ post_id: postId, status: "published" });
                post.reply_count = Math.max(0, remainingCount);
                post.updated_at = new Date().toISOString();
                await post.save();
            }

            return res.json({
                success: true,
                message: "Reply removed",
                deleted_reply_id: replyId,
                deleted_child_count: childReplyIds.length,
                updated_reply_count: post?.reply_count ?? 0,
            });
        } catch (error) {
            console.error("Error deleting stream reply:", error);
            return res.status(500).json({ success: false, message: "Failed to delete reply" });
        }
    });
}

module.exports = mountReplyRoutes;
