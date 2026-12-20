const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryServer } = require("mongodb-memory-server");

const binary = process.env.MONGOMS_SYSTEM_BINARY;
test("only the thread owner can change reply visibility without removing content", {
    skip: binary ? false : "Set MONGOMS_SYSTEM_BINARY to a trusted local binary.",
}, async t => {
    const secret = "synthetic-reply-visibility-secret";
    const names = ["JWT_SECRET","MONGOMS_RUNTIME_DOWNLOAD","ABLEGOD_STREAM_REPLY_VISIBILITY_ENABLED"];
    const previous = Object.fromEntries(names.map(name => [name,process.env[name]]));
    Object.assign(process.env,{JWT_SECRET:secret,MONGOMS_RUNTIME_DOWNLOAD:"false"});
    delete process.env.ABLEGOD_STREAM_REPLY_VISIBILITY_ENABLED;
    t.after(() => {
        for (const [key,value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const mongo = await MongoMemoryServer.create({binary:{systemBinary:binary},instance:{args:["--nounixsocket"]}});
    t.after(async()=>{await mongoose.disconnect();await mongo.stop();});
    await mongoose.connect(mongo.getUri("reply_visibility_fixture"));
    const User = require("../../api/models/user");
    const Post = require("../../api/models/streamPost");
    const Reply = require("../../api/models/streamReply");
    const Report = require("../../api/models/streamReport");
    const Action = require("../../api/models/streamModerationAction");
    const Notification = require("../../api/models/notification");
    const postId = "fixture-post", owner = "fixture-owner", writer = "fixture-writer", staff = "fixture-staff";
    await User.create([owner,writer,staff].map(id=>({id,username:id,role:id===staff?"admin":"user",status:"active"})));
    await Post.create({id:postId,author_user_id:owner,title:"Fixture thread",status:"published"});
    await Reply.create([
        {id:"public",post_id:postId,author_user_id:writer,content:"Original reply",like_count:4,status:"published"},
        {id:"own",post_id:postId,author_user_id:owner,content:"Owner reply",status:"published"},
        {id:"staff-hidden",post_id:postId,author_user_id:writer,content:"Staff restricted",status:"blocked"},
    ]);
    const app = express();
    app.use(express.json());
    app.use("/api/stream",require("../../api/routes/stream")(null));
    const auth = (req, viewer) => req.set("Authorization","Bearer "+jwt.sign({
        sub:viewer,capabilities:["stream:read","stream:reply",...(viewer===staff?["stream:moderate"]:[])],
    },secret));
    const toggle = (id, viewer, hidden) => auth(request(app).patch("/api/stream/posts/"+postId+"/replies/"+id+"/visibility"),viewer).send({hidden});
    const read = viewer => auth(request(app).get("/api/stream/posts/"+postId+"/replies"),viewer);
    assert.equal((await toggle("public",owner,true)).body.code,"STREAM_REPLY_VISIBILITY_DISABLED");
    assert.equal(Object.hasOwn((await read(writer)).body.replies.find(reply=>reply.id==="public"),"hidden_by_post_author"),false);
    process.env.ABLEGOD_STREAM_REPLY_VISIBILITY_ENABLED="true";
    assert.equal((await toggle("public",owner,"true")).status,400);
    assert.equal((await toggle("public",writer,true)).status,403);
    assert.equal((await toggle("public",staff,true)).status,403);
    assert.equal((await toggle("own",owner,true)).status,409);
    assert.equal((await toggle("staff-hidden",owner,false)).status,409);
    const hidden = await toggle("public",owner,true);
    assert.equal(hidden.status,200,JSON.stringify(hidden.body));
    assert.equal(hidden.body.reply.hidden_by_post_author,true);
    assert.equal(hidden.body.reply.content,"Original reply");
    assert.equal(hidden.body.reply.like_count,4);
    assert.equal((await Reply.findOne({id:"public"})).status,"published");
    const reading = await read(writer);
    assert.equal(reading.body.replies.find(reply=>reply.id==="public").hidden_by_post_author,true);
    assert.equal(reading.body.replies.some(reply=>reply.id==="staff-hidden"),false);
    assert.equal((await toggle("public",owner,true)).body.reply.hidden_by_post_author,true,"repeat runs are idempotent");
    assert.equal((await toggle("public",owner,false)).body.reply.hidden_by_post_author,false);
    assert.equal((await read(writer)).body.replies.find(reply=>reply.id==="public").hidden_by_post_author,false);
    assert.equal(await Report.countDocuments(),0);
    assert.equal(await Action.countDocuments(),0);
    assert.equal(await Notification.countDocuments(),0);
});
