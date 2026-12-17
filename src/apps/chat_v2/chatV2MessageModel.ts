import type { Pool } from 'pg';

import { requirePool } from '../../db.js';
import {
  ChatV2DatabaseError,
  type ChatV2Message,
  type ChatV2MessageModel,
  type ChatV2PoolLike,
  type ChatV2QueryableClient,
  type ChatV2SeatChannelTarget,
  type FetchHistoryV2Result,
  type InsertMessageV2Result,
} from './chatV2Types.js';

type RoomStatusLockRow = {
  id: string;
  expires_at: Date | string;
  is_active: boolean;
};

type SeatLockRow = {
  seat_no: number;
  seat_id: string | null;
  username: string | null;
  active_socket_id: string | null;
  socket_generation: string | number;
  previous_rejoin_token_hash: string | null;
};

type MessageRow = {
  id: string;
  room_id: string;
  username: string;
  comment: string;
  created_at: Date | string;
};

const LOCK_ROOM_STATUS_SQL = `
  SELECT
    id,
    expires_at,
    (ended_at IS NULL AND expires_at > clock_timestamp()) AS is_active
  FROM public.chat_v2_rooms
  WHERE id = $1
  FOR UPDATE
`;

const LOCK_ROOM_SEATS_SQL = `
  SELECT
    seat_no,
    seat_id,
    username,
    active_socket_id,
    socket_generation,
    previous_rejoin_token_hash
  FROM public.chat_v2_room_seats
  WHERE room_id = $1
  ORDER BY seat_no ASC
  FOR UPDATE
`;

const CLEAR_PREVIOUS_TOKEN_ON_ACTIVITY_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    previous_rejoin_token_hash = NULL,
    previous_token_expires_at = NULL
  WHERE room_id = $1
    AND seat_no = $2
`;

const INSERT_MESSAGE_SQL = `
  INSERT INTO public.chat_v2_messages (
    room_id,
    seat_id,
    username,
    comment
  )
  VALUES ($1, $2, $3, $4)
  RETURNING
    id::text AS id,
    room_id,
    username,
    comment,
    created_at
`;

const SELECT_LATEST_MESSAGES_SQL = `
  SELECT
    m.id::text AS id,
    m.room_id,
    m.username,
    m.comment,
    m.created_at
  FROM public.chat_v2_messages AS m
  WHERE m.room_id = $1
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT $2
`;

function toIsoString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toMessageDto(row: MessageRow): ChatV2Message {
  return {
    id: String(row.id),
    roomId: row.room_id,
    username: row.username,
    comment: row.comment,
    createdAt: toIsoString(row.created_at),
  };
}

async function safeRollback(client: ChatV2QueryableClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Mask rollback errors uniformly.
  }
}

export function createChatV2MessageModel(
  getPool: () => ChatV2PoolLike = () => requirePool() as unknown as Pool,
): ChatV2MessageModel {
  return {
    async insertMessageWithValidation({
      roomId,
      seatId,
      socketId,
      socketGeneration,
      comment,
    }): Promise<InsertMessageV2Result> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        const roomRes = await client.query<RoomStatusLockRow>(
          LOCK_ROOM_STATUS_SQL,
          [roomId],
        );
        const room = roomRes.rows[0];
        if (!room || !room.is_active) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_ENDED' };
        }

        const seatsRes = await client.query<SeatLockRow>(LOCK_ROOM_SEATS_SQL, [
          roomId,
        ]);
        const matchingSeat = seatsRes.rows.find(
          (row) =>
            row.seat_id === seatId &&
            row.active_socket_id === socketId &&
            Number(row.socket_generation) === socketGeneration,
        );
        if (!matchingSeat || !matchingSeat.username) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'NOT_JOINED' };
        }

        if (matchingSeat.previous_rejoin_token_hash !== null) {
          await client.query(CLEAR_PREVIOUS_TOKEN_ON_ACTIVITY_SQL, [
            roomId,
            Number(matchingSeat.seat_no),
          ]);
        }

        const insertedRes = await client.query<MessageRow>(INSERT_MESSAGE_SQL, [
          roomId,
          seatId,
          matchingSeat.username,
          comment,
        ]);
        const insertedRow = insertedRes.rows[0];
        if (!insertedRow) {
          throw new ChatV2DatabaseError();
        }

        const recipientTargets: ChatV2SeatChannelTarget[] = [];
        for (const seat of seatsRes.rows) {
          if (seat.seat_id && seat.active_socket_id) {
            recipientTargets.push({
              seatId: seat.seat_id,
              socketId: seat.active_socket_id,
              socketGeneration: Number(seat.socket_generation),
            });
          }
        }

        await client.query('COMMIT');

        return {
          ok: true,
          message: toMessageDto(insertedRow),
          recipientTargets,
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatV2DatabaseError) {
          throw error;
        }
        throw new ChatV2DatabaseError();
      } finally {
        client.release();
      }
    },

    async fetchHistoryWithValidation({
      roomId,
      seatId,
      socketId,
      socketGeneration,
      historyLimit,
    }): Promise<FetchHistoryV2Result> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        const roomRes = await client.query<RoomStatusLockRow>(
          LOCK_ROOM_STATUS_SQL,
          [roomId],
        );
        const room = roomRes.rows[0];
        if (!room || !room.is_active) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_ENDED' };
        }

        const seatsRes = await client.query<SeatLockRow>(LOCK_ROOM_SEATS_SQL, [
          roomId,
        ]);
        const matchingSeat = seatsRes.rows.find(
          (row) =>
            row.seat_id === seatId &&
            row.active_socket_id === socketId &&
            Number(row.socket_generation) === socketGeneration,
        );
        if (!matchingSeat) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'NOT_JOINED' };
        }

        if (matchingSeat.previous_rejoin_token_hash !== null) {
          await client.query(CLEAR_PREVIOUS_TOKEN_ON_ACTIVITY_SQL, [
            roomId,
            Number(matchingSeat.seat_no),
          ]);
        }

        const historyRes = await client.query<MessageRow>(
          SELECT_LATEST_MESSAGES_SQL,
          [roomId, historyLimit],
        );

        const occupiedSeats = seatsRes.rows.filter(
          (row) => row.seat_id !== null,
        ).length;

        await client.query('COMMIT');

        return {
          ok: true,
          roomId,
          messages: historyRes.rows.map(toMessageDto).reverse(),
          occupiedSeats,
          expiresAt: toIsoString(room.expires_at),
        };
      } catch (error) {
        await safeRollback(client);
        if (error instanceof ChatV2DatabaseError) {
          throw error;
        }
        throw new ChatV2DatabaseError();
      } finally {
        client.release();
      }
    },
  };
}

export const chatV2MessageModel: ChatV2MessageModel =
  createChatV2MessageModel();
