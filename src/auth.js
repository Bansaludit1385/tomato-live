import { randomUUID, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { q, tx } from './db.js';
import { AppError, fail } from './errors.js';

const kdf = promisify(scrypt);
const hashPassword = async (pw, salt = randomBytes(16).toString('hex')) =>
  `${salt}:${(await kdf(pw, salt, 32)).toString('hex')}`;

export const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '24h' });

export async function createUser({ role, name, email, password, lat, lng, capacity }) {
  const id = randomUUID();
  const hash = password ? await hashPassword(password) : null;
  await tx(async (c) => {
    const r = await c.query(
      `INSERT INTO users (id,role,name,email,password_hash,lat,lng) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (email) DO NOTHING`, [id, role, name, email ?? null, hash, lat ?? null, lng ?? null]);
    if (!r.rowCount) fail(409, 'EMAIL_TAKEN', 'Email is already registered');
    if (role === 'rider') await c.query('INSERT INTO riders (id,capacity) VALUES ($1,$2)', [id, capacity ?? 2]);
  });
  return { id, role, token: sign({ id, role }) };
}

export async function login(email, password) {
  const [u] = await q('SELECT * FROM users WHERE email=$1', [email]);
  if (u?.password_hash) {
    const salt = u.password_hash.split(':')[0];
    if (timingSafeEqual(Buffer.from(await hashPassword(password, salt)), Buffer.from(u.password_hash))) {
      return { id: u.id, role: u.role, token: sign(u) };
    }
  }
  return fail(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
}

export const auth = (...roles) => (req, _res, next) => {
  const header = req.headers.authorization || '';
  // EventSource cannot set headers, so the SSE route also takes ?token=
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.path.endsWith('/track') ? req.query.token : null;
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    return next(unauthorized());
  }
  if (roles.length && !roles.includes(req.user.role)) return next(forbidden());
  next();
};
const unauthorized = () => new AppError(401, 'UNAUTHORIZED', 'A valid Bearer token is required');
const forbidden = () => new AppError(403, 'FORBIDDEN', 'Your role cannot do this');
