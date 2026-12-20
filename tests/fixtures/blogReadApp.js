const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const express = require("express");
const policy = require("../../api/lib/blogReadPolicy");

const records = [
	{id: 811, title: "Reflection: Faith", content: "<p>Published writing.</p>", excerpt: "A public fixture", status: "published", tags: ["Faith", "Reflection"], subcategory: "journal", comments: [], downloads: 2, internalEditorialNote: "fixture-only"},
	{id: 812, title: "Reflection for review", content: "<p>Review writing.</p>", status: "pending_review", tags: ["Faith", "Review-only"], subcategory: "journal", comments: []},
	{id: 813, title: "Reflection draft", content: "<p>Draft writing.</p>", status: "draft", tags: ["Faith", "Draft-only"], subcategory: "journal", comments: []},
	{id: 814, title: "Reflection on Rest", content: "<p>Published writing.</p>", excerpt: "Another public fixture", status: "published", tags: ["rest"], subcategory: "journal", comments: []},
];

function matches(row, filter) {
	return Object.entries(filter).every(([key, val]) => {
		if (key === "$or") return val.some(condition => matches(row, condition));
		if (val && typeof val === "object" && val.$regex) {
			const re = new RegExp(val.$regex, val.$options);
			return (Array.isArray(row[key]) ? row[key] : [row[key]]).some(value => re.test(value ?? ""));
		}
		return row[key] === val;
	});
}

function project(row, fields) {
	if (!row || !fields) return row || null;
	const allowed = new Set(fields.split(/\s+/).filter(field => !field.startsWith("-")));
	return Object.fromEntries(Object.entries(row).filter(([field]) => allowed.has(field)));
}

// Mount the real read routes with a synthetic database and a test-only role adapter.
// No production middleware is replaced, and writing/newsletter operations are not exercised.
function startBlogReadFixture(model) {
	const BlogPost = model || {
		find: async (filter, fields) => records.filter(row => matches(row, filter)).map(row => project(row, fields)),
		findOne: async (filter, fields) => project(records.find(row => matches(row, filter)), fields),
		distinct: async (key, filter = {}) => [...new Set(records.filter(row => matches(row, filter)).flatMap(row => row[key] || []))],
	};
	const fakeAuth = {
		authenticateOptional(req, _, next) {
			const role = req.get("X-Test-Role");
			if (role) req.auth = { user: { id: "fixture-user", role } };
			next();
		},
		requireAdminOrAuthor: [(_, res) => res.sendStatus(405)],
	};
	const filename = path.resolve(__dirname, "../../api/routes/blog.js");
	const holder = { exports: {} };
	const requireFixture = name => {
		switch (name) {
			case "express": return express;
			case "../models/blog": return BlogPost;
			case "../models/subscriber": return {};
			case "../../utils/mailer": return {sendNewsletterEmail: () => { throw Error("No mail during a read fixture"); }};
			case "../middleware/auth": return fakeAuth;
			case "../lib/blogReadPolicy": return policy;
			default: throw Error("Unconfigured fixture module");
		}
	};
	const evaluate = new vm.Script("(function(require,module,exports){" + fs.readFileSync(filename,"utf8") + "\n})", {filename});
	evaluate.runInThisContext()(requireFixture,holder,holder.exports);
	const app = express();
	app.use("/api/posts", holder.exports);
	return app;
}
module.exports = {startBlogReadFixture};
