# Architecture

One Node.js deployable. `ROLE=api` or `ROLE=worker` can split it.

```mermaid
flowchart LR
  C[Customer / restaurant / rider] -->|HTTP| API[Order API]
  P[Mock payment provider] -->|signed webhook| API
  R[Rider] -->|ping every 5 s| API
  API -->|transactions| PG[(PostgreSQL)]
  API -->|GEO, last seen| RD[(Redis)]
  API -->|enqueue when READY| Q[BullMQ queue]
  Q --> W[Dispatch worker]
  W -->|lock order, reserve rider| PG
  W -->|nearest online riders| RD
  API -->|publish| PS[Redis pub/sub]
  W -->|expiry, retries| Q
  PS --> SSE[SSE gateway] -->|events| C
```

## Data model
```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  users ||--o{ orders : receives
  riders ||--o{ orders : carries
  orders ||--o{ offers : has
  riders ||--o{ offers : gets
  users ||--o{ idempotency_keys : sends
  riders { uuid id int capacity int load }
  orders { uuid id text status text payment_status int total uuid rider_id }
  offers { uuid id text status timestamptz expires_at }
  idempotency_keys { text key text request_hash uuid order_id }
  webhook_events { text id }
```

Redis: `riders:geo` (positions), `riders:seen` (last ping), `rider:{id}:pos`, `rider:{id}:orders`, `order:{id}:route`.

## Dispatch
1. Lock the order row; stop if it is not waiting or already has an offer.
2. Find online riders within the radius, nearest first.
3. Reserve a slot with `UPDATE riders SET load=load+1 WHERE id=$1 AND load<capacity`.
4. Insert a 30 s offer. Accept or expiry resolves it under the same order lock.

## Trade-offs
| Choice | Why | Cost |
|---|---|---|
| Postgres locks and constraints for assignment | Correctness holds with many workers | Database is the write bottleneck for dispatch |
| Reserve capacity at offer time | A rider can never be over-committed | A slot is held for up to 30 s |
| One offer at a time per order | Simple, no conflicting accepts | Slow if several riders ignore offers |
| Locations only in Redis | Cheap high-frequency writes | No location history |
| SSE, not WebSocket | Updates only flow to the client | One open connection per watcher |
| Sweeper plus queue | Recovers lost jobs | Periodic database reads |
| Publish after commit, no outbox | Less code | An event can be lost on a crash; reconnect sends a snapshot |
| Rules classify delays | Repeatable numbers | Coarse fixed thresholds |

## Next steps
Outbox for events, reassignment when an assigned rider goes offline, a menu service for server-side prices, per-city Redis, road-network ETA.
