import { createHash, randomUUID } from 'node:crypto';
import { q, tx } from './db.js';
import { redis } from './redis.js';
import { fail } from './errors.js';
import { publish } from './events.js';
import { enqueueDispatch } from './queue.js';
import { position } from './locations.js';
import { etaSeconds } from './eta.js';

export const serialize = (o) => ({
  id: o.id, status: o.status, total: o.total, payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, items: o.items,
  pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at, paid_at: o.paid_at, accepted_at: o.accepted_at, ready_at: o.ready_at,
  assigned_at: o.assigned_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at,
  cancelled_at: o.cancelled_at,
});

export async function createOrder(customer, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(async (c) => {
    const id = randomUUID();
    // A concurrent request with the same key blocks here until the first one commits.
    const ins = await c.query(
      `INSERT INTO idempotency_keys VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [customer.id, key, hash, id]);
    if (!ins.rowCount) {
      const { rows: [prev] } = await c.query(
        'SELECT * FROM idempotency_keys WHERE customer_id=$1 AND key=$2', [customer.id, key]);
      if (prev.request_hash !== hash) fail(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
      const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1', [prev.order_id]);
      return { order, replayed: true };
    }
    const { rows: [rest] } = await c.query(
      `SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
    if (!rest) fail(404, 'NOT_FOUND', 'Restaurant not found');
    const { rows: [me] } = await c.query('SELECT lat,lng FROM users WHERE id=$1', [customer.id]);
    const drop = body.drop || (me?.lat != null ? me : rest);
    const total = body.items.reduce((s, i) => s + i.price * i.qty, 0);
    if (total > 2_000_000_000) fail(400, 'VALIDATION_ERROR', 'Order total is too large');
    const { rows: [order] } = await c.query(
      `INSERT INTO orders (id,customer_id,restaurant_id,total,items,pickup_lat,pickup_lng,drop_lat,drop_lng)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [id, customer.id, body.restaurant_id, total, JSON.stringify(body.items), rest.lat, rest.lng, drop.lat, drop.lng]);
    return { order, replayed: false };
  });
}

export function canView(user, o) {
  return user.role === 'admin' ||
    (user.role === 'customer' && o.customer_id === user.id) ||
    (user.role === 'restaurant' && o.restaurant_id === user.id) ||
    (user.role === 'rider' && o.rider_id === user.id);
}

export async function getOrder(user, id) {
  const [o] = await q('SELECT * FROM orders WHERE id=$1', [id]);
  if (!o || !canView(user, o)) fail(404, 'NOT_FOUND', 'Order not found');
  return o;
}

export async function liveView(o) {
  const rider = o.rider_id ? await position(o.rider_id) : null;
  return { ...serialize(o), rider_location: rider, eta_seconds: etaSeconds(serialize(o), rider) };
}

/** Keeps the Redis data used on the ping path in step, then notifies subscribers. Call after commit. */
export async function announce(o) {
  const done = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  if (o.rider_id) {
    if (done) {
      await redis.multi().srem(`rider:${o.rider_id}:orders`, o.id).del(`order:${o.id}:route`).exec();
    } else {
      const s = serialize(o);
      await redis.multi()
        .set(`order:${o.id}:route`, JSON.stringify({ status: s.status, pickup: s.pickup, drop: s.drop, accepted_at: s.accepted_at }), 'EX', 86400)
        .sadd(`rider:${o.rider_id}:orders`, o.id).exec();
    }
  }
  await publish(o.id, 'status', await liveView(o));
}

// from -> to -> roles allowed to make the move
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider'] },
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

export async function transition(user, orderId, to) {
  const order = await tx(async (c) => {
    // Lock order first, rider second: every code path uses this order.
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o || !canView(user, o)) fail(404, 'NOT_FOUND', 'Order not found');
    const roles = TRANSITIONS[o.status]?.[to];
    if (!roles) fail(409, 'ILLEGAL_TRANSITION', `Cannot move from ${o.status} to ${to}`);
    if (!roles.includes(user.role)) fail(403, 'FORBIDDEN', `${user.role} cannot move ${o.status} to ${to}`);
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded');

    if (to === 'CANCELLED') {
      const { rows } = await c.query(
        `UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id`, [o.id]);
      for (const r of rows) await c.query('UPDATE riders SET load=load-1 WHERE id=$1', [r.rider_id]);
    }
    if ((to === 'CANCELLED' || to === 'DELIVERED') && o.rider_id) {
      await c.query('UPDATE riders SET load=load-1 WHERE id=$1', [o.rider_id]);
    }
    const refund = to === 'CANCELLED' && o.payment_status === 'PAID' ? `, payment_status='REFUND_REQUIRED'` : '';
    const { rows: [next] } = await c.query(
      `UPDATE orders SET status=$2, ${STAMP[to]}=now()${refund} WHERE id=$1 RETURNING *`, [o.id, to]);
    return next;
  });
  if (to === 'READY') await enqueueDispatch(order.id);
  await announce(order);
  return order;
}
