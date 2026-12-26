// BASE_URL=http://localhost:3000 npm run simulate   (server needs ENABLE_EVAL_HOOKS=true)
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS || 100), ORDERS = Number(process.env.ORDERS || 200);
const SPREAD_S = Number(process.env.SPREAD_SECONDS || 60);
const near = { lat: 30.9 + Math.random() * 5, lng: 75.85 }; // fresh area per run
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const world = await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 10, customers: 20, near, rider_capacity: 2 });
let running = true;
const errors = [];
const delivered = new Set();
const own = new Set();
const assigned = new Map(); // order -> riders that accepted it
let maxHeld = 0;

async function riderLoop(r) {
  let { lat, lng } = { lat: near.lat + (Math.random() - 0.5) * 0.03, lng: near.lng + (Math.random() - 0.5) * 0.03 };
  const held = new Map();
  let lastPing = 0;
  while (running) {
    try {
      if (Date.now() - lastPing >= 5000) {
        lat += (Math.random() - 0.5) * 0.0005; lng += (Math.random() - 0.5) * 0.0005;
        await api('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng });
        lastPing = Date.now();
      }
      for (const [id, at] of held) {
        if (Date.now() - at < 5000) continue;
        for (const status of ['PICKED_UP', 'DELIVERED']) await api('POST', `/api/orders/${id}/status`, r.token, { status });
        held.delete(id); if (own.has(id)) delivered.add(id);
      }
      const { offers } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const o of offers) {
        await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        held.set(o.order_id, Date.now());
        assigned.set(o.order_id, (assigned.get(o.order_id) || new Set()).add(r.id));
        maxHeld = Math.max(maxHeld, held.size);
      }
    } catch (e) { errors.push(e.message); }
    await sleep(1000);
  }
}

async function placeOrder(i) {
  await sleep((i / ORDERS) * SPREAD_S * 1000);
  const c = world.customers[i % world.customers.length], rest = world.restaurants[i % world.restaurants.length];
  const order = await api('POST', '/api/orders', c.token, { restaurant_id: rest.id }, { 'idempotency-key': randomUUID() });
  own.add(order.id);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  for (const status of ['ACCEPTED', 'READY']) await api('POST', `/api/orders/${order.id}/status`, rest.token, { status });
}

const started = Date.now();
const loops = world.riders.map(riderLoop);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => placeOrder(i).catch((e) => errors.push(e.message))));
while (delivered.size < ORDERS && Date.now() - started < (SPREAD_S + 120) * 1000) await sleep(1000);
running = false;
await Promise.all(loops);
const doubles = [...assigned.values()].filter((s) => s.size > 1).length;
console.log({ orders: ORDERS, delivered: delivered.size, doubleAssigned: doubles, maxHeldByOneRider: maxHeld, errors: errors.length, seconds: Math.round((Date.now() - started) / 1000) });
if (errors.length) console.log(errors.slice(0, 5));
process.exit(doubles || maxHeld > 2 || delivered.size < ORDERS ? 1 : 0);
