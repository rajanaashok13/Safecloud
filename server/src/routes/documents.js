import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Document, { sanitizeOwnedDocument } from '../models/Document.js';
import requireAuth from '../middleware/requireAuth.js';
import { recordAudit as defaultRecordAudit } from '../services/auditService.js';
import {
  authorizeDocumentAccess,
  authorizeDocumentManagement,
  listAccessibleDocuments,
} from '../services/accessService.js';
import {
  deleteGridFSFile as defaultDeleteGridFSFile,
  findGridFSFile as defaultFindGridFSFile,
  openGridFSDownloadStream as defaultOpenGridFSDownloadStream,
  uploadBufferToGridFS,
} from '../services/gridfsService.js';
import {
  MAX_FILE_SIZE_BYTES,
  validateUploadedFile,
} from '../utils/fileValidation.js';

const MAX_TX_RETRIES = 25;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_SHARE_LEVELS = new Set(['view', 'download']);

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

async function runWithTransactionRetry(work) {
  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    const dbSession = await mongoose.startSession();
    try {
      let result;
      await dbSession.withTransaction(async () => {
        result = await work(dbSession);
      });
      return result;
    } catch (error) {
      if (isRetryableTxError(error) && attempt < MAX_TX_RETRIES - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, 5 + Math.floor(Math.random() * 20))
        );
        continue;
      }
      throw error;
    } finally {
      await dbSession.endSession();
    }
  }

  throw new Error('Transaction failed after maximum retries.');
}

