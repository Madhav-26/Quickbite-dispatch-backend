import crypto from 'node:crypto';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { dispatchWorker } from '../src/services/dispatchWorker';

const NUM_RIDERS = parseInt(process.env.SIM_RIDERS || '100', 10);
const NUM_ORDERS = parseInt(process.env.SIM_ORDERS || '200', 10);

function signWebhook(bodyStr: string) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', config.paymentWebhookSecret).update(`${ts}.${bodyStr}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function runSimulation() {
  const app = createApp();
  dispatchWorker.start();

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const api = async (path: string, method = 'GET', token?: string, body?: unknown, extraHeaders?: Record<string, string>) => {
    const headers: Record<string, string> = { ...(extraHeaders || {}) };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    let raw: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      raw = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: raw });
    return { status: res.status, json: await res.json() };
  };

  console.log(`Seeding ${NUM_RIDERS} riders, 10 restaurants, 20 customers...`);
  const seed = await api('/api/eval/actors', 'POST', undefined, {
    riders: NUM_RIDERS,
    restaurants: 10,
    customers: 20,
    near: { lat: 12.9716, lng: 77.5946 },
    rider_capacity: 2,
  });

  const riders = seed.json.riders as Array<{ id: string; token: string; capacity: number }>;
  const restaurants = seed.json.restaurants as Array<{ id: string; token: string }>;
  const customers = seed.json.customers as Array<{ id: string; token: string }>;

  // Start rider movement loop (sequential ticks so shutdown waits cleanly)
  let running = true;
  const riderLoopPromise = (async () => {
    while (running) {
      await Promise.all(
        riders.map(async (r) => {
          if (!running) return;
          try {
            const lat = 12.9716 + (Math.random() - 0.5) * 0.02;
            const lng = 77.5946 + (Math.random() - 0.5) * 0.02;
            await api(`/api/riders/${r.id}/location`, 'POST', r.token, { lat, lng, speed_kmh: 28 });

            const offers = await api(`/api/riders/${r.id}/offers`, 'GET', r.token);
            for (const off of offers.json.offers || []) {
              const acc = await api(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, 'POST', r.token);
              if (acc.status === 200) {
                await api(`/api/orders/${off.order_id}/status`, 'POST', r.token, { status: 'PICKED_UP' });
                await api(`/api/orders/${off.order_id}/status`, 'POST', r.token, { status: 'DELIVERED' });
              }
            }
          } catch {
            // Ignore errors during shutdown
          }
        })
      );
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  console.log(`Creating and dispatching ${NUM_ORDERS} orders...`);
  const start = Date.now();
  const orderIds: string[] = [];

  for (let i = 0; i < NUM_ORDERS; i++) {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const created = await api(
      '/api/orders',
      'POST',
      cust.token,
      {
        restaurant_id: rest.id,
        items: [{ name: 'Combo Meal', qty: 1, price: 199 }],
        dropoff: {
          lat: 12.9716 + (Math.random() - 0.5) * 0.02,
          lng: 77.5946 + (Math.random() - 0.5) * 0.02,
        },
      },
      { 'Idempotency-Key': `sim-order-${i}` }
    );
    const orderId = created.json.id;
    if (!orderId) {
      throw new Error(`Order creation failed (${created.status}): ${JSON.stringify(created.json)}`);
    }
    orderIds.push(orderId);

    const whBody = JSON.stringify({
      id: `sim_evt_${i}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 199 },
    });
    const whRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whBody) },
      body: whBody,
    });
    if (whRes.status !== 200) {
      throw new Error(`Webhook failed (${whRes.status}): ${await whRes.text()}`);
    }

    const readyRes = await api(`/api/orders/${orderId}/status`, 'POST', rest.token, { status: 'READY' });
    if (readyRes.status !== 200) {
      throw new Error(`READY transition failed (${readyRes.status}): ${JSON.stringify(readyRes.json)}`);
    }
  }

  // Wait for all orders to be delivered (up to 30s)
  let delivered = 0;
  for (let attempt = 0; attempt < 120; attempt++) {
    await new Promise((r) => setTimeout(r, 250));
    const statuses = await Promise.all(
      orderIds.map((id, idx) => api(`/api/orders/${id}`, 'GET', customers[idx % customers.length].token))
    );
    delivered = statuses.filter((s) => s.json.status === 'DELIVERED').length;
    if (delivered === NUM_ORDERS) break;
  }

  running = false;
  await riderLoopPromise;
  dispatchWorker.stop();
  server.close();

  const elapsedSec = ((Date.now() - start) / 1000).toFixed(2);
  console.log(`Simulation complete in ${elapsedSec}s: ${delivered}/${NUM_ORDERS} orders DELIVERED with ${NUM_RIDERS} riders.`);
  if (delivered < NUM_ORDERS) {
    process.exitCode = 1;
  }
}

runSimulation().catch((err) => {
  console.error(err);
  process.exit(1);
});
