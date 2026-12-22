const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const {studioRoutes} = require("../api/routes/studioDocuments");
const {validateAndRender, legacyToken} = require("../api/lib/studioDocument");
const BlogPost = require("../api/models/blog");
const id = "81";
const source = "<p>Old <em>draft</em></p>";
const document = (revision, blocks) => ({schemaVersion:1,documentId:id,revision,blocks});
const paragraph = (id, text) => ({id,type:"paragraph",data:{text}});
const starter = document(0,[paragraph("first","Initial draft")]);

test("render canonical HTML from safe semantic blocks; preserve supplied IDs and independent alt/caption", () => {
	const blocks = [
		paragraph("first",'Hello <b>friend</b>&nbsp;<u class="cdx-underline">U</u> <a href="https://example.com/a?b=1&amp;c=2">open</a>'),
		{id:"head",type:"header",data:{text:"Headline",level:2}},
		{id:"list",type:"list",data:{style:"ordered",meta:{start:4},items:[{content:"A",items:[{content:"Nested",items:[]}]}]}},
		{id:"image",type:"image",data:{file:{url:"/media/example.jpg"},alt:"",caption:"Caption"}},
		{id:"table",type:"table",data:{withHeadings:true,caption:"Table caption",content:[["Head"],["Cell"]]}},
		{id:"code",type:"code",data:{code:"<code> literal"}},
	];
	const actual = validateAndRender(document(0,blocks), id);
	assert.deepEqual(actual.document,document(1,blocks));
	assert.match(actual.content, /<strong>friend<\/strong>&nbsp;<u>U<\/u> <a href="https:\/\/example.com\/a\?b=1&amp;c=2">open<\/a>/);
	assert.match(actual.content, /<ol start="4"><li>A<ol><li>Nested<\/li><\/ol><\/li><\/ol>/);
	assert.match(actual.content, /alt=""><figcaption>Caption<\/figcaption>/);
	assert.match(actual.content, /<caption>Table caption<\/caption><thead><tr><th scope="col">Head<\/th>/);
	assert.match(actual.content, /<pre><code>&lt;code&gt; literal/);
});
test("unsupported input fails without producing partial canonical HTML", () => {
	assert.throws(() => validateAndRender(document(0,[paragraph("first","<b custom='x'>A</b>")]),id), /Unsupported/);
	assert.throws(() => validateAndRender(document(0,[paragraph("first","<a href='javascript:bad'>A</a>")]),id), /Unsafe/);
	assert.throws(() => validateAndRender(document(0,[{id:"raw",type:"raw",data:{html:"<p>Unrecognized</p>"}}]),id), /Unsupported block/);
	assert.throws(() => validateAndRender(document(0,[paragraph("dup","A"),paragraph("dup","B")]),id), /duplicate/);
	assert.throws(() => validateAndRender({...starter, documentId:"82"},id), /envelope/);
});
test("Mongoose hides private data from standard reads and JSON serialization", () => {
	const value = new BlogPost({id:81,content:source,studioOwnerId:"owner",studioDocument:starter,studioLegacyOriginal:{content:source}});
	for (const key of ["studioOwnerId","studioDocument","studioLegacyOriginal","studioRequestId","studioHistory","studioSavedAt"]) {
		assert.equal(BlogPost.schema.path(key).options.select,false);
		assert.equal(JSON.parse(JSON.stringify(value))[key],undefined);
	}
});
test("one loopback author Studio fixture: role/owner, disabled flag, immutable backup, CAS, no publish, no hidden payload", async (t) => {
	const post = {_id:"post-fixture",id:81,status:"draft",content:source,studioOwnerId:"owner"};
	const model = {
		findOne(query) {
			return {select() { return this; },async lean() {
				const statusMatches = typeof query.status === "string" ? query.status === post.status :
					query.status.$in.includes(post.status);
				const min = query["studioDocument.revision"]?.$gte ?? 0;
				return query.id === post.id && statusMatches && (post.studioDocument?.revision ?? 0) >= min ? structuredClone(post) : null;
			}};
		},
		async updateOne(match, update) {
			assert.ok(Object.keys(update).every(key => ["$set","$push"].includes(key)));
			assert.ok(!Object.hasOwn(update.$set,"status"));
			const revisionMatches = match.studioDocument ? post.studioDocument === undefined :
				match["studioDocument.revision"] === post.studioDocument?.revision;
			if (match._id !== post._id || match.status !== post.status ||
				(match.studioOwnerId && match.studioOwnerId !== post.studioOwnerId) ||
				!revisionMatches || match.content.$eq !== post.content) return {matchedCount:0};
			Object.assign(post, structuredClone(update.$set));
			if (update.$push) {
				post.studioHistory = [...(post.studioHistory ?? []),...structuredClone(update.$push.studioHistory.$each)]
					.slice(update.$push.studioHistory.$slice);
			}
			return {matchedCount:1};
		}
	};
	const actors = {owner:{role:"author",id:"owner"}, other:{role:"author",id:"other"}, admin:{role:"admin",id:"admin"}};
	const app = express();
	app.use(express.json());
	app.use("/api/posts", studioRoutes(model, [(req,res,next) => {
		const actor = actors[req.header("X-Test-Role")];
		if (!actor) return res.sendStatus(401);
		req.auth = {user:actor};
		next();
	}]));
	const server = await new Promise(resolve => { const socket=app.listen(0,"127.0.0.1",() => resolve(socket)); });
	t.after(() => { delete process.env.AUTHOR_STUDIO_DOCUMENTS; return new Promise(resolve => server.close(resolve)); });
	const endpoint = "http://127.0.0.1:" + server.address().port + "/api/posts/81/studio";
	const fetchRole = (role, body, action = "") => fetch(endpoint + action,{
		method:body ? (action ? "POST" : "PUT") : "GET", headers:{"X-Test-Role":role,"Content-Type":"application/json"},
		...(body ? {body:JSON.stringify(body)} : {}),
	});
	assert.equal((await fetchRole("owner")).status,404);
	process.env.AUTHOR_STUDIO_DOCUMENTS="1";
	assert.equal((await fetchRole("guest")).status,401);
	assert.equal((await fetchRole("other")).status,404);
	const response = await fetchRole("owner");
	assert.equal(response.headers.get("Cache-Control"),"private, no-store");
	const opened = await response.json();
	assert.deepEqual(opened,{id:81, document:null,content:source,legacyToken:legacyToken(post)});
	assert.equal(post.studioDocument,undefined,"opening a legacy draft must not migrate it");
	assert.equal((await fetchRole("owner",{document:starter,legacyToken:"stale"})).status,409);
	const originalOwner = post.studioOwnerId;
	delete post.studioOwnerId;
	assert.equal((await fetchRole("owner")).status,404);
	assert.equal((await fetchRole("admin")).status,200);
	post.studioOwnerId = originalOwner;
	const saved = await fetchRole("owner",{document:starter,legacyToken:opened.legacyToken,
		content:"client data must be ignored",status:"published",newsletter:true});
	assert.equal(saved.status,200);
	assert.deepEqual(await saved.json(),{id:81, document:document(1,starter.blocks),content:"<p>Initial draft</p>"});
	assert.equal(post.status,"draft");
	const candidates = ["First edit","Second edit"];
	const results = await Promise.all(candidates.map(text => fetchRole("owner",{document:document(1,[paragraph("first",text)])})));
	assert.deepEqual(results.map(result => result.status).sort(),[200,409]);
	assert.equal(post.studioDocument.revision,2);
	assert.deepEqual(post.studioLegacyOriginal,{content:source});
	assert.equal((await fetchRole("owner",{document:starter,legacyToken:opened.legacyToken})).status,409);
	assert.equal((await fetchRole("owner",{document:document(2,[{id:"raw",type:"raw",data:{html:"<p>Unsupported</p>"}}])})).status,422);
	assert.equal(post.studioDocument.revision,2);
	const snippets = await (await fetchRole("owner",null,"/revisions")).json();
	assert.deepEqual(snippets.revisions.map(entry=>entry.revision),[1]);
	assert.equal(snippets.revisions[0].document,undefined);
	assert.equal(snippets.revisions[0].content,undefined);
	assert.equal((await fetchRole("other",{revision:2,restoreRevision:1},"/restore")).status,404);
	const restored = await fetchRole("owner",{revision:2,restoreRevision:1},"/restore");
	assert.equal(restored.status,200);
	assert.deepEqual(await restored.json(),{id:81,document:document(3,starter.blocks),content:"<p>Initial draft</p>"});
	assert.equal((await fetchRole("owner",{revision:2,restoreRevision:1},"/restore")).status,409);
	assert.equal(post.studioHistory.find(entry=>entry.revision===1).document.blocks[0].data.text,"Initial draft");
	for (let revision=3; revision <= 25; revision++) {
		assert.equal((await fetchRole("owner",{document:document(revision,[paragraph("first","R"+revision)])})).status,200);
	}
	assert.equal(post.studioHistory.length,20);
	assert.equal(post.studioHistory[0].revision,6);
	assert.equal((await fetchRole("owner",{revision:26,restoreRevision:1},"/restore")).status,404);
	post.status="pending_review";
	assert.equal((await fetchRole("owner")).status,404);
	assert.equal((await fetchRole("owner", {document:document(26,starter.blocks)})).status,404);
	assert.equal((await fetchRole("admin")).status,200);
	assert.equal((await fetchRole("admin",{document:document(26,starter.blocks),status:"published",newsletter:true})).status,200);
	assert.equal(post.status,"pending_review");
	post.status="published";
	assert.equal((await fetchRole("owner")).status,200);
	assert.equal((await fetchRole("other")).status,404);
	assert.equal((await fetchRole("admin",{document:document(27,starter.blocks)})).status,404);
	assert.equal((await fetchRole("admin",{revision:27,restoreRevision:25},"/restore")).status,404);
	const current = {document:document(27,[paragraph("first","Confirmed live edit")]),expectedRevision:27};
	assert.equal((await fetchRole("owner",current,"/update-published")).status,422);
	assert.equal((await fetchRole("other",{...current,confirmLive:true},"/update-published")).status,404);
	assert.equal((await fetchRole("owner",{...current,confirmLive:true,metadata:{status:"draft"}},"/update-published")).status,422);
	assert.equal((await fetchRole("owner",{...current,confirmLive:true,status:"draft",newsletter:true},"/update-published")).status,200);
	assert.equal(post.status,"published");
	assert.equal(post.content,"<p>Confirmed live edit</p>");
	assert.equal(post.studioDocument.revision,28);
	assert.equal((await fetchRole("owner",{...current,confirmLive:true},"/update-published")).status,409);
});

