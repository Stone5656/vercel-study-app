import type { Pool } from 'pg';

import { requirePool } from '../../db.js';
import {
  CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  type ChatV2AuthAttemptReserveResult,
  type ChatV2PoolLike,
  type ChatV2QueryableClient,
  type ChatV2RoomAuthRecord,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
  type ChatV2SeatChannelTarget,
  type CreateRoomWithinLimitResult,
  type EndRoomManuallyResult,
} from './chatV2Types.js';

type ActiveRoomRow = {
  id: string;
  name: string;
  duration_minutes: number;
  occupied_seats: number;
  created_at: Date | string;
  expires_at: Date | string;
};

type SlotLockRow = {
  slot_no: number;
  room_id: string | null;
};

type RoomActivityRow = {
  id: string;
  is_active: boolean;
};

type InsertedRoomRow = {
  id: string;
  name: string;
  duration_minutes: number;
  created_at: Date | string;
  expires_at: Date | string;
};

type RoomAuthRow = {
  id: string;
  name: string;
  password_hash: string;
  duration_minutes: number;
  created_at: Date | string;
  expires_at: Date | string;
  ended_at: Date | string | null;
  is_active: boolean;
};

type AuthAttemptRow = {
  client_key_hash: string;
  failed_count: number;
  window_started_at: Date | string;
  locked_until: Date | string | null;
  is_locked: boolean;
  window_expired: boolean;
};

type SeatTargetRow = {
  seat_id: string | null;
  active_socket_id: string | null;
  socket_generation: string | number;
};

const LIST_ACTIVE_ROOMS_SQL = `
  SELECT
    r.id,
    r.name,
    r.duration_minutes,
    COUNT(s.seat_id)::int AS occupied_seats,
    r.created_at,
    r.expires_at
  FROM public.chat_v2_room_slots AS sl
  JOIN public.chat_v2_rooms AS r
    ON r.id = sl.room_id
  LEFT JOIN public.chat_v2_room_seats AS s
    ON s.room_id = r.id
  WHERE r.ended_at IS NULL
    AND r.expires_at > clock_timestamp()
  GROUP BY r.id, r.name, r.duration_minutes, r.created_at, r.expires_at
  ORDER BY r.created_at DESC, r.id DESC
`;

const LOCK_ROOM_SLOTS_SQL = `
  SELECT
    slot_no,
    room_id
  FROM public.chat_v2_room_slots
  ORDER BY slot_no ASC
  FOR UPDATE
`;

const SELECT_ROOMS_ACTIVITY_FOR_UPDATE_SQL = `
  SELECT
    id,
    (ended_at IS NULL AND expires_at > clock_timestamp()) AS is_active
  FROM public.chat_v2_rooms
  WHERE id = ANY($1::uuid[])
  ORDER BY id ASC
  FOR UPDATE
`;

const CLEAR_SEATS_FOR_ROOMS_SQL = `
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
  WHERE room_id = ANY($1::uuid[])
    AND seat_id IS NOT NULL
`;

const CLEAR_SLOTS_SQL = `
  UPDATE public.chat_v2_room_slots
  SET room_id = NULL
  WHERE slot_no = ANY($1::smallint[])
`;

const INSERT_ROOM_SQL = `
  WITH now_ts AS (
    SELECT clock_timestamp() AS ts
  )
  INSERT INTO public.chat_v2_rooms (
    name,
    password_hash,
    duration_minutes,
    created_at,
    expires_at
  )
  SELECT
    $1::text,
    $2::text,
    $3::smallint,
    ts,
    ts + make_interval(mins => $3::int)
  FROM now_ts
  RETURNING id, name, duration_minutes, created_at, expires_at
`;

const ASSIGN_SLOT_SQL = `
  UPDATE public.chat_v2_room_slots
  SET room_id = $1
  WHERE slot_no = $2
`;

const SEED_ROOM_SEATS_SQL = `
  INSERT INTO public.chat_v2_room_seats (room_id, seat_no)
  VALUES ($1, 1), ($1, 2), ($1, 3), ($1, 4), ($1, 5)
`;

