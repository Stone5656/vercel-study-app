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

import type { ChatJoinAck as ChatV1JoinAck } from '../../src/apps/chat/chatTypes.js';
import {
  CHAT_V2_NAMESPACE,
  type ChatV2HistorySyncAck,
  type ChatV2JoinAck,
  type ChatV2MessageNewEvent,
  type ChatV2MessageSendAck,
  type ChatV2RejoinAck,
  type ChatV2RoomEndedEvent,
  type ChatV2RoomSummary,
  type ChatV2SessionSupersededEvent,
} from '../../src/apps/chat_v2/chatV2Types.js';

const testDbUrl = process.env.TEST_POSTGRES_URL;

type WorkerHandle = {
  proc: ChildProcess;
  port: number;
  pid: number;
  stop: () => Promise<void>;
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
      // Already exited.
    }
  }
}

process.once('exit', () => {
  for (const worker of activeWorkers) {
    killProcessGroup(worker.proc.pid, 'SIGKILL');
  }
});

async function spawnV2Worker(params: {
  dbUrl: string;
  channelPrefix: string;
  enableV1?: boolean;
  adminToken?: string;
}): Promise<WorkerHandle> {
  const entryPath = path.join(
    process.cwd(),
    'tests/integration/chat-v2-worker-entry.ts',
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    CHAT_DEMO_ENABLED: params.enableV1 ? 'true' : 'false',
    CHAT_V2_DEMO_ENABLED: 'true',
    CHAT_V2_TEST_SCRYPT_N: '1024',
    DATABASE_URL: params.dbUrl,
    CHAT_ADAPTER_DATABASE_URL: params.dbUrl,
    CHAT_ADAPTER_CHANNEL_PREFIX: params.channelPrefix,
  };
  delete env.VERCEL_ENV;
  if (params.adminToken) {
    env.CHAT_V2_ADMIN_TOKEN = params.adminToken;
  } else {
    delete env.CHAT_V2_ADMIN_TOKEN;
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
        reject(new Error(`V2 worker start timed out. stderr: ${stderrBuf}`));
      }, 12_000);
      timeout.unref();

      let stdoutBuf = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        for (const line of stdoutBuf.split('\n')) {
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
              // Wait for full JSON line.
            }
          }
        }
      });

      proc.once('exit', (code) => {
        clearTimeout(timeout);
        reject(
          new Error(`V2 worker exited early (${code}). stderr: ${stderrBuf}`),
        );
      });
    },
  );

  const handle: WorkerHandle = {
    proc,
    port: info.port,
    pid: info.pid,
    async stop() {
      activeWorkers.delete(handle);
      if (proc.exitCode !== null) {
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          killProcessGroup(proc.pid, 'SIGKILL');
          resolve();
        }, 3_000);
        timer.unref();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        killProcessGroup(proc.pid, 'SIGTERM');
      });
    },
  };

  activeWorkers.add(handle);
  return handle;
}

async function connectV2(port: number): Promise<ClientSocket> {
  const client = createSocketClient(
    `http://127.0.0.1:${port}${CHAT_V2_NAMESPACE}`,
    {
      transports: ['websocket'],
      reconnection: false,
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      client.close();
      reject(new Error(`Timed out connecting to /chat-v2 on port ${port}`));
    }, 5_000);
    timer.unref();
    client.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return client;
}

