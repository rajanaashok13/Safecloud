import mongoose from 'mongoose';

const shareSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    permission: {
      type: String,
      enum: ['view', 'download'],
      required: true,
    },
    grantedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const documentSchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      immutable: true,
      index: true,
    },
    originalName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    mimeType: {
      type: String,
      enum: ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'],
      required: true,
    },
    size: {
      type: Number,
      required: true,
      min: 1,
      max: 5 * 1024 * 1024,
    },
    gridFsFileId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      unique: true,
      immutable: true,
    },
    shares: {
      type: [shareSchema],
      default: [],
    },
    deletedAt: {
      type: Date,
      default: null,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

documentSchema.index({ 'shares.userId': 1 });

/**
 * Returns a public-safe document representation without gridFsFileId or other users' shares.
 */
export function sanitizeOwnedDocument(doc) {
  return {
    id: doc._id.toString(),
    originalName: doc.originalName,
    mimeType: doc.mimeType,
    size: doc.size,
    createdAt: doc.createdAt,
  };
}

export function sanitizeSharedDocument(doc, viewerUserId) {
  const viewerIdStr = String(viewerUserId);
  const shareEntry = (doc.shares || []).find(
    (entry) => String(entry.userId) === viewerIdStr
  );

  const owner =
    doc.ownerId && typeof doc.ownerId === 'object' && doc.ownerId._id
      ? {
          id: doc.ownerId._id.toString(),
          name: doc.ownerId.name,
          email: doc.ownerId.email,
        }
      : { id: String(doc.ownerId) };

  return {
    id: doc._id.toString(),
    originalName: doc.originalName,
    mimeType: doc.mimeType,
    size: doc.size,
    createdAt: doc.createdAt,
    owner,
    permission: shareEntry?.permission ?? null,
  };
}

export const Document =
  mongoose.models.Document || mongoose.model('Document', documentSchema);

export default Document;