async function cleanupOrphanGridFSFile(gridFsFileId, deleteGridFSFile) {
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

function sendUniformNotFound(res) {
  return res.status(404).json({ error: 'Document not found.' });
}

function rejectHeadMethod(_req, res) {
  return res
    .status(405)
    .set('Allow', 'GET')
    .json({ error: 'HEAD method is not supported.' });
}

export function sanitizeHeaderFilename(rawName) {
  const base = path
    .basename(String(rawName || 'document'))
    .replace(/[\x00-\x1f\x7f"\\/;]/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') {
    return 'document';
  }
  return base;
}

function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function buildContentDisposition(dispositionType, rawName) {
  const safeName = sanitizeHeaderFilename(rawName);
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_') || 'document';
  const utf8Encoded = encodeRfc5987(safeName);
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function applyFileResponseHeaders(res, { doc, gridFsFile, action }) {
  const dispositionType = action === 'view' ? 'inline' : 'attachment';
  const length = gridFsFile.length ?? doc.size;

  res.status(200);
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Accept-Ranges': 'none',
    'Content-Type': doc.mimeType,
    'Content-Length': String(length),
    'Content-Disposition': buildContentDisposition(dispositionType, doc.originalName),
  });
}

export function createDocumentsRouter({
  recordAudit = defaultRecordAudit,
  findGridFSFile = defaultFindGridFSFile,
  openGridFSDownloadStream = defaultOpenGridFSDownloadStream,
  deleteGridFSFile = defaultDeleteGridFSFile,
} = {}) {
  const router = Router();

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const lists = await listAccessibleDocuments(req.user._id);
      return res.status(200).json(lists);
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
      try {
        createdDoc = await runWithTransactionRetry(async (dbSession) => {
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

          return doc;
        });
      } catch (txError) {
        await cleanupOrphanGridFSFile(gridFsFileId, deleteGridFSFile);
        return next(txError);
      }

      return res.status(201).json({
        document: sanitizeOwnedDocument(createdDoc),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id/shares', requireAuth, async (req, res, next) => {
    try {
      const mgmt = await authorizeDocumentManagement({
        documentId: req.params.id,
        user: req.user,
      });
      if (!mgmt.allowed) {
        return sendUniformNotFound(res);
      }

      const rawEmail =
        typeof req.body?.email === 'string'
          ? req.body.email.trim().toLowerCase()
          : '';
      const rawLevel =
        typeof req.body?.level === 'string' ? req.body.level.trim() : '';

      if (!rawEmail || rawEmail.length > 254 || !EMAIL_REGEX.test(rawEmail)) {
        return res.status(400).json({ error: 'A valid recipient email is required.' });
      }
      if (!ALLOWED_SHARE_LEVELS.has(rawLevel)) {
        return res
          .status(400)
          .json({ error: 'Share level must be "view" or "download".' });
      }

      const recipient = await User.findOne({ email: rawEmail })
        .select('_id name email')
        .lean();
      if (!recipient) {
        return res.status(404).json({ error: 'Recipient user not found.' });
      }

      if (String(recipient._id) === String(req.user._id)) {
        return res
          .status(400)
          .json({ error: 'You cannot share a document with yourself.' });
      }
      if (String(recipient._id) === String(mgmt.document.ownerId)) {
        return res
          .status(400)
          .json({ error: 'Cannot share a document with its owner.' });
      }

      const txResult = await runWithTransactionRetry(async (dbSession) => {
        const now = new Date();
        let previousLevel = null;
        let updatedDoc = null;

        const existingBefore = await Document.findOneAndUpdate(
          {
            _id: mgmt.document._id,
            deletedAt: null,
            'shares.userId': recipient._id,
          },
          {
            $set: {
              'shares.$.permission': rawLevel,
              'shares.$.grantedAt': now,
            },
          },
          { new: false, session: dbSession }
        ).lean();

        if (existingBefore) {
          const prevEntry = (existingBefore.shares || []).find(
            (entry) => String(entry.userId) === String(recipient._id)
          );
          previousLevel = prevEntry?.permission ?? null;
          updatedDoc = await Document.findById(mgmt.document._id)
            .populate('shares.userId', 'name email')
            .session(dbSession)
            .lean();
        } else {
          updatedDoc = await Document.findOneAndUpdate(
            {
              _id: mgmt.document._id,
              deletedAt: null,
              'shares.userId': { $ne: recipient._id },
            },
            {
              $push: {
                shares: {
                  userId: recipient._id,
                  permission: rawLevel,
                  grantedAt: now,
                },
              },
            },
            { new: true, session: dbSession }
          )
            .populate('shares.userId', 'name email')
            .lean();

          if (!updatedDoc) {
            const stillExists = await Document.findOne({
              _id: mgmt.document._id,
              deletedAt: null,
            })
              .select('_id')
              .session(dbSession)
              .lean();
            if (!stillExists) {
              return { notFound: true };
            }
            const conflictError = new Error('Concurrent share modification conflict.');
            conflictError.code = 112;
            throw conflictError;
          }
        }

        await recordAudit(
          {
            actorId: req.user._id,
            action: 'share',
            targetType: 'document',
            documentId: updatedDoc._id,
            metadata: {
              targetUserId: recipient._id.toString(),
              targetEmail: recipient.email,
              previousLevel,
              newLevel: rawLevel,
            },
          },
          { session: dbSession }
        );

        return {
          notFound: false,
          document: sanitizeOwnedDocument(updatedDoc),
        };
      });

      if (txResult.notFound) {
        return sendUniformNotFound(res);
      }

      return res.status(200).json({ document: txResult.document });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/:id/shares/:userId', requireAuth, async (req, res, next) => {
    try {
      const mgmt = await authorizeDocumentManagement({
        documentId: req.params.id,
        user: req.user,
      });
      if (!mgmt.allowed || !mongoose.Types.ObjectId.isValid(req.params.userId)) {
        return sendUniformNotFound(res);
      }

      const targetUserObjectId = new mongoose.Types.ObjectId(req.params.userId);

      const txResult = await runWithTransactionRetry(async (dbSession) => {
        const prevDoc = await Document.findOneAndUpdate(
          {
            _id: mgmt.document._id,
            deletedAt: null,
            'shares.userId': targetUserObjectId,
          },
          {
            $pull: {
              shares: { userId: targetUserObjectId },
            },
          },
          { new: false, session: dbSession }
        ).lean();

        if (!prevDoc) {
          return { notFound: true };
        }

        const removedShare = (prevDoc.shares || []).find(
          (entry) => String(entry.userId) === String(targetUserObjectId)
        );

        const updatedDoc = await Document.findById(mgmt.document._id)
          .populate('shares.userId', 'name email')
          .session(dbSession)
          .lean();

        await recordAudit(
          {
            actorId: req.user._id,
            action: 'revoke',
            targetType: 'document',
            documentId: prevDoc._id,
            metadata: {
              targetUserId: targetUserObjectId.toString(),
              level: removedShare?.permission ?? null,
            },
          },
          { session: dbSession }
        );

        return {
          notFound: false,
          document: sanitizeOwnedDocument(updatedDoc),
        };
      });

      if (txResult.notFound) {
        return sendUniformNotFound(res);
      }

      return res.status(200).json({ document: txResult.document });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/:id', requireAuth, async (req, res, next) => {
    try {
      const mgmt = await authorizeDocumentManagement({
        documentId: req.params.id,
        user: req.user,
      });
      if (!mgmt.allowed) {
        return sendUniformNotFound(res);
      }

      const txResult = await runWithTransactionRetry(async (dbSession) => {
        const deletedDoc = await Document.findOneAndUpdate(
          {
            _id: mgmt.document._id,
            deletedAt: null,
          },
          {
            $set: { deletedAt: new Date() },
          },
          { new: true, session: dbSession }
        ).lean();

        if (!deletedDoc) {
          return { notFound: true };
        }

        await recordAudit(
          {
            actorId: req.user._id,
            action: 'delete',
            targetType: 'document',
            documentId: deletedDoc._id,
            metadata: {
              ownerId: deletedDoc.ownerId.toString(),
              originalName: deletedDoc.originalName,
            },
          },
          { session: dbSession }
        );

        return {
          notFound: false,
          gridFsFileId: deletedDoc.gridFsFileId,
        };
      });

      if (txResult.notFound) {
        return sendUniformNotFound(res);
      }

      try {
        await deleteGridFSFile(txResult.gridFsFileId);
      } catch (gridfsError) {
        console.error(
          'Failed to delete GridFS file after document soft-delete commit:',
          String(txResult.gridFsFileId),
          gridfsError
        );
      }

      return res.status(200).json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  function createDocumentStreamHandler(action) {
    return async (req, res, next) => {
      try {
        const access = await authorizeDocumentAccess({
          documentId: req.params.id,
          userId: req.user._id,
          requiredPermission: action,
        });

        if (!access.allowed) {
          if (access.status === 403) {
            return res.status(403).json({ error: access.error });
          }
          return sendUniformNotFound(res);
        }

        const doc = access.document;
        const gridFsFile = await findGridFSFile(doc.gridFsFileId);
        if (!gridFsFile) {
          return sendUniformNotFound(res);
        }

        await recordAudit({
          actorId: req.user._id,
          action,
          targetType: 'document',
          documentId: doc._id,
          metadata: {
            originalName: doc.originalName,
            mimeType: doc.mimeType,
            size: doc.size,
          },
        });

        const stream = openGridFSDownloadStream(doc.gridFsFileId);
        let headersApplied = false;

        const handleClientClose = () => {
          if (!stream.destroyed) {
            stream.destroy();
          }
        };
        res.on('close', handleClientClose);

        stream.on('data', (chunk) => {
          if (!headersApplied) {
            headersApplied = true;
            applyFileResponseHeaders(res, { doc, gridFsFile, action });
          }
          if (!res.write(chunk)) {
            stream.pause();
            res.once('drain', () => {
              if (!stream.destroyed) {
                stream.resume();
              }
            });
          }
        });

        stream.on('end', () => {
          res.off('close', handleClientClose);
          if (!headersApplied) {
            headersApplied = true;
            applyFileResponseHeaders(res, { doc, gridFsFile, action });
          }
          if (!res.writableEnded) {
            res.end();
          }
        });

        stream.on('error', (streamError) => {
          res.off('close', handleClientClose);
          console.error(
            `GridFS stream error during ${action} after audit entry:`,
            streamError
          );
          if (!res.headersSent) {
            return res.status(500).json({ error: 'Failed to read document stream.' });
          }
          if (!res.destroyed) {
            res.destroy(streamError);
          }
          return undefined;
        });

        return undefined;
      } catch (error) {
        return next(error);
      }
    };
  }

  router.head('/:id/view', requireAuth, rejectHeadMethod);
  router.head('/:id/download', requireAuth, rejectHeadMethod);
  router.get('/:id/view', requireAuth, createDocumentStreamHandler('view'));
  router.get('/:id/download', requireAuth, createDocumentStreamHandler('download'));

  return router;
}

export default createDocumentsRouter;
