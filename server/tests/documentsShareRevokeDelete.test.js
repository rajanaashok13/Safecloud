import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import createApp from '../src/app.js';
import User from '../src/models/User.js';
import Document from '../src/models/Document.js';
import AuditLog from '../src/models/AuditLog.js';
import { recordAudit, verifyAuditChain } from '../src/services/auditService.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

const TXT_BYTES = Buffer.from('Share/Revoke/Delete Test Content\n', 'utf8');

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

async function createAdminAndLogin(app, { name, email, password = 'AdminPassword123' }) {
  const passwordHash = await bcrypt.hash(password, 4);
  await User.create({ name, email, passwordHash, role: 'admin' });
  const agent = request.agent(app);
  const csrfRes = await agent.get('/api/auth/csrf').expect(200);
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

async function uploadTxt(agent, csrfToken, filename = 'doc.txt') {
  const res = await agent
    .post('/api/documents')
    .set('X-CSRF-Token', csrfToken)
    .attach('file', TXT_BYTES, filename)
    .expect(201);
  return res.body.document;
}

function normalizeHeadersForComparison(headers) {
  const copy = { ...headers };
  delete copy.date;
  return copy;
}

describe('Documents Share, Revoke, and Delete API', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
  });

  it('refuses logged-out and missing/invalid CSRF requests on share, revoke, and delete', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken);

    const anon = request.agent(app);
    const anonCsrf = (await anon.get('/api/auth/csrf').expect(200)).body.csrfToken;

    await anon
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', anonCsrf)
      .send({ email: bob.user.email, level: 'view' })
      .expect(401);
    await anon
      .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', anonCsrf)
      .expect(401);
    await anon
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', anonCsrf)
      .expect(401);

    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .send({ email: bob.user.email, level: 'view' })
      .expect(403);
    await alice.agent
      .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', 'invalid')
      .expect(403);
    await alice.agent
      .delete(`/api/documents/${doc.id}`)
      .expect(403);
  });

  it('returns uniform 404 to non-owners and recipients for share, revoke, delete, and invalid IDs', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const carol = await signupAndLogin(app, { name: 'Carol', email: 'carol@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken);

    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'download' })
      .expect(200);

    const missingId = new mongoose.Types.ObjectId().toString();
    const invalidId = 'bad-id';

    // Non-owner Carol and recipient Bob both get identical 404 as missing/invalid document IDs
    const missingShareRes = await carol.agent
      .post(`/api/documents/${missingId}/shares`)
      .set('X-CSRF-Token', carol.csrfToken)
      .send({ email: carol.user.email, level: 'view' })
      .expect(404);
    const invalidShareRes = await carol.agent
      .post(`/api/documents/${invalidId}/shares`)
      .set('X-CSRF-Token', carol.csrfToken)
      .send({ email: carol.user.email, level: 'view' })
      .expect(404);
    const recipientShareRes = await bob.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', bob.csrfToken)
      .send({ email: carol.user.email, level: 'view' })
      .expect(404);
    const nonOwnerShareRes = await carol.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', carol.csrfToken)
      .send({ email: carol.user.email, level: 'view' })
      .expect(404);

    assert.deepEqual(invalidShareRes.body, missingShareRes.body);
    assert.deepEqual(recipientShareRes.body, missingShareRes.body);
    assert.deepEqual(nonOwnerShareRes.body, missingShareRes.body);
    assert.deepEqual(
      normalizeHeadersForComparison(recipientShareRes.headers),
      normalizeHeadersForComparison(missingShareRes.headers)
    );
    assert.deepEqual(
      normalizeHeadersForComparison(nonOwnerShareRes.headers),
      normalizeHeadersForComparison(missingShareRes.headers)
    );

    // Invalid :userId on revoke also returns the same uniform 404
    const invalidUserIdRevoke = await alice.agent
      .delete(`/api/documents/${doc.id}/shares/not-a-user-id`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(404);
    assert.deepEqual(invalidUserIdRevoke.body, missingShareRes.body);

    // Non-owner and recipient cannot revoke or delete
    const bobRevoke = await bob.agent
      .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', bob.csrfToken)
      .expect(404);
    const bobDelete = await bob.agent
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', bob.csrfToken)
      .expect(404);
    const carolDelete = await carol.agent
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', carol.csrfToken)
      .expect(404);

    assert.deepEqual(bobRevoke.body, missingShareRes.body);
    assert.deepEqual(bobDelete.body, missingShareRes.body);
    assert.deepEqual(carolDelete.body, missingShareRes.body);

    const dbDoc = await Document.findById(doc.id).lean();
    assert.equal(dbDoc.deletedAt, null);
    assert.equal(dbDoc.shares.length, 1);
  });

  it('prevents self-sharing and stops admins from sharing someone else’s document with themselves', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const admin = await createAdminAndLogin(app, { name: 'Admin', email: 'admin@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken);

    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: alice.user.email, level: 'view' })
      .expect(400);

    // Admin cannot grant themselves access to Alice's document
    await admin.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', admin.csrfToken)
      .send({ email: admin.user.email, level: 'download' })
      .expect(400);

    // Admin still has no access to file contents
    await admin.agent.get(`/api/documents/${doc.id}/view`).expect(404);
    await admin.agent.get(`/api/documents/${doc.id}/download`).expect(404);

    const dbDoc = await Document.findById(doc.id).lean();
    assert.deepEqual(dbDoc.shares, []);
  });

  it('populates recipient name and email only for owner, hides recipients from shared users, and enforces downgrade & revoke immediately', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const carol = await signupAndLogin(app, { name: 'Carol', email: 'carol@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'plan.txt');

    // Share with Bob at download and Carol at view
    const shareBob1 = await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'download' })
      .expect(200);
    assert.equal(shareBob1.body.document.shares.length, 1);
    assert.deepEqual(Object.keys(shareBob1.body.document.shares[0]).sort(), [
      'email',
      'grantedAt',
      'name',
      'permission',
      'userId',
    ]);

    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: carol.user.email, level: 'view' })
      .expect(200);

    // Owner sees both recipients with name & email only
    const aliceList = await alice.agent.get('/api/documents').expect(200);
    assert.equal(aliceList.body.owned[0].shares.length, 2);
    for (const s of aliceList.body.owned[0].shares) {
      assert.ok(s.name);
      assert.ok(s.email);
      assert.equal(s.passwordHash, undefined);
      assert.equal(s.role, undefined);
    }

    // Recipient Bob cannot see Carol or any shares list
    const bobList = await bob.agent.get('/api/documents').expect(200);
    assert.equal(bobList.body.shared.length, 1);
    assert.equal(bobList.body.shared[0].shares, undefined);

    const viewUrl = `/api/documents/${doc.id}/view`;
    const downloadUrl = `/api/documents/${doc.id}/download`;

    // Bob can view and download
    await bob.agent.get(viewUrl).expect(200);
    await bob.agent.get(downloadUrl).expect(200);

    // Downgrade Bob from download -> view; writes 1 share audit with previousLevel & newLevel
    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'view' })
      .expect(200);

    const shareAuditsForBob = await AuditLog.find({
      action: 'share',
      documentId: doc.id,
      'metadata.targetUserId': bob.user.id,
    })
      .sort({ seq: 1 })
      .lean();
    assert.equal(shareAuditsForBob.length, 2);
    assert.equal(shareAuditsForBob[0].metadata.previousLevel, null);
    assert.equal(shareAuditsForBob[0].metadata.newLevel, 'download');
    assert.equal(shareAuditsForBob[1].metadata.previousLevel, 'download');
    assert.equal(shareAuditsForBob[1].metadata.newLevel, 'view');

    // Previously working download URL is now refused with 403, view still 200
    await bob.agent.get(downloadUrl).expect(403);
    await bob.agent.get(viewUrl).expect(200);

    // Revoke Bob -> previously working view and download URLs immediately return 404
    await alice.agent
      .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(200);

    await bob.agent.get(viewUrl).expect(404);
    await bob.agent.get(downloadUrl).expect(404);

    const revokeAudits = await AuditLog.find({
      action: 'revoke',
      documentId: doc.id,
    }).lean();
    assert.equal(revokeAudits.length, 1);
    assert.equal(revokeAudits[0].metadata.targetUserId, bob.user.id);
    assert.equal(revokeAudits[0].metadata.level, 'view');

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('handles simultaneous share and revoke atomically without overwriting each other', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const carol = await signupAndLogin(app, { name: 'Carol', email: 'carol@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'concurrent.txt');

    // Initial share with Bob
    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'view' })
      .expect(200);

    // Concurrently share with Carol AND revoke Bob
    const [shareCarolRes, revokeBobRes] = await Promise.all([
      alice.agent
        .post(`/api/documents/${doc.id}/shares`)
        .set('X-CSRF-Token', alice.csrfToken)
        .send({ email: carol.user.email, level: 'download' }),
      alice.agent
        .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
        .set('X-CSRF-Token', alice.csrfToken),
    ]);

    assert.equal(shareCarolRes.status, 200);
    assert.equal(revokeBobRes.status, 200);

    const finalDoc = await Document.findById(doc.id).lean();
    assert.equal(finalDoc.shares.length, 1);
    assert.equal(finalDoc.shares[0].userId.toString(), carol.user.id);
    assert.equal(finalDoc.shares[0].permission, 'download');

    // Bob is refused; Carol can download
    await bob.agent.get(`/api/documents/${doc.id}/view`).expect(404);
    await carol.agent.get(`/api/documents/${doc.id}/download`).expect(200);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('makes deleted documents unreachable for everyone and deletes GridFS file only after commit', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const admin = await createAdminAndLogin(app, { name: 'Admin', email: 'admin@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'to-delete.txt');

    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'download' })
      .expect(200);

    await alice.agent
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(200);

    // Unreachable for owner, former recipient, and admin
    for (const actor of [alice, bob, admin]) {
      await actor.agent.get(`/api/documents/${doc.id}/view`).expect(404);
      await actor.agent.get(`/api/documents/${doc.id}/download`).expect(404);
      await actor.agent
        .post(`/api/documents/${doc.id}/shares`)
        .set('X-CSRF-Token', actor.csrfToken)
        .send({ email: bob.user.email, level: 'view' })
        .expect(404);
      await actor.agent
        .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
        .set('X-CSRF-Token', actor.csrfToken)
        .expect(404);
      await actor.agent
        .delete(`/api/documents/${doc.id}`)
        .set('X-CSRF-Token', actor.csrfToken)
        .expect(404);
    }

    const aliceList = await alice.agent.get('/api/documents').expect(200);
    const bobList = await bob.agent.get('/api/documents').expect(200);
    assert.deepEqual(aliceList.body.owned, []);
    assert.deepEqual(bobList.body.shared, []);

    // GridFS file removed and exactly 1 delete audit entry written
    assert.equal(
      await mongoose.connection.db.collection('documents.files').countDocuments(),
      0
    );
    assert.equal(await AuditLog.countDocuments({ action: 'delete', documentId: doc.id }), 1);

    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });

  it('logs GridFS deletion failure after delete commit without writing a second audit entry', async () => {
    const app = createTestApp({
      deleteGridFSFile: async () => {
        throw new Error('Simulated GridFS cleanup error');
      },
    });
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'gridfs-fail.txt');

    await alice.agent
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(200);

    await alice.agent.get(`/api/documents/${doc.id}/view`).expect(404);
    assert.equal(await AuditLog.countDocuments({ action: 'delete', documentId: doc.id }), 1);
    assert.equal((await verifyAuditChain()).valid, true);
  });

  it('rolls back share, revoke, and delete when audit write fails', async () => {
    let failAction = null;
    const app = createTestApp({
      recordAudit: async (event, opts) => {
        if (failAction && event.action === failAction) {
          throw new Error(`Simulated ${event.action} audit failure`);
        }
        return recordAudit(event, opts);
      },
    });

    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'rollback.txt');

    // 1. Share failure rolls back
    failAction = 'share';
    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'view' })
      .expect(500);
    assert.deepEqual((await Document.findById(doc.id).lean()).shares, []);

    // Succeed share normally
    failAction = null;
    await alice.agent
      .post(`/api/documents/${doc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'view' })
      .expect(200);

    // 2. Revoke failure rolls back -> Bob keeps access
    failAction = 'revoke';
    await alice.agent
      .delete(`/api/documents/${doc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(500);
    assert.equal((await Document.findById(doc.id).lean()).shares.length, 1);
    await bob.agent.get(`/api/documents/${doc.id}/view`).expect(200);

    // 3. Delete failure rolls back -> Document & GridFS remain intact
    failAction = 'delete';
    await alice.agent
      .delete(`/api/documents/${doc.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(500);
    assert.equal((await Document.findById(doc.id).lean()).deletedAt, null);
    assert.equal(
      await mongoose.connection.db.collection('documents.files').countDocuments(),
      1
    );
    await alice.agent.get(`/api/documents/${doc.id}/view`).expect(200);

    failAction = null;
    const verification = await verifyAuditChain();
    assert.equal(verification.valid, true, verification.error);
  });
});
