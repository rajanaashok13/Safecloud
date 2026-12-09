import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import createApp from '../src/app.js';
import Document from '../src/models/Document.js';
import AuditHead from '../src/models/AuditHead.js';
import AuditLog from '../src/models/AuditLog.js';
import { verifyAuditChain } from '../src/services/auditService.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_TXT = Buffer.from('Hello TrustVault!\nLine 2.\n', 'utf8');
const HTML_IN_TXT = Buffer.from('<h1>Hello</h1><script>alert(1)</script>', 'utf8');

function createTestApp(overrides = {}) {
  return createApp({
    sessionSecret: 'test-session-secret',
    mongoClient: mongoose.connection.getClient(),
    bcryptRounds: 4,
    ...overrides,
  });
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

async function countGridFsFilesAndChunks() {
  const files = await mongoose.connection.db.collection('documents.files').countDocuments();
  const chunks = await mongoose.connection.db.collection('documents.chunks').countDocuments();
  return { files, chunks };
}

describe('Documents Upload and My Documents API', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
  });

  it('refuses logged-out requests for upload and list', async () => {
    const app = createTestApp();
    const agent = request.agent(app);
    const csrfToken = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;

    await agent.get('/api/documents').expect(401);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', VALID_PDF, 'secret.pdf')
      .expect(401);

    assert.equal(await Document.countDocuments(), 0);
    assert.deepEqual(await countGridFsFilesAndChunks(), { files: 0, chunks: 0 });
  });

  it('enforces CSRF protection on multipart uploads', async () => {
    const app = createTestApp();
    const { agent } = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    await agent
      .post('/api/documents')
      .attach('file', VALID_PDF, 'doc.pdf')
      .expect(403);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', 'wrong-token')
      .attach('file', VALID_PDF, 'doc.pdf')
      .expect(403);

    assert.equal(await Document.countDocuments(), 0);
  });

  it('uploads valid PDF, PNG, JPG, and TXT (including HTML text) with audit entry and hides gridFsFileId', async () => {
    const app = createTestApp();
    const { agent, user, csrfToken } = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    const uploads = [
      { buf: VALID_PDF, name: 'report.pdf', mime: 'application/pdf' },
      { buf: VALID_PNG, name: 'diagram.png', mime: 'image/png' },
      { buf: VALID_JPG, name: 'photo.jpg', mime: 'image/jpeg' },
      { buf: VALID_TXT, name: 'notes.txt', mime: 'text/plain' },
      { buf: HTML_IN_TXT, name: 'snippet.txt', mime: 'text/plain' },
    ];

    for (const item of uploads) {
      const res = await agent
        .post('/api/documents')
        .set('X-CSRF-Token', csrfToken)
        .attach('file', item.buf, item.name)
        .expect(201);

      assert.equal(res.body.document.originalName, item.name);
      assert.equal(res.body.document.mimeType, item.mime);
      assert.equal(res.body.document.size, item.buf.length);
      assert.equal(res.body.document.gridFsFileId, undefined);
      assert.equal(res.body.document.isPrivate, undefined);
    }

    const dbDocs = await Document.find().lean();
    assert.equal(dbDocs.length, uploads.length);
    for (const doc of dbDocs) {
      assert.equal(doc.ownerId.toString(), user.id);
      assert.deepEqual(doc.shares, []);
      assert.equal(doc.deletedAt, null);
    }

    const uploadAudits = await AuditLog.find({ action: 'upload' }).lean();
    assert.equal(uploadAudits.length, uploads.length);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('restricts extra multipart fields and multiple files', async () => {
    const app = createTestApp();
    const { agent, csrfToken } = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .field('ownerId', new mongoose.Types.ObjectId().toString())
      .attach('file', VALID_TXT, 'notes.txt')
      .expect(400);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', VALID_TXT, 'one.txt')
      .attach('file', VALID_TXT, 'two.txt')
      .expect(400);

    assert.equal(await Document.countDocuments(), 0);
    assert.deepEqual(await countGridFsFilesAndChunks(), { files: 0, chunks: 0 });
  });

  it('isolates Owned by me and Shared with me lists per user and excludes deleted documents', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const bob = await signupAndLogin(app, {
      name: 'Bob',
      email: 'bob@example.com',
    });

    const uploadRes = await alice.agent
      .post('/api/documents')
      .set('X-CSRF-Token', alice.csrfToken)
      .attach('file', VALID_PDF, 'private-alice.pdf')
      .expect(201);

    // Bob cannot see Alice's unshared document
    const bobList1 = await bob.agent.get('/api/documents').expect(200);
    assert.deepEqual(bobList1.body.owned, []);
    assert.deepEqual(bobList1.body.shared, []);

    // Alice sees her document in owned, never with gridFsFileId
    const aliceList = await alice.agent.get('/api/documents').expect(200);
    assert.equal(aliceList.body.owned.length, 1);
    assert.equal(aliceList.body.owned[0].id, uploadRes.body.document.id);
    assert.equal(aliceList.body.owned[0].gridFsFileId, undefined);
    assert.deepEqual(aliceList.body.shared, []);

    // Seed a share for Bob and a soft-deleted document
    await Document.updateOne(
      { _id: uploadRes.body.document.id },
      {
        $set: {
          shares: [
            { userId: new mongoose.Types.ObjectId(bob.user.id), permission: 'view' },
            { userId: new mongoose.Types.ObjectId(), permission: 'download' },
          ],
        },
      }
    );

    const bobList2 = await bob.agent.get('/api/documents').expect(200);
    assert.equal(bobList2.body.shared.length, 1);
    assert.equal(bobList2.body.shared[0].id, uploadRes.body.document.id);
    assert.equal(bobList2.body.shared[0].permission, 'view');
    assert.equal(bobList2.body.shared[0].gridFsFileId, undefined);
    assert.equal(bobList2.body.shared[0].shares, undefined);

    // Soft-deleted documents are excluded from both lists
    await Document.updateOne(
      { _id: uploadRes.body.document.id },
      { $set: { deletedAt: new Date() } }
    );

    const aliceAfterDelete = await alice.agent.get('/api/documents').expect(200);
    const bobAfterDelete = await bob.agent.get('/api/documents').expect(200);
    assert.deepEqual(aliceAfterDelete.body.owned, []);
    assert.deepEqual(bobAfterDelete.body.shared, []);
  });

  it('refuses spoofed types, disallowed extensions, empty files, and > 5 MB files without leaving artifacts', async () => {
    const app = createTestApp();
    const { agent, csrfToken } = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    const binarySpoof = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]); // PE/MZ header

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', binarySpoof, 'fake.pdf')
      .expect(400);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', binarySpoof, 'fake.txt')
      .expect(400);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', VALID_PNG, 'wrong-ext.pdf')
      .expect(400);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', Buffer.from('<html></html>'), 'page.html')
      .expect(400);

    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', Buffer.alloc(0), 'empty.txt')
      .expect(400);

    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0x41);
    await agent
      .post('/api/documents')
      .set('X-CSRF-Token', csrfToken)
      .attach('file', oversized, 'too-big.txt')
      .expect(413);

    assert.equal(await Document.countDocuments(), 0);
    assert.deepEqual(await countGridFsFilesAndChunks(), { files: 0, chunks: 0 });
    assert.equal(await AuditLog.countDocuments({ action: 'upload' }), 0);
  });

  it('cleans up Document and GridFS file when audit write fails', async () => {
    const normalApp = createTestApp();
    const { user } = await signupAndLogin(normalApp, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    const uploadFailingApp = createTestApp({
      recordAudit: async (event, opts) => {
        if (event.action === 'upload') {
          throw new Error('Simulated upload audit failure');
        }
        const { recordAudit } = await import('../src/services/auditService.js');
        return recordAudit(event, opts);
      },
    });

    const uploadAgent = request.agent(uploadFailingApp);
    const csrf = (await uploadAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    const loginRes = await uploadAgent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrf)
      .send({ email: user.email, password: 'StrongPassword123' })
      .expect(200);

    await uploadAgent
      .post('/api/documents')
      .set('X-CSRF-Token', loginRes.body.csrfToken)
      .attach('file', VALID_PDF, 'should-rollback.pdf')
      .expect(500);

    assert.equal(await Document.countDocuments(), 0);
    assert.deepEqual(await countGridFsFilesAndChunks(), { files: 0, chunks: 0 });
    assert.equal(await AuditLog.countDocuments({ action: 'upload' }), 0);
  });

  it('handles simultaneous uploads starting from an empty audit log with valid hash chain', async () => {
    const app = createTestApp();
    const { agent, csrfToken } = await signupAndLogin(app, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    // Clear audit collections so the audit log starts empty right before concurrent uploads
    await AuditLog.collection.deleteMany({});
    await AuditHead.collection.deleteMany({});
    assert.equal(await AuditLog.countDocuments(), 0);
    assert.equal(await AuditHead.countDocuments(), 0);

    const totalUploads = 6;
    const responses = await Promise.all(
      Array.from({ length: totalUploads }, (_, idx) =>
        agent
          .post('/api/documents')
          .set('X-CSRF-Token', csrfToken)
          .attach('file', Buffer.from(`File content #${idx}\n`, 'utf8'), `doc-${idx}.txt`)
      )
    );

    for (const res of responses) {
      assert.equal(res.status, 201);
    }

    assert.equal(await Document.countDocuments(), totalUploads);
    assert.equal(await AuditLog.countDocuments({ action: 'upload' }), totalUploads);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
    assert.equal(verification.count, totalUploads);
  });
});
