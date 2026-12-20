const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const StreamPost = require("../../api/models/streamPost");

const fixtureUser = (suffix = "") => ({
    id: "isolated-poster" + suffix, name: "Isolated test poster", username: "poster" + suffix,
    email: "poster" + suffix + "@example.invalid", role: "user", status: "active",
    capabilities: ["stream:read", "stream:create", "stream:reply", "post:interact"],
});

// The real post routes and real Mongoose model run unchanged. Only unrelated
// providers (login, moderation, follow data) are isolated to synthetic fixtures.
async function makeFixture(options = {}) {
    const mongo = await MongoMemoryServer.create({
        instance: { ip: "127.0.0.1", args: ["--nounixsocket", "--setParameter", "diagnosticDataCollectionEnabled=false"] },
    });
    await mongoose.connect(mongo.getUri("ablegod_stream_fixture"));
    let moderationCalls = 0;
    const preSaveFailureSeen = new Set();
    let allow = true;
    const stub = (file, exports) => {
        const name = path.resolve(__dirname, "../../api", file);
        const id = require.resolve(name);
        const previous = require.cache[id];
        require.cache[id] = { id, filename:id, loaded:true, exports };
        return () => { if(previous) require.cache[id]=previous; else delete require.cache[id]; };
    };
    const flagNames = ["ABLEGOD_STREAM_MODERATION_ENABLED", "ABLEGOD_STREAM_PUBLISHING_ENABLED"];
    const priorFlags = Object.fromEntries(flagNames.map(name => [name, process.env[name]]));
    for(const name of flagNames) process.env[name]="true";
    const stubs = [
        stub("middleware/auth.js", { requireCapabilities: () => (_,__,next) => next() }),
        stub("services/aiService.js", { moderateContent: async (content) => {
            moderationCalls++;
            if (content.includes("force-before-save-retry") && !preSaveFailureSeen.has(content)) {
                preSaveFailureSeen.add(content);
                return undefined;
            }
            if (!allow) return undefined;
            // Brief delay makes identical parallel requests reach the database race.
            await new Promise(resolve => setTimeout(resolve, 60));
            return { is_worthy: true };
        }}),
        stub("routes/stream/_helpers.js", {
            StreamPost, User: { findOne: () => ({ sort: async() => ({ai_settings:{}}) }) },
            getAuthDisplayName: user => user.name,
            getFollowSetForUser: async() => new Set(), sortPostsForFeed: posts => posts,
            buildViewerReactionMap: async () => new Map(),
            buildViewerBookmarkSet: async () => new Set(),
            buildViewerRestreamSet: async () => new Set(),
            serializePost: post => ({
                id: post.id, author_user_id: post.author_user_id, author_name: post.author_name,
                author_username: post.author_username, author_role: post.author_role, intent: post.intent,
                title: post.title, content: post.content, excerpt: post.excerpt, status:post.status,
                reply_count:post.reply_count, like_count:post.like_count, metadata:post.metadata,
                created_at:post.created_at, reaction_counts:post.reaction_counts,
            }),
        }),
    ];
    const app=express();
    app.use(express.json());
    const api=express.Router(), stream=express.Router();
    const identify = (req, res, next) => {
        if(options.requireToken && req.headers.authorization !== "Bearer isolated-fixture") return res.sendStatus(401);
        req.auth={user:fixtureUser(req.headers["x-fixture-account"] === "other" ? "-other" : "")};
        next();
    };
    api.post("/auth/login", (req,res) => res.json({success:true,user:fixtureUser(),token:"isolated-fixture"}));
    api.get("/auth/me", identify, (req,res) => res.json({success:true,user:req.auth.user}));
    const mount = require("../../api/routes/stream/posts");
    mount(stream,{requireFeedRead:[identify], requirePostCreate:[identify], requirePostUpdate:[identify]});
    stream.get("/posts/:id/replies", identify, (req,res) => res.json({replies:[]}));
    stream.post("/posts/:id/view", identify, (req,res) => res.json({}));
    api.use("/stream",stream);
    api.use((req,res) => req.method === "GET" ? res.json([]) : res.sendStatus(403));
    app.use("/__sandbox_api",api);
    if (options.frontendPath) {
        app.use(express.static(options.frontendPath));
        app.get("*",(req,res)=>res.sendFile(path.join(options.frontendPath,"index.html")));
    }
    const server=app.listen(options.port || 0,"127.0.0.1");
    await once(server,"listening");
    return {
        base:"http://127.0.0.1:"+server.address().port, StreamPost,
        get moderationCalls(){return moderationCalls;},
        setAllow: value=>{allow=value;},
        close: async () => {
            await new Promise(resolve=>server.close(resolve));
            stubs.reverse().forEach(restore=>restore());
            for(const name of flagNames) {
                if(priorFlags[name] === undefined) delete process.env[name]; else process.env[name]=priorFlags[name];
            }
            delete require.cache[require.resolve("../../api/routes/stream/posts")];
            await mongoose.disconnect();
            await mongo.stop();
        },
    };
}

