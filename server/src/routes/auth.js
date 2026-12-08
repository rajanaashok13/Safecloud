import { Router } from 'express';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User, { sanitizeUser } from '../models/User.js';
import { recordAudit as defaultRecordAudit } from '../services/auditService.js';
import { ensureCsrfToken, rotateCsrfToken } from '../middleware/csrf.js';
import { createLoginRateLimiter } from '../middleware/rateLimit.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;

class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.status = 409;
  }
}

function validateSignupInput(body) {
  const details = {};
  const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
  const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const rawPassword = typeof body?.password === 'string' ? body.password : '';

  if (!rawName || rawName.length > 100) {
    details.name = 'Name is required and must be between 1 and 100 characters.';
  }

  if (!rawEmail || rawEmail.length > 254 || !EMAIL_REGEX.test(rawEmail)) {
    details.email = 'A valid email address is required.';
  }

  const passwordBytes = Buffer.byteLength(rawPassword, 'utf8');
  if (rawPassword.length < MIN_PASSWORD_LENGTH || passwordBytes > MAX_PASSWORD_BYTES) {
    details.password = `Password must be at least ${MIN_PASSWORD_LENGTH} characters and at most ${MAX_PASSWORD_BYTES} bytes.`;
  }

  return {
    valid: Object.keys(details).length === 0,
    details,
    values: {
      name: rawName,
      email: rawEmail,
      password: rawPassword,
    },
  };
}

function validateLoginInput(body) {
  const details = {};
  const rawEmail = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const rawPassword = typeof body?.password === 'string' ? body.password : '';

  if (!rawEmail || rawEmail.length > 254 || !EMAIL_REGEX.test(rawEmail)) {
    details.email = 'A valid email address is required.';
  }

  const passwordBytes = Buffer.byteLength(rawPassword, 'utf8');
  if (!rawPassword || passwordBytes > MAX_PASSWORD_BYTES) {
    details.password = `Password is required and must be at most ${MAX_PASSWORD_BYTES} bytes.`;
  }

  return {
    valid: Object.keys(details).length === 0,
    details,
    values: {
      email: rawEmail,
      password: rawPassword,
    },
  };
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

function destroySession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) {
      return resolve();
    }
    return req.session.destroy((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

async function clearAuthSession(req, res, sessionCookieName, cookieOptions) {
  try {
    await destroySession(req);
  } catch {
    // Best-effort cleanup when aborting failed auth flow.
  }
  if (sessionCookieName) {
    res.clearCookie(sessionCookieName, {
      path: cookieOptions?.path ?? '/',
      httpOnly: cookieOptions?.httpOnly ?? true,
      sameSite: cookieOptions?.sameSite ?? 'lax',
      secure: cookieOptions?.secure ?? false,
    });
  }
}

export function createAuthRouter({
  sessionCookieName,
  cookieOptions,
  bcryptRounds = 12,
  loginRateLimitOptions = {},
  recordAudit = defaultRecordAudit,
} = {}) {
  const router = Router();
  const loginLimiter = createLoginRateLimiter(loginRateLimitOptions);

  router.get('/csrf', async (req, res, next) => {
    try {
      const csrfToken = ensureCsrfToken(req);
      await saveSession(req);
      res.status(200).json({ csrfToken });
    } catch (error) {
      next(error);
    }
  });

  router.post('/signup', async (req, res, next) => {
    try {
      const { valid, details, values } = validateSignupInput(req.body);
      if (!valid) {
        return res.status(400).json({
          error: 'Validation failed.',
          details,
        });
      }

      const passwordHash = await bcrypt.hash(values.password, bcryptRounds);
      let createdUser = null;

      const dbSession = await mongoose.startSession();
      try {
        await dbSession.withTransaction(async () => {
          const existing = await User.findOne({ email: values.email }).session(dbSession).lean();
          if (existing) {
            throw new ConflictError('An account with this email already exists.');
          }

          // Explicitly set role to 'user' and ignore any client-supplied role.
          const [user] = await User.create(
            [
              {
                name: values.name,
                email: values.email,
                passwordHash,
                role: 'user',
              },
            ],
            { session: dbSession }
          );

          await recordAudit(
            {
              actorId: user._id,
              action: 'signup',
              targetType: 'auth',
              metadata: { ip: req.ip },
            },
            { session: dbSession }
          );

          createdUser = user;
        });
      } catch (error) {
        if (error instanceof ConflictError || error?.code === 11000) {
          return res.status(409).json({
            error: 'An account with this email already exists.',
          });
        }
        throw error;
      } finally {
        await dbSession.endSession();
      }

      // Signup must not log the user in; ensure no authenticated session remains.
      if (req.session?.userId) {
        await clearAuthSession(req, res, sessionCookieName, cookieOptions);
      }

      return res.status(201).json({
        user: sanitizeUser(createdUser),
      });
    } catch (error) {
      if (req.session?.userId) {
        await clearAuthSession(req, res, sessionCookieName, cookieOptions);
      }
      return next(error);
    }
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      const { valid, details, values } = validateLoginInput(req.body);
      if (!valid) {
        return res.status(400).json({
          error: 'Validation failed.',
          details,
        });
      }

      const user = await User.findOne({ email: values.email }).select('+passwordHash');
      const passwordMatches = user
        ? await bcrypt.compare(values.password, user.passwordHash)
        : false;

      if (!user || !passwordMatches) {
        return res.status(401).json({
          error: 'Invalid email or password.',
        });
      }

      try {
        await recordAudit({
          actorId: user._id,
          action: 'login',
          targetType: 'auth',
          metadata: { ip: req.ip },
        });
      } catch (auditError) {
        await clearAuthSession(req, res, sessionCookieName, cookieOptions);
        return next(auditError);
      }

      try {
        await regenerateSession(req);
        req.session.userId = user._id.toString();
        const csrfToken = rotateCsrfToken(req);
        await saveSession(req);

        return res.status(200).json({
          user: sanitizeUser(user),
          csrfToken,
        });
      } catch (sessionError) {
        await clearAuthSession(req, res, sessionCookieName, cookieOptions);
        return next(sessionError);
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const actorId = req.session?.userId ?? null;

      await destroySession(req);

      if (sessionCookieName) {
        res.clearCookie(sessionCookieName, {
          path: cookieOptions?.path ?? '/',
          httpOnly: cookieOptions?.httpOnly ?? true,
          sameSite: cookieOptions?.sameSite ?? 'lax',
          secure: cookieOptions?.secure ?? false,
        });
      }

      if (actorId) {
        await recordAudit({
          actorId,
          action: 'logout',
          targetType: 'auth',
          metadata: { ip: req.ip },
        });
      }

      return res.status(200).json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/me', async (req, res, next) => {
    try {
      const userId = req.session?.userId;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.' });
      }

      const user = await User.findById(userId);
      if (!user) {
        return res.status(401).json({ error: 'Authentication required.' });
      }

      return res.status(200).json({ user: sanitizeUser(user) });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export default createAuthRouter;
