import { redis } from './redis.js';
import { config } from './config.js';
import { publish } from './events.js';
import { etaSeconds } from './eta.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';

/** One Redis round trip per ping (plus a lookup and publish per active order); nothing goes to Postgres. */
export async function recordPing(riderId, { lat, lng }) {
  const [, , , orders] = await redis.multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, Date.now(), riderId)
    .hset(`rider:${riderId}:pos`, 'lat', lat, 'lng', lng, 'at', Date.now())
    .smembers(`rider:${riderId}:orders`)
    .exec();
  for (const orderId of orders[1]) {
    const info = await redis.get(`order:${orderId}:route`);
    if (!info) continue;
    const order = JSON.parse(info);
    await publish(orderId, 'location', { rider_id: riderId, lat, lng, eta_seconds: etaSeconds(order, { lat, lng }) });
  }
}

export async function position(riderId) {
  const p = await redis.hgetall(`rider:${riderId}:pos`);
  return p.lat ? { lat: Number(p.lat), lng: Number(p.lng), at: new Date(Number(p.at)).toISOString() } : null;
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders({ lat, lng }, limit = 500) {
  const hits = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', config.radiusKm, 'km',
    'ASC', 'COUNT', limit, 'WITHDIST');
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map((h) => h[0]));
  const cutoff = Date.now() - config.offlineAfterMs;
  return hits.map(([id, km], i) => ({ id, km: Number(km), seen: Number(seen[i]) }))
    .filter((r) => r.seen > cutoff);
}

// Atomic, so a ping arriving during the sweep cannot be wiped out.
const PRUNE = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
end
return #ids`;
export const pruneOffline = () => redis.eval(PRUNE, 2, GEO, SEEN, Date.now() - config.offlineAfterMs);