test("featured and inline image details use durable URLs, decorative alt empty and separate captions", () => {
	const {normalizeDraftMetadata} = require("../api/lib/studioDocument");
	assert.deepEqual(normalizeDraftMetadata({title:" Working title ",image:"/media/real.jpg",featuredImageMeta:{alt:"ignored",caption:"kept",decorative:true}},true),
		{title:"Working title",image:"/media/real.jpg",featuredImageMeta:{alt:"",caption:"kept",decorative:true}});
	for (const image of ["blob:https://example.com/x","data:image/x","/media/x?X-Amz-Signature=temporary","https://example.com/image?token=temporary"]) {
		assert.throws(() => normalizeDraftMetadata({image},false));
	}
	const draft = document(0,[{id:"image",type:"image",data:{url:"/media/i.jpg",alt:"ignore",caption:"kept",decorative:true}}]);
	assert.match(validateAndRender(draft,id).content, /alt=""><figcaption>kept<\/figcaption>/);
});
test("new Studio draft is explicit, create-once on duplicate flight, scoped to owner and never publishes", async (t) => {
	const posts = new Map();
	const model = {
		findOne(query) {
			return {select() {return this;},async lean() {
				const post=posts.get(query.id);
				return post && (!query.status || query.status === post.status) ? structuredClone(post) : null;
			}};
		},
		async create(payload) {
			if (posts.has(payload.id)) throw Object.assign(new Error("duplicate"),{code:11000});
			posts.set(payload.id,structuredClone(payload));
		},
	};
	const app = express();
	app.use(express.json());
	app.use("/api/posts", studioRoutes(model, [(req,res,next) => {
		req.auth = {user:{role:"author",id:req.header("X-Test-Role")}};
		next();
	}]));
	const server = await new Promise(resolve => { const socket=app.listen(0,"127.0.0.1",() => resolve(socket)); });
	t.after(() => { delete process.env.AUTHOR_STUDIO_DOCUMENTS; return new Promise(resolve => server.close(resolve)); });
	process.env.AUTHOR_STUDIO_DOCUMENTS="1";
	const endpoint="http://127.0.0.1:"+server.address().port+"/api/posts/studio";
	const newId="4000000000000123";
	const params={
		document:{...starter,documentId:newId},requestId:"stable-attempt-12",
		metadata:{title:"Safe new draft",featuredImageMeta:{alt:"will clear",caption:"Keep this",decorative:true}},
		status:"published",newsletter:true,studioOwnerId:"other"
	};
	const send = (owner, body = params) => fetch(endpoint,{
		method:"POST", headers:{"X-Test-Role":owner,"Content-Type":"application/json"},body:JSON.stringify(body),
	});
	assert.equal((await send("owner",{...params,document:starter})).status,422);
	assert.equal((await send("owner",{...params,metadata:{title:"test",status:"published"}})).status,422);
	assert.equal(posts.size,0);
	const created=await Promise.all([send("owner"),send("owner")]);
	assert.deepEqual(created.map(value=>value.status).sort(),[200,201]);
	const bodies=await Promise.all(created.map(value=>value.json()));
	assert.equal(bodies.every(body=>body.document.revision===1),true);
	assert.equal(bodies.filter(body=>body.replayed).length,1);
	assert.equal(posts.size,1);
	const saved=posts.get(Number(newId));
	assert.equal(saved.status,"draft");
	assert.equal(saved.studioOwnerId,"owner");
	assert.deepEqual(saved.featuredImageMeta,{alt:"",caption:"Keep this",decorative:true});
	assert.equal(saved.newsletter,undefined);
	assert.equal((await send("other")).status,409);
	assert.equal((await send("owner",{...params,requestId:"other-attempt-id"})).status,409);
	const different=await send("owner",{...params,metadata:{title:"Should not overwrite existing"}});
	assert.equal(different.status,200);
	assert.equal(saved.title,"Safe new draft");
});

