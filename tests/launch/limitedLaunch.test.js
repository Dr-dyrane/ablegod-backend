const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const launch = require("../../api/config/launchPolicy");
const mountPosts = require("../../api/routes/stream/posts");
const mountReplies = require("../../api/routes/stream/replies");
const aiRoutes = require("../../api/routes/ai");
const StreamPost = require("../../api/models/streamPost");
const AIService = require("../../api/services/aiService");

test("limited launch blocks AI and Stream writes before capability and data handlers", async (t) => {
    const previous = {
        ai: process.env.ABLEGOD_AI_ENABLED,
        stream: process.env.ABLEGOD_STREAM_PUBLISHING_ENABLED,
        moderation: process.env.ABLEGOD_STREAM_MODERATION_ENABLED,
    };
    const flags = (ai, stream, moderation) => {
        for (const [name, value] of [
            ["ABLEGOD_AI_ENABLED", ai],
            ["ABLEGOD_STREAM_PUBLISHING_ENABLED", stream],
            ["ABLEGOD_STREAM_MODERATION_ENABLED", moderation],
        ]) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    };
    flags();
    t.after(() => flags(previous.ai, previous.stream, previous.moderation));

    let enteredWriteHandler = 0;
    let aiCalls = 0;
    const beforeDataWrite = (_req, res) => {
        enteredWriteHandler++;
        return res.status(418).json({ reachedCapability: true });
    };
    t.mock.method(StreamPost, "aggregate", async () => [{ _id: "reading" }]);
    t.mock.method(AIService, "moderateContent", async () => {
        aiCalls++;
        return { is_worthy: true };
    });
    const app = express();
    const stream = express.Router();
    const ctx = {
        requireFeedRead: [(_req, _res, next) => next()],
        requirePostCreate: [beforeDataWrite],
        requirePostUpdate: [beforeDataWrite],
        requirePostInteract: [beforeDataWrite],
    };
    mountPosts(stream, ctx);
    mountReplies(stream, ctx);
    app.use("/api/stream", stream);
    app.use("/api/ai", aiRoutes);

    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (path, method = "GET") => fetch(base + path, { method, headers: { Connection: "close" } });
    const assertBlocked = async (path, method, code) => {
        const response = await call(path, method);
        assert.equal(response.status, 503);
        const body = await response.json();
        assert.equal(body.code, code);
        assert.equal(body.success, false);
        assert.ok(body.message);
    };

    for (const [path, method] of [
        ["settings", "GET"], ["settings", "PUT"], ["analytics", "GET"],
        ["test-connection", "POST"], ["writing-assistant", "POST"],
        ["bible-verse-suggestion", "POST"], ["image-gen", "POST"],
    ]) await assertBlocked(`/api/ai/${path}`, method, "AI_DISABLED");

    const writes = [
        ["/api/stream/posts", "POST"],
        ["/api/stream/posts/fixture", "PATCH"],
        ["/api/stream/posts/fixture/replies", "POST"],
        ["/api/stream/posts/fixture/replies/example", "PATCH"],
    ];
    for (const [path, method] of writes) await assertBlocked(path, method, "STREAM_PUBLISHING_PAUSED");

    for (const path of ["/api/stream/posts/tags/trending", "/api/stream/tags/trending"]) {
        const response = await call(path);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { success: true, tags: ["reading"] });
    }
    assert.equal(aiCalls, 0);
    assert.equal(enteredWriteHandler, 0);

    flags(undefined, "true");
    assert.equal(launch.isStreamPublishingEnabled(), false);
    await assertBlocked("/api/stream/posts", "POST", "STREAM_PUBLISHING_PAUSED");
    flags("true");
    await assertBlocked("/api/stream/posts", "POST", "STREAM_PUBLISHING_PAUSED");
    assert.equal((await call("/api/stream/tags/trending")).status, 200);
    assert.equal(aiCalls, 1);
    assert.notEqual((await call("/api/ai/settings")).status, 503);

    flags("true", "true");
    await assertBlocked("/api/stream/posts", "POST", "STREAM_PUBLISHING_PAUSED");
    flags(undefined, "true", "true");
    await assertBlocked("/api/ai/settings", "GET", "AI_DISABLED");
    assert.equal(launch.isStreamPublishingEnabled(), true);
    for (const [path, method] of writes) assert.equal((await call(path, method)).status, 418);
    assert.equal(enteredWriteHandler, 4);
});
