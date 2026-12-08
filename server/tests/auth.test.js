import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import createApp, { SESSION_COOKIE_NAME } from '../src/app.js';
import User from '../src/models/User.js';
import AuditLog from '../src/models/AuditLog.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

function createTestApp(overrides = {}) {
  return createApp({
    sessionSecret: 'test-session-secret',
    mongoClient: mongoose.connection.getClient(),
    bcryptRounds: 4,
    ...overrides,
  });
}

function extractSessionCookieValue(setCookieHeaders) {
  if (!Array.isArray(setCookieHeaders)) {
    return null;
  }
  const match = setCookieHeaders
    .map((header) => header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`)))
    .find(Boolean);
  return match ? match[1] : null;
}

describe('Authentication API', () => {
  before(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
  });

  it('validates signup, enforces 72-byte limit, hashes password, ignores role, and does not auto-login', async () => {
    const app = createTestApp();
    const agent = request.agent(app);

    const csrfRes = await agent.get('/api/auth/csrf').expect(200);
    const csrfToken = csrfRes.body.csrfToken;
    assert.ok(csrfToken);

    const badRes = await agent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrfToken)
      .send({ name: '', email: 'not-an-email', password: 'short' })
      .expect(400);
    assert.ok(badRes.body.details.name);
    assert.ok(badRes.body.details.email);
    assert.ok(badRes.body.details.password);

    // 37 chars ('é' is 2 bytes in UTF-8 => 74 bytes > 72-byte limit)
    const multiByteTooLong = 'é'.repeat(37);
    assert.equal(multiByteTooLong.length, 37);
    assert.equal(Buffer.byteLength(multiByteTooLong, 'utf8'), 74);

    const byteLimitRes = await agent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrfToken)
      .send({
        name: 'Byte Test',
        email: 'bytes@example.com',
        password: multiByteTooLong,
      })
      .expect(400);
    assert.ok(byteLimitRes.body.details.password);

    // Exactly 72 bytes should succeed
    const exact72Bytes = 'a'.repeat(72);
    const okRes = await agent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrfToken)
      .send({
        name: 'Alice',
        email: 'Alice@Example.com',
        password: exact72Bytes,
        role: 'admin',
      })
      .expect(201);

    assert.equal(okRes.body.user.email, 'alice@example.com');
    assert.equal(okRes.body.user.role, 'user');
    assert.equal(okRes.body.user.passwordHash, undefined);

    // Signup must NOT log the user in
    await agent.get('/api/auth/me').expect(401);

    const dbUser = await User.findOne({ email: 'alice@example.com' }).select('+passwordHash');
    assert.ok(dbUser);
    assert.equal(dbUser.role, 'user');
    assert.notEqual(dbUser.passwordHash, exact72Bytes);
    assert.match(dbUser.passwordHash, /^\$2[aby]\$/);

    await agent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrfToken)
      .send({
        name: 'Alice Duplicate',
        email: 'alice@example.com',
        password: 'StrongPassword123',
      })
      .expect(409);
  });

  it('regenerates session on login, serves /api/auth/me, and destroys session on logout', async () => {
    const app = createTestApp();
    const signupAgent = request.agent(app);

    const sCsrf = (await signupAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await signupAgent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', sCsrf)
      .send({
        name: 'Bob',
        email: 'bob@example.com',
        password: 'StrongPassword123',
      })
      .expect(201);

    // Separate login flow
    const agent = request.agent(app);
    await agent.get('/api/auth/me').expect(401);

    const csrfRes = await agent.get('/api/auth/csrf').expect(200);
    const preLoginCookie = extractSessionCookieValue(csrfRes.headers['set-cookie']);
    assert.ok(preLoginCookie);

    const loginRes = await agent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({
        email: 'bob@example.com',
        password: 'StrongPassword123',
      })
      .expect(200);

    const postLoginCookie = extractSessionCookieValue(loginRes.headers['set-cookie']);
    assert.ok(postLoginCookie);
    assert.notEqual(postLoginCookie, preLoginCookie);
    assert.equal(loginRes.body.user.email, 'bob@example.com');

    const meRes = await agent.get('/api/auth/me').expect(200);
    assert.equal(meRes.body.user.email, 'bob@example.com');

    await agent
      .post('/api/auth/logout')
      .set('X-CSRF-Token', loginRes.body.csrfToken)
      .expect(200);

    await agent.get('/api/auth/me').expect(401);
  });

  it('fails signup and login with no logged-in session if audit write fails', async () => {
    const failingApp = createTestApp({
      recordAudit: async () => {
        throw new Error('Simulated audit failure');
      },
    });
    const failingAgent = request.agent(failingApp);
    const csrf1 = (await failingAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;

    await failingAgent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrf1)
      .send({
        name: 'NoUser',
        email: 'nouser@example.com',
        password: 'StrongPassword123',
      })
      .expect(500);

    assert.equal(await User.findOne({ email: 'nouser@example.com' }), null);
    await failingAgent.get('/api/auth/me').expect(401);

    // Create a valid user with normal app, then attempt login with failing audit app
    const normalApp = createTestApp();
    const normalAgent = request.agent(normalApp);
    const csrf2 = (await normalAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;
    await normalAgent
      .post('/api/auth/signup')
      .set('X-CSRF-Token', csrf2)
      .send({
        name: 'Dana',
        email: 'dana@example.com',
        password: 'StrongPassword123',
      })
      .expect(201);

    const loginAgent = request.agent(failingApp);
    const csrf3 = (await loginAgent.get('/api/auth/csrf').expect(200)).body.csrfToken;

    await loginAgent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrf3)
      .send({
        email: 'dana@example.com',
        password: 'StrongPassword123',
      })
      .expect(500);

    await loginAgent.get('/api/auth/me').expect(401);

    const sessions = await mongoose.connection.db.collection('sessions').find().toArray();
    const loggedInSessions = sessions.filter((doc) => doc.session?.includes('userId'));
    assert.equal(loggedInSessions.length, 0);
  });

  it('sets httpOnly, sameSite=lax, and secure in production', async () => {
    const devApp = createTestApp({ nodeEnv: 'development' });
    const devRes = await request(devApp).get('/api/auth/csrf').expect(200);
    const devCookies = devRes.headers['set-cookie'].join('; ');
    assert.match(devCookies, /HttpOnly/i);
    assert.match(devCookies, /SameSite=Lax/i);
    assert.doesNotMatch(devCookies, /;\s*Secure/i);

    const prodApp = createTestApp({ nodeEnv: 'production' });
    const prodRes = await request(prodApp)
      .get('/api/auth/csrf')
      .set('X-Forwarded-Proto', 'https')
      .expect(200);
    const prodCookies = prodRes.headers['set-cookie'].join('; ');
    assert.match(prodCookies, /HttpOnly/i);
    assert.match(prodCookies, /SameSite=Lax/i);
    assert.match(prodCookies, /;\s*Secure/i);
  });

  it('rejects state-changing requests missing or with invalid CSRF token', async () => {
    const app = createTestApp();
    const agent = request.agent(app);

    await agent.get('/api/auth/csrf').expect(200);

    await agent
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'StrongPassword123' })
      .expect(403);

    await agent
      .post('/api/auth/login')
      .set('X-CSRF-Token', 'invalid-token')
      .send({ email: 'nobody@example.com', password: 'StrongPassword123' })
      .expect(403);
  });

  it('enforces login rate limiting', async () => {
    const app = createTestApp({
      loginRateLimitOptions: { windowMs: 60_000, limit: 3 },
    });
    const agent = request.agent(app);
    const csrfToken = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken;

    for (let i = 0; i < 3; i += 1) {
      await agent
        .post('/api/auth/login')
        .set('X-CSRF-Token', csrfToken)
        .send({ email: 'missing@example.com', password: 'WrongPassword123' })
        .expect(401);
    }

    await agent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({ email: 'missing@example.com', password: 'WrongPassword123' })
      .expect(429);

    const loginAudits = await AuditLog.countDocuments({ action: 'login' });
    assert.equal(loginAudits, 0);
  });
});