test("real Mongoose query casting preserves private history bound and CAS predicate", async () => {
	const oid = new mongoose.Types.ObjectId();
	const original = BlogPost.collection.updateOne;
	let call;
	try {
		BlogPost.collection.updateOne = async (filter, update, options) => {
			call = {filter,update,options};
			return {matchedCount:1,modifiedCount:1};
		};
		const result = await BlogPost.updateOne({
			_id:oid.toHexString(),studioOwnerId:"owner",status:"pending_review",
			"studioDocument.revision":2,content:{$eq:"<p>Old</p>"},
		},{
			$set:{content:"<p>Initial draft</p>",studioDocument:document(3,starter.blocks),studioSavedAt:new Date()},
			$push:{studioHistory:{$each:[{revision:2,savedAt:null,document:document(2,starter.blocks)}],$slice:-20}},
		},{runValidators:true});
		assert.equal(result.matchedCount,1);
		assert.ok(call.filter._id.equals(oid));
		assert.equal(call.filter["studioDocument.revision"],2);
		assert.equal(call.filter.status,"pending_review");
		assert.equal(call.update.$push.studioHistory.$slice,-20);
		assert.equal(call.update.$push.studioHistory.$each[0].revision,2);
		assert.equal(call.update.$push.studioHistory.$each[0].document.blocks[0].id,"first");
		assert.equal(call.update.$set.studioDocument.revision,3);
		assert.equal(call.update.$set.status,undefined);
	} finally { BlogPost.collection.updateOne = original; }
});

