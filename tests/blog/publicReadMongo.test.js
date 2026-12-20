const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
const BlogPost = require("../../api/models/blog");
const { startBlogReadFixture } = require("../fixtures/blogReadApp");

test("publication filters run in a real, isolated MongoDB", async () => {
	const db = await MongoMemoryServer.create({ instance: { ip:"127.0.0.1", args:["--nounixsocket"] } });
	try {
		await mongoose.connect(db.getUri("published_blog_fixture"));
		await BlogPost.insertMany([
			{ id:81, title:"Faith Reflection", status:"published", tags:["Faith"], subcategory:"journal", content:"Published fixture" },
			{ id:82, title:"Faith Reflection", status:"draft", tags:["Draft fixture"], subcategory:"journal" },
			{ id:83, title:"Faith Reflection", status:"pending_review", tags:["Review fixture"], subcategory:"journal" },
		]);
		const api = request(startBlogReadFixture(BlogPost));
		assert.deepEqual((await api.get("/api/posts").query({q:"Faith"}).expect(200)).body.map(row => row.id), [81]);
		assert.deepEqual((await api.get("/api/posts/tags/faith").expect(200)).body.map(row => row.id), [81]);
		assert.deepEqual((await api.get("/api/posts/tags").expect(200)).body, ["Faith"]);
		assert.deepEqual((await api.get("/api/posts/subcategory/journal").expect(200)).body.map(row => row.id), [81]);
		const article = await api.get("/api/posts/81").expect(200);
		assert.equal(article.body._id, undefined);
		assert.equal(article.body.__v, undefined);
		await api.get("/api/posts/83").expect(404);
		const review = await api.get("/api/posts/82").set("X-Test-Role", "admin").expect(200);
		assert.equal(review.body.status, "draft");
	} finally {
		await mongoose.disconnect();
		await db.stop();
	}
});