if (process.env.ABLEGOD_FIXTURE_FRONTEND) {
    makeFixture({requireToken:true,port:4191,frontendPath:process.env.ABLEGOD_FIXTURE_FRONTEND})
        .then(f=>{console.log("Isolated fixture ready on "+f.base);process.on("SIGTERM",()=>f.close().then(()=>process.exit(0)));})
        .catch(e=>{console.error(e);process.exitCode=1});
} else {
    test("identical retries return one saved post; changed retries cannot overwrite it", async t => {
        const f=await makeFixture({requireToken:true});t.after(()=>f.close());
        const url=f.base+"/__sandbox_api/stream/posts";
        const key=randomUUID(), content="An isolated reflection";
        const headers={"content-type":"application/json",authorization:"Bearer isolated-fixture"};
        const submit=(body,extra={})=>fetch(url,{method:"POST",headers:{...headers,...extra},body:JSON.stringify(body)});
        const body={title:content,content,post_submission_id:key};
        assert.equal((await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})).status,401);
        process.env.ABLEGOD_STREAM_PUBLISHING_ENABLED="false";
        const paused=await submit(body);
        assert.equal(paused.status,503);
        assert.equal((await paused.json()).code,"STREAM_PUBLISHING_PAUSED");
        process.env.ABLEGOD_STREAM_PUBLISHING_ENABLED="true";
        assert.equal((await submit({...body,circle_id:"private-circle"})).status,400);
        const responses=await Promise.all([submit(body),submit(body),submit(body)]);
        assert.deepEqual(responses.map(r=>r.status).sort(),[200,200,201]);
        const created=await Promise.all(responses.map(r=>r.json()));
        assert.equal(new Set(created.map(r=>r.post.id)).size,1);
        assert.equal(await f.StreamPost.countDocuments({author_user_id:"isolated-poster"}),1);
        assert.equal(created[0].post.submission_fingerprint,undefined);
        const savedId=created[0].post.id;
        const count=f.moderationCalls;
        f.setAllow(false);
        const replay=await submit({...body,metadata:{created_date_label:"another day"}});
        assert.equal(replay.status,200);
        assert.equal((await replay.json()).post.id,savedId);
        assert.equal(f.moderationCalls,count);
        const conflict=await submit({...body,content:"changed"});
        assert.equal(conflict.status,409);
        assert.equal((await conflict.json()).code,"STREAM_SUBMISSION_CONFLICT");
        const malformed=await submit({...body,post_submission_id:"bad-input"});
        assert.equal(malformed.status,400);
        f.setAllow(true);
        const separatelyScoped=await submit(body,{"x-fixture-account":"other"});
        assert.equal(separatelyScoped.status,201);
        assert.notEqual((await separatelyScoped.json()).post.id,savedId);
        const legacy=await submit({content:"No new key needed by legacy clients"});
        assert.equal(legacy.status,201);
        const retrieved=await fetch(url+"/"+savedId,{headers});
        assert.equal(retrieved.status,200);
        assert.equal((await retrieved.json()).post.content,content);
        const feed=await fetch(url+"?feed=explore",{headers});
        assert.equal((await feed.json()).posts.filter(p=>p.id===savedId).length,1);
    });
}
