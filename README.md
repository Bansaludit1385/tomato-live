# Tomato Live

Order dispatch and live tracking. Node 22, Postgres (source of truth), Redis (GEO, BullMQ queue, pub/sub). API docs at `/docs`.

## Run
    docker compose up --build                  # http://localhost:3000/docs

    docker compose up -d db redis
    docker compose exec db createdb -U tomato tomato_test   # once
    npm install && npm test                    # flushes Redis db 15, truncates tomato_test
    npm run simulate                           # ORDERS=300 RIDERS=100 SPREAD_SECONDS=120

## Flow
`PLACED -> (payment webhook) -> ACCEPTED -> READY -> [offer -> accept] -> PICKED_UP -> DELIVERED`

Payment does not change the status; it unlocks the restaurant's ACCEPTED move.

| Cancel from | Who |
|---|---|
| PLACED | customer, restaurant, admin |
| ACCEPTED | restaurant, admin |
| READY | admin |
| PICKED_UP, DELIVERED | nobody |

Cancelling a paid order marks it `REFUND_REQUIRED`.

## Request bodies
- Order: `{"restaurant_id", "items":[{"name","qty","price"}], "drop":{"lat","lng"}}`. Only `restaurant_id` is required. Prices are integers.
- Status: `{"status":"ACCEPTED"}`. Location: `{"lat","lng"}`. Support: `{"question","order_id"?}`.
- Errors are always `{"error":{"code","message","details?"}}`.

## Tracking (SSE)
`GET /api/orders/:id/track` with a Bearer header or `?token=`. Events:
- `snapshot`: order, rider_location, eta_seconds (sent on every connect, so reconnecting loses no state)
- `status`: same shape, on each status, payment or assignment change
- `location`: rider_id, lat, lng, eta_seconds

## How double assignment is prevented
1. Dispatch and accept lock the order row (`FOR UPDATE`).
2. A partial unique index allows one PENDING offer and one ACCEPTED offer per order.
3. Capacity is reserved when the offer is made: `UPDATE riders SET load=load+1 WHERE id=$1 AND load<capacity`, backed by a CHECK constraint. `load` counts assigned orders plus open offers.
4. Lock order is always order, then rider, and transactions retry on deadlock.

Queue jobs may run twice or be lost. Dispatch is idempotent, and a sweeper re-enqueues waiting orders.

## Accept after timeout
Accept checks `expires_at` against the database clock after taking the lock. A late accept gets `409 OFFER_EXPIRED` and frees the slot, whether or not the expiry job has run. The same rider is not re-offered that order for 120 s.

## Location writes at scale
A ping is one Redis MULTI (GEOADD, ZADD last-seen, position, active orders) and no Postgres write. Auth is a stateless JWT. 5,000 riders pinging every 5 s is 1,000 pings/s. To grow: add API instances (`ROLE=api` / `ROLE=worker`), then give each city its own geo key on its own Redis. A Lua sweep drops riders silent for 60 s.

## Payments
HMAC over `<t>.<raw body>`, constant-time compare, 5 minute tolerance. The event id is stored in the same transaction as its effect. A replayed event returns `200 {"duplicate":true}` and changes nothing; forged or stale ones get 401. The amount must equal the order total.

## AI support
The model reads orders only through the `get_order` tool, scoped to the signed-in customer. The response includes the `facts` used. Delay reasons come from timestamp rules (`GET /api/ops/delays`). Without `ANTHROPIC_API_KEY`, on a model error, or if the answer names a different status code, a template answer is returned (`"source":"rules"`). The status check is a guard, not proof that every sentence is right.

## Bonus
- Batching: a rider already collecting from the same restaurant, with a drop within 2 km, is preferred if at most 500 m farther than the nearest (`ENABLE_BATCHING`).
- Rate limiting: auth 30/min per IP, support 20/min per customer.

## Config
`DATABASE_URL REDIS_URL JWT_SECRET WEBHOOK_SECRET ENABLE_EVAL_HOOKS ADMIN_EMAIL ADMIN_PASSWORD ANTHROPIC_API_KEY ANTHROPIC_MODEL OFFER_TTL_SECONDS DISPATCH_RADIUS_KM ROLE`

## Limitations
- No menu service: item prices come from the client.
- A rider who goes offline after accepting keeps the order.
- Events are published after commit without an outbox; the SSE snapshot recovers on reconnect.
- ETA is straight-line distance x 1.3 at 25 km/h, with a 15 minute prep estimate.
- Eval hooks create accounts without auth. Turn them off outside testing.

## Live
https://tomato-live-4mif.onrender.com (docs at /docs)

## Environment
See `.env.example` for every variable.

## Test logins
Log in with `POST /api/auth/login`.

| Role | Email | Password |
|---|---|---|
| Customer | demo.customer@tomato.local | demo-pass-123 |
| Restaurant | demo.restaurant@tomato.local | demo-pass-123 |
| Rider | demo.rider@tomato.local | demo-pass-123 |

Create them with `BASE_URL=<url> node scripts/seed-demo.js`. The admin password is not published.
Automated tests can use `POST /api/eval/actors` instead.

## Feature status
| Item | Status |
|---|---|
| M1 Auth, roles, validation, errors | Done |
| M2 State machine, idempotent creation | Done, tested |
| M3 Rider locations, offline detection | Done, tested |
| M4 Dispatch | Done, tested. Live run: 100 riders, 300 orders in 120 s, 0 double assignments |
| M5 Live tracking and ETA (SSE) | Done. ETA is a distance estimate |
| M6 Payment webhook | Done, tested |
| M7 AI support | Tool-call code written; not verified with a real model. Rule-based answers without an API key |
| G1 Race tests | Done |
| G2 Simulator | Done |
| Bonus: batching | Implemented, no dedicated test |
| Bonus: rate limiting | Implemented (auth, support), no dedicated test |
| Bonus: surge-aware assignment | Not built |

The live load run was made before the final validation library upgrade.

## AI usage log
| Work | Who |
|---|---|
| Design, source code, tests, simulator, documentation | Written by Claude (Anthropic) in a chat session, from the problem statement |
| Fixes for dispatch retries, simulator counting and a dependency advisory | Written by Claude |
| GitHub repo, Render deployment, live load tests, submission | Udit Bansal, following Claude's instructions |
