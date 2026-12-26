import { randomUUID } from 'node:crypto';
import { q, tx } from './db.js';
import { config } from './config.js';
import { distanceKm } from './geo.js';
import { nearbyRiders } from './locations.js';
import { enqueueDispatch, enqueueExpiry } from './queue.js';
import { announce } from './orders.js';
import { fail } from './errors.js';

const RETRY_SAME_RIDER_AFTER_S = 120;
const BATCH_MAX_DETOUR_KM = 0.5;

/** Bonus batching: move a rider already collecting from this restaurant, heading the same way, to the front. */
async function preferBatch(c, order, riders) {
  if (!config.batching || riders.length < 2) return riders;
  const { rows } = await c.query(
    `SELECT rider_id, drop_lat, drop_lng FROM orders
      WHERE restaurant_id=$1 AND rider_id = ANY($2) AND status='READY' AND id<>$3`,
    [order.restaurant_id, riders.map((r) => r.id), order.id]);
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const good = new Set(rows.filter((r) => distanceKm(drop, { lat: r.drop_lat, lng: r.drop_lng }) <= 2).map((r) => r.rider_id));
  const limit = riders[0].km + BATCH_MAX_DETOUR_KM;
  const rank = (r) => (good.has(r.id) && r.km <= limit ? 0 : 1);
  return [...riders].sort((a, b) => rank(a) - rank(b) || a.km - b.km);
}

/** Offers a READY order to one rider. Safe to run any number of times, concurrently. */
export async function dispatch(orderId) {
  const offer = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o || o.status !== 'READY' || o.rider_id) return null;
    const pending = await c.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    if (pending.rowCount) return null;

    const nearby = await nearbyRiders({ lat: o.pickup_lat, lng: o.pickup_lng });
    if (!nearby.length) return null;
    const { rows: tried } = await c.query(
      `SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > now() - make_interval(secs => $2)`,
      [orderId, RETRY_SAME_RIDER_AFTER_S]);
    const skip = new Set(tried.map((t) => t.rider_id));

    for (const r of await preferBatch(c, o, nearby.filter((n) => !skip.has(n.id)))) {
      // Atomic capacity reservation. Concurrent dispatchers queue on this row and re-check the WHERE.
      const got = await c.query('UPDATE riders SET load=load+1 WHERE id=$1 AND load<capacity', [r.id]);
      if (!got.rowCount) continue;
      const id = randomUUID();
      await c.query(
        `INSERT INTO offers (id,order_id,rider_id,expires_at)
         VALUES ($1,$2,$3, clock_timestamp() + $4 * interval '1 millisecond')`,
        [id, orderId, r.id, config.offerTtlMs]);
      return { id, riderId: r.id };
    }
    return null; // no one free: the sweeper retries
  });
  if (offer) await enqueueExpiry(offer.id, config.offerTtlMs + 50);
  return offer;
}

export async function expireOffer(offerId) {
  const [found] = await q('SELECT order_id FROM offers WHERE id=$1', [offerId]);
  if (!found) return false;
  const expired = await tx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [f] } = await c.query(
      `UPDATE offers SET status='EXPIRED'
        WHERE id=$1 AND status='PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`, [offerId]);
    if (f) await c.query('UPDATE riders SET load=load-1 WHERE id=$1', [f.rider_id]);
    return !!f;
  });
  if (expired) await enqueueDispatch(found.order_id);
  return expired;
}

export async function acceptOffer(riderId, offerId) {
  const [found] = await q('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
  if (!found) fail(404, 'NOT_FOUND', 'Offer not found');
  const result = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [f] } = await c.query(
      'SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1', [offerId]);
    if (f.status === 'ACCEPTED') return { order: o, repeat: true };
    if (f.status !== 'PENDING') return { error: f.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_CANCELLED' };
    if (!f.live) {
      // Too late, even if the expiry job has not run yet. Release the slot here (must commit, so no throw).
      await c.query(`UPDATE offers SET status='EXPIRED' WHERE id=$1`, [offerId]);
      await c.query('UPDATE riders SET load=load-1 WHERE id=$1', [riderId]);
      return { error: 'OFFER_EXPIRED', redispatch: true };
    }
    await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    const { rows: [order] } = await c.query(
      'UPDATE orders SET rider_id=$2, assigned_at=now() WHERE id=$1 RETURNING *', [o.id, riderId]);
    return { order };
  });
  if (result.redispatch) await enqueueDispatch(found.order_id);
  if (result.error) fail(409, result.error, 'This offer is no longer available');
  if (!result.repeat) await announce(result.order);
  return result.order;
}

/** Safety net for lost jobs, crashes between commit and enqueue, and "no rider was free". */
export async function sweep() {
  const stale = await q(`SELECT id FROM offers WHERE status='PENDING' AND expires_at <= now() LIMIT 500`);
  for (const f of stale) await expireOffer(f.id);
  const waiting = await q(
    `SELECT o.id, o.pickup_lat, o.pickup_lng FROM orders o WHERE o.status='READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
      ORDER BY o.ready_at LIMIT 5000`);
  for (const o of waiting) {
    // Queue a job only if a rider is online nearby, so abandoned orders cost almost nothing.
    const near = await nearbyRiders({ lat: o.pickup_lat, lng: o.pickup_lng }, 1);
    if (near.length) await enqueueDispatch(o.id);
  }
}
