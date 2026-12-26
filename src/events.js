import { redis, newRedis } from './redis.js';

/** Redis pub/sub, so any API instance can serve any subscriber. */
export const publish = (orderId, event, data) =>
  redis.publish(`track:${orderId}`, JSON.stringify({ event, data }));

const listeners = new Map();
let sub;
export async function subscribe(orderId, fn) {
  if (!sub) {
    sub = newRedis();
    sub.on('pmessage', (_p, channel, msg) => {
      for (const l of listeners.get(channel.slice(6)) || []) l(JSON.parse(msg));
    });
    sub.ready_ = sub.psubscribe('track:*');
  }
  await sub.ready_;
  if (!listeners.has(orderId)) listeners.set(orderId, new Set());
  listeners.get(orderId).add(fn);
  return () => {
    const set = listeners.get(orderId);
    set?.delete(fn);
    if (set && !set.size) listeners.delete(orderId);
  };
}
export const closeSubscriber = () => sub?.quit();
