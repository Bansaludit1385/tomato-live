import { q } from './db.js';
import { config } from './config.js';
import { liveView } from './orders.js';

const mins = (from, to = Date.now()) => Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));

/** Deterministic rules, so ops numbers never depend on a model's mood. */
export function classifyDelay(o, now = Date.now()) {
  const end = o.delivered_at || now;
  const over = (from, to, limit) => from && mins(from, to || end) > limit;
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.payment_status === 'PENDING') return over(o.created_at, null, 5) ? 'PAYMENT_PENDING' : 'ON_TIME';
  if (over(o.paid_at, o.accepted_at, 5)) return 'RESTAURANT_SLOW_TO_ACCEPT';
  if (over(o.accepted_at, o.ready_at, 20)) return 'KITCHEN_SLOW';
  if (over(o.ready_at, o.assigned_at, 3)) return 'NO_RIDER_AVAILABLE';
  if (over(o.assigned_at, o.picked_up_at, 10)) return 'RIDER_SLOW_TO_PICKUP';
  if (over(o.picked_up_at, o.delivered_at, 30)) return 'SLOW_IN_TRANSIT';
  return 'ON_TIME';
}

export const REASONS = {
  ON_TIME: 'the order is within normal timings',
  CANCELLED: 'the order was cancelled',
  PAYMENT_PENDING: 'we have not received a successful payment yet',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept',
  KITCHEN_SLOW: 'the kitchen is taking longer than usual',
  NO_RIDER_AVAILABLE: 'it took longer than usual to find a free rider',
  RIDER_SLOW_TO_PICKUP: 'the rider is taking longer than usual to collect the food',
  SLOW_IN_TRANSIT: 'the trip to you is taking longer than usual',
};

/** The only data the model can see, scoped to the signed-in customer. */
async function lookup(customerId, orderId) {
  const [o] = orderId
    ? await q('SELECT * FROM orders WHERE customer_id=$1 AND id=$2', [customerId, orderId])
    : await q('SELECT * FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [customerId]);
  if (!o) return null;
  const view = await liveView(o);
  return {
    order_id: o.id, status: o.status, payment_status: o.payment_status, rider_assigned: !!o.rider_id,
    eta_minutes: view.eta_seconds == null ? null : Math.ceil(view.eta_seconds / 60),
    minutes_since_placed: mins(o.created_at, o.delivered_at || o.cancelled_at || Date.now()),
    delay_reason: classifyDelay(o), delay_explanation: REASONS[classifyDelay(o)],
  };
}

const TEXT = {
  PLACED: 'is placed and waiting for the restaurant to accept it', ACCEPTED: 'is being prepared',
  READY: 'is ready at the restaurant', PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered', CANCELLED: 'was cancelled',
};
export function templateAnswer(f) {
  if (!f) return 'I could not find that order on your account.';
  const eta = f.eta_minutes ? ` Estimated arrival is in about ${f.eta_minutes} minute${f.eta_minutes === 1 ? '' : 's'}.` : '';
  const why = f.delay_reason === 'ON_TIME' || f.delay_reason === 'CANCELLED' ? ' It is not flagged as late.' : ` Likely cause of delay: ${f.delay_explanation}.`;
  return `Your order ${TEXT[f.status]} (status ${f.status}).${f.status === 'CANCELLED' ? '' : why}${eta}`;
}

async function claude(messages) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(10000),
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: config.anthropicModel, max_tokens: 1024, messages,
      system: 'You are Tomato order support. Call get_order before saying anything about an order. State only facts present in the tool result; if it is null, say you cannot find the order. Never guess a status, time or cause. Refer to the status by its exact code once. Answer in at most 3 sentences.',
      tools: [{
        name: 'get_order',
        description: 'Fetch live facts for one of this customer\'s orders. Omit order_id for the latest order.',
        input_schema: { type: 'object', properties: { order_id: { type: 'string' } } },
      }],
    }),
  });
  if (!res.ok) throw new Error(`model API ${res.status}`);
  return res.json();
}

/** Rejects answers that name a status code other than the real one. */
export const contradicts = (answer, facts) =>
  Object.keys(TEXT).some((s) => s !== facts.status && new RegExp(`\\b${s}\\b`).test(answer));

export async function ask(customerId, question, orderId) {
  let facts = null;
  if (config.anthropicKey) {
    try {
      const messages = [{ role: 'user', content: orderId ? `${question}\n(order_id: ${orderId})` : question }];
      let looked = false;
      for (let turn = 0; turn < 3; turn++) {
        const msg = await claude(messages);
        const calls = msg.content.filter((b) => b.type === 'tool_use');
        if (!calls.length) {
          const answer = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
          if (looked && facts && answer && !contradicts(answer, facts)) return { answer, facts, source: 'llm' };
          break;
        }
        const results = [];
        for (const call of calls) {
          // The server, not the model, decides whose orders can be read, and the request's order_id wins.
          const id = orderId || (/^[0-9a-f-]{36}$/i.test(call.input?.order_id) ? call.input.order_id : undefined);
          facts = await lookup(customerId, id);
          looked = true;
          results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(facts) });
        }
        messages.push({ role: 'assistant', content: msg.content }, { role: 'user', content: results });
      }
    } catch (e) {
      console.error('support model failed:', e.message);
    }
  }
  facts = facts || (await lookup(customerId, orderId));
  return { answer: templateAnswer(facts), facts, source: 'rules' };
}

export async function delayReport() {
  const rows = await q(`SELECT * FROM orders WHERE created_at > now() - interval '24 hours' ORDER BY created_at DESC LIMIT 5000`);
  const summary = {};
  const delayed = [];
  for (const o of rows) {
    const reason = classifyDelay(o);
    summary[reason] = (summary[reason] || 0) + 1;
    if (reason !== 'ON_TIME' && reason !== 'CANCELLED') delayed.push({ order_id: o.id, status: o.status, reason });
  }
  return { summary, delayed: delayed.slice(0, 200) };
}
