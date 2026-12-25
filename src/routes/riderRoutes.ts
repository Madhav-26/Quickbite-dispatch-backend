import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth';
import { dispatchWorker } from '../services/dispatchWorker';
import { realtimeService } from '../services/realtimeService';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().min(0).max(150).optional(),
});

export const riderRouter = Router();

riderRouter.post('/:id/location', authenticate, requireRole('rider', 'admin'), async (req, res, next) => {
  try {
    const riderId = String(req.params.id);
    if (req.user!.role !== 'admin' && req.user!.id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
    }

    const body = locationSchema.parse(req.body);
    const rider = await store.updateRiderLocation(riderId, body.lat, body.lng, body.speed_kmh ?? 25);
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
    }

    realtimeService.broadcastRiderLocation(riderId);
    res.json({
      rider_id: rider.id,
      lat: rider.lat,
      lng: rider.lng,
      online: rider.online,
      last_seen_at: rider.last_seen_at,
    });
  } catch (err) {
    next(err);
  }
});

riderRouter.get('/:id/offers', authenticate, requireRole('rider', 'admin'), (req, res, next) => {
  try {
    const riderId = String(req.params.id);
    if (req.user!.role !== 'admin' && req.user!.id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
    }

    const offers = store.getPendingOffersForRider(riderId).map((o) => ({
      offer_id: o.offer_id,
      order_id: o.order_id,
      expires_at: o.expires_at,
      distance_km: o.distance_km,
    }));

    res.json({ offers });
  } catch (err) {
    next(err);
  }
});

riderRouter.post('/:id/offers/:offerId/accept', authenticate, requireRole('rider', 'admin'), (req, res, next) => {
  try {
    const riderId = String(req.params.id);
    const offerId = String(req.params.offerId);
    if (req.user!.role !== 'admin' && req.user!.id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
    }

    const result = store.acceptOfferAtomic(riderId, offerId);
    if (!result.ok) {
      throw new AppError(result.status, result.code, result.message);
    }

    dispatchWorker.clearOfferTimer(offerId);
    realtimeService.broadcastOrderUpdate(result.order, 'rider_assigned');

    res.json({
      accepted: true,
      offer_id: result.offer.offer_id,
      order_id: result.order.id,
      rider_id: result.rider.id,
      active_orders: result.rider.active_orders,
      capacity: result.rider.capacity,
    });
  } catch (err) {
    next(err);
  }
});
