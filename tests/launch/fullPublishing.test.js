const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const { MongoMemoryServer } = require("mongodb-memory-server");

const mongoBinary = process.env.MONGOMS_SYSTEM_BINARY;
test("full Stream publishing through mounted router with disposable Mongo and stubbed provider", {
    skip: mongoBinary ? false : "Set MONGOMS_SYSTEM_BINARY to a trusted local mongod binary; this test does not download MongoDB.",
}, async (t) => {
    const secret = "synthetic-publishing-test-secret";
    const vars = ["ABLEGOD_AI_ENABLED", "ABLEGOD_STREAM_PUBLISHING_ENABLED", "ABLEGOD_STREAM_MODERATION_ENABLED", "JWT_SECRET", "MONGOMS_RUNTIME_DOWNLOAD"];
    const previous = Object.fromEntries(vars.map((key) => [key, process.env[key]]));
    Object.assign(process.env, {
        ABLEGOD_AI_ENABLED: "false", ABLEGOD_STREAM_PUBLISHING_ENABLED: "true", ABLEGOD_STREAM_MODERATION_ENABLED: "true",
        JWT_SECRET: secret, MONGOMS_RUNTIME_DOWNLOAD: "false",
    });
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const mongo = await MongoMemoryServer.create({ binary: { systemBinary: mongoBinary }, instance: { args: ["--nounixsocket"] } });
    t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
    await mongoose.connect(mongo.getUri("local_stream_publishing_test"));

    const User = require("../../api/models/user");
    const StreamPost = require("../../api/models/streamPost");
    const StreamReply = require("../../api/models/streamReply");
    const Notification = require("../../api/models/notification");
    const app = express();
    app.use(express.json());
    app.use("/api/stream", require("../../api/routes/stream")(null));
    await User.create([
        {id:"fixture-writer",username:"writer",email:"writer@example.invalid",role:"user",status:"active"},
        {id:"fixture-peer",username:"peer",email:"peer@example.invalid",role:"user",status:"active"},
        {id:"fixture-admin",username:"admin",email:"admin@example.invalid",role:"admin",status:"active",
            ai_settings:{openai_key:"synthetic-not-a-provider-credential"},createdAt:"2026-01-01"},
    ]);
    let providerMode = "allow";
    const providerCalls = [];
    t.mock.method(axios, "post", async (url, payload, requestOptions) => {
        assert.equal(url, "https://api.openai.com/v1/chat/completions");
        assert.equal(requestOptions.timeout,9000);
        const prompt = payload.messages[0].content;
        providerCalls.push(prompt);
        if (providerMode === "error") throw new Error("Synthetic provider timeout");
        if (providerMode === "invalid") return {data:{choices:[{message:{content:"{}"}}]}};
        const decision = providerMode === "allow"
            ? { is_worthy:true }
            : { is_worthy:false, reason:"Synthetic moderation rejection" };
        return {data:{choices:[{message:{content:JSON.stringify(decision)}}]}};
    });
    const sign = (id) => `Bearer ${jwt.sign({sub:`fixture-${id}`,capabilities:id==="admin"?["stream:read","stream:moderate"]:["stream:read","stream:create","stream:reply"]},secret)}`;
    const hit = (method,path,as,data) => {
        const req = request(app)[method]("/api/stream" + path).set("Authorization", sign(as));
        return data ? req.send(data) : req;
    };
    const create = (content) => hit("post","/posts","writer",{title:"Fixture title",content,intent:"Reflection"});
    const first = await create("Allowed fixture reflection");
    assert.equal(first.status,201,JSON.stringify(first.body));
    const postId = first.body.post.id;
    assert.equal(first.body.post.status,"published");
    assert.equal(providerCalls.length,1);
    assert.match(providerCalls[0],/Allowed fixture reflection/);
    const feed = await hit("get","/posts?feed=explore","peer");
    assert.equal(feed.status,200);
    assert.ok(feed.body.posts.some(p=>p.id===postId));
    assert.equal((await hit("get",`/posts/${postId}`,"peer")).body.post.content,"Allowed fixture reflection");

    providerMode = "reject";
    const rejected = await create("Rejected fixture reflection");
    assert.equal(rejected.status,400);
    assert.equal(rejected.body.code,"AI_SPIRITUAL_WARNING");
    assert.equal(await StreamPost.countDocuments({content:"Rejected fixture reflection"}),0);
    const edit = await hit("patch",`/posts/${postId}`,"writer",{content:"Changed fixture reflection"});
    assert.equal(edit.status,200);
    assert.equal(edit.body.post.content,"Changed fixture reflection");
    const createdReply = await hit("post",`/posts/${postId}/replies`,"peer",{content:"Fixture reply"});
    assert.equal(createdReply.status,201,JSON.stringify(createdReply.body));
    const replyId=createdReply.body.reply.id;
    const editedReply=await hit("patch",`/posts/${postId}/replies/${replyId}`,"peer",{content:"Updated fixture reply"});
    assert.equal(editedReply.status,200);
    assert.equal(editedReply.body.reply.content,"Updated fixture reply");
    assert.equal(providerCalls.length,2,"edits and replies currently bypass AI moderation");
    const listReplies=await hit("get",`/posts/${postId}/replies`,"writer");
    assert.equal(listReplies.status,200);
    assert.equal(listReplies.body.replies[0].content,"Updated fixture reply");
    assert.equal(await Notification.countDocuments({ user_id:"fixture-writer","metadata.reply_id":replyId }),1);
    assert.equal(await StreamReply.countDocuments({ id:replyId }),1);

    const noticeCount = await Notification.countDocuments({});
    const expectUnavailable = async (result, content) => {
        assert.equal(result.status,503,JSON.stringify(result.body));
        assert.deepEqual(result.body,{
            success:false,code:"STREAM_MODERATION_UNAVAILABLE",
            message:"We couldn’t check this post right now. Your post wasn’t published. Please try again.",
        });
        assert.equal(await StreamPost.countDocuments({content}),0);
        assert.equal(await Notification.countDocuments({}),noticeCount);
    };
    providerMode="error";
    await expectUnavailable(await create("Provider failure fixture reflection"),"Provider failure fixture reflection");
    assert.equal(providerCalls.length,3);
    providerMode="invalid";
    await expectUnavailable(await create("Invalid provider verdict fixture"),"Invalid provider verdict fixture");
    assert.equal(providerCalls.length,4);

    await User.updateOne({id:"fixture-admin"},{$unset:{"ai_settings.openai_key":1}});
    await expectUnavailable(await create("No provider configured fixture"),"No provider configured fixture");
    assert.equal(providerCalls.length,4,"missing provider must not make an outbound call");

    const reported=await hit("post",`/posts/${postId}/report`,"peer",{reason:"fixture concern"});
    assert.equal(reported.status,201,JSON.stringify(reported.body));
    assert.equal(reported.body.moderation_status,"review");
    assert.equal((await hit("get",`/posts/${postId}`,"peer")).status,200,"review is post-publication and not pending");
    const queue=await hit("get","/admin/reports","admin");
    assert.equal(queue.status,200);
    const cleared=await hit("patch",`/admin/posts/${postId}/moderation`,"admin",{action:"approve"});
    assert.equal(cleared.status,200);
    const final=await StreamPost.findOne({id:postId});
    assert.equal(final.status,"published");
    assert.equal(final.metadata.moderation_status,undefined);
    t.diagnostic("Provider failure, invalid verdict, and missing key each returned 503 without a record or notification. Edits/replies and post-publication review still follow the existing policy.");
});
