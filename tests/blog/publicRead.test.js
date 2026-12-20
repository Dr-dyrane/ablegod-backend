const assert = require("node:assert/strict");
const test = require("node:test");
const request = require("supertest");
const {startBlogReadFixture} = require("../fixtures/blogReadApp");

const api = request(startBlogReadFixture());
const sortedIds = response => response.body.map(row => row.id).sort((a,b) => a-b);

test("public journal and signed-in reader listings show published records only", async () => {
	for (const role of [null, "user"]) {
		const req = api.get("/api/posts").query({q:"Reflection"});
		if (role) req.set("X-Test-Role",role);
		const result = await req.expect(200);
		assert.deepEqual(sortedIds(result), [811,814]);
		assert.equal(result.body[0].internalEditorialNote, undefined);
		assert.match(result.headers.vary, /Authorization/i);
		assert.match(result.headers["cache-control"], /no-store/);
	}
});

test("authorized review still works and can opt into public-only results", async () => {
	for (const role of ["admin","author"]) {
		const review = await api.get("/api/posts").set("X-Test-Role",role).expect(200);
		assert.ok(sortedIds(review).includes(812));
		const preview = await api.get("/api/posts").query({status:"published"}).set("X-Test-Role",role).expect(200);
		assert.deepEqual(sortedIds(preview),[811,814]);
		const draft = await api.get("/api/posts/813").set("X-Test-Role",role).expect(200);
		assert.equal(draft.body.status,"draft");
	}
});

test("public topic discovery, subcategories, and exact tag results share the publication boundary", async () => {
	const topic = await api.get("/api/posts/tags/faith").expect(200);
	assert.deepEqual(sortedIds(topic),[811]);
	const tags = await api.get("/api/posts/tags").expect(200);
	assert.deepEqual(tags.body.sort(),["Faith","Reflection","rest"].sort());
	const category = await api.get("/api/posts/subcategory/journal").expect(200);
	assert.deepEqual(sortedIds(category),[811,814]);
	await api.get("/api/posts/811").expect(200);
	await api.get("/api/posts/812").expect(404);
	await api.get("/api/posts/813/comments").expect(404);
	await api.get("/api/posts/813/downloads").expect(404);
});
