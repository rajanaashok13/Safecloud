import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import createApp from '../src/app.js';
import User from '../src/models/User.js';
import AuditHead from '../src/models/AuditHead.js';
import AuditLog from '../src/models/AuditLog.js';
import { createOrPromoteAdmin } from '../scripts/createAdmin.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

const execFileAsync = promisify(execFile);
const TXT_BYTES = Buffer.from('Audit Viewer Test Content\n', 'utf8');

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

async function uploadTxt(agent, csrfToken, filename = 'audit-doc.txt') {
  const res = await agent
    .post('/api/documents')
    .set('X-CSRF-Token', csrfToken)
    .attach('file', TXT_BYTES, filename)
    .expect(201);
  return res.body.document;
}

describe('Audit Trail Viewer, Verification, and Admin Seed Script', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
  });

  it('refuses logged-out requests with 401 and non-admin verify with 403', async () => {
    const app = createTestApp();
    await request(app).get('/api/audit').expect(401);
    await request(app).get('/api/audit/verify').expect(401);

    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    await alice.agent.get('/api/audit').expect(200);
    await alice.agent.get('/api/audit/verify').expect(403);
  });

  it('shows owner entries for their documents (including other users view/download and share/revoke/delete), newest first, without documentId:null or sensitive fields', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });

    const aliceDoc = await uploadTxt(alice.agent, alice.csrfToken, 'alice-secret.txt');
    const bobDoc = await uploadTxt(bob.agent, bob.csrfToken, 'bob-secret.txt');

    // Share aliceDoc with Bob at download
    await alice.agent
      .post(`/api/documents/${aliceDoc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'download' })
      .expect(200);

    // Bob views once and downloads once
    await bob.agent.get(`/api/documents/${aliceDoc.id}/view`).expect(200);
    await bob.agent.get(`/api/documents/${aliceDoc.id}/download`).expect(200);

    // Alice revokes Bob and deletes aliceDoc
    await alice.agent
      .delete(`/api/documents/${aliceDoc.id}/shares/${bob.user.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(200);
    await alice.agent
      .delete(`/api/documents/${aliceDoc.id}`)
      .set('X-CSRF-Token', alice.csrfToken)
      .expect(200);

    // Alice sees all 6 actions on her deleted document (newest first), including Bob's view/download
    const aliceAudit = await alice.agent.get('/api/audit?page=1&limit=3').expect(200);
    assert.equal(aliceAudit.body.pagination.total, 6);
    assert.equal(aliceAudit.body.pagination.totalPages, 2);
    assert.equal(aliceAudit.body.entries.length, 3);

    const aliceAuditPage2 = await alice.agent.get('/api/audit?page=2&limit=3').expect(200);
    const allAliceEntries = [...aliceAudit.body.entries, ...aliceAuditPage2.body.entries];

    assert.deepEqual(
      allAliceEntries.map((e) => e.action),
      ['delete', 'revoke', 'download', 'view', 'share', 'upload']
    );

    const viewEntries = allAliceEntries.filter((e) => e.action === 'view');
    assert.equal(viewEntries.length, 1);
    assert.equal(viewEntries[0].actor.email, 'bob@example.com');
    assert.equal(viewEntries[0].actor.name, 'Bob');
    assert.equal(viewEntries[0].document.name, 'alice-secret.txt');

    // Never exposes passwordHash, gridFsFileId, or login/signup/logout (documentId: null)
    for (const entry of allAliceEntries) {
      assert.ok(entry.document);
      assert.equal(entry.document.id, aliceDoc.id);
      assert.equal(entry.actor.passwordHash, undefined);
      assert.equal(entry.metadata.gridFsFileId, undefined);
    }

    // Bob (owner of bobDoc, former recipient of aliceDoc) cannot see any entries for aliceDoc
    const bobAudit = await bob.agent.get('/api/audit').expect(200);
    assert.equal(bobAudit.body.entries.length, 1);
    assert.equal(bobAudit.body.entries[0].document.id, bobDoc.id);
    assert.equal(bobAudit.body.entries[0].action, 'upload');
  });

  it('prevents share recipients from seeing the shared document audit trail', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });

    const aliceDoc = await uploadTxt(alice.agent, alice.csrfToken, 'shared-to-bob.txt');
    await alice.agent
      .post(`/api/documents/${aliceDoc.id}/shares`)
      .set('X-CSRF-Token', alice.csrfToken)
      .send({ email: bob.user.email, level: 'view' })
      .expect(200);
    await bob.agent.get(`/api/documents/${aliceDoc.id}/view`).expect(200);

    const bobAudit = await bob.agent.get('/api/audit').expect(200);
    assert.deepEqual(bobAudit.body.entries, []);
  });

  it('lets admins see all entries except other users logins, reads role from DB per request, and blocks admin file access', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    const doc = await uploadTxt(alice.agent, alice.csrfToken, 'alice-file.txt');

    const admin = await createAdminAndLogin(app, {
      name: 'Admin',
      email: 'admin@example.com',
    });

    // Admin sees Alice's upload (and signup/admin's own login), but NEVER Alice's login entry
    const adminAudit = await admin.agent.get('/api/audit?limit=50').expect(200);
    const otherLoginEntries = adminAudit.body.entries.filter(
      (e) => e.action === 'login' && e.actor?.email !== 'admin@example.com'
    );
    assert.equal(otherLoginEntries.length, 0);
    assert.ok(
      adminAudit.body.entries.some(
        (e) => e.action === 'upload' && e.document?.id === doc.id
      )
    );

    // Admin still cannot open file contents
    await admin.agent.get(`/api/documents/${doc.id}/view`).expect(404);
    await admin.agent.get(`/api/documents/${doc.id}/download`).expect(404);

    // Verify endpoint returns headHash, headSeq, and entry count
    const verifyRes = await admin.agent.get('/api/audit/verify').expect(200);
    const head = await AuditHead.findById('global').lean();
    assert.equal(verifyRes.body.ok, true);
    assert.equal(verifyRes.body.headSeq, head.seq);
    assert.equal(verifyRes.body.headHash, head.hash);
    assert.equal(verifyRes.body.count, await AuditLog.countDocuments());

    // Role is read fresh from DB on every request: demoting admin in DB immediately removes access
    await User.updateOne({ _id: admin.user.id }, { $set: { role: 'user' } });
    await admin.agent.get('/api/audit/verify').expect(403);
  });

  it('detects a tampered entry edited via raw DB driver and a deleted newest entry', async () => {
    const app = createTestApp();
    const alice = await signupAndLogin(app, { name: 'Alice', email: 'alice@example.com' });
    await uploadTxt(alice.agent, alice.csrfToken, 'file1.txt');
    const admin = await createAdminAndLogin(app, {
      name: 'Admin',
      email: 'admin@example.com',
    });

    const okRes = await admin.agent.get('/api/audit/verify').expect(200);
    assert.equal(okRes.body.ok, true);

    // 1. Delete newest entry directly via raw MongoDB driver
    const newest = await AuditLog.findOne().sort({ seq: -1 }).lean();
    await AuditLog.collection.deleteOne({ _id: newest._id });

    const deletedNewestVerify = await admin.agent.get('/api/audit/verify').expect(200);
    assert.equal(deletedNewestVerify.body.ok, false);
    assert.equal(deletedNewestVerify.body.firstBrokenSeq, newest.seq);

    // 2. Restore newest? Easier: clear and create fresh chain, then tamper entry #2 via raw driver
    await clearTestDatabase();
    const alice2 = await signupAndLogin(app, { name: 'Alice2', email: 'alice2@example.com' });
    await uploadTxt(alice2.agent, alice2.csrfToken, 'file2.txt');
    const admin2 = await createAdminAndLogin(app, {
      name: 'Admin2',
      email: 'admin2@example.com',
    });

    await AuditLog.collection.updateOne(
      { seq: 2 },
      { $set: { action: 'tampered_action' } }
    );

    const tamperedVerify = await admin2.agent.get('/api/audit/verify').expect(200);
    assert.equal(tamperedVerify.body.ok, false);
    assert.equal(tamperedVerify.body.firstBrokenSeq, 2);
  });

  it('returns 404 or 405 for POST, PUT, PATCH, and DELETE on /api/audit', async () => {
    const app = createTestApp();
    const admin = await createAdminAndLogin(app, {
      name: 'Admin',
      email: 'admin@example.com',
    });
    const beforeCount = await AuditLog.countDocuments();

    for (const method of ['post', 'put', 'patch', 'delete']) {
      const res = await admin.agent[method]('/api/audit')
        .set('X-CSRF-Token', admin.csrfToken)
        .send({ action: 'forged' });
      assert.ok(
        res.status === 404 || res.status === 405,
        `Expected 404 or 405 for ${method.toUpperCase()} /api/audit, got ${res.status}`
      );
    }

    assert.equal(await AuditLog.countDocuments(), beforeCount);
  });

  it('createAdmin script creates and promotes admins with audit entry, refuses NODE_ENV=test, and rejects CLI passwords', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      // Refuses when NODE_ENV === 'test'
      process.env.NODE_ENV = 'test';
      await assert.rejects(
        () =>
          createOrPromoteAdmin({
            email: 'blocked@example.com',
            password: 'StrongPassword123',
            bcryptRounds: 4,
          }),
        /test/i
      );

      process.env.NODE_ENV = 'development';

      // Create new admin
      const created = await createOrPromoteAdmin({
        email: 'seeded@example.com',
        password: 'StrongPassword123',
        name: 'Seeded Admin',
        bcryptRounds: 4,
      });
      assert.equal(created.status, 'created');
      const seededUser = await User.findOne({ email: 'seeded@example.com' }).lean();
      assert.equal(seededUser.role, 'admin');

      // Promote existing normal user
      const app = createTestApp();
      const bob = await signupAndLogin(app, { name: 'Bob', email: 'bob@example.com' });
      const promoted = await createOrPromoteAdmin({
        email: bob.user.email,
        bcryptRounds: 4,
      });
      assert.equal(promoted.status, 'promoted');
      assert.equal((await User.findById(bob.user.id).lean()).role, 'admin');

      const adminGrantEntries = await AuditLog.find({ action: 'admin_grant' })
        .sort({ seq: 1 })
        .lean();
      assert.equal(adminGrantEntries.length, 2);
      assert.equal(adminGrantEntries[0].actorId.toString(), seededUser._id.toString());
      assert.equal(adminGrantEntries[0].metadata.source, 'script');
      assert.equal(adminGrantEntries[1].actorId.toString(), bob.user.id);
      assert.equal(adminGrantEntries[1].metadata.source, 'script');
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }

    // CLI refuses extra argument (e.g., password passed on CLI)
    const scriptPath = path.resolve(process.cwd(), 'scripts/createAdmin.js');
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [scriptPath, 'cli@example.com', 'PasswordOnCli'], {
          env: { ...process.env, NODE_ENV: 'development' },
        }),
      (err) => err.code === 1 && /command line/i.test(err.stderr)
    );
  });
});
