import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';
import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';

import type {
  ChatHistorySyncAck,
  ChatJoinAck,
  ChatMessage,
  ChatSendAck,
} from '../../src/apps/chat/chatTypes.js';

const testDbUrl = process.env.TEST_POSTGRES_URL;

type WorkerHandle = {
  proc: ChildProcess;
  port: number;
  pid: number;
  stop: () => Promise<void>;
  killHard: () => Promise<void>;
};

const activeWorkers = new Set<WorkerHandle>();

function killProcessGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (!pid) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

process.once('exit', () => {
  for (const worker of activeWorkers) {
    killProcessGroup(worker.proc.pid, 'SIGKILL');
  }
});

async function spawnChatWorker(params: {
  dbUrl: string;
  channelPrefix: string;
  leaseTtlSeconds?: number;
  renewalIntervalMs?: number;
}): Promise<WorkerHandle> {
  const entryPath = path.join(
    process.cwd(),
    'tests/integration/chat-worker-entry.ts',
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    CHAT_DEMO_ENABLED: 'true',
    DATABASE_URL: params.dbUrl,
    CHAT_ADAPTER_DATABASE_URL: params.dbUrl,
    CHAT_ADAPTER_CHANNEL_PREFIX: params.channelPrefix,
  };
  delete env.VERCEL_ENV;
  if (params.leaseTtlSeconds !== undefined) {
    env.CHAT_TEST_LEASE_TTL_SECONDS = String(params.leaseTtlSeconds);
  }
  if (params.renewalIntervalMs !== undefined) {
    env.CHAT_TEST_RENEWAL_INTERVAL_MS = String(params.renewalIntervalMs);
  }

  const tsxBin = path.join(process.cwd(), 'node_modules/.bin/tsx');
  const proc = spawn(tsxBin, [entryPath], {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
  });

  const info = await new Promise<{ port: number; pid: number }>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        killProcessGroup(proc.pid, 'SIGKILL');
        reject(new Error(`Worker timed out starting. stderr: ${stderrBuf}`));
      }, 12_000);
      timeout.unref();

      let stdoutBuf = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        for (const line of lines) {
          if (line.trim().startsWith('{')) {
            try {
              const parsed = JSON.parse(line.trim()) as {
                ready?: boolean;
                port?: number;
                pid?: number;
              };
              if (parsed.ready && parsed.port && parsed.pid) {
                clearTimeout(timeout);
                resolve({ port: parsed.port, pid: parsed.pid });
                return;
              }
            } catch {
              // Wait for complete JSON line.
            }
          }
        }
      });

      proc.once('exit', (code) => {
        clearTimeout(timeout);
        reject(
          new Error(
            `Worker exited early with code ${String(code)}. stderr: ${stderrBuf}`,
          ),
        );
      });
    },
  );

  const waitForExit = (graceSignal: NodeJS.Signals): Promise<void> => {
    if (proc.exitCode !== null) {
      activeWorkers.delete(handle);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        killProcessGroup(proc.pid, 'SIGKILL');
        activeWorkers.delete(handle);
        resolve();
      }, 2_500);
      killTimer.unref();

      proc.once('exit', () => {
        clearTimeout(killTimer);
        activeWorkers.delete(handle);
        resolve();
      });

      killProcessGroup(proc.pid, graceSignal);
    });
  };

  const handle: WorkerHandle = {
    proc,
    port: info.port,
    pid: info.pid,
    stop: () => waitForExit('SIGTERM'),
    killHard: () => waitForExit('SIGKILL'),
  };

  activeWorkers.add(handle);
  return handle;
}

async function connectClient(
  port: number,
  timeoutMs = 5_000,
): Promise<ClientSocket> {
  const client = createSocketClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    reconnection: false,
    timeout: timeoutMs,
  });

  return new Promise<ClientSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.close();
      reject(new Error(`Socket connect timeout to port ${port}`));
    }, timeoutMs);
    timer.unref();

    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      client.close();
      reject(err);
    });
  });
}

