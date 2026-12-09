import mongoose from 'mongoose';
import Document, {
  sanitizeOwnedDocument,
  sanitizeSharedDocument,
} from '../models/Document.js';

/**
 * Authorizes access to a single document by reading fresh state from MongoDB.
 * Grants access only to the owner or a current share entry (admins have no file bypass).
 * @param {{ documentId: string, userId: string | mongoose.Types.ObjectId, requiredPermission?: 'view' | 'download' }} params
 */
export async function authorizeDocumentAccess({
  documentId,
  userId,
  requiredPermission = 'view',
}) {
  if (!mongoose.Types.ObjectId.isValid(documentId)) {
    return { allowed: false, status: 404 };
  }

  const doc = await Document.findOne({
    _id: documentId,
    deletedAt: null,
  }).lean();

  if (!doc) {
    return { allowed: false, status: 404 };
  }

  const requesterId = String(userId);
  if (doc.ownerId.toString() === requesterId) {
    return { allowed: true, document: doc, permission: 'owner' };
  }

  const matchingShares = (doc.shares || []).filter(
    (entry) => String(entry.userId) === requesterId
  );

  if (matchingShares.length === 0) {
    return { allowed: false, status: 404 };
  }

  const effectivePermission = matchingShares.some(
    (entry) => entry.permission === 'download'
  )
    ? 'download'
    : 'view';

  if (requiredPermission === 'download' && effectivePermission !== 'download') {
    return {
      allowed: false,
      status: 403,
      error: 'Download permission required.',
    };
  }

  return {
    allowed: true,
    document: doc,
    permission: effectivePermission,
  };
}

/**
 * Lists non-deleted documents owned by or shared with the given user.
 * @param {string | mongoose.Types.ObjectId} userId
 */
export async function listAccessibleDocuments(userId) {
  const [ownedDocs, sharedDocs] = await Promise.all([
    Document.find({ ownerId: userId, deletedAt: null })
      .sort({ createdAt: -1 })
      .lean(),
    Document.find({
      'shares.userId': userId,
      ownerId: { $ne: userId },
      deletedAt: null,
    })
      .populate('ownerId', 'name email')
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  return {
    owned: ownedDocs.map(sanitizeOwnedDocument),
    shared: sharedDocs.map((doc) => sanitizeSharedDocument(doc, userId)),
  };
}