const SELECT_ROOM_FOR_AUTH_SQL = `
  SELECT
    id,
    name,
    password_hash,
    duration_minutes,
    created_at,
    expires_at,
    ended_at,
    (ended_at IS NULL AND expires_at > clock_timestamp()) AS is_active
  FROM public.chat_v2_rooms
  WHERE id = $1
`;

const ENSURE_AUTH_ATTEMPT_ROWS_SQL = `
  INSERT INTO public.chat_v2_auth_attempts (
    room_id,
    client_key_hash,
    failed_count,
    window_started_at,
    locked_until
  )
  VALUES
    ($1, $2, 0, clock_timestamp(), NULL),
    ($1, $3, 0, clock_timestamp(), NULL)
  ON CONFLICT (room_id, client_key_hash) DO NOTHING
`;

const LOCK_AUTH_ATTEMPT_ROWS_SQL = `
  SELECT
    client_key_hash,
    failed_count,
    window_started_at,
    locked_until,
    (locked_until IS NOT NULL AND locked_until > clock_timestamp()) AS is_locked,
    (window_started_at + make_interval(secs => $4::int) <= clock_timestamp()) AS window_expired
  FROM public.chat_v2_auth_attempts
  WHERE room_id = $1
    AND client_key_hash IN ($2, $3)
  ORDER BY client_key_hash ASC
  FOR UPDATE
`;

const UPDATE_AUTH_ATTEMPT_RESERVE_SQL = `
  UPDATE public.chat_v2_auth_attempts
  SET
    failed_count = $3::smallint,
    window_started_at = CASE WHEN $4::boolean THEN clock_timestamp() ELSE window_started_at END,
    locked_until = CASE WHEN $5::boolean THEN clock_timestamp() + make_interval(secs => $6::int) ELSE NULL END
  WHERE room_id = $1
    AND client_key_hash = $2
`;

const LOCK_AUTH_ATTEMPT_ON_THRESHOLD_SQL = `
  UPDATE public.chat_v2_auth_attempts
  SET locked_until = clock_timestamp() + make_interval(secs => $3::int)
  WHERE room_id = $1
    AND client_key_hash = $2
    AND failed_count >= $4::smallint
    AND (locked_until IS NULL OR locked_until <= clock_timestamp())
`;

const RESET_CLIENT_AUTH_ATTEMPT_SQL = `
  UPDATE public.chat_v2_auth_attempts
  SET
    failed_count = 0,
    window_started_at = clock_timestamp(),
    locked_until = NULL
  WHERE room_id = $1
    AND client_key_hash = $2
`;

const DECREMENT_ROOM_GLOBAL_ATTEMPT_SQL = `
  UPDATE public.chat_v2_auth_attempts
  SET failed_count = GREATEST(0, failed_count - 1)
  WHERE room_id = $1
    AND client_key_hash = $2
`;

const LOCK_SINGLE_ROOM_SQL = `
  SELECT id, ended_at
  FROM public.chat_v2_rooms
  WHERE id = $1
  FOR UPDATE
`;

const LOCK_ROOM_SEATS_FOR_END_SQL = `
  SELECT seat_id, active_socket_id, socket_generation
  FROM public.chat_v2_room_seats
  WHERE room_id = $1
  ORDER BY seat_no ASC
  FOR UPDATE
`;

const END_ROOM_UPDATE_SQL = `
  UPDATE public.chat_v2_rooms
  SET
    ended_at = COALESCE(ended_at, clock_timestamp()),
    end_reason = COALESCE(end_reason, 'manual_admin')
  WHERE id = $1
  RETURNING ended_at
`;

const CLEAR_SLOT_BY_ROOM_SQL = `
  UPDATE public.chat_v2_room_slots
  SET room_id = NULL
  WHERE room_id = $1
`;

const CLEAR_SEATS_BY_ROOM_SQL = `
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
    AND seat_id IS NOT NULL
`;

