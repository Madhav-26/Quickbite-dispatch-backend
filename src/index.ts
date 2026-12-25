import { createApp } from './app';
import { config } from './config';
import { dispatchWorker } from './services/dispatchWorker';

const app = createApp();
dispatchWorker.start();

const server = app.listen(config.port, () => {
  console.log(`Tomato backend listening on http://localhost:${config.port}`);
  console.log(`OpenAPI docs available at http://localhost:${config.port}/docs`);
});

function shutdown() {
  dispatchWorker.stop();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
