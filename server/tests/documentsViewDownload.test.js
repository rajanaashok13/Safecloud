import { PassThrough } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import createApp, { errorHandler } from '../src/app.js';
import User from '../src/models/User.js';
import Document, { upsertShareEntry } from '../src/models/Document.js';
import { sanitizeHeaderFilename } from '../src/routes/documents.js';
import AuditLog from '../src/models/AuditLog.js';
import { recordAudit, verifyAuditChain } from '../src/services/auditService.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const TXT_BYTES = Buffer.from('Confidential TrustVault Text Content\n', 'utf8');

const pendingRequests = new Set();

function createTestApp(overrides = {}) {
  const innerApp = createApp({
    sessionSecret: 'test-session-secret',
    mongoClient: mongoose.connection.getClient(),
    bcryptRounds: 4,
    ...overrides,
  });

  const trackedApp = express();
  trackedApp.use((_req, res, next) => {
    const done = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
    pendingRequests.add(done);
    done.finally(() => pendingRequests.delete(done));
    next();
  });
  trackedApp.use(innerApp);
  return trackedApp;
}

async function signupAndLogin(app, { name, email, password = 'StrongPassword123' }) {
  const agent = request.agent(app);
  const csrfRes = await agent.get('/api/auth/csrf').expect(200);

  await agent
    .post('/api/auth/signup')
    .set('X-CSRF-Token', csrfRes.body.csrfToken)
    .send({ name, email, password })
    .expect(201);

  const loginRes = await agent
    .post('/api/auth/login')
    .set('X-CSRF-Token', csrfRes.body.csrfToken)
    .send({ email, password })
    .expect(200);

  return {
    agent,
    user: loginRes.body.user,
    csrfToken: loginRes.body.csrfToken,
  };
}

async function uploadSampleFile(agent, csrfToken, buf = PDF_BYTES, filename = 'secret.pdf') {
  const res = await agent
    .post('/api/documents')
    .set('X-CSRF-Token', csrfToken)
    .attach('file', buf, filename)
    .expect(201);
  return res.body.document;
}

function normalizeHeadersForComparison(headers) {
  const copy = { ...headers };
  delete copy.date;
  return copy;
}

