# Tomato — System Architecture & Design Decisions

## 1. High-Level Architecture

Tomato is structured as a modular single-deployable TypeScript/Express service with clear separation between HTTP ingestion, stateful domain services, async background dispatch, and real-time fan-out.

```text
+-----------------------------------------------------------------------------------+
|                                  CLIENTS & WEBHOOKS                               |
|   Customer App        Restaurant App        Rider App        Payment Provider     |
|  (REST + SSE)         (REST + JWT)       (GPS Ping / 5s)    (HMAC X-Signature)    |
+--------+-------------------+-------------------+--------------------+-------------+
         |                   |                   |                    |
         v                   v                   v                    v
+-----------------------------------------------------------------------------------+
|                        EXPRESS API GATEWAY & MIDDLEWARE                           |
|   JWT Auth & Roles  |  Per-Actor Rate Limiter  |  Zod Validation  |  OpenAPI /docs|
+---+--------------------+-----------------------+--------------------+-------------+
    |                    |                       |                    |
    |  Create / Status   |  GPS Ping (5s)        |  SSE /track        |  Tool Calls
    v                    v                       v                    v
+-------------------+  +-------------------+  +----------------+  +-----------------+
|   Order Service   |  |  Location Store   |  |    Realtime    |  |   Grounded AI   |
|  (State Machine   |  | (Redis GEO + TTL  |  |  SSE Gateway   |  | Support Service |
|  & Idempotency)   |  |  / In-Memory)     |  | (Live ETA/Loc) |  | (Delay Reason)  |
+---------+---------+  +---------+---------+  +-------+--------+  +-----------------+
          |                      ^                    ^
          | On READY: enqueue    | Query nearest      | Broadcast updates
          v                      |                    |
+--------------------------------+--------------------+-----------------------------+
|                         ASYNC DISPATCH WORKER & QUEUE                             |
|   Nearest-Rider Search  |  Batching & Surge Scoring  |  30s Offer Timeout Reaper  |
|                Atomic Accept (Zero Double Assignment / Capacity Lock)             |
+-----------------------------------------------------------------------------------+
```

### Key Modules
- `src/app.ts` & `src/index.ts` — Express server, raw body capture for webhook HMAC, Swagger `/docs`, graceful shutdown.
- `src/middleware/auth.ts` — Stateless JWT authentication (`customer`, `restaurant`, `rider`, `admin`) and role guards.
- `src/middleware/rateLimit.ts` — Per-actor sliding-window rate limiter.
- `src/services/orderService.ts` — Idempotent order creation and strict state machine transitions.
- `src/services/dispatchWorker.ts` — Asynchronous queue-driven rider matching, batching/surge scoring, and 30s offer timeout reaper.
- `src/store/dataStore.ts` — Unified store with Redis `GEOADD`/`GEOSEARCH` + TTL support, automatic in-memory geo fallback, and atomic offer acceptance.
- `src/services/realtimeService.ts` — SSE subscriber registry and live Haversine/speed-aware ETA broadcaster.
- `src/services/paymentService.ts` — HMAC-SHA256 webhook verification with replay-window and event-ID idempotency.
- `src/services/aiSupportService.ts` — Tool-calling support agent (`get_order_status`, `get_rider_and_eta`, `classify_delay_reason`) grounded strictly in live order data.
- `src/routes/opsRoutes.ts` — Live `/dashboard`, Prometheus `/metrics`, and `/api/ops/metrics`.

---

## 2. Order State Machine & Idempotency

```text
  [PLACED] ──(payment.succeeded webhook)──> [ACCEPTED] ──(restaurant READY)──> [READY]
     │                                          │                                │
     │ (cancel)                                 │ (cancel)                       │ (rider pickup)
     v                                          v                                v
 [CANCELLED] <─────────────────────────── [CANCELLED]                      [PICKED_UP]
                                                                                 │
                                                                                 │ (rider deliver)
                                                                                 v
                                                                            [DELIVERED]
```

