import Redis from 'ioredis';
import { config } from '../config';
import {
  Customer,
  DelayReason,
  DispatchOffer,
  Order,
  OrderEvent,
  Restaurant,
  Rider,
} from '../types';
import { haversineKm } from '../utils/geo';

export interface IdempotencyRecord {
  key: string;
  customerId: string;
  payloadHash: string;
  statusCode: number;
  responseBody: unknown;
  createdAt: number;
}

class DataStore {
  public orders = new Map<string, Order>();
  public riders = new Map<string, Rider>();
  public restaurants = new Map<string, Restaurant>();
  public customers = new Map<string, Customer>();
  public offers = new Map<string, DispatchOffer>();
  public orderEvents = new Map<string, OrderEvent[]>();
  public idempotencyKeys = new Map<string, IdempotencyRecord>();
  public processedWebhooks = new Set<string>();
  public delayClassifications = new Map<string, { reason: DelayReason; classified_at: number; details: string }>();

  private redis: Redis | null = null;
  private redisReady = false;

  constructor() {
    if (config.redisUrl) {
      this.redis = new Redis(config.redisUrl, {
        maxRetriesPerRequest: 2,
        lazyConnect: true,
      });
      this.redis.on('ready', () => {
        this.redisReady = true;
        console.log('[DataStore] Connected to Redis GEO store');
      });
      this.redis.on('error', (err) => {
        this.redisReady = false;
        console.warn('[DataStore] Redis error, using in-memory geo fallback:', err.message);
      });
      this.redis.connect().catch(() => {
        this.redisReady = false;
      });
    }
  }

  public isRedisActive(): boolean {
    return this.redis !== null && this.redisReady;
  }

