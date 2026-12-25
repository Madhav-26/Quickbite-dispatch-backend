import dotenv from 'dotenv';

dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  jwtSecret: process.env.JWT_SECRET || 'tomato_dev_jwt_secret_change_in_prod',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS || 'true').toLowerCase() === 'true',
  redisUrl: process.env.REDIS_URL || '',
  databaseUrl: process.env.DATABASE_URL || '',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  dispatchOfferTimeoutMs: parseInt(process.env.DISPATCH_OFFER_TIMEOUT_MS || '30000', 10),
  riderOfflineThresholdMs: parseInt(process.env.RIDER_OFFLINE_THRESHOLD_MS || '60000', 10),
  dispatchRadiusKm: parseFloat(process.env.DISPATCH_RADIUS_KM || '10'),
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '1000', 10),
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
};
