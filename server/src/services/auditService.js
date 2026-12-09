import crypto from 'node:crypto';
import mongoose from 'mongoose';
import AuditHead from '../models/AuditHead.js';
import AuditLog from '../models/AuditLog.js';

export const GENESIS_PREV_HASH = '0'.repeat(64);
export const AUDIT_HEAD_ID = 'global';
const MAX_TX_RETRIES = 25;

export function canonicalize(value) {
  if (value === null || value === undefined) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object' && typeof value.toHexString === 'function') {
    return value.toHexString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const nextVal = canonicalize(value[key]);
      if (nextVal !== undefined) {
        sorted[key] = nextVal;
      }
    }
    return sorted;
  }
  return value;
}

export function normalizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') {
    return {};
  }
  const cloned = JSON.parse(JSON.stringify(metadata));
  if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) {
    return {};
  }
  return canonicalize(cloned);
}

export function computeAuditHash({
  seq,
  actorId,
  action,
  targetType,
  documentId,
  metadata,
  timestamp,
  prevHash,
}) {
  const payload = canonicalize({
    seq,
    actorId: actorId ? String(actorId) : null,
    action,
    targetType: targetType || 'auth',
    documentId: documentId ? String(documentId) : null,
    metadata: normalizeMetadata(metadata),
    timestamp:
      timestamp instanceof Date
        ? timestamp.toISOString()
        : new Date(timestamp).toISOString(),
    prevHash,
  });

  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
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

async function appendAuditInSession(
  {
    actorId = null,
    action,
    targetType = 'auth',
    documentId = null,
    metadata = {},
  },
  session
) {
  const cleanMetadata = normalizeMetadata(metadata);
  const head = await AuditHead.findById(AUDIT_HEAD_ID).session(session);
  const prevSeq = head ? head.seq : 0;
  const prevHash = head ? head.hash : GENESIS_PREV_HASH;
  const seq = prevSeq + 1;
  const timestamp = new Date();

  const hash = computeAuditHash({
    seq,
    actorId,
    action,
    targetType,
    documentId,
    metadata: cleanMetadata,
    timestamp,
    prevHash,
  });

  if (!head) {
    await AuditHead.create([{ _id: AUDIT_HEAD_ID, seq, hash }], { session });
  } else {
    const updated = await AuditHead.findOneAndUpdate(
      { _id: AUDIT_HEAD_ID, seq: prevSeq },
      { $set: { seq, hash } },
      { new: true, session }
    );
    if (!updated) {
      const conflictError = new Error('AuditHead concurrent modification conflict.');
      conflictError.code = 112;
      throw conflictError;
    }
  }

  const [created] = await AuditLog.create(
    [
      {
        seq,
        actorId,
        action,
        targetType,
        documentId,
        metadata: cleanMetadata,
        timestamp,
        prevHash,
        hash,
      },
    ],
    { session }
  );

  return created;
}

/**
 * Appends an immutable, hash-chained audit entry inside a MongoDB transaction.
 * If options.session is passed, participates in the caller's existing transaction.
 */
export async function recordAudit(event, options = {}) {
  if (options.session) {
    return appendAuditInSession(event, options.session);
  }

  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      let createdEntry = null;
      await session.withTransaction(async () => {
        createdEntry = await appendAuditInSession(event, session);
      });
      return createdEntry;
    } catch (error) {
      if (isRetryableTxError(error) && attempt < MAX_TX_RETRIES - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, 5 + Math.floor(Math.random() * 20))
        );
        continue;
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }

  throw new Error('Failed to append audit entry after maximum transaction retries.');
}

/**
 * Verifies the audit chain using a cursor, checking sequence continuity,
 * SHA-256 links, and match with AuditHead.
 */
export async function verifyAuditChain() {
  const [head, totalCount] = await Promise.all([
    AuditHead.findById(AUDIT_HEAD_ID).lean(),
    AuditLog.countDocuments(),
  ]);

  const headSeq = head ? head.seq : null;
  const headHash = head ? head.hash : null;

  if (!head) {
    if (totalCount === 0) {
      return { valid: true, count: 0, headSeq: null, headHash: null };
    }
    return {
      valid: false,
      count: totalCount,
      headSeq: null,
      headHash: null,
      firstBrokenSeq: 1,
      error: 'Missing AuditHead document while AuditLog entries exist.',
    };
  }

  let expectedPrevHash = GENESIS_PREV_HASH;
  let index = 0;
  let newest = null;

  const cursor = AuditLog.find().sort({ seq: 1 }).lean().cursor();

  try {
    for await (const entry of cursor) {
      const expectedSeq = index + 1;

      if (entry.seq !== expectedSeq) {
        return {
          valid: false,
          count: totalCount,
          headSeq,
          headHash,
          firstBrokenSeq: expectedSeq,
          error: `Sequence gap at index ${index}: expected ${expectedSeq}, got ${entry.seq}`,
        };
      }

      if (entry.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          count: totalCount,
          headSeq,
          headHash,
          firstBrokenSeq: entry.seq,
          error: `Broken prevHash at seq ${entry.seq}`,
        };
      }

      const expectedHash = computeAuditHash({
        seq: entry.seq,
        actorId: entry.actorId,
        action: entry.action,
        targetType: entry.targetType,
        documentId: entry.documentId,
        metadata: entry.metadata,
        timestamp: entry.timestamp,
        prevHash: entry.prevHash,
      });

      if (entry.hash !== expectedHash) {
        return {
          valid: false,
          count: totalCount,
          headSeq,
          headHash,
          firstBrokenSeq: entry.seq,
          error: `Hash mismatch at seq ${entry.seq}`,
        };
      }

      expectedPrevHash = entry.hash;
      newest = entry;
      index += 1;
    }
  } finally {
    await cursor.close();
  }

  if (!newest) {
    if (head.seq === 0 && head.hash === GENESIS_PREV_HASH) {
      return { valid: true, count: 0, headSeq, headHash };
    }
    return {
      valid: false,
      count: 0,
      headSeq,
      headHash,
      firstBrokenSeq: 1,
      error: `AuditHead mismatch: head seq is ${head.seq} but AuditLog is empty.`,
    };
  }

  if (newest.seq !== head.seq || newest.hash !== head.hash) {
    const firstBrokenSeq = head.seq > newest.seq ? newest.seq + 1 : newest.seq;
    return {
      valid: false,
      count: totalCount,
      headSeq,
      headHash,
      firstBrokenSeq,
      error: `AuditHead mismatch: newest entry is seq ${newest.seq}, head seq is ${head.seq}.`,
    };
  }

  return {
    valid: true,
    count: totalCount,
    headSeq,
    headHash,
  };
}