test("ordinary review/publish transitions require exact acknowledged Studio revision, not matching HTML", async (t) => {
	const Module = require("node:module");
	const canonical = {_id:"typed",id:81,status:"draft",content:"<p>Author’s unchanged text</p>",studioOwnerId:"owner",studioDocument:document(3,starter.blocks)};
	const legacy = {_id:"legacy",id:82,status:"draft",content:"<p>Legacy</p>"};
	const models = new Map([[81,canonical],[82,legacy]]);
	const counts = {updates:0, subscriberReads:0, mails:0};
	const fakeBlog = {
		findOne(query) { return {async select() { return models.get(query.id) || null; }}; },
		async findOneAndUpdate(match,update) {
			counts.updates++;
			const record = [...models.values()].find(item => item._id === match._id);
			assert.equal(match.status.$eq,record.status);
			assert.equal(match["studioDocument.revision"],record.studioDocument?.revision);
			assert.equal(Object.hasOwn(update.$set,"studioExpectedRevision"),false);
			Object.assign(record,update.$set);
			if (record.studioDocument) record.studioDocument.revision += update.$inc["studioDocument.revision"];
			return record;
		},
	};
	const setActor = (req,res,next) => { req.auth={user:{role:"author",id:"owner"}}; next(); };
	const original = Module._load;
	let blog;
	try {
		Module._load = function (name, parent, ...args) {
			if (parent?.filename?.endsWith("/api/routes/blog.js")) {
				if (name === "../models/blog") return fakeBlog;
				if (name === "../models/subscriber") return {async find() {counts.subscriberReads++; return [];}};
				if (name === "../../utils/mailer") return {async sendNewsletterEmail() {counts.mails++;}};
				if (name === "../middleware/auth") return {authenticateOptional:setActor,requireAdminOrAuthor:[setActor]};
			}
			return original.call(this,name,parent,...args);
		};
		blog = require("../api/routes/blog");
	} finally { Module._load=original; }
	const app = express();
	app.use(express.json());
	app.use("/api/posts",blog);
	const server = await new Promise(resolve => { const socket=app.listen(0,"127.0.0.1",() => resolve(socket)); });
	t.after(() => new Promise(resolve => server.close(resolve)));
	const endpoint="http://127.0.0.1:"+server.address().port+"/api/posts/";
	const put = (id,body) => fetch(endpoint+id,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
	const review = {status:"pending_review",content:canonical.content};
	for (const bad of [undefined,2,"3"]) {
		const response = await put(81,{...review,studioExpectedRevision:bad});
		assert.equal(response.status,409);
		assert.equal((await response.json()).code,"STUDIO_REVISION_CONFLICT");
	}
	assert.equal(canonical.status,"draft");
	assert.equal(counts.updates,0);
	assert.equal((await put(81,{...review,studioExpectedRevision:3})).status,200);
	assert.equal(canonical.status,"pending_review");
	assert.equal(canonical.studioDocument.revision,4);
	const publish = {status:"published",content:canonical.content};
	assert.equal((await put(81,{...publish,studioExpectedRevision:3})).status,409);
	assert.equal((await put(81,publish)).status,409);
	assert.equal(counts.subscriberReads,0, "a stale approval must not reach the newsletter branch");
	assert.equal((await put(81,{...publish,studioExpectedRevision:4})).status,200);
	assert.equal(canonical.status,"published");
	assert.equal(canonical.studioDocument.revision,5);
	assert.equal(counts.subscriberReads,1, "valid ordinary publication retains its existing newsletter trigger");
	assert.equal(counts.mails,0, "no real trips or subscribers in fixture");
	assert.equal((await put(82,{status:"pending_review"})).status,200,"untyped legacy remains unchanged");
	assert.equal(legacy.status,"pending_review");
});
