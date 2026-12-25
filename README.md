# Tomato — Real-Time Food Delivery Dispatch & Tracking Backend

A production-ready backend service for high-throughput food delivery: idempotent order creation, strict order state machine, high-frequency rider GPS ingestion, async queue-driven dispatch with 30s offer timeouts, live SSE tracking with dynamic ETA, HMAC-signed payment webhooks, grounded tool-calling AI support, and live ops observability.

---

## Quick Start

### Option 1: Local (Node.js 20+)
```bash
npm install
cp .env.example .env
npm run build
npm start
```
For development with auto-reload:
```bash
npm run dev
```

### Option 2: Docker Compose (API + Redis GEO)
```bash
docker compose up --build
```

### Key URLs
- **API Base:** `http://localhost:3000`
- **OpenAPI / Swagger UI:** `http://localhost:3000/docs` (JSON spec at `/docs/json`)
- **Live Ops Dashboard:** `http://localhost:3000/dashboard`
- **Prometheus Metrics:** `http://localhost:3000/metrics`
- **Health Check:** `http://localhost:3000/health`

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `JWT_SECRET` | `tomato_dev_jwt_secret_change_in_prod` | Secret for signing/verifying JWT tokens |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `X-Signature` verification |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` test seeding endpoint |
| `REDIS_URL` | *(empty)* | Optional Redis URL for `GEOADD`/`GEOSEARCH` (uses in-memory geo fallback if unset) |
| `DISPATCH_OFFER_TIMEOUT_MS` | `30000` | Offer acceptance timeout before moving to next rider |
| `RIDER_OFFLINE_THRESHOLD_MS` | `60000` | Silence duration before marking a rider offline |
| `DISPATCH_RADIUS_KM` | `10` | Search radius for nearest available riders |
| `RATE_LIMIT_MAX` | `1000` | Max requests per actor per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window in milliseconds |

---

## API Contract

### Core Endpoints
| Method | Path | Auth Role | Description |
|---|---|---|---|
| `POST` | `/api/orders` | `customer`, `admin` | Create order idempotently (requires `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | owner / `admin` | Fetch order JSON (`id`, `status`, `total`, `eta_seconds`, `rider_location`) |
| `POST` | `/api/orders/:id/status` | role-scoped | Transition status (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` or `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | owner / `admin` | **SSE (`text/event-stream`)** real-time status, rider location, and ETA stream |
| `POST` | `/api/riders/:id/location` | `rider`, `admin` | Ingest rider GPS ping (`lat`, `lng`, `speed_kmh`) |
| `GET` | `/api/riders/:id/offers` | `rider`, `admin` | List active pending dispatch offers (`{"offers": [{"offer_id", "order_id"}]}`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomically accept dispatch offer (30s timeout, capacity-checked) |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Verify `t=<ts>,v1=<hmac>` and process `payment.succeeded` idempotently |
| `POST` | `/api/support/ask` | owner / `admin` | Grounded AI support answering status & delay reasons via tool calls |

### Test & Eval Hooks
- `POST /api/eval/actors` (enabled when `ENABLE_EVAL_HOOKS=true`): Seeds riders, restaurants, and customers near `{ lat, lng }` with JWT tokens.

### Live Tracking Protocol (SSE)
Connect to `GET /api/orders/:id/track` with `Authorization: Bearer <token>` (or `?token=<jwt>` for browser `EventSource`).
Events emitted:
- `snapshot`: Initial order state, rider location, `eta_seconds`, `eta_minutes`
- `status_changed`: Emitted on every legal state transition
- `rider_assigned`: Emitted when a rider atomically accepts an offer
- `location_update`: Emitted on every rider GPS ping with recalculated ETA

---

## Testing & Simulation

```bash
# Run integration & parallel dispatch race tests (G1)
npm test

# Run 100-rider, 200-order end-to-end simulator (G2)
npm run simulate
```

---

## Bonus Features Implemented
1. **Route-Compatible Order Batching:** Dispatch worker scores riders carrying 1 active order favorably if a second `READY` order shares a nearby pickup (<2 km) and dropoff (<3 km) corridor, respecting `rider.capacity`.
2. **Surge-Aware Assignment:** Computes zone `surge_multiplier` (`1.0x`–`2.0x`) from local unassigned order demand vs. available rider capacity.
3. **Per-Actor Rate Limiting:** Sliding-window rate limiter returning `X-RateLimit-*` headers and `429 RATE_LIMIT_EXCEEDED` with `Retry-After`.
4. **Live Ops Observability:** Built-in `/dashboard` UI and Prometheus `/metrics` endpoint.

For deep architectural details and walkthrough answers, see [ARCHITECTURE.md](./ARCHITECTURE.md).
