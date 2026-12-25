import crypto from 'crypto';
import { config } from '../config';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';
import { realtimeService } from './realtimeService';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export function verifyWebhookSignature(signatureHeader: string | undefined, rawBody: Buffer): void {
  if (!signatureHeader) {
    throw new AppError(401, 'MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, part) => {
    const [k, v] = part.trim().split('=');
    if (k && v) acc[k] = v;
    return acc;
  }, {});

  const timestamp = parts['t'];
  const v1 = parts['v1'];
  if (!timestamp || !v1) {
    throw new AppError(401, 'INVALID_SIGNATURE_FORMAT', 'X-Signature must be t=<ts>,v1=<hmac>');
  }

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) {
    throw new AppError(401, 'INVALID_SIGNATURE_TIMESTAMP', 'Invalid timestamp in X-Signature');
  }

  // Replay window protection (5 minutes)
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tsNum) > 300) {
    throw new AppError(401, 'SIGNATURE_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed 5-minute window');
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', config.paymentWebhookSecret)
    .update(signedPayload)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(v1, 'hex');

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
  }
}

export function processPaymentWebhook(event: PaymentWebhookPayload): {
  processed: boolean;
  replayed: boolean;
  order_id: string;
  order_status: string;
} {
  const order = store.orders.get(event.data.order_id);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${event.data.order_id}' not found`);
  }

  // Idempotent event processing by webhook event ID
  if (store.processedWebhooks.has(event.id)) {
    return {
      processed: false,
      replayed: true,
      order_id: order.id,
      order_status: order.status,
    };
  }

  store.processedWebhooks.add(event.id);

  if (event.type === 'payment.succeeded') {
    const now = Date.now();
    order.payment_status = 'PAID';
    if (order.status === 'PLACED') {
      order.status = 'ACCEPTED';
      order.accepted_at = now;
    }
    order.updated_at = now;

    store.addOrderEvent(order.id, 'PAYMENT_SUCCEEDED', {
      webhook_id: event.id,
      amount: event.data.amount,
    });
    realtimeService.broadcastOrderUpdate(order, 'payment_succeeded');
  }

  return {
    processed: true,
    replayed: false,
    order_id: order.id,
    order_status: order.status,
  };
}
