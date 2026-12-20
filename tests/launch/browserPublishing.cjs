/**
 * Browser to real Stream API smoke test. Requires a disposable mongod and a local
 * frontend build with Stream publishing on, optional AI tools off, and
 * VITE_API_URL=/__sandbox_api.
 * No production URLs, accounts, posts or model credentials are used.
 */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || "playwright-core");
const path = require("node:path");

async function run() {
    const { MONGOMS_SYSTEM_BINARY, QA_STREAM_DIST, QA_CHROMIUM_PATH } = process.env;
    assert.ok(MONGOMS_SYSTEM_BINARY && QA_STREAM_DIST, "Set MONGOMS_SYSTEM_BINARY and QA_STREAM_DIST");
    const secret = "browser-smoke-synthetic-jwt";
    const testReplyVisibility = process.env.QA_STREAM_REPLY_VISIBILITY === "1";
    Object.assign(process.env, { JWT_SECRET: secret, ABLEGOD_AI_ENABLED: "false", ABLEGOD_STREAM_MODERATION_ENABLED: "true",
        ABLEGOD_STREAM_PUBLISHING_ENABLED: "true", ABLEGOD_STREAM_REPLY_VISIBILITY_ENABLED:testReplyVisibility?"true":"false", MONGOMS_RUNTIME_DOWNLOAD: "false" });
    const mongo = await MongoMemoryServer.create({
        binary: {systemBinary:MONGOMS_SYSTEM_BINARY}, instance:{args:["--nounixsocket"]},
    });
    let browser, server;
    const restorePost = axios.post;
    try {
        await mongoose.connect(mongo.getUri("browser_stream_smoke"));
        const User = require("../../api/models/user");
        const StreamPost = require("../../api/models/streamPost");
        const accounts = [
            { id:"fixture-smoke-writer", username:"fixturewriter", email:"writer@example.invalid", name:"Fixture Writer" },
            { id:"fixture-smoke-reader", username:"fixturereader", email:"reader@example.invalid", name:"Fixture Reader" },
        ].map(account=>({...account,role:"user",status:"active",
            capabilities:["stream:read","stream:create","stream:reply","post:interact"]}));
        await User.create([...accounts, {id:"fixture-smoke-admin",username:"fixtureadmin",email:"admin@example.invalid",
            role:"admin",status:"active",ai_settings:{openai_key:"fixture-not-a-provider-key"},createdAt:"2026-01-01"}]);
        let provider = "reject";
        let moderationCalls = 0;
        axios.post = async url => {
            assert.equal(url, "https://api.openai.com/v1/chat/completions");
            moderationCalls++;
            if (provider === "offline") throw new Error("Synthetic moderation outage");
            return {data:{choices:[{message:{content:JSON.stringify({is_worthy:provider==="allow",reason:"Synthetic verdict"})}}]}};
        };
        const app = express();
        app.use(express.json());
        app.post("/__sandbox_api/auth/login",(req,res)=>{
            const account = accounts.find(candidate => candidate.email === req.body.email);
            if (!account || req.body.password !== "fixture-local-password") return res.sendStatus(401);
            return res.json({success:true,user:account,token:jwt.sign({sub:account.id,capabilities:account.capabilities},secret)});
        });
        app.get("/__sandbox_api/auth/me",(req,res)=>{
            const token = req.get("authorization")?.slice(7);
            if (!token) return res.sendStatus(401);
            const account = accounts.find(candidate=>candidate.id===jwt.verify(token,secret).sub);
            return res.json({success:true,user:account});
        });
        app.use("/__sandbox_api/stream",require("../../api/routes/stream")(null));
        app.use("/__sandbox_api",(_req,res)=>res.json({}));
        app.use(express.static(path.resolve(QA_STREAM_DIST)));
        app.get(/.*/,(_req,res)=>res.sendFile(path.resolve(QA_STREAM_DIST,"index.html")));
        server = await new Promise(resolve=>{const listener=app.listen(0,"127.0.0.1",()=>resolve(listener));});
        const origin = "http://127.0.0.1:"+server.address().port;
        browser = await chromium.launch({headless:true, executablePath:QA_CHROMIUM_PATH,args:["--no-sandbox","--disable-dev-shm-usage"]});
        const openMember = async (account,viewport) => {
            const context = await browser.newContext({viewport,reducedMotion:"reduce",serviceWorkers:"block"});
            await context.route("**/*", route => {
                const url = new URL(route.request().url());
                return url.origin === origin ? route.continue() : route.abort();
            });
            const page = await context.newPage();
            page.setDefaultTimeout(15000);
            await page.goto(origin+"/user");
            await page.locator("#email:visible").fill(account.email);
            await page.locator("#password:visible").fill("fixture-local-password");
            await page.getByRole("button",{name:/^sign in$/i}).filter({visible:true}).first().click();
            await page.waitForURL("**/user");
            return page;
        };
        const writer = await openMember(accounts[0],{width:390,height:844});
        await writer.getByRole("button",{name:"Compose",exact:true}).filter({visible:true}).first().click();
        const composer = writer.getByRole("dialog",{name:"Stream Composer"});
        const reflection = "Synthetic browser-to-database reflection.";
        const composerEditor = composer.getByRole("textbox",{name:"Post text"});
        await composerEditor.fill(reflection);
        const publish = composer.getByRole("button",{name:"Post to Stream",exact:true});
        await publish.click();
        await composer.getByRole("alert").filter({hasText:"needs a revision"}).waitFor();
        assert.equal(await StreamPost.countDocuments({content:reflection}),0);
        provider = "offline";
        await publish.click();
        await composer.getByRole("alert").filter({hasText:/Couldn’t post|wasn’t published/}).waitFor();
        assert.equal(await composerEditor.inputValue(),reflection);
        assert.equal(await StreamPost.countDocuments({content:reflection}),0);
        provider = "allow";
        await publish.click();
        await composer.waitFor({state:"hidden"});
        const record = await StreamPost.findOne({content:reflection});
        assert.equal(record?.status,"published");
        assert.equal(moderationCalls,3);
        const reader = await openMember(accounts[1],{width:1280,height:900});
        const card = reader.locator('[data-stream-post-id="'+record.id+'"]').first();
        await card.getByText(reflection,{exact:true}).waitFor();
        await card.getByRole("button",{name:/Reply to post by/}).click();
        const thread = reader.getByRole("dialog",{name:"Thread",exact:true});
        await thread.getByRole("textbox",{name:"Reply text"}).fill("Synthetic reply from a different account.");
        await thread.getByRole("button",{name:"Reply",exact:true}).click();
        await thread.getByRole("status").filter({hasText:"Reply sent."}).waitFor();
        await thread.getByRole("button",{name:"Reply options",exact:true}).click();
        await thread.getByRole("button",{name:"Edit",exact:true}).click();
        await thread.getByRole("textbox",{name:"Edit reply text"}).fill("Edited by the original reply author.");
        await thread.getByRole("button",{name:"Save",exact:true}).click();
        await thread.getByRole("status").filter({hasText:"Reply updated."}).waitFor();
        const persisted = await require("../../api/models/streamReply").findOne({
            post_id:record.id,content:"Edited by the original reply author.",
        });
        assert.equal(persisted?.author_user_id,accounts[1].id);
        await writer.reload();
        const writerCard = writer.locator('[data-stream-post-id="'+record.id+'"]').first();
        await writerCard.getByRole("button",{name:/Reply to post by/}).click();
        const writerThread = writer.getByRole("dialog",{name:"Thread",exact:true});
        const replyRow = writerThread.locator('[data-stream-reply-id="'+persisted.id+'"]');
        await replyRow.getByRole("button",{name:"Reply options",exact:true}).click();
        await replyRow.getByRole("button",{name:"Report reply",exact:true}).click();
        const report = writer.getByRole("dialog",{name:"Report reply",exact:true});
        await report.getByRole("radio",{name:"Spam or scam"}).check();
        await report.getByRole("button",{name:"Send report",exact:true}).click();
        await writer.getByRole("dialog",{name:"Report sent",exact:true}).getByRole("button",{name:"Done",exact:true}).click();
        const reported = await require("../../api/models/streamReply").findOne({id:persisted.id});
        assert.equal(reported.metadata.moderation_status,"review");
        await writerThread.getByText("Edited by the original reply author.",{exact:true}).waitFor();
        if (testReplyVisibility) {
            await replyRow.getByRole("button",{name:"Reply options",exact:true}).click();
            await replyRow.getByRole("button",{name:"Hide reply",exact:true}).click();
            const hidden = writerThread.getByRole("button",{name:/^Hidden replies/});
            await hidden.waitFor();
            assert.equal((await require("../../api/models/streamReply").findOne({id:persisted.id})).hidden_by_post_author,true);
            await reader.reload();
            const readerThread = reader.getByRole("dialog",{name:"Thread",exact:true});
            const readerHidden = readerThread.getByRole("button",{name:/^Hidden replies/});
            await readerHidden.waitFor();
            assert.equal(await readerThread.getByText("Edited by the original reply author.",{exact:true}).isVisible(),false);
            await readerHidden.click();
            await readerThread.getByText("Edited by the original reply author.",{exact:true}).waitFor();
            assert.equal(await readerThread.getByRole("button",{name:"Unhide reply",exact:true}).count(),0);
            await writerThread.getByRole("button",{name:"Undo",exact:true}).click();
            await writerThread.getByText("Edited by the original reply author.",{exact:true}).waitFor();
            const restored = await require("../../api/models/streamReply").findOne({id:persisted.id});
            assert.equal(restored.hidden_by_post_author,false);
            assert.equal(restored.metadata.moderation_status,"review");
            console.log("PASS owner hides and undoes reply; a second account can reveal the branch but cannot manage it");
        }
        console.log("PASS browser→Stream HTTP→disposable Mongo: reject/outage preserve draft, retry publishes, second member reads/replies/edits; private report reaches review");
    } finally {
        axios.post=restorePost;
        if (browser) await browser.close();
        if (server) await new Promise(resolve=>server.close(resolve));
        await mongoose.disconnect();
        await mongo.stop();
    }
}
test("Stream browser to database with a stubbed moderation provider", run);
