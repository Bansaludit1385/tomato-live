import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { tx } from './db.js';
import { config } from './config.js';
import { fail, parse } from './errors.js';
import { announce } from './orders.js';

const TOLERANCE_S = 300;

export function verifySignature(header, raw, now = Date.now() / 1000) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header || '');
  if (!m) fail(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  const want = createHmac('sha256', config.webhookSecret).update(`${m[1]}.`).update(raw).digest();
  if (!timingSafeEqual(want, Buffer.from(m[2], 'hex'))) fail(401, 'INVALID_SIGNATURE', 'Signature mismatch');
  if (Math.abs(now - Number(m[1])) > TOLERANCE_S) fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
}

const schema = z.object({
  id: z.string().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number().int() }),
});

export async function handleWebhook(header, raw) {
  verifySignature(header, raw);
  let json;
  try { json = JSON.parse(raw.toString('utf8')); } catch { fail(400, 'INVALID_JSON', 'Body is not valid JSON'); }
  const event = parse(schema, json);
  if (event.type !== 'payment.succeeded') return { received: true, ignored: true };

  const out = await tx(async (c) => {
    // Event id and its effect commit together, so a failure leaves it safe to retry.
    const ins = await c.query('INSERT INTO webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [event.id]);
    if (!ins.rowCount) return { duplicate: true };
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [event.data.order_id]);
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    if (event.data.amount !== o.total) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    if (o.payment_status !== 'PENDING') return { duplicate: true };
    const { rows: [order] } = await c.query(
      `UPDATE orders SET paid_at=now(), payment_status=$2 WHERE id=$1 RETURNING *`,
      [o.id, o.status === 'CANCELLED' ? 'REFUND_REQUIRED' : 'PAID']);
    return { order };
  });
  if (out.order) await announce(out.order);
  return { received: true, duplicate: !!out.duplicate };
}
