import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth';
import { createOrderIdempotent, transitionOrderStatus } from '../services/orderService';
import { realtimeService } from '../services/realtimeService';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        qty: z.number().int().positive(),
        price: z.number().nonnegative(),
      })
    )
    .min(1),
  dropoff: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
  total: z.number().nonnegative().optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export const orderRouter = Router();

orderRouter.post('/', authenticate, requireRole('customer', 'admin'), (req, res, next) => {
  try {
    const idempotencyKey = req.header('Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }

    const parsed = createOrderSchema.parse(req.body);
    const customer = store.customers.get(req.user!.id);
    const dropoffLat = parsed.dropoff?.lat ?? parsed.dropoff_lat ?? customer?.lat ?? 12.9716;
    const dropoffLng = parsed.dropoff?.lng ?? parsed.dropoff_lng ?? customer?.lng ?? 77.5946;

    const { order, replayed } = createOrderIdempotent({
      idempotencyKey: idempotencyKey.trim(),
      customerId: req.user!.id,
      restaurantId: parsed.restaurant_id,
      items: parsed.items,
      dropoffLat,
      dropoffLng,
      total: parsed.total,
    });

    res.status(replayed ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
});

orderRouter.post('/:id/status', authenticate, (req, res, next) => {
  try {
    const parsed = statusUpdateSchema.parse(req.body);
    const updated = transitionOrderStatus(String(req.params.id), parsed.status, req.user!);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/:id', authenticate, (req, res, next) => {
  try {
    const order = store.orders.get(String(req.params.id));
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
    }

    const user = req.user!;
    if (
      user.role !== 'admin' &&
      order.customer_id !== user.id &&
      order.restaurant_id !== user.id &&
      order.assigned_rider_id !== user.id
    ) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }

    const tracking = realtimeService.buildTrackingPayload(order);
    res.json({
      ...order,
      eta_seconds: tracking.eta_seconds,
      eta_minutes: tracking.eta_minutes,
      rider_location: tracking.rider_location,
    });
  } catch (err) {
    next(err);
  }
});

orderRouter.get('/:id/track', authenticate, (req, res, next) => {
  try {
    const order = store.orders.get(String(req.params.id));
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${req.params.id}' not found`);
    }

    const user = req.user!;
    if (
      user.role !== 'admin' &&
      order.customer_id !== user.id &&
      order.restaurant_id !== user.id &&
      order.assigned_rider_id !== user.id
    ) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
    }

    realtimeService.subscribe(order.id, res);
  } catch (err) {
    next(err);
  }
});