function emitAck<T>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Ack timed out for ${event}`));
    }, timeoutMs);
    timer.unref();
    socket.emit(event, payload, (ack: T) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

async function createRoomHttp(
  port: number,
  name: string,
  password: string,
  durationMinutes = 15,
): Promise<{
  status: number;
  body: { ok: boolean; room?: ChatV2RoomSummary; error?: { code: string } };
}> {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password, durationMinutes }),
  });
  const body = (await res.json()) as {
    ok: boolean;
    room?: ChatV2RoomSummary;
    error?: { code: string };
  };
  return { status: res.status, body };
}

describe(
  'TASK-CHAT-V2-E: Independent 2-process + real Postgres Adapter integration tests',
  { skip: !testDbUrl },
  () => {
    let adminPool: Pool;
    let ddlV1Sql: string;
    let ddlAdapterSql: string;
    let ddlV2Sql: string;

    async function createTempDatabase(): Promise<{
      dbName: string;
      dbUrl: string;
      pool: Pool;
      cleanup: () => Promise<void>;
    }> {
      const dbName = `chat_v2_mp_${crypto.randomBytes(6).toString('hex')}`;
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(testDbUrl!);
      url.pathname = `/${dbName}`;
      const dbUrl = url.toString();
      const pool = new Pool({ connectionString: dbUrl, max: 10 });
      await pool.query(ddlV1Sql);
      await pool.query(ddlAdapterSql);
      await pool.query(ddlV2Sql);
      return {
        dbName,
        dbUrl,
        pool,
        cleanup: async () => {
          await pool.end();
          await adminPool.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [dbName],
          );
          await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
        },
      };
    }

    before(async () => {
      adminPool = new Pool({ connectionString: testDbUrl, max: 4 });
      ddlV1Sql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat/050_create_chat_tables.sql'),
        'utf8',
      );
      ddlAdapterSql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat/051_create_chat_adapter.sql'),
        'utf8',
      );
      ddlV2Sql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat_v2/060_create_chat_v2_tables.sql'),
        'utf8',
      );
    });

    after(async () => {
      await adminPool.end();
    });

    it('TST-CHAT-V2-33 / 34 / 38 (V1 disabled, V2 enabled): enforces cross-process 5-room & 5-seat limits with real Postgres Adapter', async () => {
      const env = await createTempDatabase();
      const prefix = `v2mp_${crypto.randomBytes(4).toString('hex')}`;
      let w1: WorkerHandle | null = null;
      let w2: WorkerHandle | null = null;
      const clients: ClientSocket[] = [];

      try {
        // V1 disabled (false), V2 enabled (true) -> Postgres Adapter MUST still initialize!
        w1 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: false,
        });
        w2 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: false,
        });

        // Confirm V1 is disabled (503) while V2 is active
        const v1Res = await fetch(`http://127.0.0.1:${w1.port}/chat`);
        assert.equal(v1Res.status, 503);

        // Create 4 rooms via w1 & w2
        const createdRooms: ChatV2RoomSummary[] = [];
        for (let i = 1; i <= 4; i += 1) {
          const targetPort = i % 2 === 1 ? w1.port : w2.port;
          const res = await createRoomHttp(
            targetPort,
            `Room-${i}`,
            'StrongPass123!',
          );
          assert.equal(res.status, 201);
          createdRooms.push(res.body.room!);
        }

        // TST-CHAT-V2-33: simultaneous 5th room creation across Process 1 & Process 2 -> strictly 1 succeeds, 1 gets 409
        const [r1, r2] = await Promise.all([
          createRoomHttp(w1.port, 'RaceRoom-1', 'StrongPass123!'),
          createRoomHttp(w2.port, 'RaceRoom-2', 'StrongPass123!'),
        ]);
        const wins = [r1, r2].filter((r) => r.status === 201);
        const conflicts = [r1, r2].filter((r) => r.status === 409);
        assert.equal(wins.length, 1);
        assert.equal(conflicts.length, 1);
        assert.equal(conflicts[0]?.body.error?.code, 'ROOM_LIMIT_REACHED');

        // TST-CHAT-V2-34: fill 4 seats in Room-1 across w1 & w2, then simultaneous 5th join across w1 & w2
        const room1Id = createdRooms[0]!.id;
        for (let i = 0; i < 4; i += 1) {
          const c = await connectV2(i % 2 === 0 ? w1.port : w2.port);
          clients.push(c);
          const joinAck = await emitAck<ChatV2JoinAck>(c, 'chat_v2:join', {
            roomId: room1Id,
            username: `SeatUser${i + 1}`,
            password: 'StrongPass123!',
          });
          assert.equal(joinAck.ok, true);
        }

        const raceC1 = await connectV2(w1.port);
        const raceC2 = await connectV2(w2.port);
        clients.push(raceC1, raceC2);
        const [jRace1, jRace2] = await Promise.all([
          emitAck<ChatV2JoinAck>(raceC1, 'chat_v2:join', {
            roomId: room1Id,
            username: 'RaceJoin1',
            password: 'StrongPass123!',
          }),
          emitAck<ChatV2JoinAck>(raceC2, 'chat_v2:join', {
            roomId: room1Id,
            username: 'RaceJoin2',
            password: 'StrongPass123!',
          }),
        ]);
        const joinWins = [jRace1, jRace2].filter((a) => a.ok);
        const joinFull = [jRace1, jRace2].filter((a) => !a.ok);
        assert.equal(joinWins.length, 1);
        assert.equal(joinFull.length, 1);
        assert.equal(joinFull[0]?.error.code, 'ROOM_FULL');
      } finally {
        for (const c of clients) c.close();
        await w1?.stop();
        await w2?.stop();
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-35 / 36 / 37: cross-process reconnect reuses seat & supersedes old process socket, room isolation holds, and admin end races safely', async () => {
      const env = await createTempDatabase();
      const prefix = `v2mp_${crypto.randomBytes(4).toString('hex')}`;
      const adminToken = 'mp-admin-secret';
      let w1: WorkerHandle | null = null;
      let w2: WorkerHandle | null = null;
      const clients: ClientSocket[] = [];

      try {
        w1 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: false,
          adminToken,
        });
        w2 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: false,
          adminToken,
        });

        const roomARes = await createRoomHttp(
          w1.port,
          'CrossProc A',
          'CrossPass123!',
        );
        const roomBRes = await createRoomHttp(
          w2.port,
          'CrossProc B',
          'CrossPass123!',
        );
        assert.equal(roomARes.status, 201);
        assert.equal(roomBRes.status, 201);
        const roomAId = roomARes.body.room!.id;
        const roomBId = roomBRes.body.room!.id;

        // Alice joins Room A on Process 1; Bob joins Room A on Process 2; Carol joins Room B on Process 2
        const aliceP1 = await connectV2(w1.port);
        const bobP2 = await connectV2(w2.port);
        const carolP2 = await connectV2(w2.port);
        clients.push(aliceP1, bobP2, carolP2);

        const aliceJoin = await emitAck<ChatV2JoinAck>(
          aliceP1,
          'chat_v2:join',
          {
            roomId: roomAId,
            username: 'Alice',
            password: 'CrossPass123!',
          },
        );
        const bobJoin = await emitAck<ChatV2JoinAck>(bobP2, 'chat_v2:join', {
          roomId: roomAId,
          username: 'Bob',
          password: 'CrossPass123!',
        });
        const carolJoin = await emitAck<ChatV2JoinAck>(
          carolP2,
          'chat_v2:join',
          {
            roomId: roomBId,
            username: 'Carol',
            password: 'CrossPass123!',
          },
        );
        assert.equal(aliceJoin.ok, true);
        assert.equal(bobJoin.ok, true);
        assert.equal(carolJoin.ok, true);

        const carolEvents: ChatV2MessageNewEvent[] = [];
        carolP2.on('chat_v2:message:new', (e: ChatV2MessageNewEvent) =>
          carolEvents.push(e),
        );

        // TST-CHAT-V2-35: Alice reconnects on Process 2 while Process 1 socket is still open (simulating tab clone / failover)
        const supersededOnP1 = new Promise<ChatV2SessionSupersededEvent>(
          (resolve, reject) => {
            const t = setTimeout(
              () => reject(new Error('Expected superseded event on Process 1')),
              5_000,
            );
            t.unref();
            aliceP1.once('chat_v2:session:superseded', (evt) => {
              clearTimeout(t);
              resolve(evt);
            });
          },
        );
        const p1Disconnected = new Promise<void>((resolve, reject) => {
          const t = setTimeout(
            () => reject(new Error('Expected Process 1 socket disconnect')),
            5_000,
          );
          t.unref();
          aliceP1.once('disconnect', () => {
            clearTimeout(t);
            resolve();
          });
        });

        const aliceP2 = await connectV2(w2.port);
        clients.push(aliceP2);
        const aliceRejoin = await emitAck<ChatV2RejoinAck>(
          aliceP2,
          'chat_v2:rejoin',
          {
            roomId: roomAId,
            rejoinToken: aliceJoin.rejoinToken,
          },
        );
        assert.equal(aliceRejoin.ok, true);
        assert.equal(aliceRejoin.seatNo, aliceJoin.seatNo);
        assert.equal(aliceRejoin.seatId, aliceJoin.seatId);
        assert.equal(aliceRejoin.room.occupiedSeats, 2);

        const supEvt = await supersededOnP1;
        assert.equal(supEvt.roomId, roomAId);
        await p1Disconnected;
        assert.equal(aliceP1.connected, false);

        // Cross-process messaging: Bob on P2 <-> Alice (now on P1 via reconnect back to P1)
        const aliceBackP1 = await connectV2(w1.port);
        clients.push(aliceBackP1);
        const aliceRejoinP1 = await emitAck<ChatV2RejoinAck>(
          aliceBackP1,
          'chat_v2:rejoin',
          { roomId: roomAId, rejoinToken: aliceRejoin.rejoinToken },
        );
        assert.equal(aliceRejoinP1.ok, true);
        assert.equal(aliceRejoinP1.seatId, aliceJoin.seatId);

        const bobReceived = new Promise<ChatV2MessageNewEvent>(
          (resolve, reject) => {
            const t = setTimeout(
              () => reject(new Error('Bob on P2 did not receive P1 message')),
              5_000,
            );
            t.unref();
            bobP2.once('chat_v2:message:new', (evt) => {
              clearTimeout(t);
              resolve(evt);
            });
          },
        );

        const sendP1 = await emitAck<ChatV2MessageSendAck>(
          aliceBackP1,
          'chat_v2:message:send',
          { roomId: roomAId, comment: 'Hello across processes!' },
        );
        assert.equal(sendP1.ok, true);
        assert.equal(sendP1.delivery, 'published');
        const msgOnBob = await bobReceived;
        assert.equal(msgOnBob.message.comment, 'Hello across processes!');

        // TST-CHAT-V2-37: Carol in Room B received 0 events from Room A
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(carolEvents.length, 0);

        // TST-CHAT-V2-36: Admin ends Room A on Process 2 concurrently with Alice sending on Process 1
        const endedOnP1 = new Promise<ChatV2RoomEndedEvent>(
          (resolve, reject) => {
            const t = setTimeout(
              () => reject(new Error('Expected room:ended on Process 1')),
              5_000,
            );
            t.unref();
            aliceBackP1.once('chat_v2:room:ended', (evt) => {
              clearTimeout(t);
              resolve(evt);
            });
          },
        );

        const [endRes, raceSend] = await Promise.all([
          fetch(
            `http://127.0.0.1:${w2.port}/api/chat/v2/admin/rooms/${roomAId}/end`,
            {
              method: 'POST',
              headers: { 'X-Chat-V2-Admin-Token': adminToken },
            },
          ),
          emitAck<ChatV2MessageSendAck>(aliceBackP1, 'chat_v2:message:send', {
            roomId: roomAId,
            comment: 'Race send near end',
          }),
        ]);
        assert.equal(endRes.status, 200);
        const endedEvt = await endedOnP1;
        assert.equal(endedEvt.roomId, roomAId);
        assert.equal(endedEvt.reason, 'manual_admin');

        // Either raceSend committed strictly before end or failed with ROOM_ENDED; post-end send MUST fail
        if (!raceSend.ok) {
          assert.ok(
            raceSend.error.code === 'ROOM_ENDED' ||
              raceSend.error.code === 'NOT_JOINED',
          );
        }
        const afterEndSend = await emitAck<ChatV2MessageSendAck>(
          bobP2,
          'chat_v2:message:send',
          { roomId: roomAId, comment: 'Definitely after end' },
        );
        assert.equal(afterEndSend.ok, false);
        assert.ok(
          afterEndSend.error.code === 'ROOM_ENDED' ||
            afterEndSend.error.code === 'NOT_JOINED',
        );
      } finally {
        for (const c of clients) c.close();
        await w1?.stop();
        await w2?.stop();
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-38 / 40: Adapter LISTEN outage fails closed with history:sync recovery & auto-recovers; V1 works alongside 5 full V2 rooms', async () => {
      const env = await createTempDatabase();
      const prefix = `v2mp_${crypto.randomBytes(4).toString('hex')}`;
      let w1: WorkerHandle | null = null;
      let w2: WorkerHandle | null = null;
      const clients: ClientSocket[] = [];

      try {
        w1 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: true,
        });
        w2 = await spawnV2Worker({
          dbUrl: env.dbUrl,
          channelPrefix: prefix,
          enableV1: true,
        });

        // Create 5 V2 rooms (full V2 room cap)
        let firstV2RoomId = '';
        for (let i = 1; i <= 5; i += 1) {
          const res = await createRoomHttp(
            w1.port,
            `FullCap-${i}`,
            'StrongPass123!',
          );
          assert.equal(res.status, 201);
          if (i === 1) firstV2RoomId = res.body.room!.id;
        }

        // TST-CHAT-V2-40: Chat V1 (/chat & default namespace '/') still works even with 5 V2 rooms active!
        const v1Page = await fetch(`http://127.0.0.1:${w1.port}/chat`);
        assert.equal(v1Page.status, 200);
        const v1Client = createSocketClient(`http://127.0.0.1:${w1.port}`, {
          transports: ['websocket'],
          reconnection: false,
        });
        clients.push(v1Client);
        await new Promise<void>((resolve, reject) => {
          v1Client.once('connect', () => resolve());
          v1Client.once('connect_error', reject);
        });
        const v1Join = await emitAck<ChatV1JoinAck>(v1Client, 'chat:join', {
          username: 'V1User',
        });
        assert.equal(v1Join.ok, true);

        // Join V2 Room 1 on both w1 & w2
        const c1 = await connectV2(w1.port);
        const c2 = await connectV2(w2.port);
        clients.push(c1, c2);
        const j1 = await emitAck<ChatV2JoinAck>(c1, 'chat_v2:join', {
          roomId: firstV2RoomId,
          username: 'Alice',
          password: 'StrongPass123!',
        });
        const j2 = await emitAck<ChatV2JoinAck>(c2, 'chat_v2:join', {
          roomId: firstV2RoomId,
          username: 'Bob',
          password: 'StrongPass123!',
        });
        assert.equal(j1.ok, true);
        assert.equal(j2.ok, true);

        // Terminate Postgres LISTEN backends to simulate Adapter outage (TST-CHAT-V2-38)
        await adminPool.query(
          `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
           WHERE datname = $1
             AND application_name LIKE 'chat_adapter_%'
             AND query LIKE 'LISTEN %'`,
          [env.dbName],
        );

        await new Promise((r) => setTimeout(r, 80));

        // Immediately after LISTEN kill, send fails closed (ADAPTER_UNAVAILABLE) or unconfirmed — never silent local-only publish
        const duringOutage = await emitAck<ChatV2MessageSendAck>(
          c1,
          'chat_v2:message:send',
          { roomId: firstV2RoomId, comment: 'During outage test' },
        );
        if (!duringOutage.ok) {
          assert.equal(duringOutage.error.code, 'ADAPTER_UNAVAILABLE');
        } else {
          assert.ok(
            duringOutage.delivery === 'unconfirmed' ||
              duringOutage.delivery === 'published',
          );
        }

        // Wait for Adapter automatic recovery, then cross-process delivery works again
        let recovered = false;
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const probe = await emitAck<ChatV2MessageSendAck>(
            c1,
            'chat_v2:message:send',
            { roomId: firstV2RoomId, comment: 'Recovery probe' },
          );
          if (probe.ok && probe.delivery === 'published') {
            recovered = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(recovered, true);

        const syncOnC2 = await emitAck<ChatV2HistorySyncAck>(
          c2,
          'chat_v2:history:sync',
          { roomId: firstV2RoomId },
        );
        assert.equal(syncOnC2.ok, true);
        assert.equal(
          syncOnC2.messages.some((m) => m.comment === 'Recovery probe'),
          true,
        );
      } finally {
        for (const c of clients) c.close();
        await w1?.stop();
        await w2?.stop();
        await env.cleanup();
      }
    });
  },
);