- **Payment Gate:** `PLACED → ACCEPTED` is rejected (`409 PAYMENT_REQUIRED`) unless `payment_status === 'PAID'`.
- **Idempotent Creation:** `POST /api/orders` hashes the request payload against `customerId:Idempotency-Key`. Identical retries return the original order (`200`); reused keys with a different payload return `409 IDEMPOTENCY_KEY_CONFLICT`.
- **Consistent Errors:** Every error flows through `errorHandler` returning `{ "error": { "code", "message", "details?" } }`.

---

## 3. Dispatch Concurrency & Walkthrough Q&A

### How do you prevent double assignment?
1. **Single Active Offer per Order:** Before creating an offer, `dispatchOrder` checks `store.getActiveOfferForOrder(orderId)`. If a pending, non-expired offer already exists, no second offer is created.
2. **Atomic Offer Acceptance (`acceptOfferAtomic`):** Inside a single synchronous critical section (no `await` between check and commit), `acceptOfferAtomic`:
   - Verifies `offer.status === 'PENDING'` and `Date.now() <= offer.expires_at`
   - Verifies `order.status === 'READY'` and `order.assigned_rider_id === null`
   - Verifies `rider.active_orders < rider.capacity`
   - Atomically sets `offer.status = 'ACCEPTED'`, `order.assigned_rider_id = riderId`, increments `rider.active_orders`, and marks all other pending offers for that order as `CANCELLED`.
   - Under 10+ concurrent accept requests, exactly **1** succeeds (`200`) and all others receive `409 Conflict`.

### What happens when a rider accepts after the 30s timeout?
- Each offer schedules a 30-second timer (`DISPATCH_OFFER_TIMEOUT_MS=30000`) backed by a 2-second periodic sweep.
- When the 30s window elapses, `handleOfferTimeout` transitions the offer to `EXPIRED`, records an `OFFER_TIMEOUT` event (used by AI support delay classification), and immediately re-enqueues the order so the next nearest available rider receives an offer (excluding riders who already timed out).
- If the late rider subsequently calls `POST /api/riders/:id/offers/:offerId/accept`, `acceptOfferAtomic` sees `offer.status === 'EXPIRED'` (or `now > offer.expires_at`) and rejects the request with `409 OFFER_EXPIRED`.

### How do high-frequency location writes scale?
- Riders ping `POST /api/riders/:id/location` every 5 seconds (~20 writes/sec per 100 riders, ~1,000+ writes/sec at 5,000 riders).
- Writes never hit a heavy relational disk transaction:
  - When `REDIS_URL` is configured, updates execute `GEOADD riders:geo lng lat riderId` + `SETEX rider:alive:<id> 60` in parallel (`O(log N)`).
  - Without Redis, updates mutate an in-memory map in `O(1)` and broadcast ETA updates only to customers actively subscribed to orders assigned to that rider.
- A background sweep marks any rider silent for `> 60s` (`RIDER_OFFLINE_THRESHOLD_MS`) as `online = false`, excluding them from future dispatch queries.

---

## 4. Payment Webhook Security
- Raw request bytes are captured via `express.json({ verify })` before JSON parsing.
- `verifyWebhookSignature` parses `X-Signature: t=<unix>,v1=<hex>`, rejects timestamps older than 5 minutes, and compares `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")` using `crypto.timingSafeEqual`.
- `processedWebhooks` tracks event IDs so replayed webhooks are safely acknowledged without re-applying state transitions.

---

## 5. Grounded AI Support
`POST /api/support/ask` never guesses or hallucinates order status. It executes three deterministic tools against live state:
1. `get_order_status` — reads exact `status`, `payment_status`, and lifecycle timestamps.
2. `get_rider_and_eta` — reads assigned rider location, distance to dropoff, and calculated ETA.
3. `classify_delay_reason` — classifies delays for ops (`ON_TIME`, `PAYMENT_PENDING`, `PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_OFFER_TIMEOUT`, `TRANSIT_DELAY`, `CANCELLED`).

All tool traces are returned in `tool_calls` alongside the grounded natural-language answer.
