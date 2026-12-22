// api/models/blog.js
const mongoose = require("mongoose");

const studioSnapshotSchema = new mongoose.Schema({
	revision: {type:Number, required:true},
	savedAt: Date,
	document: {type:mongoose.Schema.Types.Mixed, required:true},
}, {_id:false});

const blogPostSchema = new mongoose.Schema({
	id: Number,
	title: String,
	excerpt: String,
	content: String,
	category: String,
	subcategory: String,
	date: String,
	readTime: String,
	comments: [
		{
			// Change to array of comment objects
			id: Number,
			text: String,
			author: String,
			date: String,
		},
	],
	image: String,
	videoUrl: String,
	author: String,
	status: String,
	featuredImageMeta: new mongoose.Schema({
		alt: { type: String, maxlength: 500 },
		caption: { type: String, maxlength: 1500 },
		decorative: Boolean,
	}, {_id:false}),
	studioHistory: {type:[studioSnapshotSchema],default:undefined,select:false},
	studioSavedAt: {type:Date,select:false},
	studioRequestId: { type: String, select: false },
	studioOwnerId: { type: String, select: false },
	studioDocument: { type: mongoose.Schema.Types.Mixed, select: false },
	studioLegacyOriginal: { type: mongoose.Schema.Types.Mixed, select: false },
	likes: { type: Number, default: 0 },
	downloads: { type: Number, default: 0 },
	tags: [String],
});

blogPostSchema.set("toJSON", { transform(_doc, ret) {
	delete ret.studioHistory;
	delete ret.studioSavedAt;
	delete ret.studioRequestId;
	delete ret.studioOwnerId;
	delete ret.studioDocument;
	delete ret.studioLegacyOriginal;
	return ret;
} });

module.exports = mongoose.model("BlogPost", blogPostSchema);
