import { Response } from 'express';
import { Order } from '../types';
import { store } from '../store/dataStore';
import { estimateEtaSeconds } from '../utils/geo';

interface Subscriber {
  res: Response;
  heartbeat: NodeJS.Timeout;
}

class RealtimeService {
  private subscribers = new Map<string, Set<Subscriber>>();

  public subscribe(orderId: string, res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keep-alive\n\n');
      }
    }, 15000);

    const sub: Subscriber = { res, heartbeat };
    const set = this.subscribers.get(orderId) || new Set<Subscriber>();
    set.add(sub);
    this.subscribers.set(orderId, set);

    // Send initial snapshot immediately
    const order = store.orders.get(orderId);
    if (order) {
      this.sendToClient(sub, 'snapshot', this.buildTrackingPayload(order));
    }

    res.on('close', () => {
      clearInterval(heartbeat);
      const current = this.subscribers.get(orderId);
      if (current) {
        current.delete(sub);
        if (current.size === 0) {
          this.subscribers.delete(orderId);
        }
      }
    });
  }

  public broadcastOrderUpdate(order: Order, eventName: string = 'tracking_update'): void {
    const subs = this.subscribers.get(order.id);
    if (!subs || subs.size === 0) return;

    const payload = this.buildTrackingPayload(order);
    for (const sub of subs) {
      this.sendToClient(sub, eventName, payload);
    }
  }

  public broadcastRiderLocation(riderId: string): void {
    for (const order of store.orders.values()) {
      if (
        order.assigned_rider_id === riderId &&
        (order.status === 'READY' || order.status === 'PICKED_UP')
      ) {
        this.broadcastOrderUpdate(order, 'location_update');
      }
    }
  }

  public buildTrackingPayload(order: Order): Record<string, unknown> {
    const rider = order.assigned_rider_id ? store.riders.get(order.assigned_rider_id) : undefined;
    const etaSeconds = estimateEtaSeconds({
      status: order.status,
      riderLat: rider?.lat ?? null,
      riderLng: rider?.lng ?? null,
      riderSpeedKmh: rider?.speed_kmh,
      pickupLat: order.pickup_lat,
      pickupLng: order.pickup_lng,
      dropoffLat: order.dropoff_lat,
      dropoffLng: order.dropoff_lng,
    });

    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      assigned_rider_id: order.assigned_rider_id,
      rider_location:
        rider && rider.lat !== null && rider.lng !== null
          ? {
              lat: rider.lat,
              lng: rider.lng,
              speed_kmh: rider.speed_kmh,
              last_seen_at: rider.last_seen_at,
            }
          : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds !== null ? Math.ceil(etaSeconds / 60) : null,
      timestamp: Date.now(),
    };
  }

  private sendToClient(sub: Subscriber, eventName: string, data: unknown): void {
    if (sub.res.writableEnded) return;
    sub.res.write(`event: ${eventName}\n`);
    sub.res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

export const realtimeService = new RealtimeService();
