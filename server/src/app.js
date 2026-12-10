import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import mongoose from 'mongoose';
import { getDatabaseStatus } from './config/db.js';
import { csrfProtection } from './middleware/csrf.js';
import { createAuthRouter } from './routes/auth.js';
import { createDocumentsRouter } from './routes/documents.js';
import { createAuditRouter } from './routes/audit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CLIENT_DIST_PATH = path.resolve(__dirname, '../../client/dist');

export const APP_SECURITY_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "frame-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function applyAppSecurityHeaders(res) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': APP_SECURITY_CSP,
  });
}

export const SESSION_COOKIE_NAME = 'trustvault.sid';

export function getSessionCookieOptions(isProduction) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/',
    maxAge: 1000 * 60 * 60 * 24 * 7,
  };
}

function buildSessionStore({ sessionStore, mongoClient, mongoUrl, isProduction }) {
  if (sessionStore) {
    return sessionStore;
  }
  if (mongoClient) {
    return MongoStore.create({ client: mongoClient });
  }
  if (mongoUrl) {
    return MongoStore.create({ mongoUrl });
  }
  if (mongoose.connection.readyState === 1) {
    return MongoStore.create({ client: mongoose.connection.getClient() });
  }
  if (isProduction) {
    throw new Error('A MongoDB session store is required in production.');
  }
  console.warn('MongoDB is not connected; falling back to in-memory session store in development.');
  return undefined;
}

export function errorHandler(err, _req, res, next) {
  console.error('Unhandled server error:', err);
  if (res.headersSent) {
    return next(err);
  }
  return res.status(500).json({ error: 'Internal server error.' });
}

export function createApp(options = {}) {
  const isProduction = (options.nodeEnv ?? process.env.NODE_ENV) === 'production';
  const sessionSecret =
    options.sessionSecret ?? process.env.SESSION_SECRET ?? (isProduction ? '' : 'dev-insecure-secret');

  if (!sessionSecret) {
    throw new Error('SESSION_SECRET is required.');
  }

  const app = express();

  if (isProduction) {
    app.set('trust proxy', 1);
  }

  app.use(express.json());

  const cookieOptions = getSessionCookieOptions(isProduction);
  const store = buildSessionStore({
    sessionStore: options.sessionStore,
    mongoClient: options.mongoClient,
    mongoUrl: options.mongoUrl,
    isProduction,
  });

  app.use(
    session({
      name: SESSION_COOKIE_NAME,
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      store,
      cookie: cookieOptions,
    })
  );

  app.get('/api/health', (_req, res) => {
    const database = getDatabaseStatus();
    res.status(200).json({
      status: 'ok',
      database,
    });
  });

  app.use('/api', csrfProtection);
  app.use(
    '/api/auth',
    createAuthRouter({
      sessionCookieName: SESSION_COOKIE_NAME,
      cookieOptions,
      bcryptRounds: options.bcryptRounds ?? 12,
      loginRateLimitOptions: options.loginRateLimitOptions,
      recordAudit: options.recordAudit,
    })
  );
  app.use(
    '/api/documents',
    createDocumentsRouter({
      recordAudit: options.recordAudit,
      findGridFSFile: options.findGridFSFile,
      openGridFSDownloadStream: options.openGridFSDownloadStream,
      deleteGridFSFile: options.deleteGridFSFile,
    })
  );
  app.use(
    '/api/audit',
    createAuditRouter({
      verifyAuditChain: options.verifyAuditChain,
    })
  );

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  if (isProduction) {
    const clientDistPath = options.clientDistPath ?? DEFAULT_CLIENT_DIST_PATH;
    const indexHtmlPath = path.join(clientDistPath, 'index.html');

    app.use((req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        return next();
      }
      applyAppSecurityHeaders(res);
      return next();
    });

    app.use(
      express.static(clientDistPath, {
        index: false,
        setHeaders(res, filePath) {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );

    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path === '/api' || req.path.startsWith('/api/')) {
        return next();
      }
      if (!fs.existsSync(indexHtmlPath)) {
        return res.status(404).json({ error: 'Client build not found.' });
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(indexHtmlPath);
    });
  }

  app.use(errorHandler);

  return app;
}

export default createApp;
