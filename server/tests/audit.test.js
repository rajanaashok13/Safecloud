import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import createApp from '../src/app.js';
import AuditHead from '../src/models/AuditHead.js';
import AuditLog from '../src/models/AuditLog.js';
import {
  computeAuditHash,
  recordAudit,
  verifyAuditChain,
} from '../src/services/auditService.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

describe('Append-only transactional hash-chained Audit Service', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
  });

  it('records exactly one audit entry per successful login and none on failed login', async () => {
    const app = createApp({
      sessionSecret: 'test-session-secret',
      mongoClient: mongoose.connection.getClient(),
      bcryptRounds: 4,
    });
    const agent = request.agent(app);

    const csrfToken = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await agent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrfToken)
      .send({
        name: 'Carol',
        email: 'carol@example.com',
        password: 'StrongPassword123',
      })
      .expect(201);

    await agent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'carol@example.com',
        password: 'WrongPassword123',
      })
      .expect(401);

    assert.equal(await AuditLog.countDocuments({ action: 'login' }), 0);

    const loginRes = await agent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'carol@example.com',
        password: 'StrongPassword123',
      })
      .expect(200);

    const loginEntries = await AuditLog.find({ action: 'login' }).lean();
    assert.equal(loginEntries.length, 1);
    assert.equal(loginEntries[0].actorId.toString(), loginRes.body.user.id);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
    assert.equal(verification.count, 2); // signup + login
  });

  it('maintains an unbroken hash chain and single chain head under simultaneous transactional writes', async () => {
    const actorId = new mongoose.Types.ObjectId();
    const totalWrites = 20;

    const results = await Promise.all(
      Array.from({ length: totalWrites }, (_, index) =>
        recordAudit({
          actorId,
          action: 'login',
          targetType: 'auth',
          metadata: { attempt: index },
        })
      )
    );

    assert.equal(results.length, totalWrites);

    const head = await AuditHead.findById('global').lean();
    assert.ok(head);
    assert.equal(head.seq, totalWrites);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
    assert.equal(verification.count, totalWrites);
  });

  it('detects deletion of newest entries via AuditHead comparison', async () => {
    const actorId = new mongoose.Types.ObjectId();
    await recordAudit({ actorId, action: 'signup', targetType: 'auth' });
    await recordAudit({ actorId, action: 'login', targetType: 'auth' });
    await recordAudit({ actorId, action: 'logout', targetType: 'auth' });

    assert.equal((await verifyAuditChain()).valid, true);

    // Simulate out-of-band deletion of the newest entry directly in MongoDB collection
    await AuditLog.collection.deleteOne({ seq: 3 });

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, false);
    assert.match(verification.error, /AuditHead mismatch/i);
  });

  it('preserves empty metadata and computes identical hashes regardless of nested key order', async () => {
    const actorId = new mongoose.Types.ObjectId();
    const emptyEntry = await recordAudit({
      actorId,
      action: 'login',
      targetType: 'auth',
      metadata: {},
    });

    const persistedEmpty = await AuditLog.findById(emptyEntry._id).lean();
    assert.deepEqual(persistedEmpty.metadata, {});

    const ts = new Date('2026-12-08T12:00:00.000Z');
    const hashA = computeAuditHash({
      seq: 1,
      actorId,
      action: 'login',
      targetType: 'auth',
      documentId: null,
      metadata: { b: 1, a: { d: 2, c: 3 } },
      timestamp: ts,
      prevHash: '0'.repeat(64),
    });
    const hashB = computeAuditHash({
      seq: 1,
      actorId,
      action: 'login',
      targetType: 'auth',
      documentId: null,
      metadata: { a: { c: 3, d: 2 }, b: 1 },
      timestamp: ts,
      prevHash: '0'.repeat(64),
    });
    assert.equal(hashA, hashB);

    await recordAudit({
      actorId,
      action: 'login',
      targetType: 'auth',
      metadata: { b: 1, a: { d: 2, c: 3 } },
    });

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
    assert.equal(verification.count, 2);
  });

  it('participates in an existing transaction session when provided', async () => {
    const actorId = new mongoose.Types.ObjectId();
    const session = await mongoose.startSession();

    try {
      await assert.rejects(
        () =>
          session.withTransaction(async () => {
            await recordAudit(
              { actorId, action: 'share', targetType: 'document' },
              { session }
            );
            throw new Error('Abort outer transaction');
          }),
        /Abort outer transaction/
      );
    } finally {
      await session.endSession();
    }

    assert.equal(await AuditLog.countDocuments(), 0);
    assert.equal(await AuditHead.countDocuments(), 0);
  });

  it('blocks query-level, document-level, re-save, and bulkWrite mutations on AuditLog', async () => {
    const entry = await recordAudit({
      actorId: new mongoose.Types.ObjectId(),
      action: 'login',
      targetType: 'auth',
      metadata: { source: 'test' },
    });

    await assert.rejects(
      () => AuditLog.updateOne({ _id: entry._id }, { $set: { action: 'tampered' } }),
      /append-only/i
    );
    await assert.rejects(
      () => AuditLog.updateMany({}, { $set: { action: 'tampered' } }),
      /append-only/i
    );
    await assert.rejects(
      () => AuditLog.findOneAndUpdate({ _id: entry._id }, { $set: { action: 'tampered' } }),
      /append-only/i
    );
    await assert.rejects(
      () => AuditLog.findByIdAndUpdate(entry._id, { $set: { action: 'tampered' } }),
      /append-only/i
    );
    await assert.rejects(
      () => AuditLog.replaceOne({ _id: entry._id }, { action: 'tampered' }),
      /append-only/i
    );
    await assert.rejects(
      () => AuditLog.findOneAndReplace({ _id: entry._id }, { action: 'tampered' }),
      /append-only/i
    );
    await assert.rejects(() => AuditLog.deleteOne({ _id: entry._id }), /append-only/i);
    await assert.rejects(() => AuditLog.deleteMany({}), /append-only/i);
    await assert.rejects(() => AuditLog.findOneAndDelete({ _id: entry._id }), /append-only/i);
    await assert.rejects(() => AuditLog.findByIdAndDelete(entry._id), /append-only/i);
    await assert.rejects(
      () =>
        AuditLog.bulkWrite([
          { deleteOne: { filter: { _id: entry._id } } },
        ]),
      /append-only/i
    );

    // Document-level updateOne, deleteOne, and re-save
    await assert.rejects(
      () => entry.updateOne({ $set: { action: 'tampered' } }),
      /append-only/i
    );
    await assert.rejects(() => entry.deleteOne(), /append-only/i);

    entry.action = 'tampered';
    await assert.rejects(() => entry.save(), /append-only/i);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
    assert.equal(verification.count, 1);
  });
});
