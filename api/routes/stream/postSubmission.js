const { createHash } = require("node:crypto");

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fingerprint = fields => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

function parsePostSubmission(authorId, submissionId, fields) {
    if (submissionId == null) return null; // Requests from older clients still work.
    if (typeof submissionId !== "string" || !UUID_V4.test(submissionId)) {
        return { invalid: true };
    }
    // MongoDB's built-in unique _id makes concurrent writes safe without a new index.
    // The public post ID is independent. Never use this internal ID as authorization.
    const internalId = fingerprint(["ablegod.stream.post.v1", String(authorId), submissionId.toLowerCase()]).slice(0, 24);
    return { internalId, authorId: String(authorId), fingerprint: fingerprint(fields) };
}

async function loadPostSubmission(StreamPost, submission) {
    return submission
        ? StreamPost.findOne({ _id: submission.internalId, author_user_id: submission.authorId }).select("+submission_fingerprint")
        : null;
}

function replyToPostSubmission(res, post, submission, serializePost) {
    if (post.status !== "published" || post.submission_fingerprint !== submission.fingerprint) {
        return res.status(409).json({
            success: false,
            code: "STREAM_SUBMISSION_CONFLICT",
            message: "An earlier version of this post was already saved.",
        });
    }
    return res.status(200).json({ success: true, post: serializePost(post) });
}

module.exports = { parsePostSubmission, loadPostSubmission, replyToPostSubmission };