describe('Documents View and Download API', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await Promise.all([...pendingRequests]);
    await stopTestDatabase();
  });

  it('refuses logged-out requests with 401 and writes no audit entries', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const doc = await uploadSampleFile(alice.agent, alice.csrfToken);

    const anon = request.agent(app);
    await anon.get(`/api/documents/${doc.id}/view`).expect(401);
    await anon.get(`/api/documents/${doc.id}/download`).expect(401);

    assert.equal(await AuditLog.countDocuments({ action: { $in: ['view', 'download'] } }), 0);
  });

  it('returns identical 404 status, body, and headers for invalid id, not found, not shared, and deleted documents', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const bob = await signupAndLogin(app, {
      name: 'Bob',
      email: 'bob@example.com',
    });

    const unsharedDoc = await uploadSampleFile(alice.agent, alice.csrfToken, PDF_BYTES, 'unshared.pdf');
    const deletedDoc = await uploadSampleFile(alice.agent, alice.csrfToken, PDF_BYTES, 'deleted.pdf');
    await Document.updateOne({ _id: deletedDoc.id }, { $set: { deletedAt: new Date() } });

    const missingId = new mongoose.Types.ObjectId().toString();
    const invalidId = 'not-a-valid-object-id';

    for (const mode of ['view', 'download']) {
      const invalidRes = await bob.agent.get(`/api/documents/${invalidId}/${mode}`).expect(404);
      const missingRes = await bob.agent.get(`/api/documents/${missingId}/${mode}`).expect(404);
      const unsharedRes = await bob.agent.get(`/api/documents/${unsharedDoc.id}/${mode}`).expect(404);
      const deletedRes = await bob.agent.get(`/api/documents/${deletedDoc.id}/${mode}`).expect(404);

      assert.deepEqual(invalidRes.body, missingRes.body);
      assert.deepEqual(unsharedRes.body, missingRes.body);
      assert.deepEqual(deletedRes.body, missingRes.body);

      assert.deepEqual(
        normalizeHeadersForComparison(invalidRes.headers),
        normalizeHeadersForComparison(missingRes.headers)
      );
      assert.deepEqual(
        normalizeHeadersForComparison(unsharedRes.headers),
        normalizeHeadersForComparison(missingRes.headers)
      );
      assert.deepEqual(
        normalizeHeadersForComparison(deletedRes.headers),
        normalizeHeadersForComparison(missingRes.headers)
      );
    }

    assert.equal(await AuditLog.countDocuments({ action: { $in: ['view', 'download'] } }), 0);
  });

  it('denies admin users access to other users file contents', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const doc = await uploadSampleFile(alice.agent, alice.csrfToken);

    const passwordHash = await bcrypt.hash('AdminPassword123', 4);
    await User.create({
      name: 'Admin User',
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });

    const adminAgent = request.agent(app);
    const csrfToken = (await adminAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    const loginRes = await adminAgent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({ email: 'admin@example.com', password: 'AdminPassword123' })
      .expect(200);
    assert.equal(loginRes.body.user.role, 'admin');

    await adminAgent.get(`/api/documents/${doc.id}/view`).expect(404);
    await adminAgent.get(`/api/documents/${doc.id}/download`).expect(404);

    assert.equal(await AuditLog.countDocuments({ action: { $in: ['view', 'download'] } }), 0);
  });

  it('enforces view vs download share permissions, allows view on download share, and revokes immediately when share is removed', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const bob = await signupAndLogin(app, {
      name: 'Bob',
      email: 'bob@example.com',
    });
    const carol = await signupAndLogin(app, {
      name: 'Carol',
      email: 'carol@example.com',
    });

    const doc = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'notes.txt');

    // Direct DB share records: Bob = view-only, Carol = download
    await Document.updateOne(
      { _id: doc.id },
      {
        $set: {
          shares: [
            { userId: new mongoose.Types.ObjectId(bob.user.id), permission: 'view' },
            { userId: new mongoose.Types.ObjectId(carol.user.id), permission: 'download' },
          ],
        },
      }
    );

    // Owner can view and download
    const ownerView = await alice.agent.get(`/api/documents/${doc.id}/view`).expect(200);
    assert.equal(ownerView.text, TXT_BYTES.toString('utf8'));
    const ownerDownload = await alice.agent.get(`/api/documents/${doc.id}/download`).expect(200);
    assert.equal(ownerDownload.text, TXT_BYTES.toString('utf8'));

    // Bob (view-only) can view, but download returns 403 and writes no download audit entry
    const bobView = await bob.agent.get(`/api/documents/${doc.id}/view`).expect(200);
    assert.equal(bobView.text, TXT_BYTES.toString('utf8'));
    await bob.agent.get(`/api/documents/${doc.id}/download`).expect(403);
    assert.equal(
      await AuditLog.countDocuments({ actorId: bob.user.id, action: 'download' }),
      0
    );

    // Carol (download share) can both view and download
    const carolView = await carol.agent.get(`/api/documents/${doc.id}/view`).expect(200);
    assert.equal(carolView.text, TXT_BYTES.toString('utf8'));
    const carolDownload = await carol.agent.get(`/api/documents/${doc.id}/download`).expect(200);
    assert.equal(carolDownload.text, TXT_BYTES.toString('utf8'));

    assert.equal(
      await AuditLog.countDocuments({ actorId: carol.user.id, action: 'view' }),
      1
    );
    assert.equal(
      await AuditLog.countDocuments({ actorId: carol.user.id, action: 'download' }),
      1
    );

    // Remove Carol's share directly in DB -> immediate 404 on both view and download
    await Document.updateOne(
      { _id: doc.id },
      { $pull: { shares: { userId: new mongoose.Types.ObjectId(carol.user.id) } } }
    );

    await carol.agent.get(`/api/documents/${doc.id}/view`).expect(404);
    await carol.agent.get(`/api/documents/${doc.id}/download`).expect(404);

    // Audit count for Carol did not increase after revocation
    assert.equal(
      await AuditLog.countDocuments({ actorId: carol.user.id, action: { $in: ['view', 'download'] } }),
      2
    );

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('sends required security headers and sanitized Content-Disposition filenames', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    const doc = await uploadSampleFile(
      alice.agent,
      alice.csrfToken,
      PDF_BYTES,
      'bad"name;evil\r\n.pdf'
    );

    const viewRes = await alice.agent.get(`/api/documents/${doc.id}/view`).expect(200);
    assert.equal(viewRes.headers['cache-control'], 'no-store');
    assert.equal(viewRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(
      viewRes.headers['content-security-policy'],
      "default-src 'none'; sandbox"
    );
    assert.equal(viewRes.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(viewRes.headers['accept-ranges'], 'none');
    assert.match(viewRes.headers['content-type'], /^application\/pdf/);
    assert.equal(
      viewRes.headers['content-disposition'],
      'inline; filename="bad_name_evil.pdf"; filename*=UTF-8\'\'bad_name_evil.pdf'
    );

    const dlRes = await alice.agent.get(`/api/documents/${doc.id}/download`).expect(200);
    assert.equal(dlRes.headers['cache-control'], 'no-store');
    assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(
      dlRes.headers['content-security-policy'],
      "default-src 'none'; sandbox"
    );
    assert.equal(dlRes.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(dlRes.headers['accept-ranges'], 'none');
    assert.equal(
      dlRes.headers['content-disposition'],
      'attachment; filename="bad_name_evil.pdf"; filename*=UTF-8\'\'bad_name_evil.pdf'
    );
  });

  it('sends zero bytes if audit write fails on view or download', async () => {
    const app = createTestApp({
      recordAudit: async (event, opts) => {
        if (event.action === 'view' || event.action === 'download') {
          throw new Error(`Simulated ${event.action} audit failure`);
        }
        return recordAudit(event, opts);
      },
    });

    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const doc = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'secret.txt');

    const viewFail = await alice.agent.get(`/api/documents/${doc.id}/view`).expect(500);
    assert.equal(viewFail.text.includes('Confidential TrustVault Text Content'), false);

    const downloadFail = await alice.agent.get(`/api/documents/${doc.id}/download`).expect(500);
    assert.equal(downloadFail.text.includes('Confidential TrustVault Text Content'), false);

    assert.equal(
      await AuditLog.countDocuments({ action: { $in: ['view', 'download'] } }),
      0
    );
  });

  it('ends response with error and logs once without a second audit entry if stream fails after audit write', async () => {
    let streamMode = 'pre-data-error';
    const openedStreams = [];
    const app = createTestApp({
      openGridFSDownloadStream: () => {
        const stream = new PassThrough();
        openedStreams.push(stream);
        if (streamMode === 'pre-data-error') {
          process.nextTick(() => stream.destroy(new Error('Simulated pre-data stream error')));
        } else {
          process.nextTick(() => {
            stream.write(Buffer.from('partial'));
            process.nextTick(() => stream.destroy(new Error('Simulated mid-stream error')));
          });
        }
        return stream;
      },
    });

    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const doc = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'broken.txt');

    // Pre-data stream error ends with 500 and writes only 1 view entry
    await alice.agent.get(`/api/documents/${doc.id}/view`).expect(500);
    assert.equal(await AuditLog.countDocuments({ action: 'view' }), 1);

    // Mid-stream error destroys response with error and writes only 1 download entry
    streamMode = 'mid-stream-error';
    await assert.rejects(() => alice.agent.get(`/api/documents/${doc.id}/download`));
    assert.equal(await AuditLog.countDocuments({ action: 'download' }), 1);

    await Promise.all(
      openedStreams.map((s) =>
        s.closed ? Promise.resolve() : new Promise((resolve) => s.once('close', resolve))
      )
    );

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('does not throw ERR_HTTP_HEADERS_SENT when a stream or error occurs mid-response', async () => {
    const uncaughtErrors = [];
    const onUncaught = (err) => uncaughtErrors.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      // 1. Mid-response stream failure through /api/documents/:id/download
      const openedStreams = [];
      const app = createTestApp({
        openGridFSDownloadStream: () => {
          const stream = new PassThrough();
          openedStreams.push(stream);
          process.nextTick(() => {
            stream.write(Buffer.from('partial-chunk'));
            process.nextTick(() => stream.destroy(new Error('Mid-response failure')));
          });
          return stream;
        },
      });

      const alice = await signupAndLogin(app, {
        name: 'Alice',
        email: 'alice@example.com',
      });
      const doc = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'midfail.txt');

      await assert.rejects(() => alice.agent.get(`/api/documents/${doc.id}/download`));
      await Promise.all(
        openedStreams.map((s) =>
          s.closed ? Promise.resolve() : new Promise((resolve) => s.once('close', resolve))
        )
      );

      // 2. Global errorHandler receiving next(err) after res.headersSent === true
      const testApp = express();
      testApp.get('/mid-error', (_req, res, next) => {
        res.status(200);
        res.write('first-chunk');
        next(new Error('Simulated mid-response error passed to errorHandler'));
      });
      testApp.use(errorHandler);

      await assert.rejects(() => request(testApp).get('/mid-error'));

      const headersSentErrors = uncaughtErrors.filter(
        (err) => err?.code === 'ERR_HTTP_HEADERS_SENT'
      );
      assert.equal(headersSentErrors.length, 0);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('handles HEAD and Range requests so they cannot skip auditing or create duplicate entries', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const doc = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'range.txt');

    // HEAD is rejected (401 logged out, 405 authenticated) and writes zero audit entries
    await request(app).head(`/api/documents/${doc.id}/view`).expect(401);
    await alice.agent.head(`/api/documents/${doc.id}/view`).expect(405);
    await alice.agent.head(`/api/documents/${doc.id}/download`).expect(405);
    assert.equal(
      await AuditLog.countDocuments({ action: { $in: ['view', 'download'] } }),
      0
    );

    // Range requests return full 200 with Accept-Ranges: none and write exactly 1 audit entry each
    const rangeView = await alice.agent
      .get(`/api/documents/${doc.id}/view`)
      .set('Range', 'bytes=0-4')
      .expect(200);
    assert.equal(rangeView.headers['accept-ranges'], 'none');
    assert.equal(rangeView.text, TXT_BYTES.toString('utf8'));

    const rangeDownload = await alice.agent
      .get(`/api/documents/${doc.id}/download`)
      .set('Range', 'bytes=0-4')
      .expect(200);
    assert.equal(rangeDownload.headers['accept-ranges'], 'none');
    assert.equal(rangeDownload.text, TXT_BYTES.toString('utf8'));

    assert.equal(await AuditLog.countDocuments({ action: 'view' }), 1);
    assert.equal(await AuditLog.countDocuments({ action: 'download' }), 1);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('enforces one share per user, updates on re-sharing, and uses highest level if duplicates exist', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const bob = await signupAndLogin(app, {
      name: 'Bob',
      email: 'bob@example.com',
    });

    const uploaded = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'shared.txt');
    const doc = await Document.findById(uploaded.id);
    const bobObjectId = new mongoose.Types.ObjectId(bob.user.id);

    upsertShareEntry(doc, { userId: bobObjectId, permission: 'view' });
    await doc.save();
    assert.equal(doc.shares.length, 1);
    assert.equal(doc.shares[0].permission, 'view');

    // Re-sharing updates existing entry instead of creating a duplicate
    upsertShareEntry(doc, { userId: bobObjectId, permission: 'download' });
    await doc.save();
    assert.equal(doc.shares.length, 1);
    assert.equal(doc.shares[0].permission, 'download');

    // Direct duplicate push is rejected by schema validation
    doc.shares.push({ userId: bobObjectId, permission: 'view' });
    await assert.rejects(() => doc.save(), /one share entry per user/i);

    // If duplicates somehow exist in raw DB, access check & list pick highest level ('download')
    await Document.collection.updateOne(
      { _id: doc._id },
      {
        $set: {
          shares: [
            { userId: bobObjectId, permission: 'view' },
            { userId: bobObjectId, permission: 'download' },
          ],
        },
      }
    );

    const bobList = await bob.agent.get('/api/documents').expect(200);
    assert.equal(bobList.body.shared.length, 1);
    assert.equal(bobList.body.shared[0].permission, 'download');

    await bob.agent.get(`/api/documents/${uploaded.id}/view`).expect(200);
    await bob.agent.get(`/api/documents/${uploaded.id}/download`).expect(200);
  });

  it('treats "." and ".." filenames as "document" in headers', async () => {
    assert.equal(sanitizeHeaderFilename('.'), 'document');
    assert.equal(sanitizeHeaderFilename('..'), 'document');
    assert.equal(sanitizeHeaderFilename('   '), 'document');

    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const uploaded = await uploadSampleFile(alice.agent, alice.csrfToken, TXT_BYTES, 'normal.txt');

    await Document.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(uploaded.id) },
      { $set: { originalName: '..' } }
    );

    const viewRes = await alice.agent.get(`/api/documents/${uploaded.id}/view`).expect(200);
    assert.equal(
      viewRes.headers['content-disposition'],
      'inline; filename="document"; filename*=UTF-8\'\'document'
    );

    const dlRes = await alice.agent.get(`/api/documents/${uploaded.id}/download`).expect(200);
    assert.equal(
      dlRes.headers['content-disposition'],
      'attachment; filename="document"; filename*=UTF-8\'\'document'
    );
  });
});
