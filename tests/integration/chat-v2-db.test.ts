import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';

import { createChatV2MessageModel } from '../../src/apps/chat_v2/chatV2MessageModel.js';
import { createChatV2RoomModel } from '../../src/apps/chat_v2/chatV2RoomModel.js';
import { createChatV2SeatModel } from '../../src/apps/chat_v2/chatV2SeatModel.js';
import {
  CHAT_V2_HISTORY_LIMIT,
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_ROOM_CAPACITY,
} from '../../src/apps/chat_v2/chatV2Types.js';

const testDbUrl = process.env.TEST_POSTGRES_URL;

describe(
  'TASK-CHAT-V2-A: Disposable PostgreSQL 16 DDL, catalog verification, and atomic 5-room limit',
  { skip: !testDbUrl },
  () => {
    let adminPool: Pool;
    let ddlV2Sql: string;
    let ddlV1Sql: string;

    async function createTempDatabase(): Promise<{
      dbName: string;
      pool: Pool;
      cleanup: () => Promise<void>;
    }> {
      const dbName = `chat_v2_test_${crypto.randomBytes(6).toString('hex')}`;
      await adminPool.query(`CREATE DATABASE ${dbName}`);
      const url = new URL(testDbUrl!);
      url.pathname = `/${dbName}`;
      const pool = new Pool({ connectionString: url.toString(), max: 10 });
      return {
        dbName,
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
      ddlV2Sql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat_v2/060_create_chat_v2_tables.sql'),
        'utf8',
      );
      ddlV1Sql = await fs.readFile(
        path.join(process.cwd(), 'sql/chat/050_create_chat_tables.sql'),
        'utf8',
      );
    });

    after(async () => {
      await adminPool.end();
    });

    it('TST-CHAT-V2-06: applies 060 cleanly alongside V1, reruns idempotently, verifies 5 room slots and V1 untouched', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlV1Sql);
        await env.pool.query(ddlV2Sql);
        // Reapply twice idempotently
        await env.pool.query(ddlV2Sql);
        await env.pool.query(ddlV2Sql);

        const slots = await env.pool.query<{ slot_no: number }>(
          'SELECT slot_no FROM public.chat_v2_room_slots ORDER BY slot_no ASC',
        );
        assert.deepEqual(
          slots.rows.map((r) => Number(r.slot_no)),
          [1, 2, 3, 4, 5],
        );

        // V1 tables untouched
        const v1Seats = await env.pool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM public.chat_room_seats',
        );
        assert.equal(v1Seats.rows[0]?.cnt, '5');
      } finally {
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-07: stops without ALTER/DROP when pre-existing table, constraint, or index mismatches', async () => {
      // Case 1: Wrong column type on chat_v2_rooms
      const env1 = await createTempDatabase();
      try {
        await env1.pool.query(`
          CREATE TABLE public.chat_v2_rooms (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL
          );
        `);
        await assert.rejects(env1.pool.query(ddlV2Sql));

        const col = await env1.pool.query<{ data_type: string }>(
          `SELECT data_type FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms' AND column_name = 'id'`,
        );
        assert.equal(col.rows[0]?.data_type, 'text');
      } finally {
        await env1.cleanup();
      }

      // Case 2: Wrong index direction on chat_v2_messages
      const env2 = await createTempDatabase();
      try {
        await env2.pool.query(ddlV2Sql);
        await env2.pool.query(
          'DROP INDEX public.chat_v2_messages_room_created_at_id_idx',
        );
        await env2.pool.query(
          'CREATE INDEX chat_v2_messages_room_created_at_id_idx ON public.chat_v2_messages (room_id ASC, created_at ASC, id ASC)',
        );
        await assert.rejects(env2.pool.query(ddlV2Sql));

        const idxDef = await env2.pool.query<{ def: string }>(
          `SELECT pg_get_indexdef('public.chat_v2_messages_room_created_at_id_idx'::regclass) AS def`,
        );
        assert.doesNotMatch(idxDef.rows[0]?.def ?? '', /DESC/i);
      } finally {
        await env2.cleanup();
      }
    });

    it('TST-CHAT-V2-08 / 09 / 10: enforces atomic 5-room limit (including 0-seat rooms), handles concurrent creation, and reclaims expired slots', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlV2Sql);
        const roomModel = createChatV2RoomModel(() => env.pool);
        const dummyHash =
          'scrypt$131072$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(64);

        // Create 4 rooms (0 participants each)
        const createdIds: string[] = [];
        for (let i = 1; i <= 4; i += 1) {
          const res = await roomModel.createRoomWithinLimit({
            name: `Room ${i}`,
            passwordHash: dummyHash,
            durationMinutes: 10,
          });
          assert.equal(res.ok, true);
          createdIds.push(res.room.id);
        }

        // TST-CHAT-V2-09: 2 concurrent creates from 4 active rooms -> strictly 1 succeeds, 1 ROOM_LIMIT_REACHED
        const [c1, c2] = await Promise.all([
          roomModel.createRoomWithinLimit({
            name: 'Concurrent A',
            passwordHash: dummyHash,
            durationMinutes: 10,
          }),
          roomModel.createRoomWithinLimit({
            name: 'Concurrent B',
            passwordHash: dummyHash,
            durationMinutes: 10,
          }),
        ]);

        const succeeded = [c1, c2].filter((r) => r.ok);
        const rejected = [c1, c2].filter((r) => !r.ok);
        assert.equal(succeeded.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0]?.reason, 'ROOM_LIMIT_REACHED');

        // 5 rooms active with 0 seats; 6th fails
        const active5 = await roomModel.listActiveRooms();
        assert.equal(active5.length, CHAT_V2_MAX_ROOMS);
        for (const r of active5) {
          assert.equal(r.occupiedSeats, 0);
        }

        const sixth = await roomModel.createRoomWithinLimit({
          name: 'Room 6',
          passwordHash: dummyHash,
          durationMinutes: 10,
        });
        assert.equal(sixth.ok, false);
        assert.equal(sixth.reason, 'ROOM_LIMIT_REACHED');

        // TST-CHAT-V2-10: Expire Room 1 in DB -> excluded from list and slot reclaimed on next create
        const targetExpireId = createdIds[0]!;
        await env.pool.query(
          `UPDATE public.chat_v2_rooms
           SET created_at = clock_timestamp() - interval '20 minutes',
               expires_at = clock_timestamp() - interval '1 minute'
           WHERE id = $1`,
          [targetExpireId],
        );

        const active4 = await roomModel.listActiveRooms();
        assert.equal(active4.length, 4);
        assert.equal(
          active4.some((r) => r.id === targetExpireId),
          false,
        );

        const reclaimed = await roomModel.createRoomWithinLimit({
          name: 'Reclaimed Room',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        assert.equal(reclaimed.ok, true);

        const active5Again = await roomModel.listActiveRooms();
        assert.equal(active5Again.length, 5);
        assert.equal(
          active5Again.some((r) => r.id === reclaimed.room.id),
          true,
        );
      } finally {
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-15 / 18 / 19 / 21: enforces atomic auth rate-limit pre-reservation, atomic 5-seat cap per room, explicit leave, and room independence', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlV2Sql);
        const roomModel = createChatV2RoomModel(() => env.pool);
        const seatModel = createChatV2SeatModel(() => env.pool);
        const dummyHash =
          'scrypt$131072$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(64);

        const roomARes = await roomModel.createRoomWithinLimit({
          name: 'Room A',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        const roomBRes = await roomModel.createRoomWithinLimit({
          name: 'Room B',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        assert.equal(roomARes.ok, true);
        assert.equal(roomBRes.ok, true);
        const roomAId = roomARes.room.id;
        const roomBId = roomBRes.room.id;

        // TST-CHAT-V2-15: 8 concurrent wrong-password reservations from same IP key -> strictly 5 pass, 3 RATE_LIMITED
        const clientKeyHash = `ip:${'1'.repeat(64)}`;
        const reservations = await Promise.all(
          Array.from({ length: 8 }, () =>
            roomModel.reserveAuthAttempt({
              roomId: roomAId,
              clientKeyHash,
              windowSeconds: 300,
              ipMaxAttempts: 5,
              roomMaxAttempts: 20,
            }),
          ),
        );
        assert.equal(reservations.filter((r) => r.ok).length, 5);
        assert.equal(
          reservations.filter((r) => !r.ok && r.reason === 'RATE_LIMITED')
            .length,
          3,
        );

        // TST-CHAT-V2-18: fill 4 seats, then 2 concurrent joins -> strictly 1 succeeds, 1 ROOM_FULL
        const claimedSeats = [];
        for (let i = 1; i <= 4; i += 1) {
          const res = await seatModel.claimSeatAndFetchHistory({
            roomId: roomAId,
            username: `User${i}`,
            socketId: `sock-a-${i}`,
            seatId: crypto.randomUUID(),
            rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
            historyLimit: CHAT_V2_HISTORY_LIMIT,
          });
          assert.equal(res.ok, true);
          claimedSeats.push(res.seat);
        }

        const [race1, race2] = await Promise.all([
          seatModel.claimSeatAndFetchHistory({
            roomId: roomAId,
            username: 'Race1',
            socketId: 'sock-race-1',
            seatId: crypto.randomUUID(),
            rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
            historyLimit: CHAT_V2_HISTORY_LIMIT,
          }),
          seatModel.claimSeatAndFetchHistory({
            roomId: roomAId,
            username: 'Race2',
            socketId: 'sock-race-2',
            seatId: crypto.randomUUID(),
            rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
            historyLimit: CHAT_V2_HISTORY_LIMIT,
          }),
        ]);
        const raceWins = [race1, race2].filter((r) => r.ok);
        const raceFull = [race1, race2].filter((r) => !r.ok);
        assert.equal(raceWins.length, 1);
        assert.equal(raceFull.length, 1);
        assert.equal(raceFull[0]?.reason, 'ROOM_FULL');

        // TST-CHAT-V2-21: Room B independently admits 5 seats while Room A is full (total 10 seats)
        for (let i = 1; i <= CHAT_V2_ROOM_CAPACITY; i += 1) {
          const resB = await seatModel.claimSeatAndFetchHistory({
            roomId: roomBId,
            username: `UserB${i}`,
            socketId: `sock-b-${i}`,
            seatId: crypto.randomUUID(),
            rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
            historyLimit: CHAT_V2_HISTORY_LIMIT,
          });
          assert.equal(resB.ok, true);
        }

        // TST-CHAT-V2-19: Explicit leave in Room A frees 1 seat and allows 6th user in
        const firstSeat = claimedSeats[0]!;
        const released = await seatModel.releaseSeatExplicit({
          roomId: roomAId,
          seatId: firstSeat.seatId,
          socketId: 'sock-a-1',
          socketGeneration: firstSeat.socketGeneration,
        });
        assert.equal(released.released, true);
        assert.equal(released.occupiedSeats, 4);

        const sixthInA = await seatModel.claimSeatAndFetchHistory({
          roomId: roomAId,
          username: 'User6',
          socketId: 'sock-a-6',
          seatId: crypto.randomUUID(),
          rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(sixthInA.ok, true);
        assert.equal(sixthInA.room.occupiedSeats, 5);
      } finally {
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-25: fetches newest 20 of 25 identical-timestamp messages in ascending BIGINT order, strictly isolated per room', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlV2Sql);
        const roomModel = createChatV2RoomModel(() => env.pool);
        const seatModel = createChatV2SeatModel(() => env.pool);
        const messageModel = createChatV2MessageModel(() => env.pool);
        const dummyHash =
          'scrypt$131072$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(64);

        const rA = await roomModel.createRoomWithinLimit({
          name: 'History Room A',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        const rB = await roomModel.createRoomWithinLimit({
          name: 'History Room B',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        assert.equal(rA.ok, true);
        assert.equal(rB.ok, true);

        const sA = await seatModel.claimSeatAndFetchHistory({
          roomId: rA.room.id,
          username: 'Alice',
          socketId: 'sock-a',
          seatId: crypto.randomUUID(),
          rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        const sB = await seatModel.claimSeatAndFetchHistory({
          roomId: rB.room.id,
          username: 'Bob',
          socketId: 'sock-b',
          seatId: crypto.randomUUID(),
          rejoinTokenHash: crypto.randomBytes(32).toString('hex'),
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(sA.ok, true);
        assert.equal(sB.ok, true);

        // Insert 25 identical-timestamp messages into Room A and 5 into Room B
        const sameTs = '2026-12-17T10:00:00.000Z';
        for (let i = 1; i <= 25; i += 1) {
          await env.pool.query(
            `INSERT INTO public.chat_v2_messages (room_id, seat_id, username, comment, created_at)
             VALUES ($1, $2, 'Alice', $3, $4::timestamptz)`,
            [rA.room.id, sA.seat.seatId, `A-msg-${i}`, sameTs],
          );
        }
        for (let i = 1; i <= 5; i += 1) {
          await env.pool.query(
            `INSERT INTO public.chat_v2_messages (room_id, seat_id, username, comment, created_at)
             VALUES ($1, $2, 'Bob', $3, $4::timestamptz)`,
            [rB.room.id, sB.seat.seatId, `B-msg-${i}`, sameTs],
          );
        }

        const histA = await messageModel.fetchHistoryWithValidation({
          roomId: rA.room.id,
          seatId: sA.seat.seatId,
          socketId: 'sock-a',
          socketGeneration: sA.seat.socketGeneration,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(histA.ok, true);
        assert.equal(histA.messages.length, 20);
        assert.equal(histA.messages[0]?.comment, 'A-msg-6');
        assert.equal(histA.messages[19]?.comment, 'A-msg-25');
        assert.equal(
          histA.messages.every((m) => m.roomId === rA.room.id),
          true,
        );
        for (let i = 1; i < histA.messages.length; i += 1) {
          assert.ok(
            BigInt(histA.messages[i - 1]!.id) < BigInt(histA.messages[i]!.id),
          );
        }

        // Room B only sees its own 5 messages
        const histB = await messageModel.fetchHistoryWithValidation({
          roomId: rB.room.id,
          seatId: sB.seat.seatId,
          socketId: 'sock-b',
          socketGeneration: sB.seat.socketGeneration,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(histB.ok, true);
        assert.equal(histB.messages.length, 5);
        assert.equal(
          histB.messages.every((m) => m.roomId === rB.room.id),
          true,
        );

        // Insert via model verifies seat & room and returns only Room A active targets
        const insA = await messageModel.insertMessageWithValidation({
          roomId: rA.room.id,
          seatId: sA.seat.seatId,
          socketId: 'sock-a',
          socketGeneration: sA.seat.socketGeneration,
          comment: 'Live message in A',
        });
        assert.equal(insA.ok, true);
        assert.equal(insA.recipientTargets.length, 1);
        assert.equal(insA.recipientTargets[0]?.socketId, 'sock-a');
      } finally {
        await env.cleanup();
      }
    });

    it('TST-CHAT-V2-28 / 29 / 30 / 31: persists seat on disconnect, rotates token with 1-time grace, clears grace on ack, and manual end blocks all operations', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlV2Sql);
        const roomModel = createChatV2RoomModel(() => env.pool);
        const seatModel = createChatV2SeatModel(() => env.pool);
        const messageModel = createChatV2MessageModel(() => env.pool);
        const dummyHash =
          'scrypt$131072$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(64);

        const created = await roomModel.createRoomWithinLimit({
          name: 'Reconnect Room',
          passwordHash: dummyHash,
          durationMinutes: 15,
        });
        assert.equal(created.ok, true);
        const roomId = created.room.id;

        const t1Hash = crypto
          .createHash('sha256')
          .update('tok-1')
          .digest('hex');
        const t2Hash = crypto
          .createHash('sha256')
          .update('tok-2')
          .digest('hex');
        const t3Hash = crypto
          .createHash('sha256')
          .update('tok-3')
          .digest('hex');
        const t4Hash = crypto
          .createHash('sha256')
          .update('tok-4')
          .digest('hex');

        const claimed = await seatModel.claimSeatAndFetchHistory({
          roomId,
          username: 'Alice',
          socketId: 'sock-1',
          seatId: crypto.randomUUID(),
          rejoinTokenHash: t1Hash,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(claimed.ok, true);

        // Disconnect clears active_socket_id ONLY; seat remains occupied
        const marked = await seatModel.markSocketDisconnected({
          roomId,
          seatId: claimed.seat.seatId,
          socketId: 'sock-1',
          socketGeneration: claimed.seat.socketGeneration,
        });
        assert.equal(marked, true);

        const roomsWhileDisc = await roomModel.listActiveRooms();
        assert.equal(roomsWhileDisc[0]?.occupiedSeats, 1);

        // Rejoin with T1 -> rotates to T2, preserves T1 in 30s grace, reuses exact seat
        const r1 = await seatModel.rejoinSeatAndFetchHistory({
          roomId,
          tokenHash: t1Hash,
          newTokenHash: t2Hash,
          socketId: 'sock-2',
          graceSeconds: 30,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(r1.ok, true);
        assert.equal(r1.seat.seatNo, claimed.seat.seatNo);
        assert.equal(r1.seat.seatId, claimed.seat.seatId);
        assert.equal(r1.usedPreviousTokenGrace, false);

        // Ack-loss retry with T1 -> succeeds once via grace, reports supersededTarget sock-2, clears grace
        const r2 = await seatModel.rejoinSeatAndFetchHistory({
          roomId,
          tokenHash: t1Hash,
          newTokenHash: t3Hash,
          socketId: 'sock-3',
          graceSeconds: 30,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(r2.ok, true);
        assert.equal(r2.usedPreviousTokenGrace, true);
        assert.equal(r2.supersededTarget?.socketId, 'sock-2');

        // Second replay of T1 fails INVALID_TOKEN
        const rReplay = await seatModel.rejoinSeatAndFetchHistory({
          roomId,
          tokenHash: t1Hash,
          newTokenHash: t4Hash,
          socketId: 'sock-4',
          graceSeconds: 30,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(rReplay.ok, false);
        assert.equal(rReplay.reason, 'INVALID_TOKEN');

        // Old generation sock-2 send is rejected NOT_JOINED
        const staleSend = await messageModel.insertMessageWithValidation({
          roomId,
          seatId: r1.seat.seatId,
          socketId: 'sock-2',
          socketGeneration: r1.seat.socketGeneration,
          comment: 'stale send',
        });
        assert.equal(staleSend.ok, false);
        assert.equal(staleSend.reason, 'NOT_JOINED');

        // Manual end clears slot + all 5 seats and returns active target sock-3
        const ended = await roomModel.endRoomManually(roomId);
        assert.equal(ended.ok, true);
        assert.equal(ended.affectedTargets.length, 1);
        assert.equal(ended.affectedTargets[0]?.socketId, 'sock-3');

        // Subsequent rejoin, send, sync all return ROOM_ENDED; room excluded from active list
        assert.equal((await roomModel.listActiveRooms()).length, 0);
        const postEndRejoin = await seatModel.rejoinSeatAndFetchHistory({
          roomId,
          tokenHash: t3Hash,
          newTokenHash: t4Hash,
          socketId: 'sock-5',
          graceSeconds: 30,
          historyLimit: CHAT_V2_HISTORY_LIMIT,
        });
        assert.equal(postEndRejoin.ok, false);
        assert.equal(postEndRejoin.reason, 'ROOM_ENDED');

        const postEndSend = await messageModel.insertMessageWithValidation({
          roomId,
          seatId: r2.seat.seatId,
          socketId: 'sock-3',
          socketGeneration: r2.seat.socketGeneration,
          comment: 'after end',
        });
        assert.equal(postEndSend.ok, false);
        assert.equal(postEndSend.reason, 'ROOM_ENDED');
      } finally {
        await env.cleanup();
      }
    });
  },
);
