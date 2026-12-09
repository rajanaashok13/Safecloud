import { Router } from 'express';
import Document from '../models/Document.js';
import AuditLog from '../models/AuditLog.js';
import requireAuth from '../middleware/requireAuth.js';
import { verifyAuditChain as defaultVerifyAuditChain } from '../services/auditService.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function parsePositiveInt(raw, fallback) {
  const num = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(num) || num < 1) {
    return fallback;
  }
  return num;
}

function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') {
    return {};
  }
  const clean = { ...metadata };
  delete clean.passwordHash;
  delete clean.gridFsFileId;
  return clean;
}

function sanitizeAuditEntry(entry) {
  const actorPopulated =
    entry.actorId && typeof entry.actorId === 'object' && entry.actorId._id;
  const docPopulated =
    entry.documentId && typeof entry.documentId === 'object' && entry.documentId._id;

  return {
    id: entry._id.toString(),
    seq: entry.seq,
    action: entry.action,
    targetType: entry.targetType,
    timestamp: entry.timestamp,
    actor: actorPopulated
      ? {
          id: entry.actorId._id.toString(),
          name: entry.actorId.name,
          email: entry.actorId.email,
        }
      : null,
    document: docPopulated
      ? {
          id: entry.documentId._id.toString(),
          name: entry.documentId.originalName,
        }
      : null,
    metadata: sanitizeMetadata(entry.metadata),
  };
}

function rejectNonGetMethod(_req, res) {
  return res
    .status(405)
    .set('Allow', 'GET')
    .json({ error: 'Audit trail is read-only.' });
}

export function createAuditRouter({
  verifyAuditChain = defaultVerifyAuditChain,
} = {}) {
  const router = Router();

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const page = parsePositiveInt(req.query.page, 1);
      const limit = Math.min(parsePositiveInt(req.query.limit, DEFAULT_LIMIT), MAX_LIMIT);
      const isAdmin = req.user.role === 'admin';

      let filter;
      if (isAdmin) {
        // Admins see all entries except other users' login entries.
        filter = {
          $or: [{ action: { $ne: 'login' } }, { actorId: req.user._id }],
        };
      } else {
        // Normal users see entries for documents they own (including deleted ones), never documentId: null.
        const ownedDocIds = await Document.find({ ownerId: req.user._id }).distinct('_id');
        filter = {
          documentId: { $in: ownedDocIds, $ne: null },
        };
      }

      const [total, rawEntries] = await Promise.all([
        AuditLog.countDocuments(filter),
        AuditLog.find(filter)
          .sort({ seq: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .populate('actorId', 'name email')
          .populate('documentId', 'originalName')
          .lean(),
      ]);

      return res.status(200).json({
        entries: rawEntries.map(sanitizeAuditEntry),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/verify', requireAuth, async (req, res, next) => {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required.' });
      }

      const result = await verifyAuditChain();
      return res.status(200).json({
        ok: result.valid,
        count: result.count,
        headSeq: result.headSeq,
        headHash: result.headHash,
        firstBrokenSeq: result.firstBrokenSeq ?? null,
        error: result.error ?? null,
      });
    } catch (error) {
      return next(error);
    }
  });

  router.all('/', requireAuth, rejectNonGetMethod);
  router.all('/verify', requireAuth, rejectNonGetMethod);

  return router;
}

export default createAuditRouter;
