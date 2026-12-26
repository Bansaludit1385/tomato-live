// Needs Postgres and Redis (docker compose up -d db redis). FLUSHES the Redis db and truncates tables.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379/15';

const { migrate, q, pool } = await import('../src/db.js');
const { redis } = await import('../src/redis.js');
const { createApp } = await import('../src/app.js');
const { createUser } = await import('../src/auth.js');
const { createOrder, transition } = await import('../src/orders.js');
const { dispatch, acceptOffer } = await import('../src/dispatch.js');
const { recordPing, nearbyRiders } = await import('../src/locations.js');
const { queue } = await import('../src/queue.js');
const { closeSubscriber } = await import('../src/events.js');

const HERE = { lat: 30.9, lng: 75.85 };
let server, base;
before(async () => {
  await migrate();
  server = createApp().listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections(); server.close();
  await queue.close(); await closeSubscriber(); redis.disconnect(); await pool.end();
});
const reset = async () => {
  await redis.flushdb();
  await q('TRUNCATE offers, orders, idempotency_keys, webhook_events, riders, users');
};

async function world(riders, capacity = 2) {
  const restaurant = await createUser({ role: 'restaurant', name: 'r', ...HERE });
  const customer = await createUser({ role: 'customer', name: 'c', ...HERE });
  const list = [];
  for (let i = 0; i < riders; i++) {
    const r = await createUser({ role: 'rider', name: `d${i}`, capacity });
    await recordPing(r.id, { lat: HERE.lat + i * 0.0001, lng: HERE.lng });
    list.push(r);
  }
  return { restaurant, customer, riders: list };
}
const body = (w) => ({ restaurant_id: w.restaurant.id, items: [{ name: 'x', qty: 1, price: 100 }] });
async function readyOrder(w) {
  const { order } = await createOrder(w.customer, randomUUID(), body(w));
  await q(`UPDATE orders SET payment_status='PAID', paid_at=now() WHERE id=$1`, [order.id]);
  await transition(w.restaurant, order.id, 'ACCEPTED');
  await transition(w.restaurant, order.id, 'READY');
  return order.id;
}

test('parallel dispatch: one offer per order, never above capacity', async () => {
  await reset();
  const w = await world(5);
  const ids = [];
  for (let i = 0; i < 30; i++) ids.push(await readyOrder(w));
  await Promise.all(ids.flatMap((id) => [dispatch(id), dispatch(id), dispatch(id)]));
  const offers = await q(`SELECT * FROM offers WHERE status='PENDING'`);
  assert.equal(offers.length, 10); // 5 riders x capacity 2
  assert.equal(new Set(offers.map((o) => o.order_id)).size, 10);
  await Promise.all(offers.flatMap((o) => [acceptOffer(o.rider_id, o.id), acceptOffer(o.rider_id, o.id)]));
  const loads = await q(`SELECT rider_id, count(*)::int n FROM orders WHERE rider_id IS NOT NULL GROUP BY rider_id`);
  assert.deepEqual(loads.map((l) => l.n), [2, 2, 2, 2, 2]);
  assert.equal((await q('SELECT 1 FROM riders WHERE load <> 2')).length, 0);
});

test('late accept is refused and the order moves to the next rider', async () => {
  await reset();
  const w = await world(2);
  const id = await readyOrder(w);
  const first = await dispatch(id);
  await q(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1`, [first.id]);
  await assert.rejects(acceptOffer(first.riderId, first.id), { code: 'OFFER_EXPIRED' });
  const second = await dispatch(id) ?? (await q(`SELECT rider_id AS "riderId" FROM offers WHERE status='PENDING'`))[0];
  assert.notEqual(second.riderId, first.riderId);
  assert.equal((await q('SELECT load FROM riders WHERE id=$1', [first.riderId]))[0].load, 0);
});

test('silent riders drop out of dispatch', async () => {
  await reset();
  const w = await world(1);
  await redis.zadd('riders:seen', Date.now() - 61000, w.riders[0].id);
  assert.deepEqual(await nearbyRiders(HERE), []);
});

test('idempotent create, illegal transition, forged and replayed webhook', async () => {
  await reset();
  const w = await world(0);
  const create = () => fetch(`${base}/api/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${w.customer.token}`, 'idempotency-key': 'k1', 'content-type': 'application/json' },
    body: JSON.stringify(body(w)),
  }).then((r) => r.json());
  const [a, b] = await Promise.all([create(), create()]);
  assert.equal(a.id, b.id);
  await assert.rejects(transition(w.restaurant, a.id, 'ACCEPTED'), { code: 'PAYMENT_REQUIRED' });
  await assert.rejects(transition(w.restaurant, a.id, 'READY'), { code: 'ILLEGAL_TRANSITION' });

  const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: a.id, amount: 100 } });
  const hook = (secret, t = Math.floor(Date.now() / 1000)) => fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'x-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` },
    body: raw,
  });
  assert.equal((await hook('wrong')).status, 401);
  assert.equal((await hook('whsec_aiopen_r2_test', 1000)).status, 401);
  assert.equal((await (await hook('whsec_aiopen_r2_test')).json()).duplicate, false);
  assert.equal((await (await hook('whsec_aiopen_r2_test')).json()).duplicate, true);
});