function emitWithAck<T>(
  socket: ClientSocket,
  event: string,
  payload?: unknown,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`Ack timeout after ${timeoutMs}ms for event "${event}"`),
      );
    }, timeoutMs);
    timer.unref();

    socket.emit(event, payload, (ack: T) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe(
  'TASK-CHAT-E: Multi-process Socket.IO Postgres Adapter & atomic seat race',
  { skip: !testDbUrl },
  () => {
    let adminPool: Pool;
    let ddlTablesSql: string;
    let ddlAdapterSql: string;

    async function createTempDatabase(): Promise<{
      dbName: string;
      dbUrl: string;
      pool: Pool;
      cleanup: () => Promise<void>;
    }> {
      const dbName = `chat_mp_${crypto.randomBytes(6).toString('hex')}`;
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(testDbUrl!);
      url.pathname = `/${dbName}`;
      const dbUrl = url.toString();
      const pool = new Pool({
        connectionString: dbUrl,
        max: 6,
        connectionTimeoutMillis: 3_000,
        query_timeout: 5_000,
      });
      await pool.query(ddlTablesSql);
      await pool.query(ddlAdapterSql);

      return {
        dbName,
        dbUrl,
        pool,
        cleanup: async () => {
          await pool.end().catch(() => undefined);
          await adminPool
            .query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
              [dbName],
            )
            .catch(() => undefined);
          await adminPool
            .query(`DROP DATABASE IF EXISTS ${dbName}`)
            .catch(() => undefined);
        },
      };
    }

    before(async () => {
      adminPool = new Pool({
        connectionString: testDbUrl,
        max: 4,
        connectionTimeoutMillis: 3_000,
        query_timeout: 5_000,
      });
      ddlTablesSql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat/050_create_chat_tables.sql'),
        'utf8',
      );
      ddlAdapterSql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat/051_create_chat_adapter.sql'),
        'utf8',
      );
    });

    after(async () => {
      for (const worker of Array.from(activeWorkers)) {
        await worker.killHard().catch(() => undefined);
      }
      await adminPool.end().catch(() => undefined);
    });

    it(
      'TST-26 / TST-27: two independent processes deliver bidirectionally via Postgres Adapter and enforce exact 5-seat race across processes',
      { timeout: 25_000 },
      async () => {
        const env = await createTempDatabase();
        const channelPrefix = `chat_mp_${crypto.randomBytes(4).toString('hex')}`;
        let worker1: WorkerHandle | null = null;
        let worker2: WorkerHandle | null = null;
        const clients: ClientSocket[] = [];

        try {
          worker1 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
          });
          worker2 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
          });

          assert.notEqual(worker1.pid, worker2.pid);
          assert.notEqual(worker1.port, worker2.port);

          // TST-26: Client A on Process 1, Client B on Process 2 -> bidirectional cross-process delivery
          const clientA = await connectClient(worker1.port);
          const clientB = await connectClient(worker2.port);
          clients.push(clientA, clientB);

          const joinA = await emitWithAck<ChatJoinAck>(clientA, 'chat:join', {
            username: 'Proc1User',
          });
          const joinB = await emitWithAck<ChatJoinAck>(clientB, 'chat:join', {
            username: 'Proc2User',
          });
          assert.equal(joinA.ok, true);
          assert.equal(joinB.ok, true);

          const receivedA: ChatMessage[] = [];
          const receivedB: ChatMessage[] = [];
          clientA.on('chat:message:new', (m: ChatMessage) => receivedA.push(m));
          clientB.on('chat:message:new', (m: ChatMessage) => receivedB.push(m));

          const sendA = await emitWithAck<ChatSendAck>(
            clientA,
            'chat:message:send',
            { comment: 'Hello from process 1' },
          );
          assert.equal(sendA.ok, true);
          assert.equal(sendA.delivery, 'published');

          await waitForCondition(
            () => receivedA.length === 1 && receivedB.length === 1,
            5_000,
            'cross-process delivery P1 -> P2',
          );
          assert.equal(receivedB[0]?.id, sendA.message.id);
          assert.equal(receivedB[0]?.comment, 'Hello from process 1');

          const sendB = await emitWithAck<ChatSendAck>(
            clientB,
            'chat:message:send',
            { comment: 'Reply from process 2' },
          );
          assert.equal(sendB.ok, true);
          assert.equal(sendB.delivery, 'published');

          await waitForCondition(
            () => receivedA.length === 2 && receivedB.length === 2,
            5_000,
            'cross-process delivery P2 -> P1',
          );
          assert.equal(receivedA[1]?.id, sendB.message.id);
          assert.equal(receivedA[1]?.comment, 'Reply from process 2');

          // Verify exactly 2 rows in shared PostgreSQL
          const rowCount = await env.pool.query<{ cnt: string }>(
            'SELECT count(*)::text AS cnt FROM public.chat_messages',
          );
          assert.equal(rowCount.rows[0]?.cnt, '2');

          // TST-27: Fill to 4 seats across both processes, then race two 5th-slot joins simultaneously
          const clientC = await connectClient(worker1.port);
          const clientD = await connectClient(worker2.port);
          clients.push(clientC, clientD);

          assert.equal(
            (
              await emitWithAck<ChatJoinAck>(clientC, 'chat:join', {
                username: 'U3',
              })
            ).ok,
            true,
          );
          assert.equal(
            (
              await emitWithAck<ChatJoinAck>(clientD, 'chat:join', {
                username: 'U4',
              })
            ).ok,
            true,
          );

          const racer1 = await connectClient(worker1.port);
          const racer2 = await connectClient(worker2.port);
          clients.push(racer1, racer2);

          const [raceAck1, raceAck2] = await Promise.all([
            emitWithAck<ChatJoinAck>(racer1, 'chat:join', {
              username: 'Racer1',
            }),
            emitWithAck<ChatJoinAck>(racer2, 'chat:join', {
              username: 'Racer2',
            }),
          ]);

          const okCount = [raceAck1, raceAck2].filter((a) => a.ok).length;
          const fullCount = [raceAck1, raceAck2].filter(
            (a) => !a.ok && a.error.code === 'ROOM_FULL',
          ).length;
          assert.equal(okCount, 1);
          assert.equal(fullCount, 1);

          const occupiedInDb = await env.pool.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM public.chat_room_seats
             WHERE room_id = 'lobby' AND connection_id IS NOT NULL AND expires_at > clock_timestamp()`,
          );
          assert.equal(occupiedInDb.rows[0]?.cnt, '5');
        } finally {
          for (const c of clients) {
            c.close();
          }
          if (worker1) await worker1.stop();
          if (worker2) await worker2.stop();
          await env.cleanup();
        }
      },
    );

    it(
      'TST-21: force-killing seat owner process holds slot until DB-clock lease expiry, then allows reclaim',
      { timeout: 25_000 },
      async () => {
        const env = await createTempDatabase();
        const channelPrefix = `chat_kill_${crypto.randomBytes(4).toString('hex')}`;
        let worker1: WorkerHandle | null = null;
        let worker2: WorkerHandle | null = null;
        const clients: ClientSocket[] = [];

        try {
          // Deterministic 2-second TTL for fast real-clock expiry verification
          worker1 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
            leaseTtlSeconds: 2,
            renewalIntervalMs: 1_000,
          });
          worker2 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
            leaseTtlSeconds: 2,
            renewalIntervalMs: 1_000,
          });

          // Fill 4 seats on worker2 and 1 seat on worker1
          for (let i = 1; i <= 4; i += 1) {
            const c = await connectClient(worker2.port);
            clients.push(c);
            assert.equal(
              (
                await emitWithAck<ChatJoinAck>(c, 'chat:join', {
                  username: `W2_${i}`,
                })
              ).ok,
              true,
            );
          }

          const doomed = await connectClient(worker1.port);
          clients.push(doomed);
          assert.equal(
            (
              await emitWithAck<ChatJoinAck>(doomed, 'chat:join', {
                username: 'W1_Doomed',
              })
            ).ok,
            true,
          );

          // Force-kill worker1 process group (SIGKILL: no graceful disconnect release)
          await worker1.killHard();

          // Immediately after kill, 6th client on worker2 STILL sees ROOM_FULL
          const contender = await connectClient(worker2.port);
          clients.push(contender);
          const immediateAttempt = await emitWithAck<ChatJoinAck>(
            contender,
            'chat:join',
            { username: 'Contender' },
          );
          assert.equal(immediateAttempt.ok, false);
          assert.equal(immediateAttempt.error.code, 'ROOM_FULL');

          // Wait past the 2-second DB lease TTL -> seat becomes reclaimable automatically
          await new Promise((r) => setTimeout(r, 2_300));
          const afterExpiryAttempt = await emitWithAck<ChatJoinAck>(
            contender,
            'chat:join',
            { username: 'Contender' },
          );
          assert.equal(afterExpiryAttempt.ok, true);
          assert.equal(afterExpiryAttempt.occupied, 5);
        } finally {
          for (const c of clients) {
            c.close();
          }
          if (worker1) await worker1.stop();
          if (worker2) await worker2.stop();
          await env.cleanup();
        }
      },
    );

    it(
      'TST-31 / TST-39: terminating Postgres Adapter LISTEN session fails closed without local fallback, recovers automatically, and sync recovers missed posts',
      { timeout: 30_000 },
      async () => {
        const env = await createTempDatabase();
        const channelPrefix = `chat_deg_${crypto.randomBytes(4).toString('hex')}`;
        let worker1: WorkerHandle | null = null;
        let worker2: WorkerHandle | null = null;
        const clients: ClientSocket[] = [];

        try {
          worker1 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
          });
          worker2 = await spawnChatWorker({
            dbUrl: env.dbUrl,
            channelPrefix,
          });

          const client1 = await connectClient(worker1.port);
          const client2 = await connectClient(worker2.port);
          clients.push(client1, client2);

          assert.equal(
            (
              await emitWithAck<ChatJoinAck>(client1, 'chat:join', {
                username: 'W1',
              })
            ).ok,
            true,
          );
          assert.equal(
            (
              await emitWithAck<ChatJoinAck>(client2, 'chat:join', {
                username: 'W2',
              })
            ).ok,
            true,
          );

          const degradedEvents: unknown[] = [];
          client1.on('chat:delivery:degraded', (e) => degradedEvents.push(e));
          const liveOnClient1: ChatMessage[] = [];
          client1.on('chat:message:new', (m: ChatMessage) =>
            liveOnClient1.push(m),
          );

          // Terminate ALL LISTEN backends on this temp database to simulate adapter listener outage
          await adminPool.query(
            `SELECT pg_terminate_backend(pid)
             FROM pg_stat_activity
             WHERE datname = $1
               AND query LIKE 'LISTEN %'`,
            [env.dbName],
          );

          // Immediately sending on worker1 MUST fail closed with ADAPTER_UNAVAILABLE (no local fallback)
          await new Promise((r) => setTimeout(r, 100));
          const degradedSend = await emitWithAck<ChatSendAck>(
            client1,
            'chat:message:send',
            { comment: 'blocked during outage' },
          );
          assert.equal(degradedSend.ok, false);
          assert.equal(degradedSend.error.code, 'ADAPTER_UNAVAILABLE');
          assert.equal(liveOnClient1.length, 0);
          assert.equal(degradedEvents.length >= 1, true);

          // Even while listener is recovering, a message saved in DB is recoverable via chat:history:sync
          await env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment)
             VALUES ('lobby', 'MissedAuthor', 'Recovered via sync')`,
          );
          const synced = await emitWithAck<ChatHistorySyncAck>(
            client1,
            'chat:history:sync',
            {},
          );
          assert.equal(synced.ok, true);
          assert.ok(
            synced.messages.some((m) => m.comment === 'Recovered via sync'),
          );

          // Wait for BOTH workers' @socket.io/postgres-adapter LISTEN clients to reconnect (~1-3s each)
          await waitForCondition(
            async () => {
              const listeners = await adminPool.query<{ cnt: number }>(
                `SELECT count(*)::int AS cnt
                 FROM pg_stat_activity
                 WHERE datname = $1
                   AND state = 'idle'
                   AND query LIKE 'LISTEN %'`,
                [env.dbName],
              );
              if ((listeners.rows[0]?.cnt ?? 0) < 2) {
                return false;
              }
              const probe = await emitWithAck<ChatSendAck>(
                client1,
                'chat:message:send',
                { comment: 'After adapter recovery' },
              );
              return probe.ok && probe.delivery === 'published';
            },
            10_000,
            'both workers adapter listener automatic recovery',
          );

          const received2: ChatMessage[] = [];
          client2.on('chat:message:new', (m: ChatMessage) => received2.push(m));

          const postRecovery = await emitWithAck<ChatSendAck>(
            client1,
            'chat:message:send',
            { comment: 'Cross-process restored' },
          );
          assert.equal(postRecovery.ok, true);
          assert.equal(postRecovery.delivery, 'published');

          await waitForCondition(
            () => received2.some((m) => m.comment === 'Cross-process restored'),
            5_000,
            'post-recovery cross-process message delivery',
          );
        } finally {
          for (const c of clients) {
            c.close();
          }
          if (worker1) await worker1.stop();
          if (worker2) await worker2.stop();
          await env.cleanup();
        }
      },
    );
  },
);
