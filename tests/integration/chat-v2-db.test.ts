import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';

import { createChatV2RoomModel } from '../../src/apps/chat_v2/chatV2RoomModel.js';
import { CHAT_V2_MAX_ROOMS } from '../../src/apps/chat_v2/chatV2Types.js';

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
  },
);
