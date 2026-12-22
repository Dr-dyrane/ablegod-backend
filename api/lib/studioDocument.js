const { createHash } = require("node:crypto");

const blockId = /^[a-zA-Z0-9_-]{1,80}$/;
const escapeHtml = (s) => s.replace(/[&<>"']/g, (x) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[x]);
class InvalidDocument extends Error {}
function invalid(message) { throw new InvalidDocument(message); }
function string(value, max = 40000) {
	if (typeof value !== "string" || value.length > max) invalid("Invalid text");
	return value;
}
function checkedUrl(value, image = false) {
	const raw = string(value, 2048).trim();
	if (/[\u0000-\u0020\u007f\\]/.test(raw)) invalid("Invalid URL");
	const relative = /^\/(?!\/)/.test(raw);
	if (!image && /^#[a-z0-9_-]+$/i.test(raw)) return raw;
	let parsed;
	try { parsed = relative ? new URL(raw, "https://relative.invalid") : new URL(raw); } catch { invalid("Invalid URL"); }
	if (!["https:", "http:", ...(!image ? ["mailto:"] : [])].includes(parsed.protocol) ||
		parsed.username || parsed.password) invalid("Unsafe URL");
	if (image && [...parsed.searchParams.keys()].some(key => /^(x-amz-|x-goog-|expires$|signature$|token$)/i.test(key))) invalid("Use a permanent image URL");
	return relative ? raw : parsed.href;
}
const url = (value, image = false) => escapeHtml(checkedUrl(value, image));
function featuredImageMeta(value) {
	if (value === null) return null;
	if (!validObject(value) || Object.keys(value).some(key => !["alt", "caption", "decorative"].includes(key)) ||
		(value.decorative !== undefined && typeof value.decorative !== "boolean")) invalid("Invalid featured image details");
	const alt = string(value.alt ?? "", 500);
	return {alt:value.decorative ? "" : alt,caption:string(value.caption ?? "", 1500),decorative:value.decorative === true};
}
function normalizeDraftMetadata(input, isNew) {
	if (input === undefined && !isNew) return {};
	if (!validObject(input)) invalid("Invalid draft metadata");
	const metadata = {};
	for (const [key, value] of Object.entries(input)) {
		switch (key) {
			case "title":
				metadata.title = string(value, 200).trim();
				if (!metadata.title) invalid("Enter a draft title");
				break;
			case "excerpt": metadata.excerpt = string(value, 500); break;
			case "category":
			case "subcategory": metadata[key] = string(value, 100); break;
			case "image":
			case "videoUrl": metadata[key] = value === "" ? "" : checkedUrl(value, true); break;
			case "tags":
				if (!Array.isArray(value) || value.length > 30) invalid("Invalid tags");
				metadata.tags = value.map(tag => string(tag, 80));
				break;
			case "featuredImageMeta": metadata.featuredImageMeta = featuredImageMeta(value); break;
			default: invalid("Unsupported draft metadata: " + key);
		}
	}
	if (isNew && !metadata.title) invalid("Enter a draft title");
	return metadata;
}
function isStudioId(value) {
	const id = Number(value);
	return Number.isSafeInteger(id) && id >= 4000000000000000 && id <= 4099999999999999;
}
const studioMongoId = (id) => createHash("sha256").update("ablegod-studio-post:" + id).digest("hex").slice(0,24);


const formatting = new Map(Object.entries({b:"strong",strong:"strong",i:"em",em:"em",s:"s",strike:"s",u:"u",mark:"mark",code:"code",sub:"sub",sup:"sup"}));
function inline(value) {
	// This is a strict Editor.js inline grammar, not a general-purpose HTML sanitizer:
	// every tag and attribute in the output is generated separately; other input fails closed.
	const source = string(value);
	let output = "", offset = 0;
	const open = [];
	for (const token of source.matchAll(/<[^<>]*>|&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi)) {
		output += escapeHtml(source.slice(offset, token.index));
		offset = token.index + token[0].length;
		const mark = token[0], lower = mark.toLowerCase();
		if (mark[0] === "&") { output += mark; continue; }
		if (/^<br\s*\/?>$/.test(lower)) { output += "<br>"; continue; }
		const close = /^<\/([a-z]+)\s*>$/.exec(lower);
		if (close) {
			const type = close[1] === "a" ? "a" : formatting.get(close[1]);
			if (!type || open.pop() !== type) invalid("Unsupported inline formatting");
			output += "</" + type + ">";
			continue;
		}
		const anchor = /^<a\s+href=(?:"([^"]*)"|'([^']*)')(?:\s+(?:target|rel)=(?:"[^"]*"|'[^']*'))*\s*>$/i.exec(mark);
		if (anchor) {
			if (open.includes("a")) invalid("Invalid nested link");
			output += '<a href="' + url((anchor[1] ?? anchor[2]).replace(/&amp;/gi, "&")) + '">';
			open.push("a");
			continue;
		}
		const simple = /^<([a-z]+)\s*>$/.exec(lower);
		const editorMark = /^<(mark|code|u)\s+class=(?:"([^"]+)"|'([^']+)')\s*>$/i.exec(mark);
		const classTag = editorMark?.[1]?.toLowerCase();
		const recognizedClass = {mark:"cdx-marker", code:"inline-code", u:"cdx-underline"}[classTag] === (editorMark?.[2] ?? editorMark?.[3]);
		const type = formatting.get(simple?.[1] || (recognizedClass ? classTag : undefined));
		if (!type) invalid("Unsupported inline formatting");
		open.push(type);
		output += "<" + type + ">";
	}
	if (open.length) invalid("Unclosed inline formatting");
	return output + escapeHtml(source.slice(offset));
}

function validObject(value) { return !!value && typeof value === "object" && !Array.isArray(value); }
function validateStorage(value, depth = 0) {
	if (depth > 12) invalid("Block data is too deeply nested");
	if (value === null || typeof value === "boolean" || typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value))) return;
	if (Array.isArray(value)) { value.forEach(item => validateStorage(item, depth + 1)); return; }
	if (!validObject(value)) invalid("Invalid block data");
	for (const [key, item] of Object.entries(value)) {
		if (!/^[a-zA-Z0-9_-]{1,80}$/.test(key) || ["__proto__", "constructor", "prototype"].includes(key))
			invalid("Invalid block property");
		validateStorage(item, depth + 1);
	}
}
function list(style, items, start, depth = 0) {
	if (!["ordered", "unordered", "checklist"].includes(style) || !Array.isArray(items) || depth > 6) invalid("Invalid list");
	const tag = style === "ordered" ? "ol" : "ul";
	if (start != null && (!Number.isInteger(start) || start < 1 || start > 10000)) invalid("Invalid list start");
	return "<" + tag + (tag === "ol" && start != null ? ' start="' + start + '"' : "") + ">" +
	items.map((entry) => {
		const item = typeof entry === "string" ? {content:entry} : entry;
		if (!validObject(item)) invalid("Invalid list item");
		const children = item.items == null ? [] : item.items;
		const label = style === "checklist" ? (item.meta?.checked || item.checked ? "☑ " : "☐ ") : "";
		return "<li>" + label + inline(item.content ?? item.text) + 
			(Array.isArray(children) && children.length === 0 ? "" : list(style, children, null, depth + 1)) + "</li>";
	}).join("") + "</" + tag + ">";
}
function renderBlock({type, data: d}) {
	switch (type) {
		case "paragraph": return "<p>" + inline(d.text) + "</p>";
		case "header": {
			if (!Number.isInteger(d.level) || d.level < 1 || d.level > 6) invalid("Invalid heading level");
			return "<h" + d.level + ">" + inline(d.text) + "</h" + d.level + ">";
		}
		case "list": return list(d.style, d.items, d.meta?.start);
		case "checklist": return list("checklist", d.items);
		case "image": {
			const alt = escapeHtml(d.decorative === true ? "" : string(d.alt ?? d.caption ?? "Image", 1000));
			const caption = d.caption ? "<figcaption>" + inline(d.caption) + "</figcaption>" : "";
			return '<figure><img src="' + url(d.file?.url ?? d.url, true) + '" alt="' + alt + '">' + caption + "</figure>";
		}
		case "delimiter": return "<hr>";
		case "code": return "<pre><code>" + escapeHtml(string(d.code)) + "</code></pre>";
		case "quote": return "<blockquote><p>" + inline(d.text) + "</p>" +
			(d.caption ? "<footer>" + inline(d.caption) + "</footer>" : "") + "</blockquote>";
		case "table": {
			if (!Array.isArray(d.content) || d.content.length > 100 ||
				d.content.some(row => !Array.isArray(row) || row.length > 30)) invalid("Invalid table");
			const row = (cells, heading = false) => "<tr>" + cells.map(cell => heading ?
				'<th scope="col">' + inline(cell) + "</th>" : "<td>" + inline(cell) + "</td>").join("") + "</tr>";
			const caption = d.caption ? "<caption>" + inline(d.caption) + "</caption>" : "";
			const heading = d.withHeadings && d.content.length > 0;
			return "<table>" + caption + (heading ? "<thead>" + row(d.content[0], true) + "</thead>" : "") +
				"<tbody>" + d.content.slice(heading ? 1 : 0).map(cells => row(cells)).join("") + "</tbody></table>";
		}
		case "warning": return "<aside><p><strong>" + inline(d.title || "Warning") + "</strong></p><p>" + inline(d.message ?? "") + "</p></aside>";
		default: invalid("Unsupported block type: " + type);
	}
}
function validateAndRender(input, documentId) {
	if (!validObject(input) || input.schemaVersion !== 1 || input.documentId !== documentId ||
		!Number.isSafeInteger(input.revision) || input.revision < 0 || input.revision >= Number.MAX_SAFE_INTEGER ||
		!Array.isArray(input.blocks) || input.blocks.length > 400) invalid("Invalid document envelope");
	if (Buffer.byteLength(JSON.stringify(input), "utf8") > 90000) invalid("Document exceeds size limit");
	const seen = new Set();
	const blocks = input.blocks.map(block => {
		if (!validObject(block) || typeof block.id !== "string" || !blockId.test(block.id) ||
			seen.has(block.id) || typeof block.type !== "string" || !validObject(block.data))
			invalid("Invalid or duplicate block ID");
		seen.add(block.id);
		validateStorage(block.data);
		return {id:block.id, type:block.type, data:block.data};
	});
	return {document:{schemaVersion:1, documentId, revision:input.revision + 1, blocks}, content:blocks.map(renderBlock).join("")};
}
function legacyToken(doc) {
	return createHash("sha256").update(JSON.stringify([String(doc._id), doc.content ?? null])).digest("base64url");
}
function canUseStudio(doc, actor) {
	return actor?.role === "admin" ||
		(actor?.role === "author" && !!doc.studioOwnerId && doc.studioOwnerId === String(actor.id));
}
module.exports = { InvalidDocument, validateAndRender, legacyToken, canUseStudio, featuredImageMeta, normalizeDraftMetadata, isStudioId, studioMongoId };
