import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

import { requirePool } from '../../db.js';
import {
  CHAT_CAPACITY,
  ChatDatabaseError,
  type ChatMessage,
  type ChatModel,
  type ChatRoomId,
  type ChatSeatLease,
  type ClaimSeatAndHistoryResult,
  type FetchHistoryWithSeatResult,
  type InsertMessageWithSeatResult,
  type ReleaseSeatResult,
  type RenewedLeaseRecord,
} from './chatTypes.js';

export type QueryableClient = {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
  release: () => void;
};

export type ChatPoolLike = {
  connect(): Promise<QueryableClient>;
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
};

type SeatLockRow = {
  slot_no: number;
  connection_id: string | null;
  socket_id: string | null;
  lease_token: string | null;
  expires_at: Date | string | null;
  is_active: boolean;
};

type SeatReturningRow = {
  slot_no: number;
  connection_id: string;
  socket_id: string;
  lease_token: string;
  expires_at: Date | string;
};

type MessageRow = {
  id: string;
  username: string;
  comment: string;
  created_at: Date | string;
};

type ActiveSocketRow = {
  socket_id: string;
};

type RenewedRow = {
  slot_no: number;
  connection_id: string;
  lease_token: string;
  expires_at: Date | string;
};

const LOCK_ROOM_SEATS_SQL = `
  SELECT
    slot_no,
    connection_id,
    socket_id,
    lease_token,
    expires_at,
    (expires_at IS NOT NULL AND expires_at > clock_timestamp()) AS is_active
  FROM public.chat_room_seats
  WHERE room_id = $1
  ORDER BY slot_no ASC
  FOR UPDATE
`;

const CLEAR_EXPIRED_SEATS_SQL = `
  UPDATE public.chat_room_seats
  SET
    connection_id = NULL,
    socket_id = NULL,
    lease_token = NULL,
    expires_at = NULL
  WHERE room_id = $1
    AND connection_id IS NOT NULL
    AND (expires_at IS NULL OR expires_at <= clock_timestamp())
`;

const RENEW_SINGLE_SEAT_SQL = `
  UPDATE public.chat_room_seats
  SET
    socket_id = $3,
    expires_at = clock_timestamp() + make_interval(secs => $4)
  WHERE room_id = $1
    AND slot_no = $2
    AND connection_id = $5
    AND lease_token = $6
  RETURNING slot_no, connection_id, socket_id, lease_token, expires_at
`;

const CLAIM_SEAT_SQL = `
  UPDATE public.chat_room_seats
  SET
    connection_id = $2,
    socket_id = $3,
    lease_token = $4,
    expires_at = clock_timestamp() + make_interval(secs => $5)
  WHERE room_id = $1
    AND slot_no = $6
  RETURNING slot_no, connection_id, socket_id, lease_token, expires_at
`;

const LIST_ACTIVE_SOCKETS_SQL = `
  SELECT socket_id
  FROM public.chat_room_seats
  WHERE room_id = $1
    AND connection_id IS NOT NULL
    AND socket_id IS NOT NULL
    AND expires_at IS NOT NULL
    AND expires_at > clock_timestamp()
  ORDER BY slot_no ASC
`;

const SELECT_LATEST_MESSAGES_SQL = `
  SELECT
    m.id::text AS id,
    m.username,
    m.comment,
    m.created_at
  FROM public.chat_messages AS m
  WHERE m.room_id = $1
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT $2
`;

const INSERT_MESSAGE_SQL = `
  INSERT INTO public.chat_messages (room_id, username, comment)
  VALUES ($1, $2, $3)
  RETURNING
    id::text AS id,
    username,
    comment,
    created_at
`;

const RELEASE_SEAT_SQL = `
  UPDATE public.chat_room_seats
  SET
    connection_id = NULL,
    socket_id = NULL,
    lease_token = NULL,
    expires_at = NULL
  WHERE room_id = $1
    AND slot_no = $2
    AND connection_id = $3
    AND lease_token = $4
  RETURNING slot_no
`;

const RENEW_LEASES_BATCH_SQL = `
  UPDATE public.chat_room_seats AS seats
  SET expires_at = clock_timestamp() + make_interval(secs => $5)
  FROM unnest($2::smallint[], $3::uuid[], $4::uuid[]) AS req(
    slot_no,
    connection_id,
    lease_token
  )
  WHERE seats.room_id = $1
    AND seats.slot_no = req.slot_no
    AND seats.connection_id = req.connection_id
    AND seats.lease_token = req.lease_token
    AND seats.expires_at IS NOT NULL
    AND seats.expires_at > clock_timestamp()
  RETURNING
    seats.slot_no,
    seats.connection_id,
    seats.lease_token,
    seats.expires_at
`;

