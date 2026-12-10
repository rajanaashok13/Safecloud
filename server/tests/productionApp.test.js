import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import mongoose from 'mongoose';
import createApp, {
  APP_SECURITY_CSP,
  SESSION_COOKIE_NAME,
} from '../src/app.js';
import {
  clearTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './helpers/testDb.js';

const execFileAsync = promisify(execFile);
const TXT_BYTES = Buffer.from('Production Test Content\n', 'utf8');

function extractCookiePair(setCookieHeaders) {
  if (!Array.isArray(setCookieHeaders)) {
    return null;
  }
  const match = setCookieHeaders
    .map((header) => header.match(new RegExp(`(${SESSION_COOKIE_NAME}=[^;]+)`)))
    .find(Boolean);
  return match ? match[1] : null;
}

describe('Production Render Deployment & SPA Serving', () => {
  let tempDistDir;

  before(async () => {
    await startTestDatabase();
    tempDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safecloud-dist-'));
    fs.mkdirSync(path.join(tempDistDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(tempDistDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Safecloud</div></body></html>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tempDistDir, 'assets', 'app-abc123.js'),
      'console.log("safecloud");',
      'utf8'
    );
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  after(async () => {
    await stopTestDatabase();
    if (tempDistDir) {
      fs.rmSync(tempDistDir, { recursive: true, force: true });
    }
  });

  function createProdApp() {
    return createApp({
      nodeEnv: 'production',
      sessionSecret: 'prod-test-secret-do-not-leak',
      mongoClient: mongoose.connection.getClient(),
      bcryptRounds: 4,
      clientDistPath: tempDistDir,
    });
  }

  it('serves index.html for GET SPA routes with no-cache and security headers, and ignores non-GET SPA fallback', async () => {
    const app = createProdApp();

    for (const spaPath of ['/', '/audit', '/unknown/client/route']) {
      const res = await request(app).get(spaPath).expect(200);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.equal(res.headers['cache-control'], 'no-cache');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.equal(res.headers['content-security-policy'], APP_SECURITY_CSP);
      assert.match(res.text, /Safecloud/);
    }

    // SPA fallback answers GET only; HEAD and POST do not serve index.html
    const headRes = await request(app).head('/unknown/client/route').expect(404);
    assert.equal(headRes.text ?? '', '');
    await request(app).post('/unknown/client/route').expect(404);

    // Hashed assets under /assets get long caching + security headers
    const assetRes = await request(app).get('/assets/app-abc123.js').expect(200);
    assert.equal(
      assetRes.headers['cache-control'],
      'public, max-age=31536000, immutable'
    );
    assert.equal(assetRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(assetRes.headers['referrer-policy'], 'no-referrer');
    assert.equal(assetRes.headers['x-frame-options'], 'DENY');
    assert.equal(assetRes.headers['content-security-policy'], APP_SECURITY_CSP);
  });

  it('returns 404 JSON for unknown /api routes (including HEAD) and keeps HEAD 405 on file routes', async () => {
    const app = createProdApp();

    const getMissing = await request(app).get('/api/does-not-exist').expect(404);
    assert.deepEqual(getMissing.body, { error: 'API route not found.' });

    const headMissing = await request(app).head('/api/does-not-exist').expect(404);
    assert.doesNotMatch(headMissing.headers['content-type'] || '', /text\/html/);

    // Authenticated HEAD on /api/documents/:id/view keeps 405 (401 when logged out)
    const id = new mongoose.Types.ObjectId().toString();
    await request(app).head(`/api/documents/${id}/view`).expect(401);
  });

  it('keeps strict no-store and sandboxed CSP headers on file responses in production', async () => {
    const app = createProdApp();

    const csrfRes = await request(app)
      .get('/api/auth/csrf')
      .set('X-Forwarded-Proto', 'https')
      .expect(200);
    let cookie = extractCookiePair(csrfRes.headers['set-cookie']);

    await request(app)
      .post('/api/auth/signup')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ name: 'Alice', email: 'alice@example.com', password: 'StrongPassword123' })
      .expect(201);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ email: 'alice@example.com', password: 'StrongPassword123' })
      .expect(200);

    cookie = extractCookiePair(loginRes.headers['set-cookie']);
    const csrfToken = loginRes.body.csrfToken;

    const uploadRes = await request(app)
      .post('/api/documents')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfToken)
      .attach('file', TXT_BYTES, 'prod.txt')
      .expect(201);

    const viewRes = await request(app)
      .get(`/api/documents/${uploadRes.body.document.id}/view`)
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .expect(200);

    assert.equal(viewRes.headers['cache-control'], 'no-store');
    assert.equal(viewRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(
      viewRes.headers['content-security-policy'],
      "default-src 'none'; sandbox"
    );
    assert.equal(viewRes.headers['cross-origin-resource-policy'], 'same-origin');

    await request(app)
      .head(`/api/documents/${uploadRes.body.document.id}/view`)
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .expect(405);
  });

  it('sets trust proxy and Secure session cookies behind proxy and preserves session over HTTPS headers', async () => {
    const app = createProdApp();
    assert.equal(app.get('trust proxy'), 1);

    const csrfRes = await request(app)
      .get('/api/auth/csrf')
      .set('X-Forwarded-Proto', 'https')
      .expect(200);

    const cookieHeader = csrfRes.headers['set-cookie'].join('; ');
    assert.match(cookieHeader, /Secure/i);
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /SameSite=Lax/i);

    let cookie = extractCookiePair(csrfRes.headers['set-cookie']);
    assert.ok(cookie);

    await request(app)
      .post('/api/auth/signup')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ name: 'Bob', email: 'bob@example.com', password: 'StrongPassword123' })
      .expect(201);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ email: 'bob@example.com', password: 'StrongPassword123' })
      .expect(200);

    const loginCookieHeader = loginRes.headers['set-cookie'].join('; ');
    assert.match(loginCookieHeader, /Secure/i);
    cookie = extractCookiePair(loginRes.headers['set-cookie']);

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', cookie)
      .expect(200);
    assert.equal(meRes.body.user.email, 'bob@example.com');
  });

  it('exposes /api/health without revealing secrets and refuses startup when production env vars are missing', async () => {
    const app = createProdApp();
    const healthRes = await request(app).get('/api/health').expect(200);
    assert.equal(healthRes.body.status, 'ok');
    assert.equal(healthRes.body.database.connected, true);
    assert.equal(healthRes.text.includes('prod-test-secret-do-not-leak'), false);

    const indexPath = path.resolve(process.cwd(), 'src/index.js');

    // Missing SESSION_SECRET in production -> exit code 1
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [indexPath], {
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            NODE_ENV: 'production',
            MONGO_URI: 'mongodb://127.0.0.1:27017/trustvault_test',
            SESSION_SECRET: '',
          },
        }),
      (err) => err.code === 1 && /SESSION_SECRET/.test(err.stderr)
    );

    // Missing MONGO_URI in production -> exit code 1
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [indexPath], {
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            NODE_ENV: 'production',
            MONGO_URI: '',
            SESSION_SECRET: 'some-secret',
          },
        }),
      (err) => err.code === 1 && /MONGO_URI/.test(err.stderr)
    );
  });
});
