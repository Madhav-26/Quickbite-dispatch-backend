export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Delivery Dispatch API',
    version: '1.0.0',
    description:
      'Real-time food delivery backend with idempotent orders, state machine, Redis/in-memory GEO rider tracking, async dispatch worker with 30s offer timeouts, SSE live tracking, HMAC payment webhooks, and grounded AI support.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Seed test actors (riders, restaurants, customers) with JWT tokens',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 5 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 2 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 12.9716 },
                      lng: { type: 'number', example: 77.5946 },
                    },
                  },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Actors created with JWT tokens' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order idempotently',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        qty: { type: 'integer' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  dropoff: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created' },
          '200': { description: 'Idempotent replay of existing order' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details including ETA and rider location',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order object' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status along legal state machine',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Updated order' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Real-time SSE tracking stream for order status, rider location, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'text/event-stream SSE stream' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping (every 5 seconds)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  speed_kmh: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location updated' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Active offers' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer accepted and order assigned' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook (HMAC-SHA256)',
        parameters: [
          { in: 'header', name: 'X-Signature', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Webhook processed idempotently' } },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support answering order status and delay reasons via tool calls',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer with tool_calls trace' } },
      },
    },
  },
};
