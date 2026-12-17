import type { Pool } from 'pg';

import { requirePool } from '../../db.js';
import {
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  type ChatV2Message,
  type ChatV2PoolLike,
  type ChatV2QueryableClient,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
  type ClaimSeatResult,
  type RejoinSeatResult,
  type ReleaseSeatExplicitResult,
} from './chatV2Types.js';

type RoomLockRow = {
  id: string;
  name: string;
  duration_minutes: number;
  created_at: Date | string;
  expires_at: Date | string;
  ended_at: Date | string | null;
  is_active: boolean;
};

type SeatLockRow = {
  room_id: string;
  seat_no: number;
  seat_id: string | null;
  username: string | null;
  rejoin_token_hash: string | null;
  previous_rejoin_token_hash: string | null;
  previous_token_expires_at: Date | string | null;
  previous_token_valid: boolean;
  active_socket_id: string | null;
  socket_generation: string | number;
};

type SeatReturningRow = {
  seat_no: number;
  seat_id: string;
  username: string;
  socket_generation: string | number;
};

type MessageRow = {
  id: string;
  room_id: string;
  username: string;
  comment: string;
  created_at: Date | string;
};

type ActiveTargetRow = {
  seat_id: string;
  active_socket_id: string;
  socket_generation: string | number;
};

const LOCK_ROOM_SQL = `
  SELECT
    id,
    name,
    duration_minutes,
    created_at,
    expires_at,
    ended_at,
    (ended_at IS NULL AND expires_at > clock_timestamp()) AS is_active
  FROM public.chat_v2_rooms
  WHERE id = $1
  FOR UPDATE
`;

const LOCK_SEATS_SQL = `
  SELECT
    room_id,
    seat_no,
    seat_id,
    username,
    rejoin_token_hash,
    previous_rejoin_token_hash,
    previous_token_expires_at,
    (
      previous_rejoin_token_hash IS NOT NULL
      AND previous_token_expires_at IS NOT NULL
      AND previous_token_expires_at > clock_timestamp()
    ) AS previous_token_valid,
    active_socket_id,
    socket_generation
  FROM public.chat_v2_room_seats
  WHERE room_id = $1
  ORDER BY seat_no ASC
  FOR UPDATE
`;

const CLAIM_SEAT_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    seat_id = $3,
    username = $4,
    rejoin_token_hash = $5,
    previous_rejoin_token_hash = NULL,
    previous_token_expires_at = NULL,
    active_socket_id = $6,
    socket_generation = socket_generation + 1,
    claimed_at = clock_timestamp(),
    last_connected_at = clock_timestamp(),
    last_disconnected_at = NULL
  WHERE room_id = $1
    AND seat_no = $2
  RETURNING seat_no, seat_id, username, socket_generation
`;

const REJOIN_CURRENT_TOKEN_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    previous_rejoin_token_hash = rejoin_token_hash,
    previous_token_expires_at = clock_timestamp() + make_interval(secs => $5::int),
    rejoin_token_hash = $3,
    active_socket_id = $4,
    socket_generation = socket_generation + 1,
    last_connected_at = clock_timestamp(),
    last_disconnected_at = NULL
  WHERE room_id = $1
    AND seat_no = $2
  RETURNING seat_no, seat_id, username, socket_generation
`;

const REJOIN_PREVIOUS_TOKEN_GRACE_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    rejoin_token_hash = $3,
    previous_rejoin_token_hash = NULL,
    previous_token_expires_at = NULL,
    active_socket_id = $4,
    socket_generation = socket_generation + 1,
    last_connected_at = clock_timestamp(),
    last_disconnected_at = NULL
  WHERE room_id = $1
    AND seat_no = $2
  RETURNING seat_no, seat_id, username, socket_generation
`;

const CLEAR_PREVIOUS_TOKEN_ACK_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    previous_rejoin_token_hash = NULL,
    previous_token_expires_at = NULL
  WHERE room_id = $1
    AND seat_id = $2
    AND active_socket_id = $3
    AND socket_generation = $4
  RETURNING seat_no
`;

