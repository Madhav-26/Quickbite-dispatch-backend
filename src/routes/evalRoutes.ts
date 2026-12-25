import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { config } from '../config';
import { signToken } from '../middleware/auth';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000).default(1),
  restaurants: z.number().int().min(0).max(500).default(1),
  customers: z.number().int().min(0).max(1000).default(1),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export const evalRouter = Router();

evalRouter.post('/actors', async (req, res, next) => {
  try {
    if (!config.enableEvalHooks) {
      throw new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment');
    }

    const body = evalActorsSchema.parse(req.body);
    const now = Date.now();
    const jitter = () => (Math.random() - 0.5) * 0.008; // ~400m jitter around near

    const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
    for (let i = 0; i < body.riders; i++) {
      const id = `rider_${uuidv4().slice(0, 8)}`;
      const lat = body.near.lat + jitter();
      const lng = body.near.lng + jitter();
      store.riders.set(id, {
        id,
        capacity: body.rider_capacity,
        active_orders: 0,
        lat,
        lng,
        speed_kmh: 25,
        last_seen_at: now,
        online: true,
      });
      await store.updateRiderLocation(id, lat, lng, 25);
      ridersOut.push({
        id,
        token: signToken({ id, role: 'rider' }),
        capacity: body.rider_capacity,
      });
    }

    const restaurantsOut: Array<{ id: string; token: string }> = [];
    for (let i = 0; i < body.restaurants; i++) {
      const id = `rest_${uuidv4().slice(0, 8)}`;
      store.restaurants.set(id, {
        id,
        name: `Restaurant ${i + 1}`,
        lat: body.near.lat + jitter(),
        lng: body.near.lng + jitter(),
      });
      restaurantsOut.push({
        id,
        token: signToken({ id, role: 'restaurant' }),
      });
    }

    const customersOut: Array<{ id: string; token: string }> = [];
    for (let i = 0; i < body.customers; i++) {
      const id = `cust_${uuidv4().slice(0, 8)}`;
      store.customers.set(id, {
        id,
        name: `Customer ${i + 1}`,
        lat: body.near.lat + jitter(),
        lng: body.near.lng + jitter(),
      });
      customersOut.push({
        id,
        token: signToken({ id, role: 'customer' }),
      });
    }

    res.status(201).json({
      riders: ridersOut,
      restaurants: restaurantsOut,
      customers: customersOut,
    });
  } catch (err) {
    next(err);
  }
});
