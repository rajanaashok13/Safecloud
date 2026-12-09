import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import Document, {
  sanitizeOwnedDocument,
  sanitizeSharedDocument,
} from '../models/Document.js';
import requireAuth from '../middleware/requireAuth.js';
import { recordAudit as defaultRecordAudit } from '../services/auditService.js';
import {
  deleteGridFSFile,
  uploadBufferToGridFS,
} from '../services/gridfsService.js';
import {
  MAX_FILE_SIZE_BYTES,
  validateUploadedFile,
} from '../utils/fileValidation.js';

const MAX_TX_RETRIES = 25;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 1,
    fields: 0,
    parts: 1,
    fieldNameSize: 100,
    fieldSize: 1024,
  },
});

function parseSingleFileUpload(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) {
      return next();
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File exceeds the 5 MB size limit.' });
      }
      return res.status(400).json({ error: `Invalid upload payload: ${err.message}` });
    }
    return next(err);
  });
}

function isRetryableTxError(error) {
  if (!error) {
    return false;
  }
  if (
    typeof error.hasErrorLabel === 'function' &&
    (error.hasErrorLabel('TransientTransactionError') ||
      error.hasErrorLabel('UnknownTransactionCommitResult'))
  ) {
    return true;
  }
  return error.code === 112 || error.code === 11000;
}

async function cleanupOrphanGridFSFile(gridFsFileId) {
  try {
    const committedDoc = await Document.findOne({ gridFsFileId })
      .select('_id')
      .lean();
    if (!committedDoc) {
      await deleteGridFSFile(gridFsFileId);
    } else {
      console.error(
        'Upload transaction reported error after Document commit; keeping GridFS file:',
        String(gridFsFileId)
      );
    }
  } catch (cleanupError) {
    console.error(
      'Unable to confirm Document commit status; keeping GridFS file:',
      String(gridFsFileId),
      cleanupError
    );
  }
}

export function createDocumentsRouter({ recordAudit = defaultRecordAudit } = {}) {
  const router = Router();

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const userId = req.user._id;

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

      return res.status(200).json({
        owned: ownedDocs.map(sanitizeOwnedDocument),
        shared: sharedDocs.map((doc) => sanitizeSharedDocument(doc, userId)),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/', requireAuth, parseSingleFileUpload, async (req, res, next) => {
    try {
      const validation = validateUploadedFile(req.file);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const { originalName, mimeType, size } = validation;
      const gridFsFileId = await uploadBufferToGridFS({
        buffer: req.file.buffer,
        filename: originalName,
        contentType: mimeType,
        metadata: { ownerId: req.user._id.toString() },
      });

      let createdDoc = null;
      let txError = null;

      for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
        const dbSession = await mongoose.startSession();
        try {
          await dbSession.withTransaction(async () => {
            const [doc] = await Document.create(
              [
                {
                  ownerId: req.user._id,
                  originalName,
                  mimeType,
                  size,
                  gridFsFileId,
                  shares: [],
                  deletedAt: null,
                },
              ],
              { session: dbSession }
            );

            await recordAudit(
              {
                actorId: req.user._id,
                action: 'upload',
                targetType: 'document',
                documentId: doc._id,
                metadata: { originalName, mimeType, size },
              },
              { session: dbSession }
            );

            createdDoc = doc;
          });
          txError = null;
          break;
        } catch (error) {
          createdDoc = null;
          txError = error;
          if (isRetryableTxError(error) && attempt < MAX_TX_RETRIES - 1) {
            await new Promise((resolve) =>
              setTimeout(resolve, 5 + Math.floor(Math.random() * 20))
            );
            continue;
          }
          break;
        } finally {
          await dbSession.endSession();
        }
      }

      if (txError || !createdDoc) {
        await cleanupOrphanGridFSFile(gridFsFileId);
        return next(txError || new Error('Document upload transaction failed.'));
      }

      return res.status(201).json({
        document: sanitizeOwnedDocument(createdDoc),
      });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export default createDocumentsRouter;
