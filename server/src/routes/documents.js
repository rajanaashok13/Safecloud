import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import mongoose from 'mongoose';
import Document, { sanitizeOwnedDocument } from '../models/Document.js';
import requireAuth from '../middleware/requireAuth.js';
import { recordAudit as defaultRecordAudit } from '../services/auditService.js';
import {
  authorizeDocumentAccess,
  listAccessibleDocuments,
} from '../services/accessService.js';
import {
  deleteGridFSFile,
  findGridFSFile as defaultFindGridFSFile,
  openGridFSDownloadStream as defaultOpenGridFSDownloadStream,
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
