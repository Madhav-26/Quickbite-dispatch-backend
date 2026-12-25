import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { store } from '../store/dataStore';
import { AuthUser, Order, OrderItem, OrderStatus } from '../types';
import { AppError } from '../utils/errors';
import { dispatchWorker } from './dispatchWorker';
import { realtimeService } from './realtimeService';

const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function createOrderIdempotent(params: {
  idempotencyKey: string;
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  dropoffLat: number;
  dropoffLng: number;
  total?: number;
}): { order: Order; replayed: boolean } {
  const { idempotencyKey, customerId, restaurantId, items, dropoffLat, dropoffLng } = params;
  const computedTotal =
    params.total !== undefined
      ? params.total
      : Number(items.reduce((sum, item) => sum + item.price * item.qty, 0).toFixed(2));

  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ customerId, restaurantId, items, dropoffLat, dropoffLng, computedTotal }))
    .digest('hex');

  const compositeKey = `${customerId}:${idempotencyKey}`;
  const existing = store.idempotencyKeys.get(compositeKey);
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    return { order: existing.responseBody as Order, replayed: true };
  }

  const restaurant = store.restaurants.get(restaurantId);
  const pickupLat = restaurant ? restaurant.lat : dropoffLat + 0.005;
  const pickupLng = restaurant ? restaurant.lng : dropoffLng + 0.005;

  const now = Date.now();
  const order: Order = {
    id: `ord_${uuidv4()}`,
    customer_id: customerId,
    restaurant_id: restaurantId,
    assigned_rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: computedTotal,
    items,
    pickup_lat: pickupLat,
    pickup_lng: pickupLng,
    dropoff_lat: dropoffLat,
    dropoff_lng: dropoffLng,
    surge_multiplier: store.computeSurgeMultiplier(pickupLat, pickupLng),
    batched_with_order_id: null,
    created_at: now,
    accepted_at: null,
    ready_at: null,
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    updated_at: now,
  };

  store.orders.set(order.id, order);
  store.addOrderEvent(order.id, 'ORDER_PLACED', { total: order.total, customer_id: customerId });

  store.idempotencyKeys.set(compositeKey, {
    key: idempotencyKey,
    customerId,
    payloadHash,
    statusCode: 201,
    responseBody: order,
    createdAt: now,
  });

  return { order, replayed: false };
}

export function transitionOrderStatus(
  orderId: string,
  nextStatus: OrderStatus,
  actor: AuthUser
): Order {
  const order = store.orders.get(orderId);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
  }

  const allowedNext = LEGAL_TRANSITIONS[order.status];
  if (!allowedNext.includes(nextStatus)) {
    throw new AppError(
      409,
      'ILLEGAL_STATE_TRANSITION',
      `Cannot transition order from '${order.status}' to '${nextStatus}'`,
      { current_status: order.status, allowed_transitions: allowedNext }
    );
  }

  // Role & ownership authorization per transition
  if (nextStatus === 'ACCEPTED' || nextStatus === 'READY') {
    if (actor.role !== 'admin' && (actor.role !== 'restaurant' || actor.id !== order.restaurant_id)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the owning restaurant or admin can perform this transition');
    }
  } else if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
    if (actor.role !== 'admin' && (actor.role !== 'rider' || actor.id !== order.assigned_rider_id)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can perform this transition');
    }
  } else if (nextStatus === 'CANCELLED') {
    const isOwnerCustomer = actor.role === 'customer' && actor.id === order.customer_id;
    const isOwnerRestaurant = actor.role === 'restaurant' && actor.id === order.restaurant_id;
    if (actor.role !== 'admin' && !isOwnerCustomer && !isOwnerRestaurant) {
      throw new AppError(403, 'FORBIDDEN', 'You are not allowed to cancel this order');
    }
  }

  // Payment gate (M6): cannot accept order before payment succeeds
  if (nextStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted before payment succeeds'
    );
  }

  if (nextStatus === 'PICKED_UP' && !order.assigned_rider_id) {
    throw new AppError(409, 'NO_RIDER_ASSIGNED', 'Order cannot be picked up without an assigned rider');
  }

  const now = Date.now();
  order.status = nextStatus;
  order.updated_at = now;

  if (nextStatus === 'ACCEPTED') order.accepted_at = now;
  if (nextStatus === 'READY') order.ready_at = now;
  if (nextStatus === 'PICKED_UP') order.picked_up_at = now;
  if (nextStatus === 'DELIVERED') order.delivered_at = now;
  if (nextStatus === 'CANCELLED') order.cancelled_at = now;

  // Release rider capacity on terminal states
  if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && order.assigned_rider_id) {
    const rider = store.riders.get(order.assigned_rider_id);
    if (rider) {
      rider.active_orders = Math.max(0, rider.active_orders - 1);
    }
    if (nextStatus === 'CANCELLED') {
      for (const offer of store.offers.values()) {
        if (offer.order_id === order.id && offer.status === 'PENDING') {
          offer.status = 'CANCELLED';
          dispatchWorker.clearOfferTimer(offer.offer_id);
        }
      }
    }
  }

  store.addOrderEvent(order.id, `ORDER_${nextStatus}`, { actor_id: actor.id, actor_role: actor.role });

  // M4: Enqueue async dispatch when READY (never inside HTTP handler)
  if (nextStatus === 'READY') {
    dispatchWorker.enqueue(order.id);
  }

  realtimeService.broadcastOrderUpdate(order, 'status_changed');
  return order;
}
