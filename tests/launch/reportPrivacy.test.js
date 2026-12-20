const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { serializePost, serializeReply } = require("../../api/routes/stream/_helpers");

test("Stream serializers default to typed public content metadata", () => {
    const metadata = {
        tags: ["faith", { note: "Not a public tag" }],
        circle_slug: "fixture-circle", circle_name: "Fixture circle",
        circle_id: "fixture-circle-id", circle_visibility: "public",
        media_type: "image", media_url: "https://example.invalid/fixture.png",
        is_featured: true,
        report_events: [{ note: "Private fixture report", user_id: "fixture-reporter" }],
        moderation_actions: [{ note: "Private fixture decision" }],
        unknown_private_field: { internal: true },
    };
    const expected = {
        tags: ["faith"], circle_slug: "fixture-circle", circle_name: "Fixture circle",
        circle_id: "fixture-circle-id", circle_visibility: "public",
        media_type: "image", media_url: "https://example.invalid/fixture.png", is_featured: true,
    };
    for (const serialize of [serializePost, serializeReply]) {
        const item = { id: "fixture", post_id: "fixture-post", metadata };
        assert.deepEqual(serialize(item).metadata, expected);
        assert.deepEqual(serialize(item, { includeModerationMetadata: true }).metadata, metadata);
    }
});

const binary = process.env.MONGOMS_SYSTEM_BINARY;
test("reply reports persist, and case details are limited to staff responses", {
    skip: binary ? false : "Set MONGOMS_SYSTEM_BINARY to a trusted local binary.",
}, async (t) => {
    const secret = "synthetic-report-privacy-fixture";
    const previous = {
        secret: process.env.JWT_SECRET, download: process.env.MONGOMS_RUNTIME_DOWNLOAD,
    };
    process.env.JWT_SECRET = secret;
    process.env.MONGOMS_RUNTIME_DOWNLOAD = "false";
    t.after(() => {
        if (previous.secret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previous.secret;
        if (previous.download === undefined) delete process.env.MONGOMS_RUNTIME_DOWNLOAD;
        else process.env.MONGOMS_RUNTIME_DOWNLOAD = previous.download;
    });

    const mongo = await MongoMemoryServer.create({
        binary: { systemBinary: binary }, instance: { args: ["--nounixsocket"] },
    });
    t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
    await mongoose.connect(mongo.getUri("report_privacy_fixture"));
    const User = require("../../api/models/user");
    const Post = require("../../api/models/streamPost");
    const Reply = require("../../api/models/streamReply");
    const Report = require("../../api/models/streamReport");
    const app = express();
    app.use(express.json());
    app.use("/api/stream", require("../../api/routes/stream")(null));

    const owner = "fixture-owner";
    const reporter = "fixture-reporter";
    const staff = "fixture-moderator";
    for (const [id, role] of [[owner, "user"], [reporter, "user"], [staff, "admin"]]) {
        await User.create({ id, username: id, role, status: "active" });
    }
    const token = (id) => {
        const capabilities = id === staff ? ["stream:moderate", "stream:read"] : ["stream:read", "stream:reply"];
        return jwt.sign({ sub: id, capabilities }, secret);
    };
    const act = (method, path, viewer, body) => {
        const pending = request(app)[method]("/api/stream" + path).set("Authorization", "Bearer " + token(viewer));
        return body ? pending.send(body) : pending;
    };

    const postId = "fixture-post", replyId = "fixture-reply";
    const stamp = new Date().toISOString();
    await Post.create({
        id: postId, author_user_id: owner, title: "Fixture post", content: "Published fixture",
        status: "published", metadata: { tags: ["faith"], media_type: "image" }, created_at: stamp, updated_at: stamp,
    });
    await Reply.create({
        id: replyId, post_id: postId, author_user_id: owner, content: "Published fixture reply",
        status: "published", metadata: { tags: ["reply"] }, created_at: stamp, updated_at: stamp,
    });
    const replyNote = "Synthetic reporter's private reply note.";
    const postNote = "Synthetic reporter's private post note.";
    const postReport = await act("post", `/posts/${postId}/report`, reporter, { note: postNote });
    assert.equal(postReport.status, 201, JSON.stringify(postReport.body));
    assert.equal(postReport.body.report_count, 1);
    assert.deepEqual(postReport.body.post.metadata, { tags: ["faith"], media_type: "image" });
    const replyReport = await act("post", `/posts/${postId}/replies/${replyId}/report`, reporter, { note: replyNote });
    assert.equal(replyReport.status, 201, JSON.stringify(replyReport.body));
    assert.equal(replyReport.body.report_count, 1);
    assert.equal(replyReport.body.moderation_status, "review");
    assert.deepEqual(replyReport.body.reply.metadata, { tags: ["reply"] });

    const persisted = await Reply.findOne({ id: replyId }).lean();
    assert.equal(persisted.metadata.moderation_status, "review");
    assert.equal(persisted.metadata.report_count, 1);
    assert.equal(persisted.metadata.report_events[0].note, replyNote);

    const detail = await act("get", `/posts/${postId}`, owner);
    const thread = await act("get", `/posts/${postId}/replies`, owner);
    const feed = await act("get", "/posts?feed=explore", owner);
    assert.equal(detail.status, 200);
    assert.equal(thread.status, 200);
    assert.equal(feed.status, 200);
    assert.deepEqual(detail.body.post.metadata, { tags: ["faith"], media_type: "image" });
    assert.deepEqual(thread.body.replies[0].metadata, { tags: ["reply"] });
    assert.deepEqual(feed.body.posts.find((post) => post.id === postId).metadata, { tags: ["faith"], media_type: "image" });

    const auditPath = `/admin/posts/${postId}/audit`;
    assert.equal((await act("get", auditPath, owner)).status, 403);
    const audit = await act("get", auditPath, staff);
    assert.equal(audit.status, 200);
    assert.equal(audit.body.replies[0].metadata.report_events[0].note, replyNote);
    assert.equal(audit.body.replies[0].metadata.report_events[0].user_id, reporter);
    assert.equal(audit.body.post.metadata.report_events[0].note, postNote);
    const queue = await act("get", "/admin/reports", staff);
    assert.equal(queue.status, 200);
    assert.equal(queue.body.reports.find((post) => post.id === postId).metadata.reply_report_count, 1);

    const decision = await act("patch", `/admin/replies/${replyId}/moderation`, staff, { action: "approve", note: "Private fixture decision" });
    assert.equal(decision.status, 200);
    assert.equal(decision.body.reply.metadata.moderation_actions.at(-1).note, "Private fixture decision");
    const resolved = await Reply.findOne({ id: replyId }).lean();
    assert.equal(resolved.metadata.report_count, 0);
    assert.equal(resolved.metadata.moderation_status, undefined);
    assert.equal((await Report.findOne({ reply_id: replyId }).lean()).status, "resolved");
    const after = await act("get", `/posts/${postId}/replies`, owner);
    assert.deepEqual(after.body.replies[0].metadata, { tags: ["reply"] });
});
