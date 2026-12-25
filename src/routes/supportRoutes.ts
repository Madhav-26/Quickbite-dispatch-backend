import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../middleware/auth';
import { answerSupportQuestion } from '../services/aiSupportService';
import { store } from '../store/dataStore';

const askSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(500),
});

export const supportRouter = Router();

supportRouter.post('/ask', authenticate, async (req, res, next) => {
  try {
    const body = askSchema.parse(req.body);
    const result = await answerSupportQuestion({
      orderId: body.order_id,
      question: body.question,
      requesterId: req.user!.id,
      requesterRole: req.user!.role,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

supportRouter.get('/ops/delays', authenticate, requireRole('admin'), (_req, res) => {
  const delays = Array.from(store.delayClassifications.entries()).map(([order_id, info]) => ({
    order_id,
    ...info,
  }));
  res.json({ delays });
});
