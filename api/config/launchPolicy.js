/**
 * Limited launch is fail-closed. Enable the AI and Stream publishing switches
 * only after the provider/privacy and publishing prerequisites are verified.
 * A Stream write must never become an unmoderated path just because AI is off.
 */
const isAiEnabled = () => process.env.ABLEGOD_AI_ENABLED === "true";
const isStreamPublishingEnabled = () =>
    isAiEnabled() && process.env.ABLEGOD_STREAM_PUBLISHING_ENABLED === "true";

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
};