function toIsoString(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toRoomSummary(row: ActiveRoomRow): ChatV2RoomSummary {
  return {
    id: row.id,
    name: row.name,
    durationMinutes: Number(row.duration_minutes),
    occupiedSeats: Number(row.occupied_seats),
    capacity: CHAT_V2_ROOM_CAPACITY,
    createdAt: toIsoString(row.created_at),
    expiresAt: toIsoString(row.expires_at),
  };
}

async function safeRollback(client: ChatV2QueryableClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Mask rollback error uniformly.
  }
}

export function createChatV2RoomModel(
  getPool: () => ChatV2PoolLike = () => requirePool() as unknown as Pool,
): ChatV2RoomModel {
  return {
    async listActiveRooms(): Promise<ChatV2RoomSummary[]> {
      try {
        const result = await getPool().query<ActiveRoomRow>(
          LIST_ACTIVE_ROOMS_SQL,
        );
        return result.rows.map(toRoomSummary);
      } catch {
        throw new ChatV2DatabaseError();
      }
    },

    async createRoomWithinLimit({
      name,
      passwordHash,
      durationMinutes,
    }): Promise<CreateRoomWithinLimitResult> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        const lockedSlots =
          await client.query<SlotLockRow>(LOCK_ROOM_SLOTS_SQL);
        if (lockedSlots.rows.length !== CHAT_V2_MAX_ROOMS) {
          throw new ChatV2DatabaseError();
        }

        // Separate statement after locking chat_v2_room_slots ensures a fresh READ COMMITTED
        // snapshot sees any newly committed chat_v2_rooms rows from concurrent transactions.
        const assignedRoomIds = lockedSlots.rows
          .map((row) => row.room_id)
          .filter((id): id is string => id !== null)
          .sort();

        const activeRoomIdSet = new Set<string>();
        if (assignedRoomIds.length > 0) {
          const roomActivityRes = await client.query<RoomActivityRow>(
            SELECT_ROOMS_ACTIVITY_FOR_UPDATE_SQL,
            [assignedRoomIds],
          );
          for (const row of roomActivityRes.rows) {
            if (row.is_active) {
              activeRoomIdSet.add(row.id);
            }
          }
        }

        const expiredSlots = lockedSlots.rows.filter(
          (row) => row.room_id !== null && !activeRoomIdSet.has(row.room_id),
        );
        if (expiredSlots.length > 0) {
          const expiredRoomIds = expiredSlots
            .map((row) => row.room_id)
            .filter((id): id is string => id !== null)
            .sort();
          const expiredSlotNos = expiredSlots.map((row) => Number(row.slot_no));

          if (expiredRoomIds.length > 0) {
            await client.query(CLEAR_SEATS_FOR_ROOMS_SQL, [expiredRoomIds]);
          }
          await client.query(CLEAR_SLOTS_SQL, [expiredSlotNos]);
        }

        const freeSlot = lockedSlots.rows.find(
          (row) => row.room_id === null || !activeRoomIdSet.has(row.room_id),
        );
        if (!freeSlot) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            reason: 'ROOM_LIMIT_REACHED',
          };
        }

        const inserted = await client.query<InsertedRoomRow>(INSERT_ROOM_SQL, [
          name,
          passwordHash,
          durationMinutes,
        ]);
        const insertedRow = inserted.rows[0];
        if (!insertedRow) {
          throw new ChatV2DatabaseError();
        }

        await client.query(ASSIGN_SLOT_SQL, [
          insertedRow.id,
          Number(freeSlot.slot_no),
        ]);
        await client.query(SEED_ROOM_SEATS_SQL, [insertedRow.id]);

        await client.query('COMMIT');

        return {
          ok: true,
          room: {
            id: insertedRow.id,
            name: insertedRow.name,
            durationMinutes: Number(insertedRow.duration_minutes),
            occupiedSeats: 0,
            capacity: CHAT_V2_ROOM_CAPACITY,
            createdAt: toIsoString(insertedRow.created_at),
            expiresAt: toIsoString(insertedRow.expires_at),
          },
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

    async getRoomForAuth(roomId: string): Promise<ChatV2RoomAuthRecord | null> {
      try {
        const result = await getPool().query<RoomAuthRow>(
          SELECT_ROOM_FOR_AUTH_SQL,
          [roomId],
        );
        const row = result.rows[0];
        if (!row) {
          return null;
        }
        return {
          id: row.id,
          name: row.name,
          passwordHash: row.password_hash,
          durationMinutes: Number(row.duration_minutes),
          createdAt: toIsoString(row.created_at),
          expiresAt: toIsoString(row.expires_at),
          endedAt: row.ended_at ? toIsoString(row.ended_at) : null,
          isActive: Boolean(row.is_active),
        };
      } catch {
        throw new ChatV2DatabaseError();
      }
    },

    async reserveAuthAttempt({
      roomId,
      clientKeyHash,
      windowSeconds,
      ipMaxAttempts,
      roomMaxAttempts,
    }): Promise<ChatV2AuthAttemptReserveResult> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      const keys = [clientKeyHash, CHAT_V2_AUTH_ROOM_GLOBAL_KEY].sort();
      const firstKey = keys[0]!;
      const secondKey = keys[1]!;

      try {
        await client.query('BEGIN');

        await client.query(ENSURE_AUTH_ATTEMPT_ROWS_SQL, [
          roomId,
          firstKey,
          secondKey,
        ]);

        const locked = await client.query<AuthAttemptRow>(
          LOCK_AUTH_ATTEMPT_ROWS_SQL,
          [roomId, firstKey, secondKey, windowSeconds],
        );

        const ipRow = locked.rows.find(
          (row) => row.client_key_hash === clientKeyHash,
        );
        const roomRow = locked.rows.find(
          (row) => row.client_key_hash === CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
        );
        if (!ipRow || !roomRow) {
          throw new ChatV2DatabaseError();
        }

        if (ipRow.is_locked || roomRow.is_locked) {
          await client.query('COMMIT');
          return { ok: false, reason: 'RATE_LIMITED' };
        }

        const resetIp = ipRow.window_expired || ipRow.locked_until !== null;
        const resetRoom =
          roomRow.window_expired || roomRow.locked_until !== null;

        const baseIpCount = resetIp ? 0 : Number(ipRow.failed_count);
        const baseRoomCount = resetRoom ? 0 : Number(roomRow.failed_count);

        const nextIpCount = baseIpCount + 1;
        const nextRoomCount = baseRoomCount + 1;

        const ipExceeded = nextIpCount > ipMaxAttempts;
        const roomExceeded = nextRoomCount > roomMaxAttempts;

        if (ipExceeded || roomExceeded) {
          await client.query(UPDATE_AUTH_ATTEMPT_RESERVE_SQL, [
            roomId,
            clientKeyHash,
            ipExceeded ? ipMaxAttempts : baseIpCount,
            resetIp,
            ipExceeded,
            windowSeconds,
          ]);
          await client.query(UPDATE_AUTH_ATTEMPT_RESERVE_SQL, [
            roomId,
            CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
            roomExceeded ? roomMaxAttempts : baseRoomCount,
            resetRoom,
            roomExceeded,
            windowSeconds,
          ]);
          await client.query('COMMIT');
          return { ok: false, reason: 'RATE_LIMITED' };
        }

        await client.query(UPDATE_AUTH_ATTEMPT_RESERVE_SQL, [
          roomId,
          clientKeyHash,
          nextIpCount,
          resetIp,
          false,
          windowSeconds,
        ]);
        await client.query(UPDATE_AUTH_ATTEMPT_RESERVE_SQL, [
          roomId,
          CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
          nextRoomCount,
          resetRoom,
          false,
          windowSeconds,
        ]);

        await client.query('COMMIT');
        return {
          ok: true,
          ipFailedCount: nextIpCount,
          roomFailedCount: nextRoomCount,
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

    async markAuthLockedIfNeeded({
      roomId,
      clientKeyHash,
      windowSeconds,
      ipMaxAttempts,
      roomMaxAttempts,
    }): Promise<void> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      const keys = [clientKeyHash, CHAT_V2_AUTH_ROOM_GLOBAL_KEY].sort();
      const firstKey = keys[0]!;
      const secondKey = keys[1]!;

      try {
        await client.query('BEGIN');
        await client.query(LOCK_AUTH_ATTEMPT_ROWS_SQL, [
          roomId,
          firstKey,
          secondKey,
          windowSeconds,
        ]);
        await client.query(LOCK_AUTH_ATTEMPT_ON_THRESHOLD_SQL, [
          roomId,
          clientKeyHash,
          windowSeconds,
          ipMaxAttempts,
        ]);
        await client.query(LOCK_AUTH_ATTEMPT_ON_THRESHOLD_SQL, [
          roomId,
          CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
          windowSeconds,
          roomMaxAttempts,
        ]);
        await client.query('COMMIT');
      } catch {
        await safeRollback(client);
        throw new ChatV2DatabaseError();
      } finally {
        client.release();
      }
    },

    async resetClientAuthAttempts({ roomId, clientKeyHash }): Promise<void> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      const keys = [clientKeyHash, CHAT_V2_AUTH_ROOM_GLOBAL_KEY].sort();
      const firstKey = keys[0]!;
      const secondKey = keys[1]!;

      try {
        await client.query('BEGIN');
        await client.query(LOCK_AUTH_ATTEMPT_ROWS_SQL, [
          roomId,
          firstKey,
          secondKey,
          300,
        ]);
        await client.query(RESET_CLIENT_AUTH_ATTEMPT_SQL, [
          roomId,
          clientKeyHash,
        ]);
        await client.query(DECREMENT_ROOM_GLOBAL_ATTEMPT_SQL, [
          roomId,
          CHAT_V2_AUTH_ROOM_GLOBAL_KEY,
        ]);
        await client.query('COMMIT');
      } catch {
        await safeRollback(client);
        throw new ChatV2DatabaseError();
      } finally {
        client.release();
      }
    },

    async endRoomManually(roomId: string): Promise<EndRoomManuallyResult> {
      let client: ChatV2QueryableClient;
      try {
        client = await getPool().connect();
      } catch {
        throw new ChatV2DatabaseError();
      }

      try {
        await client.query('BEGIN');

        // Deadlock-free lock hierarchy: room_slots -> rooms -> room_seats
        await client.query(LOCK_ROOM_SLOTS_SQL);

        const roomRes = await client.query<{
          id: string;
          ended_at: Date | string | null;
        }>(LOCK_SINGLE_ROOM_SQL, [roomId]);
        const roomRow = roomRes.rows[0];
        if (!roomRow) {
          await client.query('ROLLBACK');
          return { ok: false, reason: 'ROOM_NOT_FOUND' };
        }

        const seatRes = await client.query<SeatTargetRow>(
          LOCK_ROOM_SEATS_FOR_END_SQL,
          [roomId],
        );

        const affectedTargets: ChatV2SeatChannelTarget[] = [];
        for (const seat of seatRes.rows) {
          if (seat.seat_id && seat.active_socket_id) {
            affectedTargets.push({
              seatId: seat.seat_id,
              socketGeneration: Number(seat.socket_generation),
              socketId: seat.active_socket_id,
            });
          }
        }

        const endedRes = await client.query<{ ended_at: Date | string }>(
          END_ROOM_UPDATE_SQL,
          [roomId],
        );
        const endedAt = endedRes.rows[0]?.ended_at;
        if (!endedAt) {
          throw new ChatV2DatabaseError();
        }

        await client.query(CLEAR_SLOT_BY_ROOM_SQL, [roomId]);
        await client.query(CLEAR_SEATS_BY_ROOM_SQL, [roomId]);

        await client.query('COMMIT');

        return {
          ok: true,
          roomId,
          endedAt: toIsoString(endedAt),
          affectedTargets,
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

export const chatV2RoomModel: ChatV2RoomModel = createChatV2RoomModel();
