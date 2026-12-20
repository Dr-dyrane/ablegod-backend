/**
 * Posting is fail-closed. Switch on Stream publishing and moderation only
 * after the provider and privacy checks pass. Optional AI tools are separate.
 */
const isAiEnabled = () => process.env.ABLEGOD_AI_ENABLED === "true";
const isStreamPublishingEnabled = () =>
    process.env.ABLEGOD_STREAM_MODERATION_ENABLED === "true" &&
    process.env.ABLEGOD_STREAM_PUBLISHING_ENABLED === "true";

const isStreamReplyVisibilityEnabled = () => process.env.ABLEGOD_STREAM_REPLY_VISIBILITY_ENABLED === "true";

function requireStreamReplyVisibilityEnabled(_req, res, next) {
    if (isStreamReplyVisibilityEnabled()) return next();
    return res.status(503).json({
        success: false,
        code: "STREAM_REPLY_VISIBILITY_DISABLED",
        message: "Reply visibility controls are not available in this release.",
    });
}

const aiDisabledMessage = "AI tools are not available in this release.";
const streamPausedMessage = "Posting and editing are paused. You can still read Stream.";

function requireAiEnabled(_req, res, next) {
    if (isAiEnabled()) return next();
    return res.status(503).json({
        success: false,
        code: "AI_DISABLED",
        message: aiDisabledMessage,
    });
}

function requireStreamPublishingEnabled(_req, res, next) {
    if (isStreamPublishingEnabled()) return next();
    return res.status(503).json({
        success: false,
        code: "STREAM_PUBLISHING_PAUSED",
        message: streamPausedMessage,
    });
}

module.exports = {
    isAiEnabled,
    isStreamPublishingEnabled,
    requireAiEnabled,
    requireStreamPublishingEnabled,
    isStreamReplyVisibilityEnabled,
    requireStreamReplyVisibilityEnabled,
};
