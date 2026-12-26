import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { z } from 'zod';
import { q } from './db.js';
import { redis } from './redis.js';
import { config } from './config.js';
import { auth, createUser, login } from './auth.js';
import { AppError, errorHandler, fail, parse, uuid, wrap } from './errors.js';
import { createOrder, getOrder, liveView, serialize, transition } from './orders.js';
import { acceptOffer } from './dispatch.js';
import { recordPing } from './locations.js';
import { handleWebhook } from './payments.js';
import { subscribe } from './events.js';
import { ask, delayReport } from './support.js';
import { rateLimit } from './ratelimit.js';
import { openapi } from './openapi.js';

const lat = z.number().min(-85).max(85); // Redis GEO latitude limit is about 85.05
const lng = z.number().min(-180).max(180);
const point = z.object({ lat, lng });
const register = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']), name: z.string().min(1).max(100),
  email: z.string().email(), password: z.string().min(8).max(200),
  lat: lat.optional(), lng: lng.optional(), capacity: z.number().int().min(1).max(5).optional(),
}).refine((v) => v.role !== 'restaurant' || (v.lat !== undefined && v.lng !== undefined), { message: 'restaurants need lat and lng' });
const orderBody = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().min(1).max(100), qty: z.number().int().min(1).max(100).default(1),
    price: z.number().int().min(0).max(1_000_000),
  })).min(1).max(50).default([{ name: 'Meal', qty: 1, price: 250 }]),
  drop: point.optional(),
});
const actors = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: point, rider_capacity: z.number().int().min(1).max(10).default(2),
});

const self = (req) => (uuid(req.params.id, 'Rider') === req.user.id ? req.user.id : fail(403, 'FORBIDDEN', 'Not your rider account'));

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  // Signature is over the exact bytes, so this route runs before the JSON parser.
  app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '64kb' }), wrap(async (req, res) => {
    res.json(await handleWebhook(req.get('x-signature'), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
  }));
  app.use(express.json({ limit: '64kb' }));

  app.get('/', (_req, res) => res.redirect('/docs'));
  app.get('/health', wrap(async (_req, res) => { await q('SELECT 1'); await redis.ping(); res.json({ ok: true }); }));
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));

  const authLimit = rateLimit('auth', 30, 60, (r) => r.ip);
  app.post('/api/auth/register', authLimit, wrap(async (req, res) => res.status(201).json(await createUser(parse(register, req.body)))));
  app.post('/api/auth/login', authLimit, wrap(async (req, res) => {
    const b = parse(z.object({ email: z.string(), password: z.string().max(200) }), req.body);
    res.json(await login(b.email, b.password));
  }));

  app.post('/api/orders', auth('customer'), wrap(async (req, res) => {
    const key = req.get('idempotency-key');
    if (!key || key.length > 200) fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 200 chars)');
    const { order, replayed } = await createOrder(req.user, key, parse(orderBody, req.body));
    if (replayed) res.set('Idempotent-Replayed', 'true');
    res.status(201).json(serialize(order));
  }));
  app.get('/api/orders/:id', auth(), wrap(async (req, res) => {
    res.json(await liveView(await getOrder(req.user, uuid(req.params.id, 'Order'))));
  }));
  app.post('/api/orders/:id/status', auth('customer', 'restaurant', 'rider', 'admin'), wrap(async (req, res) => {
    const { status } = parse(z.object({ status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) }), req.body);
    res.json(serialize(await transition(req.user, uuid(req.params.id, 'Order'), status)));
  }));

  app.get('/api/orders/:id/track', auth(), wrap(async (req, res) => {
    const id = uuid(req.params.id, 'Order');
    await getOrder(req.user, id); // authorise before opening the stream
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let buffer = [];
    const off = await subscribe(id, (m) => (buffer ? buffer.push(m) : send(m.event, m.data)));
    let beat;
    res.on('close', () => { off(); clearInterval(beat); });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    // Subscribe first, then read: nothing can fall between the snapshot and the stream.
    send('snapshot', await liveView(await getOrder(req.user, id)));
    for (const m of buffer) send(m.event, m.data);
    buffer = null;
    beat = setInterval(() => res.write(': ping\n\n'), 15000);
  }));

  app.post('/api/riders/:id/location', auth('rider'), wrap(async (req, res) => {
    await recordPing(self(req), parse(point, req.body));
    res.json({ ok: true });
  }));
  app.get('/api/riders/:id/offers', auth('rider'), wrap(async (req, res) => {
    const offers = await q(
      `SELECT id AS offer_id, order_id, expires_at FROM offers
        WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [self(req)]);
    res.json({ offers });
  }));
  app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), wrap(async (req, res) => {
    res.json(serialize(await acceptOffer(self(req), uuid(req.params.offerId, 'Offer'))));
  }));

  app.post('/api/support/ask', auth('customer'), rateLimit('support', 20, 60, (r) => r.user.id), wrap(async (req, res) => {
    const b = parse(z.object({ question: z.string().min(1).max(500), order_id: z.string().uuid().optional() }), req.body);
    res.json(await ask(req.user.id, b.question, b.order_id));
  }));
  app.get('/api/ops/delays', auth('admin'), wrap(async (_req, res) => res.json(await delayReport())));

  if (config.evalHooks) {
    app.post('/api/eval/actors', wrap(async (req, res) => {
      const b = parse(actors, req.body);
      const jitter = () => (Math.random() - 0.5) * 0.002; // about +/-100 m
      const make = async (role, count, extra) => {
        const out = [];
        for (let i = 0; i < count; i++) {
          const u = await createUser({ role, name: `eval-${role}-${i}`, lat: b.near.lat + jitter(), lng: b.near.lng + jitter(), ...extra });
          out.push({ id: u.id, token: u.token, ...extra });
        }
        return out;
      };
      res.status(201).json({
        riders: await make('rider', b.riders, { capacity: b.rider_capacity }),
        restaurants: await make('restaurant', b.restaurants),
        customers: await make('customer', b.customers),
      });
    }));
  }

  app.use((req, _res, next) => next(new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`)));
  app.use(errorHandler);
  return app;
}
