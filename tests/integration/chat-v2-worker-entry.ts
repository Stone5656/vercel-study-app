import { Pool } from 'pg';

import { createChatModel } from '../../src/apps/chat/chatModel.js';
import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import { createChatV2MessageModel } from '../../src/apps/chat_v2/chatV2MessageModel.js';
import { createChatV2RoomModel } from '../../src/apps/chat_v2/chatV2RoomModel.js';
import { createChatV2SeatModel } from '../../src/apps/chat_v2/chatV2SeatModel.js';
import { createAppHttpServer } from '../../src/httpServer.js';

const dbUrl = process.env.DATABASE_URL;
const adapterUrl = process.env.CHAT_ADAPTER_DATABASE_URL;
const channelPrefix = process.env.CHAT_ADAPTER_CHANNEL_PREFIX ?? 'socket.io';
const scryptCostN = process.env.CHAT_V2_TEST_SCRYPT_N
  ? Number(process.env.CHAT_V2_TEST_SCRYPT_N)
  : undefined;

if (!dbUrl || !adapterUrl) {
  console.error('Missing DATABASE_URL or CHAT_ADAPTER_DATABASE_URL');
  process.exit(1);
}

const appPool = new Pool({
  connectionString: dbUrl,
  max: 6,
  connectionTimeoutMillis: 3_000,
  query_timeout: 5_000,
});

const server = createAppHttpServer({
  environment: process.env,
  chatModel: createChatModel(() => appPool),
  chatV2RoomModel: createChatV2RoomModel(() => appPool),
  chatV2SeatModel: createChatV2SeatModel(() => appPool),
  chatV2MessageModel: createChatV2MessageModel(() => appPool),
  chatV2Crypto: scryptCostN
    ? createChatV2Crypto({ N: scryptCostN, r: 8, p: 1 })
    : undefined,
  adapterDatabaseUrl: adapterUrl,
  adapterChannelPrefix: channelPrefix,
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
