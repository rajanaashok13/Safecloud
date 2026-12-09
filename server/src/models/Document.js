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
      validate: {
        validator(entries) {
          const seen = new Set();
          for (const entry of entries || []) {
            const id = String(entry.userId);
            if (seen.has(id)) {
              return false;
            }
            seen.add(id);
          }
          return true;
        },
        message: 'A document can only have one share entry per user.',
      },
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
 * Returns a public-safe document representation for the owner without gridFsFileId.
 */
export function sanitizeOwnedDocument(doc) {
  const shares = (doc.shares || []).map((entry) => {
    const populatedUser =
      entry.userId && typeof entry.userId === 'object' && entry.userId._id;

    return {
      userId: populatedUser ? entry.userId._id.toString() : String(entry.userId),
      ...(populatedUser
        ? { name: entry.userId.name, email: entry.userId.email }
        : {}),
      permission: entry.permission,
      grantedAt: entry.grantedAt,
    };
  });

  return {
    id: doc._id.toString(),
    originalName: doc.originalName,
    mimeType: doc.mimeType,
    size: doc.size,
    createdAt: doc.createdAt,
    shares,
  };
}

export function upsertShareEntry(doc, { userId, permission }) {
  const targetId = String(userId);
  const existing = (doc.shares || []).find(
    (entry) => String(entry.userId) === targetId
  );
  if (existing) {
    existing.permission = permission;
    existing.grantedAt = new Date();
  } else {
    doc.shares.push({ userId, permission, grantedAt: new Date() });
  }
}

export function sanitizeSharedDocument(doc, viewerUserId) {
  const viewerIdStr = String(viewerUserId);
  const matchingShares = (doc.shares || []).filter(
    (entry) => String(entry.userId) === viewerIdStr
  );
  const highestPermission = matchingShares.some(
    (entry) => entry.permission === 'download'
  )
    ? 'download'
    : matchingShares[0]?.permission ?? null;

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
    permission: highestPermission,
  };
}

export const Document =
  mongoose.models.Document || mongoose.model('Document', documentSchema);

export default Document;