  public addOrderEvent(orderId: string, type: string, payload: Record<string, unknown>): OrderEvent {
    const evt: OrderEvent = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      order_id: orderId,
      type,
      payload,
      created_at: Date.now(),
    };
    const list = this.orderEvents.get(orderId) || [];
    list.push(evt);
    this.orderEvents.set(orderId, list);
    return evt;
  }

  public async updateRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    speedKmh: number = 25
  ): Promise<Rider | null> {
    const rider = this.riders.get(riderId);
    if (!rider) return null;

    const now = Date.now();
    rider.lat = lat;
    rider.lng = lng;
    rider.speed_kmh = speedKmh;
    rider.last_seen_at = now;
    rider.online = true;

    if (this.isRedisActive() && this.redis) {
      const ttlSec = Math.ceil(config.riderOfflineThresholdMs / 1000);
      await Promise.all([
        this.redis.geoadd('riders:geo', lng, lat, riderId),
        this.redis.set(`rider:alive:${riderId}`, String(now), 'EX', ttlSec),
      ]).catch(() => {});
    }

    return rider;
  }

  public markSilentRidersOffline(): string[] {
    const now = Date.now();
    const offlined: string[] = [];
    for (const rider of this.riders.values()) {
      if (
        rider.online &&
        rider.last_seen_at !== null &&
        now - rider.last_seen_at > config.riderOfflineThresholdMs
      ) {
        rider.online = false;
        offlined.push(rider.id);
      }
    }
    return offlined;
  }

  public isRiderOnline(rider: Rider): boolean {
    if (!rider.online || rider.last_seen_at === null) return false;
    if (Date.now() - rider.last_seen_at > config.riderOfflineThresholdMs) {
      rider.online = false;
      return false;
    }
    return true;
  }

  /**
   * Finds nearest available riders within radiusKm, sorted by distance & surge/batching score.
   * Excludes riders who already rejected/timed out an offer for this order.
   */
  public async findNearestAvailableRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    excludedRiderIds: Set<string>
  ): Promise<Array<{ rider: Rider; distanceKm: number }>> {
    let candidateIds: string[] | null = null;

    if (this.isRedisActive() && this.redis) {
      try {
        const results = (await this.redis.geosearch(
          'riders:geo',
          'FROMLONLAT',
          lng,
          lat,
          'BYRADIUS',
          radiusKm,
          'km',
          'ASC'
        )) as string[];
        candidateIds = results;
      } catch {
        candidateIds = null;
      }
    }

    const candidates: Array<{ rider: Rider; distanceKm: number }> = [];
    const pool = candidateIds
      ? candidateIds.map((id) => this.riders.get(id)).filter((r): r is Rider => Boolean(r))
      : Array.from(this.riders.values());

    for (const rider of pool) {
      if (excludedRiderIds.has(rider.id)) continue;
      if (!this.isRiderOnline(rider)) continue;
      if (rider.lat === null || rider.lng === null) continue;
      if (rider.active_orders >= rider.capacity) continue;

      const dist = haversineKm(lat, lng, rider.lat, rider.lng);
      if (dist <= radiusKm) {
        candidates.push({ rider, distanceKm: dist });
      }
    }

    candidates.sort((a, b) => a.distanceKm - b.distanceKm);
    return candidates;
  }

  /**
   * Surge multiplier in a zone based on ratio of READY/unassigned orders to available riders.
   */
  public computeSurgeMultiplier(lat: number, lng: number, radiusKm: number = 5): number {
    let demand = 0;
    for (const order of this.orders.values()) {
      if (
        (order.status === 'READY' || order.status === 'ACCEPTED') &&
        order.assigned_rider_id === null &&
        haversineKm(lat, lng, order.pickup_lat, order.pickup_lng) <= radiusKm
      ) {
        demand += 1;
      }
    }

    let supply = 0;
    for (const rider of this.riders.values()) {
      if (
        this.isRiderOnline(rider) &&
        rider.lat !== null &&
        rider.lng !== null &&
        rider.active_orders < rider.capacity &&
        haversineKm(lat, lng, rider.lat, rider.lng) <= radiusKm
      ) {
        supply += rider.capacity - rider.active_orders;
      }
    }

    if (supply === 0) return demand > 0 ? 2.0 : 1.0;
    const ratio = demand / supply;
    if (ratio <= 0.7) return 1.0;
    if (ratio <= 1.2) return 1.25;
    if (ratio <= 2.0) return 1.5;
    return 2.0;
  }

  public getPendingOffersForRider(riderId: string): DispatchOffer[] {
    const now = Date.now();
    const list: DispatchOffer[] = [];
    for (const offer of this.offers.values()) {
      if (offer.rider_id === riderId && offer.status === 'PENDING' && offer.expires_at > now) {
        const order = this.orders.get(offer.order_id);
        if (order && order.status === 'READY' && order.assigned_rider_id === null) {
          list.push(offer);
        }
      }
    }
    return list;
  }

  public getActiveOfferForOrder(orderId: string): DispatchOffer | undefined {
    const now = Date.now();
    for (const offer of this.offers.values()) {
      if (offer.order_id === orderId && offer.status === 'PENDING' && offer.expires_at > now) {
        return offer;
      }
    }
    return undefined;
  }

  /**
   * Atomically accepts a dispatch offer, guaranteeing zero double-assignment and zero capacity overflow.
   */
  public acceptOfferAtomic(
    riderId: string,
    offerId: string
  ): { ok: true; order: Order; offer: DispatchOffer; rider: Rider } | { ok: false; code: string; status: number; message: string } {
    const offer = this.offers.get(offerId);
    if (!offer || offer.rider_id !== riderId) {
      return { ok: false, code: 'OFFER_NOT_FOUND', status: 404, message: 'Offer not found for this rider' };
    }

    const now = Date.now();
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && now > offer.expires_at)) {
      offer.status = 'EXPIRED';
      return { ok: false, code: 'OFFER_EXPIRED', status: 409, message: 'Offer has expired (30s timeout)' };
    }

    if (offer.status !== 'PENDING') {
      return {
        ok: false,
        code: 'OFFER_ALREADY_PROCESSED',
        status: 409,
        message: `Offer is already in state '${offer.status}'`,
      };
    }

    const order = this.orders.get(offer.order_id);
    if (!order) {
      return { ok: false, code: 'ORDER_NOT_FOUND', status: 404, message: 'Associated order not found' };
    }

    if (order.assigned_rider_id !== null) {
      offer.status = 'CANCELLED';
      return {
        ok: false,
        code: 'ORDER_ALREADY_ASSIGNED',
        status: 409,
        message: 'Order has already been assigned to another rider',
      };
    }

    if (order.status !== 'READY') {
      return {
        ok: false,
        code: 'ORDER_NOT_READY',
        status: 409,
        message: `Cannot accept offer when order is '${order.status}'`,
      };
    }

    const rider = this.riders.get(riderId);
    if (!rider) {
      return { ok: false, code: 'RIDER_NOT_FOUND', status: 404, message: 'Rider not found' };
    }

    if (rider.active_orders >= rider.capacity) {
      return {
        ok: false,
        code: 'RIDER_AT_CAPACITY',
        status: 409,
        message: `Rider has reached maximum capacity (${rider.capacity})`,
      };
    }

    // Atomic commit
    offer.status = 'ACCEPTED';
    offer.responded_at = now;
    order.assigned_rider_id = riderId;
    order.updated_at = now;
    rider.active_orders += 1;

    // Cancel any other pending offers for this order
    for (const other of this.offers.values()) {
      if (other.order_id === order.id && other.offer_id !== offer.offer_id && other.status === 'PENDING') {
        other.status = 'CANCELLED';
      }
    }

    this.addOrderEvent(order.id, 'OFFER_ACCEPTED', {
      offer_id: offer.offer_id,
      rider_id: riderId,
      distance_km: Number(offer.distance_km.toFixed(2)),
    });

    return { ok: true, order, offer, rider };
  }

  public reset(): void {
    this.orders.clear();
    this.riders.clear();
    this.restaurants.clear();
    this.customers.clear();
    this.offers.clear();
    this.orderEvents.clear();
    this.idempotencyKeys.clear();
    this.processedWebhooks.clear();
    this.delayClassifications.clear();
  }
}

export const store = new DataStore();