function toIsoString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toMessageDto(row: MessageRow): ChatMessage {
  return {
    id: String(row.id),
    username: row.username,
    comment: row.comment,
    createdAt: toIsoString(row.created_at),
  };
}

function toSeatLease(roomId: ChatRoomId, row: SeatReturningRow): ChatSeatLease {
  return {
    roomId,
    slotNo: Number(row.slot_no),
    connectionId: row.connection_id,
    socketId: row.socket_id,
    leaseToken: row.lease_token,
    expiresAt: toIsoString(row.expires_at),
  };
}

async function safeRollback(client: QueryableClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Ignore rollback failure so the original DB error is masked uniformly.
  }
}

export function createChatModel(
  getPool: () => ChatPoolLike = () => requirePool() as unknown as Pool,
): ChatModel {
  return {
    async claimOrRenewSeatAndFetchHistory({
      roomId,
      connectionId,
      socketId,
      leaseToken,
      leaseTtlSeconds,
      historyLimit,
    }): Promise<ClaimSeatAndHistoryResult> {
      let client: QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatDatabaseError();
      }

      try {
        await client.query('BEGIN');

        const locked = await client.query<SeatLockRow>(LOCK_ROOM_SEATS_SQL, [
          roomId,
        ]);

        if (locked.rows.length !== CHAT_CAPACITY) {
          throw new ChatDatabaseError();
        }

        const hasExpired = locked.rows.some(
          (row) => row.connection_id !== null && !row.is_active,
        );
        if (hasExpired) {
          await client.query(CLEAR_EXPIRED_SEATS_SQL, [roomId]);
        }

        const existingActive = locked.rows.find(
          (row) => row.connection_id === connectionId && row.is_active,
        );

        let seatRow: SeatReturningRow | undefined;

        if (existingActive && existingActive.lease_token) {
          const renewed = await client.query<SeatReturningRow>(
            RENEW_SINGLE_SEAT_SQL,
            [
              roomId,
              existingActive.slot_no,
              socketId,
              leaseTtlSeconds,
              connectionId,
              existingActive.lease_token,
            ],
          );
          seatRow = renewed.rows[0];
        } else {
          const freeSlot = locked.rows.find(
            (row) => row.connection_id === null || !row.is_active,
          );
          if (!freeSlot) {
            await client.query('COMMIT');
            return {
              ok: false,
              reason: 'ROOM_FULL',
              occupied: CHAT_CAPACITY,
            };
          }

          const claimed = await client.query<SeatReturningRow>(CLAIM_SEAT_SQL, [
            roomId,
            connectionId,
            socketId,
            leaseToken,
            leaseTtlSeconds,
            freeSlot.slot_no,
          ]);
          seatRow = claimed.rows[0];
        }

        if (!seatRow) {
          throw new ChatDatabaseError();
        }

        const activeResult = await client.query<ActiveSocketRow>(
          LIST_ACTIVE_SOCKETS_SQL,
          [roomId],
        );
        const historyResult = await client.query<MessageRow>(
          SELECT_LATEST_MESSAGES_SQL,
          [roomId, historyLimit],
        );

        await client.query('COMMIT');

        const messages = historyResult.rows.map(toMessageDto).reverse();
        const activeSocketIds = activeResult.rows.map((row) => row.socket_id);

        return {
          ok: true,
          seat: toSeatLease(roomId, seatRow),
          occupied: activeSocketIds.length,
          messages,
          activeSocketIds,
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatDatabaseError) {
          throw error;
        }
        throw new ChatDatabaseError();
      } finally {
        client.release();
      }
    },

    async insertMessageWithSeatValidation({
      roomId,
      slotNo,
      connectionId,
      socketId,
      leaseToken,
      username,
      comment,
      leaseTtlSeconds,
    }): Promise<InsertMessageWithSeatResult> {
      let client: QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatDatabaseError();
      }

      try {
        await client.query('BEGIN');

        const locked = await client.query<SeatLockRow>(LOCK_ROOM_SEATS_SQL, [
          roomId,
        ]);

        const matchingSeat = locked.rows.find(
          (row) =>
            Number(row.slot_no) === slotNo &&
            row.connection_id === connectionId &&
            row.socket_id === socketId &&
            row.lease_token === leaseToken &&
            row.is_active,
        );

        if (!matchingSeat) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            reason: 'NOT_JOINED',
          };
        }

        const renewed = await client.query<SeatReturningRow>(
          RENEW_SINGLE_SEAT_SQL,
          [roomId, slotNo, socketId, leaseTtlSeconds, connectionId, leaseToken],
        );
        const renewedSeat = renewed.rows[0];
        if (!renewedSeat) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            reason: 'NOT_JOINED',
          };
        }

        const inserted = await client.query<MessageRow>(INSERT_MESSAGE_SQL, [
          roomId,
          username,
          comment,
        ]);
        const insertedRow = inserted.rows[0];
        if (!insertedRow) {
          throw new ChatDatabaseError();
        }

        const activeResult = await client.query<ActiveSocketRow>(
          LIST_ACTIVE_SOCKETS_SQL,
          [roomId],
        );

        await client.query('COMMIT');

        return {
          ok: true,
          message: toMessageDto(insertedRow),
          recipientSocketIds: activeResult.rows.map((row) => row.socket_id),
          expiresAt: toIsoString(renewedSeat.expires_at),
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatDatabaseError) {
          throw error;
        }
        throw new ChatDatabaseError();
      } finally {
        client.release();
      }
    },

    async fetchHistoryWithSeatValidation({
      roomId,
      slotNo,
      connectionId,
      socketId,
      leaseToken,
      leaseTtlSeconds,
      historyLimit,
    }): Promise<FetchHistoryWithSeatResult> {
      let client: QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatDatabaseError();
      }

      try {
        await client.query('BEGIN');

        const locked = await client.query<SeatLockRow>(LOCK_ROOM_SEATS_SQL, [
          roomId,
        ]);

        const matchingSeat = locked.rows.find(
          (row) =>
            Number(row.slot_no) === slotNo &&
            row.connection_id === connectionId &&
            row.socket_id === socketId &&
            row.lease_token === leaseToken &&
            row.is_active,
        );

        if (!matchingSeat) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            reason: 'NOT_JOINED',
          };
        }

        const renewed = await client.query<SeatReturningRow>(
          RENEW_SINGLE_SEAT_SQL,
          [roomId, slotNo, socketId, leaseTtlSeconds, connectionId, leaseToken],
        );
        const renewedSeat = renewed.rows[0];
        if (!renewedSeat) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            reason: 'NOT_JOINED',
          };
        }

        const activeResult = await client.query<ActiveSocketRow>(
          LIST_ACTIVE_SOCKETS_SQL,
          [roomId],
        );
        const historyResult = await client.query<MessageRow>(
          SELECT_LATEST_MESSAGES_SQL,
          [roomId, historyLimit],
        );

        await client.query('COMMIT');

        return {
          ok: true,
          messages: historyResult.rows.map(toMessageDto).reverse(),
          occupied: activeResult.rows.length,
          expiresAt: toIsoString(renewedSeat.expires_at),
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatDatabaseError) {
          throw error;
        }
        throw new ChatDatabaseError();
      } finally {
        client.release();
      }
    },

    async releaseSeat({
      roomId,
      slotNo,
      connectionId,
      leaseToken,
    }): Promise<ReleaseSeatResult> {
      let client: QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatDatabaseError();
      }

      try {
        await client.query('BEGIN');

        const released = await client.query<{ slot_no: number }>(
          RELEASE_SEAT_SQL,
          [roomId, slotNo, connectionId, leaseToken],
        );
        const activeResult = await client.query<ActiveSocketRow>(
          LIST_ACTIVE_SOCKETS_SQL,
          [roomId],
        );

        await client.query('COMMIT');

        const activeSocketIds = activeResult.rows.map((row) => row.socket_id);
        return {
          released: (released.rowCount ?? 0) === 1,
          occupied: activeSocketIds.length,
          activeSocketIds,
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatDatabaseError) {
          throw error;
        }
        throw new ChatDatabaseError();
      } finally {
        client.release();
      }
    },

    async renewLeasesBatch({
      roomId,
      leases,
      leaseTtlSeconds,
    }): Promise<RenewedLeaseRecord[]> {
      if (leases.length === 0) {
        return [];
      }

      const slotNos = leases.map((lease) => lease.slotNo);
      const connectionIds = leases.map((lease) => lease.connectionId);
      const leaseTokens = leases.map((lease) => lease.leaseToken);

      try {
        const result = await getPool().query<RenewedRow>(
          RENEW_LEASES_BATCH_SQL,
          [roomId, slotNos, connectionIds, leaseTokens, leaseTtlSeconds],
        );

        return result.rows.map((row) => ({
          slotNo: Number(row.slot_no),
          connectionId: row.connection_id,
          leaseToken: row.lease_token,
          expiresAt: toIsoString(row.expires_at),
        }));
      } catch {
        throw new ChatDatabaseError();
      }
    },
  };
}

export const chatModel: ChatModel = createChatModel();
export type { PoolClient };
