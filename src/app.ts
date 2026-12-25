import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi';
import { rateLimiter } from './middleware/rateLimit';
import { evalRouter } from './routes/evalRoutes';
import { opsRouter } from './routes/opsRoutes';
import { orderRouter } from './routes/orderRoutes';
import { paymentRouter } from './routes/paymentRoutes';
import { riderRouter } from './routes/riderRoutes';
import { supportRouter } from './routes/supportRoutes';
import { store } from './store/dataStore';
import { AppError, errorHandler } from './utils/errors';

export function createApp() {
  const app = express();

  // Capture rawBody for HMAC-SHA256 payment webhook verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    })
  );

  app.use(rateLimiter);

  app.get('/', (_req, res) => {
    res.json({
      service: 'tomato-backend',
      status: 'running',
      endpoints: {
        docs: '/docs',
        dashboard: '/dashboard',
        health: '/health',
        metrics: '/metrics',
      },
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'tomato-backend',
      redis_connected: store.isRedisActive(),
      uptime_seconds: Math.round(process.uptime()),
    });
  });

  app.get('/docs/json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(opsRouter);
  app.use('/api/eval', evalRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/riders', riderRouter);
  app.use('/api/payments', paymentRouter);
  app.use('/api/support', supportRouter);

  app.use((_req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Route not found'));
  });

  app.use(errorHandler);
  return app;
}
