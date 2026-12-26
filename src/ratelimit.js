import { redis } from './redis.js';
import { AppError } from './errors.js';

/** Fixed window counter shared by all instances. */
export const rateLimit = (name, max, windowS, keyOf) => async (req, res, next) => {
  try {
    const key = `rl:${name}:${keyOf(req)}:${Math.floor(Date.now() / 1000 / windowS)}`;
    const [[, n]] = await redis.multi().incr(key).expire(key, windowS).exec();
    if (n <= max) return next();
    res.set('Retry-After', String(windowS));
    next(new AppError(429, 'RATE_LIMITED', 'Too many requests'));
  } catch (e) { next(e); }
};
