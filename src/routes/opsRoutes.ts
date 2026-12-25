import { Router } from 'express';
import { store } from '../store/dataStore';
import { OrderStatus } from '../types';

export const opsRouter = Router();

function collectMetrics() {
  const ordersByStatus: Record<OrderStatus, number> = {
    PLACED: 0,
    ACCEPTED: 0,
    READY: 0,
    PICKED_UP: 0,
    DELIVERED: 0,
    CANCELLED: 0,
  };

  let totalSurge = 0;
  let batchedOrders = 0;
  for (const order of store.orders.values()) {
    ordersByStatus[order.status] += 1;
    totalSurge += order.surge_multiplier;
    if (order.batched_with_order_id) batchedOrders += 1;
  }

  let onlineRiders = 0;
  let offlineRiders = 0;
  let busyRiders = 0;
  for (const rider of store.riders.values()) {
    if (store.isRiderOnline(rider)) {
      onlineRiders += 1;
    } else {
      offlineRiders += 1;
    }
    if (rider.active_orders > 0) busyRiders += 1;
  }

  let pendingOffers = 0;
  let acceptedOffers = 0;
  let expiredOffers = 0;
  for (const offer of store.offers.values()) {
    if (offer.status === 'PENDING') pendingOffers += 1;
    else if (offer.status === 'ACCEPTED') acceptedOffers += 1;
    else if (offer.status === 'EXPIRED') expiredOffers += 1;
  }

  const delays: Record<string, number> = {};
  for (const d of store.delayClassifications.values()) {
    delays[d.reason] = (delays[d.reason] || 0) + 1;
  }

  const totalOrders = store.orders.size;
  return {
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    redis_connected: store.isRedisActive(),
    orders: {
      total: totalOrders,
      by_status: ordersByStatus,
      batched: batchedOrders,
      avg_surge_multiplier: totalOrders > 0 ? Number((totalSurge / totalOrders).toFixed(2)) : 1.0,
    },
    riders: {
      total: store.riders.size,
      online: onlineRiders,
      offline: offlineRiders,
      busy: busyRiders,
    },
    dispatch: {
      total_offers: store.offers.size,
      pending_offers: pendingOffers,
      accepted_offers: acceptedOffers,
      expired_offers: expiredOffers,
    },
    delays,
  };
}

opsRouter.get('/api/ops/metrics', (_req, res) => {
  res.json(collectMetrics());
});

opsRouter.get('/metrics', (_req, res) => {
  const m = collectMetrics();
  const lines: string[] = [
    '# HELP tomato_orders_total Total orders by status',
    '# TYPE tomato_orders_total gauge',
    ...Object.entries(m.orders.by_status).map(
      ([status, count]) => `tomato_orders_total{status="${status}"} ${count}`
    ),
    '# HELP tomato_riders_online Currently online riders',
    '# TYPE tomato_riders_online gauge',
    `tomato_riders_online ${m.riders.online}`,
    `tomato_riders_offline ${m.riders.offline}`,
    `tomato_riders_busy ${m.riders.busy}`,
    '# HELP tomato_dispatch_offers Dispatch offers by state',
    '# TYPE tomato_dispatch_offers gauge',
    `tomato_dispatch_offers{state="pending"} ${m.dispatch.pending_offers}`,
    `tomato_dispatch_offers{state="accepted"} ${m.dispatch.accepted_offers}`,
    `tomato_dispatch_offers{state="expired"} ${m.dispatch.expired_offers}`,
  ];
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(lines.join('\n') + '\n');
});

opsRouter.get('/dashboard', (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Ops Observability Dashboard</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
    h1 { margin: 0 0 4px; font-size: 24px; color: #f8fafc; }
    .sub { color: #94a3b8; font-size: 13px; margin-bottom: 20px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 14px; text-transform: uppercase; letter-spacing: .05em; color: #94a3b8; }
    .metric { display: flex; justify-content: space-between; padding: 4px 0; font-size: 14px; border-bottom: 1px solid #0f172a; }
    .val { font-weight: 700; color: #38bdf8; }
    .ok { color: #4ade80; }
    .warn { color: #fbbf24; }
  </style>
</head>
<body>
  <h1>Tomato Live Ops Dashboard</h1>
  <div class="sub">Auto-refreshing every 1.5s &bull; <a href="/docs" style="color:#38bdf8">OpenAPI /docs</a> &bull; <a href="/metrics" style="color:#38bdf8">Prometheus /metrics</a></div>
  <div class="grid" id="grid">Loading...</div>
  <script>
    async function refresh() {
      try {
        const res = await fetch('/api/ops/metrics');
        const m = await res.json();
        document.getElementById('grid').innerHTML = \`
          <div class="card">
            <h2>System</h2>
            <div class="metric"><span>Uptime</span><span class="val ok">\${m.uptime_seconds}s</span></div>
            <div class="metric"><span>Redis GEO</span><span class="val">\${m.redis_connected ? 'Connected' : 'In-Memory'}</span></div>
            <div class="metric"><span>Avg Surge</span><span class="val warn">\${m.orders.avg_surge_multiplier}x</span></div>
            <div class="metric"><span>Batched Orders</span><span class="val">\${m.orders.batched}</span></div>
          </div>
          <div class="card">
            <h2>Orders (\${m.orders.total})</h2>
            \${Object.entries(m.orders.by_status).map(([k, v]) => \`<div class="metric"><span>\${k}</span><span class="val">\${v}</span></div>\`).join('')}
          </div>
          <div class="card">
            <h2>Riders (\${m.riders.total})</h2>
            <div class="metric"><span>Online</span><span class="val ok">\${m.riders.online}</span></div>
            <div class="metric"><span>Offline</span><span class="val warn">\${m.riders.offline}</span></div>
            <div class="metric"><span>Busy (Active)</span><span class="val">\${m.riders.busy}</span></div>
          </div>
          <div class="card">
            <h2>Dispatch Offers (\${m.dispatch.total_offers})</h2>
            <div class="metric"><span>Pending</span><span class="val warn">\${m.dispatch.pending_offers}</span></div>
            <div class="metric"><span>Accepted</span><span class="val ok">\${m.dispatch.accepted_offers}</span></div>
            <div class="metric"><span>Expired (30s)</span><span class="val">\${m.dispatch.expired_offers}</span></div>
          </div>
        \`;
      } catch (e) { console.error(e); }
    }
    refresh();
    setInterval(refresh, 1500);
  </script>
</body>
</html>`);
});
