import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { store } from '../store/dataStore';
import { DispatchOffer, Order } from '../types';
import { haversineKm } from '../utils/geo';
import { realtimeService } from './realtimeService';

class DispatchWorker {
  private queue: string[] = [];
  private queuedSet = new Set<string>();
  private processing = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private offerTimers = new Map<string, NodeJS.Timeout>();

  public start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err) => console.error('[DispatchWorker] Sweep error:', err));
    }, 2000);
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const timer of this.offerTimers.values()) {
      clearTimeout(timer);
    }
    this.offerTimers.clear();
  }

  /**
   * Enqueues an order for asynchronous dispatch (never blocks the HTTP request).
   */
  public enqueue(orderId: string): void {
    if (this.queuedSet.has(orderId)) return;
    this.queuedSet.add(orderId);
    this.queue.push(orderId);
    setImmediate(() => {
      this.processQueue().catch((err) => console.error('[DispatchWorker] Process error:', err));
    });
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;

    try {
      while (this.queue.length > 0) {
        const orderId = this.queue.shift()!;
        this.queuedSet.delete(orderId);
        await this.dispatchOrder(orderId);
      }
    } finally {
      this.processing = false;
    }
  }

  public async dispatchOrder(orderId: string): Promise<DispatchOffer | null> {
    const order = store.orders.get(orderId);
    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return null;
    }

    // Do not create a second active offer if one is still pending
    const existingOffer = store.getActiveOfferForOrder(orderId);
    if (existingOffer) {
      return existingOffer;
    }

    // Exclude riders who already received an offer for this order and timed out / rejected
    const excluded = new Set<string>();
    for (const o of store.offers.values()) {
      if (o.order_id === orderId) {
        excluded.add(o.rider_id);
      }
    }

    const surgeMultiplier = store.computeSurgeMultiplier(order.pickup_lat, order.pickup_lng);
    order.surge_multiplier = surgeMultiplier;

    const candidates = await store.findNearestAvailableRiders(
      order.pickup_lat,
      order.pickup_lng,
      config.dispatchRadiusKm,
      excluded
    );

    if (candidates.length === 0) {
      store.addOrderEvent(order.id, 'DISPATCH_NO_RIDER', {
        radius_km: config.dispatchRadiusKm,
        surge_multiplier: surgeMultiplier,
      });
      return null;
    }

    // Score candidates: lower is better.
    // Bonus: Batching preference if rider already has 1 active order on a nearby route.
    const scored = candidates.map(({ rider, distanceKm }) => {
      let score = distanceKm;
      let batchedOrderId: string | null = null;

      if (rider.active_orders > 0 && rider.capacity > rider.active_orders) {
        for (const activeOrder of store.orders.values()) {
          if (
            activeOrder.assigned_rider_id === rider.id &&
            (activeOrder.status === 'READY' || activeOrder.status === 'PICKED_UP')
          ) {
            const pickupProximity = haversineKm(
              order.pickup_lat,
              order.pickup_lng,
              activeOrder.pickup_lat,
              activeOrder.pickup_lng
            );
            const dropoffProximity = haversineKm(
              order.dropoff_lat,
              order.dropoff_lng,
              activeOrder.dropoff_lat,
              activeOrder.dropoff_lng
            );
            if (pickupProximity <= 2.0 && dropoffProximity <= 3.0) {
              // Route-compatible batching bonus
              score = Math.max(0.05, score - 1.5);
              batchedOrderId = activeOrder.id;
              break;
            }
          }
        }
      }

      return { rider, distanceKm, score, batchedOrderId };
    });

    scored.sort((a, b) => a.score - b.score);
    const best = scored[0];

    const now = Date.now();
    const offer: DispatchOffer = {
      offer_id: `off_${uuidv4()}`,
      order_id: order.id,
      rider_id: best.rider.id,
      status: 'PENDING',
      score: Number(best.score.toFixed(3)),
      distance_km: Number(best.distanceKm.toFixed(3)),
      created_at: now,
      expires_at: now + config.dispatchOfferTimeoutMs,
      responded_at: null,
    };

    if (best.batchedOrderId) {
      order.batched_with_order_id = best.batchedOrderId;
    }

    store.offers.set(offer.offer_id, offer);
    store.addOrderEvent(order.id, 'OFFER_SENT', {
      offer_id: offer.offer_id,
      rider_id: best.rider.id,
      distance_km: offer.distance_km,
      surge_multiplier: surgeMultiplier,
      batched_with_order_id: best.batchedOrderId,
      expires_at: offer.expires_at,
    });

    this.scheduleOfferTimeout(offer);
    realtimeService.broadcastOrderUpdate(order, 'dispatch_offer_sent');
    return offer;
  }

  private scheduleOfferTimeout(offer: DispatchOffer): void {
    const delay = Math.max(50, offer.expires_at - Date.now());
    const timer = setTimeout(() => {
      this.offerTimers.delete(offer.offer_id);
      this.handleOfferTimeout(offer.offer_id);
    }, delay);
    timer.unref?.();
    this.offerTimers.set(offer.offer_id, timer);
  }

  private handleOfferTimeout(offerId: string): void {
    const offer = store.offers.get(offerId);
    if (!offer || offer.status !== 'PENDING') return;

    offer.status = 'EXPIRED';
    store.addOrderEvent(offer.order_id, 'OFFER_TIMEOUT', {
      offer_id: offer.offer_id,
      rider_id: offer.rider_id,
    });

    const order = store.orders.get(offer.order_id);
    if (order && order.status === 'READY' && order.assigned_rider_id === null) {
      this.enqueue(order.id);
    }
  }

  public clearOfferTimer(offerId: string): void {
    const timer = this.offerTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.offerTimers.delete(offerId);
    }
  }

  private async sweep(): Promise<void> {
    store.markSilentRidersOffline();

    const now = Date.now();
    for (const offer of store.offers.values()) {
      if (offer.status === 'PENDING' && now > offer.expires_at) {
        this.handleOfferTimeout(offer.offer_id);
      }
    }

    // Retry unassigned READY orders that have no pending offer
    for (const order of store.orders.values()) {
      if (order.status === 'READY' && order.assigned_rider_id === null) {
        if (!store.getActiveOfferForOrder(order.id)) {
          this.enqueue(order.id);
        }
      }
    }
  }
}

export const dispatchWorker = new DispatchWorker();
