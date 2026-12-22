// The browser is not a publication boundary. Apply visibility in the database query.
const PUBLIC_BLOG_FIELDS = "id title excerpt content category subcategory date readTime comments image featuredImageMeta videoUrl author status likes downloads tags -_id";
const PUBLISHED = Object.freeze({ status: "published" });
const MAX_QUERY_LENGTH = 160;
const MAX_TAG_LENGTH = 80;

const literalPattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function blogReadScope(req, res) {
	res.vary("Authorization");
	res.set("Cache-Control", "private, no-store");
	const role = req.auth?.user?.role;
	const explicitPublic = req.query?.status === "published" || req.query?.audience === "public";
	const staff = !explicitPublic && (role === "admin" || role === "author");
	return staff ? { filter: {}, select: null } : { filter: { ...PUBLISHED }, select: PUBLIC_BLOG_FIELDS };
}

function readSearchText(value) {
	if (value === undefined) return "";
	if (typeof value !== "string" || value.trim().length > MAX_QUERY_LENGTH) return null;
	return value.trim();
}

function readTagFilter(value) {
	if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_TAG_LENGTH) return null;
	return { tags: { $regex: "^" + literalPattern(value.trim()) + "$", $options: "i" } };
}

function keywordFilter(query) {
	if (!query) return {};
	const pattern = literalPattern(query);
	return { $or: ["title", "content", "excerpt"].map(field => ({ [field]: { $regex: pattern, $options: "i" } })) };
}

module.exports = { PUBLIC_BLOG_FIELDS, PUBLISHED, blogReadScope, readSearchText, readTagFilter, keywordFilter };