const RELEASE_SEAT_EXPLICIT_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    seat_id = NULL,
    username = NULL,
    rejoin_token_hash = NULL,
    previous_rejoin_token_hash = NULL,
    previous_token_expires_at = NULL,
    active_socket_id = NULL,
    claimed_at = NULL,
    socket_generation = socket_generation + 1
  WHERE room_id = $1
    AND seat_id = $2
    AND active_socket_id = $3
    AND socket_generation = $4
  RETURNING seat_no
`;

const FIND_SEAT_BY_SOCKET_SQL = `
  SELECT room_id, seat_id, socket_generation
  FROM public.chat_v2_room_seats
  WHERE active_socket_id = $1
  LIMIT 1
`;

const MARK_SOCKET_DISCONNECTED_SQL = `
  UPDATE public.chat_v2_room_seats
  SET
    active_socket_id = NULL,
    last_disconnected_at = clock_timestamp()
  WHERE room_id = $1
    AND seat_id = $2
    AND active_socket_id = $3
    AND socket_generation = $4
  RETURNING seat_no
`;

const COUNT_OCCUPIED_SEATS_SQL = `
  SELECT COUNT(seat_id)::int AS occupied_seats
  FROM public.chat_v2_room_seats
  WHERE room_id = $1
`;

const LIST_ACTIVE_TARGETS_SQL = `
  SELECT seat_id, active_socket_id, socket_generation
  FROM public.chat_v2_room_seats
  WHERE room_id = $1
    AND seat_id IS NOT NULL
    AND active_socket_id IS NOT NULL
  ORDER BY seat_no ASC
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

function toChannelTarget(row: ActiveTargetRow): ChatV2SeatChannelTarget {
  return {
    seatId: row.seat_id,
    socketId: row.active_socket_id,
    socketGeneration: Number(row.socket_generation),
  };
}

async function safeRollback(client: ChatV2QueryableClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Mask rollback errors uniformly.
  }
}

