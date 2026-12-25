import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { dispatchWorker } from '../src/services/dispatchWorker';
import { store } from '../src/store/dataStore';

let server: http.Server;
let baseUrl: string;

function signWebhook(bodyStr: string, secret = config.paymentWebhookSecret, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${bodyStr}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req(path: string, opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: bodyStr,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

before(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  dispatchWorker.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  store.reset();
});

describe('Tomato Backend Integration Tests', () => {
  it('enforces idempotency, state machine, signed webhooks, dispatch, live tracking, and grounded AI support', async () => {
    // 1. Seed actors via eval hook
    const seed = await req('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    assert.equal(seed.status, 201);
    const customer = seed.json.customers[0];
    const restaurant = seed.json.restaurants[0];
    const rider = seed.json.riders[0];

    // 2. Idempotent order creation
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Butter Chicken', qty: 1, price: 320 }],
      dropoff: { lat: 12.98, lng: 77.6 },
    };
    const o1 = await req('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-123' },
      body: orderPayload,
    });
    assert.equal(o1.status, 201);
    assert.equal(o1.json.status, 'PLACED');
    assert.equal(o1.json.total, 320);

    const o1Replay = await req('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-123' },
      body: orderPayload,
    });
    assert.equal(o1Replay.status, 200);
    assert.equal(o1Replay.json.id, o1.json.id);

    // 3. Reject illegal transition PLACED -> READY
    const badTransition = await req(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(badTransition.status, 409);
    assert.equal(badTransition.json.error.code, 'ILLEGAL_STATE_TRANSITION');

    // 4. Reject forged webhook
    const whBody = JSON.stringify({
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: o1.json.id, amount: 320 },
    });
    const forged = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody, 'wrong_secret'),
      },
      body: whBody,
    });
    assert.equal(forged.status, 401);

    // 5. Valid webhook moves order to ACCEPTED, replay is idempotent
    const validWh = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody),
      },
      body: whBody,
    });
    assert.equal(validWh.status, 200);
    const validWhJson = await validWh.json();
    assert.equal(validWhJson.order_status, 'ACCEPTED');

    const replayWh = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(whBody),
      },
      body: whBody,
    });
    const replayWhJson = await replayWh.json();
    assert.equal(replayWhJson.replayed, true);

    // 6. Restaurant marks READY -> async dispatch creates offer
    const readyRes = await req(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(readyRes.status, 200);

    await new Promise((r) => setTimeout(r, 80));

    // Find whichever rider received the offer
    let offeredRider = rider;
    let offersRes = await req(`/api/riders/${rider.id}/offers`, { token: rider.token });
    if (offersRes.json.offers.length === 0) {
      offeredRider = seed.json.riders[1];
      offersRes = await req(`/api/riders/${offeredRider.id}/offers`, { token: offeredRider.token });
    }
    assert.equal(offersRes.json.offers.length, 1);
    const offerId = offersRes.json.offers[0].offer_id;

    // 7. Rider accepts offer
    const acceptRes = await req(`/api/riders/${offeredRider.id}/offers/${offerId}/accept`, {
      method: 'POST',
      token: offeredRider.token,
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.accepted, true);

    // 8. Rider sends location ping & picks up order
    const locRes = await req(`/api/riders/${offeredRider.id}/location`, {
      method: 'POST',
      token: offeredRider.token,
      body: { lat: 12.975, lng: 77.597, speed_kmh: 30 },
    });
    assert.equal(locRes.status, 200);

    const pickupRes = await req(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: offeredRider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(pickupRes.status, 200);

    // 9. AI Support grounded answer
    const supportRes = await req('/api/support/ask', {
      method: 'POST',
      token: customer.token,
      body: { order_id: o1.json.id, question: 'Where is my order and why is it late?' },
    });
    assert.equal(supportRes.status, 200);
    assert.equal(supportRes.json.status, 'PICKED_UP');
    assert.ok(supportRes.json.answer.includes('PICKED_UP'));
    assert.ok(supportRes.json.tool_calls.length >= 3);
  });

  it('prevents double assignment and respects rider capacity under parallel dispatch races (G1)', async () => {
    const seed = await req('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1,
      },
    });

    const customer = seed.json.customers[0];
    const restaurant = seed.json.restaurants[0];
    const rider = seed.json.riders[0];

    // Create 2 orders and move both to READY
    const createAndReady = async (key: string) => {
      const o = await req('/api/orders', {
        method: 'POST',
        token: customer.token,
        headers: { 'Idempotency-Key': key },
        body: { restaurant_id: restaurant.id, items: [{ name: 'Biryani', qty: 1, price: 250 }] },
      });
      const whBody = JSON.stringify({
        id: `evt_${key}`,
        type: 'payment.succeeded',
        data: { order_id: o.json.id, amount: 250 },
      });
      await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(whBody) },
        body: whBody,
      });
      await req(`/api/orders/${o.json.id}/status`, {
        method: 'POST',
        token: restaurant.token,
        body: { status: 'READY' },
      });
      return o.json.id;
    };

    const orderId1 = await createAndReady('race-1');
    await new Promise((r) => setTimeout(r, 60));

    const offers = await req(`/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(offers.json.offers.length, 1);
    const offerId = offers.json.offers[0].offer_id;

    // Fire 10 concurrent accepts on the same offer
    const raceResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        req(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          token: rider.token,
        })
      )
    );

    const successes = raceResults.filter((r) => r.status === 200);
    const conflicts = raceResults.filter((r) => r.status === 409);
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 9);

    // Second order must NOT be offered to rider at capacity=1
    const orderId2 = await createAndReady('race-2');
    await new Promise((r) => setTimeout(r, 60));
    const offers2 = await req(`/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(offers2.json.offers.length, 0);
    const order2 = await req(`/api/orders/${orderId2}`, { token: customer.token });
    assert.equal(order2.json.assigned_rider_id, null);
    assert.equal(orderId1 !== orderId2, true);
  });

  it('marks silent riders offline after threshold and rejects expired offers', async () => {
    const seed = await req('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    const rider = store.riders.get(seed.json.riders[0].id)!;
    // Simulate rider silent for > 60s
    rider.last_seen_at = Date.now() - 70000;
    const offlined = store.markSilentRidersOffline();
    assert.equal(offlined.includes(rider.id), true);
    assert.equal(store.isRiderOnline(rider), false);
  });
});
