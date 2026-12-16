import { Pool } from 'pg';

import { createChatModel } from '../../src/apps/chat/chatModel.js';
import { createAppHttpServer } from '../../src/httpServer.js';

const dbUrl = process.env.DATABASE_URL;
const adapterUrl = process.env.CHAT_ADAPTER_DATABASE_URL;
const channelPrefix = process.env.CHAT_ADAPTER_CHANNEL_PREFIX ?? 'socket.io';
const leaseTtlSeconds = process.env.CHAT_TEST_LEASE_TTL_SECONDS
  ? Number(process.env.CHAT_TEST_LEASE_TTL_SECONDS)
  : undefined;
const renewalIntervalMs = process.env.CHAT_TEST_RENEWAL_INTERVAL_MS
  ? Number(process.env.CHAT_TEST_RENEWAL_INTERVAL_MS)
  : undefined;

if (!dbUrl || !adapterUrl) {
  console.error('Missing DATABASE_URL or CHAT_ADAPTER_DATABASE_URL');
  process.exit(1);
}

const appPool = new Pool({
  connectionString: dbUrl,
  max: 4,
  connectionTimeoutMillis: 3_000,
  query_timeout: 5_000,
});

const server = createAppHttpServer({
  environment: process.env,
  chatModel: createChatModel(() => appPool),
  adapterDatabaseUrl: adapterUrl,
  adapterChannelPrefix: channelPrefix,
  leaseTtlSeconds,
  renewalIntervalMs,
});

async function start(): Promise<void> {
  const ready = await server.adapterController?.waitUntilReady(8_000);
  if (!ready) {
    console.error('Postgres Adapter failed to become ready');
    await server.close().catch(() => undefined);
    await appPool.end().catch(() => undefined);
    process.exit(2);
  }

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.httpServer.address();
  if (!address || typeof address !== 'object') {
    process.exit(3);
  }

  process.stdout.write(
    `${JSON.stringify({ ready: true, port: address.port, pid: process.pid })}\n`,
  );
}

let shuttingDown = false;
const shutdown = (): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, 2_000);
  forceExitTimer.unref();

  void server
    .close()
    .catch(() => undefined)
    .then(() => appPool.end().catch(() => undefined))
    .finally(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

void start();