export function createChatV2SeatModel(
  getPool: () => ChatV2PoolLike = () => requirePool() as unknown as Pool,
): ChatV2SeatModel {
  async function releaseSeatInTransaction(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
  }): Promise<ReleaseSeatExplicitResult> {
    let client: ChatV2QueryableClient;
    try {
      client = await getPool().connect();
    } catch {
      throw new ChatV2DatabaseError();
    }

    try {
      await client.query('BEGIN');

      const roomRes = await client.query<RoomLockRow>(LOCK_ROOM_SQL, [
        params.roomId,
      ]);
      const room = roomRes.rows[0];
      if (!room) {
        await client.query('ROLLBACK');
        return {
          released: false,
          roomId: params.roomId,
          occupiedSeats: 0,
          expiresAt: null,
          isRoomActive: false,
          activeTargets: [],
        };
      }

      await client.query<SeatLockRow>(LOCK_SEATS_SQL, [params.roomId]);

      const releasedRes = await client.query<{ seat_no: number }>(
        RELEASE_SEAT_EXPLICIT_SQL,
        [
          params.roomId,
          params.seatId,
          params.socketId,
          params.socketGeneration,
        ],
      );

      const countRes = await client.query<{ occupied_seats: number }>(
        COUNT_OCCUPIED_SEATS_SQL,
        [params.roomId],
      );
      const targetsRes = await client.query<ActiveTargetRow>(
        LIST_ACTIVE_TARGETS_SQL,
        [params.roomId],
      );

      await client.query('COMMIT');

      return {
        released: (releasedRes.rowCount ?? 0) === 1,
        roomId: params.roomId,
        occupiedSeats: Number(countRes.rows[0]?.occupied_seats ?? 0),
        expiresAt: toIsoString(room.expires_at),
        isRoomActive: Boolean(room.is_active),
        activeTargets: targetsRes.rows.map(toChannelTarget),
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
  }

  return {
    async claimSeatAndFetchHistory({
      roomId,
      username,
      socketId,
      seatId,
      rejoinTokenHash,
      historyLimit,
    }): Promise<ClaimSeatResult> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        const roomRes = await client.query<RoomLockRow>(LOCK_ROOM_SQL, [
          roomId,
        ]);
        const room = roomRes.rows[0];
        if (!room) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_NOT_FOUND' };
        }
        if (!room.is_active) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_ENDED' };
        }

        const seatsRes = await client.query<SeatLockRow>(LOCK_SEATS_SQL, [
          roomId,
        ]);
        if (seatsRes.rows.length !== CHAT_V2_ROOM_CAPACITY) {
          throw new ChatV2DatabaseError();
        }

        // If this same socket somehow still holds a seat in the same room, release it first.
        const sameSocketSeat = seatsRes.rows.find(
          (row) => row.active_socket_id === socketId && row.seat_id !== null,
        );
        if (sameSocketSeat && sameSocketSeat.seat_id) {
          await client.query(RELEASE_SEAT_EXPLICIT_SQL, [
            roomId,
            sameSocketSeat.seat_id,
            socketId,
            Number(sameSocketSeat.socket_generation),
          ]);
        }

        const freeSeat = seatsRes.rows.find(
          (row) =>
            row.seat_id === null ||
            (sameSocketSeat !== undefined &&
              row.seat_no === sameSocketSeat.seat_no),
        );
        if (!freeSeat) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_FULL' };
        }

        const claimedRes = await client.query<SeatReturningRow>(
          CLAIM_SEAT_SQL,
          [
            roomId,
            Number(freeSeat.seat_no),
            seatId,
            username,
            rejoinTokenHash,
            socketId,
          ],
        );
        const claimedRow = claimedRes.rows[0];
        if (!claimedRow) {
          throw new ChatV2DatabaseError();
        }

        const countRes = await client.query<{ occupied_seats: number }>(
          COUNT_OCCUPIED_SEATS_SQL,
          [roomId],
        );
        const targetsRes = await client.query<ActiveTargetRow>(
          LIST_ACTIVE_TARGETS_SQL,
          [roomId],
        );
        const historyRes = await client.query<MessageRow>(
          SELECT_LATEST_MESSAGES_SQL,
          [roomId, historyLimit],
        );

        await client.query('COMMIT');

        const occupiedSeats = Number(countRes.rows[0]?.occupied_seats ?? 0);
        const expiresAt = toIsoString(room.expires_at);

        return {
          ok: true,
          room: {
            id: room.id,
            name: room.name,
            durationMinutes: Number(room.duration_minutes),
            occupiedSeats,
            capacity: CHAT_V2_ROOM_CAPACITY,
            createdAt: toIsoString(room.created_at),
            expiresAt,
          },
          seat: {
            roomId: room.id,
            seatNo: Number(claimedRow.seat_no),
            seatId: claimedRow.seat_id,
            username: claimedRow.username,
            socketGeneration: Number(claimedRow.socket_generation),
            expiresAt,
          },
          messages: historyRes.rows.map(toMessageDto).reverse(),
          activeTargets: targetsRes.rows.map(toChannelTarget),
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

    async rejoinSeatAndFetchHistory({
      roomId,
      tokenHash,
      newTokenHash,
      socketId,
      graceSeconds,
      historyLimit,
    }): Promise<RejoinSeatResult> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        const roomRes = await client.query<RoomLockRow>(LOCK_ROOM_SQL, [
          roomId,
        ]);
        const room = roomRes.rows[0];
        if (!room) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_NOT_FOUND' };
        }
        if (!room.is_active) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_ENDED' };
        }

        const seatsRes = await client.query<SeatLockRow>(LOCK_SEATS_SQL, [
          roomId,
        ]);
        if (seatsRes.rows.length !== CHAT_V2_ROOM_CAPACITY) {
          throw new ChatV2DatabaseError();
        }

        const currentMatch = seatsRes.rows.find(
          (row) => row.seat_id !== null && row.rejoin_token_hash === tokenHash,
        );
        const previousMatch = !currentMatch
          ? seatsRes.rows.find(
              (row) =>
                row.seat_id !== null &&
                row.previous_rejoin_token_hash === tokenHash &&
                row.previous_token_valid,
            )
          : undefined;

        const matchedSeat = currentMatch ?? previousMatch;
        if (!matchedSeat || !matchedSeat.seat_id) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'INVALID_TOKEN' };
        }

        const supersededTarget: ChatV2SeatChannelTarget | null =
          matchedSeat.active_socket_id &&
          matchedSeat.active_socket_id !== socketId
            ? {
                seatId: matchedSeat.seat_id,
                socketId: matchedSeat.active_socket_id,
                socketGeneration: Number(matchedSeat.socket_generation),
              }
            : null;

        const usedPreviousTokenGrace = Boolean(previousMatch);
        const updatedRes = usedPreviousTokenGrace
          ? await client.query<SeatReturningRow>(
              REJOIN_PREVIOUS_TOKEN_GRACE_SQL,
              [roomId, Number(matchedSeat.seat_no), newTokenHash, socketId],
            )
          : await client.query<SeatReturningRow>(REJOIN_CURRENT_TOKEN_SQL, [
              roomId,
              Number(matchedSeat.seat_no),
              newTokenHash,
              socketId,
              graceSeconds,
            ]);

        const updatedRow = updatedRes.rows[0];
        if (!updatedRow) {
          throw new ChatV2DatabaseError();
        }

        const countRes = await client.query<{ occupied_seats: number }>(
          COUNT_OCCUPIED_SEATS_SQL,
          [roomId],
        );
        const targetsRes = await client.query<ActiveTargetRow>(
          LIST_ACTIVE_TARGETS_SQL,
          [roomId],
        );
        const historyRes = await client.query<MessageRow>(
          SELECT_LATEST_MESSAGES_SQL,
          [roomId, historyLimit],
        );

        await client.query('COMMIT');

        const occupiedSeats = Number(countRes.rows[0]?.occupied_seats ?? 0);
        const expiresAt = toIsoString(room.expires_at);

        return {
          ok: true,
          room: {
            id: room.id,
            name: room.name,
            durationMinutes: Number(room.duration_minutes),
            occupiedSeats,
            capacity: CHAT_V2_ROOM_CAPACITY,
            createdAt: toIsoString(room.created_at),
            expiresAt,
          },
          seat: {
            roomId: room.id,
            seatNo: Number(updatedRow.seat_no),
            seatId: updatedRow.seat_id,
            username: updatedRow.username,
            socketGeneration: Number(updatedRow.socket_generation),
            expiresAt,
          },
          messages: historyRes.rows.map(toMessageDto).reverse(),
          activeTargets: targetsRes.rows.map(toChannelTarget),
          supersededTarget,
          usedPreviousTokenGrace,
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

    async acknowledgeTokenRotation({
      roomId,
      seatId,
      socketId,
      socketGeneration,
    }): Promise<boolean> {
      try {
        const result = await getPool().query<{ seat_no: number }>(
          CLEAR_PREVIOUS_TOKEN_ACK_SQL,
          [roomId, seatId, socketId, socketGeneration],
        );
        return (result.rowCount ?? 0) === 1;
      } catch {
        throw new ChatV2DatabaseError();
      }
    },

    async releaseSeatExplicit(params): Promise<ReleaseSeatExplicitResult> {
      return releaseSeatInTransaction(params);
    },

    async releaseSeatBySocketId(
      socketId: string,
    ): Promise<ReleaseSeatExplicitResult | null> {
      try {
        const found = await getPool().query<{
          room_id: string;
          seat_id: string;
          socket_generation: string | number;
        }>(FIND_SEAT_BY_SOCKET_SQL, [socketId]);
        const row = found.rows[0];
        if (!row) {
          return null;
        }
        return releaseSeatInTransaction({
          roomId: row.room_id,
          seatId: row.seat_id,
          socketId,
          socketGeneration: Number(row.socket_generation),
        });
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          throw error;
        }
        throw new ChatV2DatabaseError();
      }
    },

    async markSocketDisconnected({
      roomId,
      seatId,
      socketId,
      socketGeneration,
    }): Promise<boolean> {
      try {
        const result = await getPool().query<{ seat_no: number }>(
          MARK_SOCKET_DISCONNECTED_SQL,
          [roomId, seatId, socketId, socketGeneration],
        );
        return (result.rowCount ?? 0) === 1;
      } catch {
        throw new ChatV2DatabaseError();
      }
    },
  };
}

export const chatV2SeatModel: ChatV2SeatModel = createChatV2SeatModel();
