import crypto from 'node:crypto';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function ensureCsrfToken(req) {
  if (!req.session) {
    throw new Error('Session middleware must run before CSRF token generation.');
  }
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  return req.session.csrfToken;
}

export function rotateCsrfToken(req) {
  if (!req.session) {
    throw new Error('Session middleware must run before CSRF token rotation.');
  }
  req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  return req.session.csrfToken;
}

export function csrfProtection(req, res, next) {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const headerToken = req.get('x-csrf-token');
  const sessionToken = req.session?.csrfToken;

  if (typeof headerToken !== 'string' || typeof sessionToken !== 'string') {
    return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
  }

  const headerBuf = Buffer.from(headerToken, 'utf8');
  const sessionBuf = Buffer.from(sessionToken, 'utf8');

  if (
    headerBuf.length === 0 ||
    headerBuf.length !== sessionBuf.length ||
    !crypto.timingSafeEqual(headerBuf, sessionBuf)
  ) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
  }

  return next();
}
