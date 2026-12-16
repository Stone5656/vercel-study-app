import { pool } from './db.js';
import { createAppHttpServer } from './httpServer.js';

const port = Number(process.env.PORT ?? 3000);
const server = createAppHttpServer();

server.httpServer.listen(port, (): void => {
  console.log(`Server started: http://localhost:${port}`);
});

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, 5_000);
  forceExitTimer.unref();

  void server
    .close()
    .catch(() => undefined)
    .then(() => (pool ? pool.end().catch(() => undefined) : undefined))
    .finally(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
