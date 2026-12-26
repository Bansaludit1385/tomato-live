import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.PG_POOL || 20) });
export const q = (text, params) => pool.query(text, params).then((r) => r.rows);

/** Runs fn in a transaction, retrying on deadlock or serialization failure. */
export async function tx(fn) {
  for (let attempt = 1; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if (attempt < 3 && (e.code === '40P01' || e.code === '40001')) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

export async function migrate() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727274)'); // safe when several instances boot together
    await c.query(SCHEMA);
  } finally {
    await c.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY, role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL, email text UNIQUE, password_hash text,
  lat double precision, lng double precision, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS riders (
  id uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity > 0),
  load int NOT NULL DEFAULT 0,  -- assigned undelivered orders + pending offers
  CHECK (load >= 0 AND load <= capacity));

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id uuid REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_REQUIRED')),
  total int NOT NULL CHECK (total >= 0),
  items jsonb NOT NULL,
  pickup_lat double precision NOT NULL, pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, accepted_at timestamptz,
  ready_at timestamptz, assigned_at timestamptz, picked_up_at timestamptz,
  delivered_at timestamptz, cancelled_at timestamptz);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders(id), rider_id uuid NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
-- The database itself forbids two live offers or two winners for one order.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_winner ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id uuid NOT NULL, key text NOT NULL, request_hash text NOT NULL, order_id uuid NOT NULL,
  PRIMARY KEY (customer_id, key));

CREATE TABLE IF NOT EXISTS webhook_events (id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());
`;
