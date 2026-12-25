import { Router } from 'express';
import { z } from 'zod';
import { processPaymentWebhook, verifyWebhookSignature } from '../services/paymentService';
import { AppError } from '../utils/errors';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export const paymentRouter = Router();

paymentRouter.post('/webhook', (req, res, next) => {
  try {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new AppError(400, 'MISSING_RAW_BODY', 'Raw request body is required for signature verification');
    }

    verifyWebhookSignature(req.header('X-Signature'), rawBody);
    const payload = webhookSchema.parse(req.body);
    const result = processPaymentWebhook(payload);

    res.json(result);
  } catch (err) {
    next(err);
  }
});
