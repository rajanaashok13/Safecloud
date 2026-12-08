import rateLimit from 'express-rate-limit';

export function createLoginRateLimiter(options = {}) {
  return rateLimit({
    windowMs: options.windowMs ?? 15 * 60 * 1000,
    limit: options.limit ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      error: 'Too many login attempts. Please try again later.',
    },
    ...options,
  });
}
