import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Pool } from 'pg';

import { createChatModel } from '../../src/apps/chat/chatModel.js';
import {
  CHAT_CAPACITY,
  CHAT_HISTORY_LIMIT,
  CHAT_ROOM_ID,
} from '../../src/apps/chat/chatTypes.js';

const testDbUrl = process.env.TEST_POSTGRES_URL;

describe(
  'TASK-CHAT-B: Disposable PostgreSQL DDL, catalog checks, history & atomic seats',
  { skip: !testDbUrl },
  () => {
    let adminPool: Pool;
    let ddlTablesSql: string;
    let ddlAdapterSql: string;

    async function createTempDatabase(): Promise<{
      dbName: string;
      pool: Pool;
      cleanup: () => Promise<void>;
    }> {
      const dbName = `chat_test_${crypto.randomBytes(6).toString('hex')}`;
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
      await adminPool.end();
    });

    it('TST-06 / TST-07: applies 050 & 051 cleanly, reruns idempotently, verifies 5 slots and Unicode code point CHECKs', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlTablesSql);
        await env.pool.query(ddlAdapterSql);

        // TST-07: idempotent second apply
        await env.pool.query(ddlTablesSql);
        await env.pool.query(ddlAdapterSql);

        const seatRows = await env.pool.query<{ slot_no: number }>(
          'SELECT slot_no FROM public.chat_room_seats ORDER BY slot_no ASC',
        );
        assert.deepEqual(
          seatRows.rows.map((r) => Number(r.slot_no)),
          [1, 2, 3, 4, 5],
        );

        // Verify PostgreSQL char_length matches TS Array.from().length for astral Unicode (emoji)
        const thirtyEmoji = '😀'.repeat(30);
        const thirtyOneEmoji = '😀'.repeat(31);
        const twoThousandEmoji = '🚀'.repeat(2000);
        const twoThousandOneEmoji = '🚀'.repeat(2001);

        assert.equal(Array.from(thirtyEmoji).length, 30);
        assert.equal(Array.from(twoThousandEmoji).length, 2000);

        const okInsert = await env.pool.query<{ id: string }>(
          `INSERT INTO public.chat_messages (room_id, username, comment)
           VALUES ('lobby', $1, $2) RETURNING id::text AS id`,
          [thirtyEmoji, twoThousandEmoji],
        );
        assert.match(okInsert.rows[0]?.id ?? '', /^[1-9]\d*$/);

        await assert.rejects(
          env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment) VALUES ('lobby', $1, 'ok')`,
            [thirtyOneEmoji],
          ),
        );
        await assert.rejects(
          env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment) VALUES ('lobby', 'ok', $1)`,
            [twoThousandOneEmoji],
          ),
        );
        await assert.rejects(
          env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment) VALUES ('lobby', ' padded ', 'ok')`,
          ),
        );
        await assert.rejects(
          env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment) VALUES ('other', 'ok', 'ok')`,
          ),
        );

        // Verify adapter attachment table accepts bytea payload INSERT/SELECT/DELETE
        const attachInsert = await env.pool.query<{ id: string }>(
          `INSERT INTO public.chat_socket_io_attachments (payload) VALUES ($1) RETURNING id::text AS id`,
          [Buffer.from('test-payload')],
        );
        assert.match(attachInsert.rows[0]?.id ?? '', /^[1-9]\d*$/);
      } finally {
        await env.cleanup();
      }
    });

    it('TST-08: stops without ALTER/DROP when pre-existing same-name table, constraint, or index mismatches', async () => {
      // Case 1: Wrong column type on chat_messages
      const env1 = await createTempDatabase();
      try {
        await env1.pool.query(`
          CREATE TABLE public.chat_messages (
            id INTEGER PRIMARY KEY,
            room_id TEXT NOT NULL,
            username TEXT NOT NULL,
            comment TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
        `);
        await assert.rejects(env1.pool.query(ddlTablesSql));

        // Existing table was NOT altered or dropped
        const cols = await env1.pool.query<{ data_type: string }>(
          `SELECT data_type FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'chat_messages' AND column_name = 'id'`,
        );
        assert.equal(cols.rows[0]?.data_type, 'integer');
      } finally {
        await env1.cleanup();
      }

      // Case 2: Wrong same-name index direction
      const env2 = await createTempDatabase();
      try {
        await env2.pool.query(ddlTablesSql);
        await env2.pool.query(
          `DROP INDEX public.chat_messages_room_created_at_id_idx`,
        );
        await env2.pool.query(
          `CREATE INDEX chat_messages_room_created_at_id_idx ON public.chat_messages (room_id ASC, created_at ASC, id ASC)`,
        );
        await assert.rejects(env2.pool.query(ddlTablesSql));

        const idxDef = await env2.pool.query<{ def: string }>(
          `SELECT pg_get_indexdef('public.chat_messages_room_created_at_id_idx'::regclass) AS def`,
        );
        assert.doesNotMatch(idxDef.rows[0]?.def ?? '', /DESC/i);
      } finally {
        await env2.cleanup();
      }

      // Case 3: Wrong adapter attachment table
      const env3 = await createTempDatabase();
      try {
        await env3.pool.query(`
          CREATE TABLE public.chat_socket_io_attachments (
            id INTEGER,
            payload TEXT
          );
        `);
        await assert.rejects(env3.pool.query(ddlAdapterSql));
        const colCount = await env3.pool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'chat_socket_io_attachments'`,
        );
        assert.equal(colCount.rows[0]?.cnt, '2');
      } finally {
        await env3.cleanup();
      }
    });

    it('TST-09 / TST-10: returns 0, 1, 20, 21+ latest messages in chronological order with deterministic BIGINT tie-breaking', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlTablesSql);
        const model = createChatModel(() => env.pool);

        const connId = crypto.randomUUID();
        const leaseToken = crypto.randomUUID();

        // 0 rows
        const join0 = await model.claimOrRenewSeatAndFetchHistory({
          roomId: CHAT_ROOM_ID,
          connectionId: connId,
          socketId: 'sock-1',
          leaseToken,
          leaseTtlSeconds: 30,
          historyLimit: CHAT_HISTORY_LIMIT,
        });
        assert.equal(join0.ok, true);
        assert.deepEqual(join0.messages, []);

        // 1 row
        const ins1 = await model.insertMessageWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: join0.seat.slotNo,
          connectionId: connId,
          socketId: 'sock-1',
          leaseToken: join0.seat.leaseToken,
          username: 'Alice',
          comment: 'first',
          leaseTtlSeconds: 30,
        });
        assert.equal(ins1.ok, true);

        const hist1 = await model.fetchHistoryWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: join0.seat.slotNo,
          connectionId: connId,
          socketId: 'sock-1',
          leaseToken: join0.seat.leaseToken,
          leaseTtlSeconds: 30,
          historyLimit: CHAT_HISTORY_LIMIT,
        });
        assert.equal(hist1.ok, true);
        assert.equal(hist1.messages.length, 1);
        assert.equal(hist1.messages[0]?.comment, 'first');

        // Insert 24 more rows with IDENTICAL timestamps (total 25) to test TST-09 & TST-10
        const sameTs = '2026-12-16T10:00:00.000Z';
        for (let i = 2; i <= 25; i += 1) {
          await env.pool.query(
            `INSERT INTO public.chat_messages (room_id, username, comment, created_at)
             VALUES ('lobby', 'User', $1, $2::timestamptz)`,
            [`msg-${i}`, sameTs],
          );
        }

        const hist25 = await model.fetchHistoryWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: join0.seat.slotNo,
          connectionId: connId,
          socketId: 'sock-1',
          leaseToken: join0.seat.leaseToken,
          leaseTtlSeconds: 30,
          historyLimit: CHAT_HISTORY_LIMIT,
        });
        assert.equal(hist25.ok, true);
        assert.equal(hist25.messages.length, 20);
        // Should be msg-6 .. msg-25 in ascending BIGINT id order
        assert.equal(hist25.messages[0]?.comment, 'msg-6');
        assert.equal(hist25.messages[19]?.comment, 'msg-25');
        for (let i = 1; i < hist25.messages.length; i += 1) {
          assert.ok(
            BigInt(hist25.messages[i - 1]!.id) < BigInt(hist25.messages[i]!.id),
          );
        }
      } finally {
        await env.cleanup();
      }
    });

    it('TST-18 / TST-19 / TST-20 / TST-28: enforces atomic 5-seat limit, idempotent duplicate join, batch renew, and fencing tokens', async () => {
      const env = await createTempDatabase();
      try {
        await env.pool.query(ddlTablesSql);
        const model = createChatModel(() => env.pool);

        // Concurrent 7 join attempts -> exactly 5 succeed, 2 get ROOM_FULL
        const attempts = await Promise.all(
          Array.from({ length: 7 }, (_, idx) =>
            model.claimOrRenewSeatAndFetchHistory({
              roomId: CHAT_ROOM_ID,
              connectionId: crypto.randomUUID(),
              socketId: `sock-${idx}`,
              leaseToken: crypto.randomUUID(),
              leaseTtlSeconds: 30,
              historyLimit: CHAT_HISTORY_LIMIT,
            }),
          ),
        );

        const admitted = attempts.filter((r) => r.ok);
        const full = attempts.filter((r) => !r.ok);
        assert.equal(admitted.length, CHAT_CAPACITY);
        assert.equal(full.length, 2);

        const firstSeat = admitted[0]!;
        assert.equal(firstSeat.ok, true);

        // Duplicate join by same connectionId returns exact same slot & leaseToken
        const dup = await model.claimOrRenewSeatAndFetchHistory({
          roomId: CHAT_ROOM_ID,
          connectionId: firstSeat.seat.connectionId,
          socketId: firstSeat.seat.socketId,
          leaseToken: crypto.randomUUID(),
          leaseTtlSeconds: 30,
          historyLimit: CHAT_HISTORY_LIMIT,
        });
        assert.equal(dup.ok, true);
        assert.equal(dup.seat.slotNo, firstSeat.seat.slotNo);
        assert.equal(dup.seat.leaseToken, firstSeat.seat.leaseToken);

        // Batch renew updates active seats
        const renewed = await model.renewLeasesBatch({
          roomId: CHAT_ROOM_ID,
          leases: [
            {
              slotNo: firstSeat.seat.slotNo,
              connectionId: firstSeat.seat.connectionId,
              leaseToken: firstSeat.seat.leaseToken,
            },
            {
              slotNo: firstSeat.seat.slotNo,
              connectionId: firstSeat.seat.connectionId,
              leaseToken: crypto.randomUUID(), // stale token
            },
          ],
          leaseTtlSeconds: 30,
        });
        assert.equal(renewed.length, 1);
        assert.equal(renewed[0]?.leaseToken, firstSeat.seat.leaseToken);

        // Release slot 1, then reclaim with new connection, then delayed stale release affects 0 rows
        const released = await model.releaseSeat({
          roomId: CHAT_ROOM_ID,
          slotNo: firstSeat.seat.slotNo,
          connectionId: firstSeat.seat.connectionId,
          leaseToken: firstSeat.seat.leaseToken,
        });
        assert.equal(released.released, true);
        assert.equal(released.occupied, 4);

        const replacement = await model.claimOrRenewSeatAndFetchHistory({
          roomId: CHAT_ROOM_ID,
          connectionId: crypto.randomUUID(),
          socketId: 'sock-replacement',
          leaseToken: crypto.randomUUID(),
          leaseTtlSeconds: 30,
          historyLimit: CHAT_HISTORY_LIMIT,
        });
        assert.equal(replacement.ok, true);
        assert.equal(replacement.seat.slotNo, firstSeat.seat.slotNo);

        // Stale fencing token release cannot touch replacement seat (TST-28)
        const staleRelease = await model.releaseSeat({
          roomId: CHAT_ROOM_ID,
          slotNo: firstSeat.seat.slotNo,
          connectionId: firstSeat.seat.connectionId,
          leaseToken: firstSeat.seat.leaseToken,
        });
        assert.equal(staleRelease.released, false);
        assert.equal(staleRelease.occupied, 5);

        // Stale fencing token send is rejected with NOT_JOINED
        const staleSend = await model.insertMessageWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: firstSeat.seat.slotNo,
          connectionId: firstSeat.seat.connectionId,
          socketId: firstSeat.seat.socketId,
          leaseToken: firstSeat.seat.leaseToken,
          username: 'Old',
          comment: 'should fail',
          leaseTtlSeconds: 30,
        });
        assert.equal(staleSend.ok, false);
        assert.equal(staleSend.reason, 'NOT_JOINED');

        // Replacement seat can send normally
        const validSend = await model.insertMessageWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: replacement.seat.slotNo,
          connectionId: replacement.seat.connectionId,
          socketId: replacement.seat.socketId,
          leaseToken: replacement.seat.leaseToken,
          username: 'New',
          comment: 'works',
          leaseTtlSeconds: 30,
        });
        assert.equal(validSend.ok, true);
        assert.equal(validSend.recipientSocketIds.length, 5);
      } finally {
        await env.cleanup();
      }
    });
  },
);
