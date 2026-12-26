const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
export const config = {
  port: num(env.PORT, 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooks: env.ENABLE_EVAL_HOOKS === 'true',
  adminEmail: env.ADMIN_EMAIL || 'admin@tomato.local',
  adminPassword: env.ADMIN_PASSWORD || '',
  offerTtlMs: num(env.OFFER_TTL_SECONDS, 30) * 1000,
  offlineAfterMs: num(env.OFFLINE_AFTER_SECONDS, 60) * 1000,
  radiusKm: num(env.DISPATCH_RADIUS_KM, 5),
  batching: env.ENABLE_BATCHING !== 'false',
  sweepMs: num(env.SWEEP_MS, 2000),
  anthropicKey: env.ANTHROPIC_API_KEY || '',
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
};
if (env.NODE_ENV === 'production' && !env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
