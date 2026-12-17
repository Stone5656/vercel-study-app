import crypto from 'node:crypto';

import { chatV2Crypto, type ChatV2Crypto } from './chatV2Crypto.js';
import { chatV2RoomModel } from './chatV2RoomModel.js';
import { chatV2SeatModel } from './chatV2SeatModel.js';
import {
  CHAT_V2_AUTH_IP_MAX_ATTEMPTS,
  CHAT_V2_AUTH_ROOM_MAX_ATTEMPTS,
  CHAT_V2_AUTH_WINDOW_SECONDS,
  CHAT_V2_HISTORY_LIMIT,
  CHAT_V2_PREVIOUS_TOKEN_GRACE_SECONDS,
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  ChatV2ServiceBusyError,
  createChatV2ErrorAck,
  type ChatV2ActiveSeat,
  type ChatV2Broadcaster,
  type ChatV2JoinAck,
  type ChatV2LeaveAck,
  type ChatV2LogEntry,
  type ChatV2RejoinAck,
  type ChatV2RoomModel,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
  type ChatV2TokenAckResponse,
} from './chatV2Types.js';

export type JoinRoomOutcome = {
  ack: ChatV2JoinAck;
  seat?: ChatV2ActiveSeat;
  activeTargets: ChatV2SeatChannelTarget[];
};

export type RejoinRoomOutcome = {
  ack: ChatV2RejoinAck;
  seat?: ChatV2ActiveSeat;
  activeTargets: ChatV2SeatChannelTarget[];
  supersededTarget: ChatV2SeatChannelTarget | null;
};

export type ChatV2SessionService = {
  joinRoom(params: {
    roomId: string;
    username: string;
    password: string;
    socketId: string;
    clientAddress: string | undefined;
    currentSeat: ChatV2ActiveSeat | null;
  }): Promise<JoinRoomOutcome>;
  rejoinRoom(params: {
    roomId: string;
    rejoinToken: string;
    socketId: string;
    currentSeat: ChatV2ActiveSeat | null;
  }): Promise<RejoinRoomOutcome>;
  acknowledgeToken(params: {
    roomId: string;
    socketGeneration: number;
    seat: ChatV2ActiveSeat | null;
    socketId: string;
  }): Promise<ChatV2TokenAckResponse>;
  leaveRoom(params: {
    seat: ChatV2ActiveSeat | null;
    socketId: string;
  }): Promise<ChatV2LeaveAck>;
  disconnectSocket(params: {
    seat: ChatV2ActiveSeat | null;
    socketId: string;
  }): Promise<void>;
  notifyRoomStatus(
    targets: ChatV2SeatChannelTarget[],
    params: { roomId: string; occupiedSeats: number; expiresAt: string },
  ): Promise<void>;
  notifySuperseded(
    target: ChatV2SeatChannelTarget,
    roomId: string,
  ): Promise<void>;
};

export type CreateChatV2SessionServiceOptions = {
  roomModel?: ChatV2RoomModel;
  seatModel?: ChatV2SeatModel;
  crypto?: ChatV2Crypto;
  broadcaster: ChatV2Broadcaster;
  isEnabled: () => boolean;
  authWindowSeconds?: number;
  ipMaxAttempts?: number;
  roomMaxAttempts?: number;
  previousTokenGraceSeconds?: number;
  historyLimit?: number;
  onLog?: (entry: ChatV2LogEntry) => void;
};

export function createChatV2SessionService(
  options: CreateChatV2SessionServiceOptions,
): ChatV2SessionService {
  const roomModel = options.roomModel ?? chatV2RoomModel;
  const seatModel = options.seatModel ?? chatV2SeatModel;
  const cryptoHelper = options.crypto ?? chatV2Crypto;
  const authWindowSeconds =
    options.authWindowSeconds ?? CHAT_V2_AUTH_WINDOW_SECONDS;
  const ipMaxAttempts = options.ipMaxAttempts ?? CHAT_V2_AUTH_IP_MAX_ATTEMPTS;
  const roomMaxAttempts =
    options.roomMaxAttempts ?? CHAT_V2_AUTH_ROOM_MAX_ATTEMPTS;
  const previousTokenGraceSeconds =
    options.previousTokenGraceSeconds ?? CHAT_V2_PREVIOUS_TOKEN_GRACE_SECONDS;
  const historyLimit = options.historyLimit ?? CHAT_V2_HISTORY_LIMIT;

  async function releasePreviousSeatIfAny(
    currentSeat: ChatV2ActiveSeat | null,
    socketId: string,
    targetRoomId?: string,
  ): Promise<void> {
    if (currentSeat) {
      const released = await seatModel.releaseSeatExplicit({
        roomId: currentSeat.roomId,
        seatId: currentSeat.seatId,
        socketId,
        socketGeneration: currentSeat.socketGeneration,
      });
      if (
        released.released &&
        released.isRoomActive &&
        released.expiresAt &&
        released.activeTargets.length > 0
      ) {
        await options.broadcaster
          .broadcastRoomStatus(released.activeTargets, {
            roomId: released.roomId,
            occupiedSeats: released.occupiedSeats,
            capacity: CHAT_V2_ROOM_CAPACITY,
            expiresAt: released.expiresAt,
          })
          .catch(() => undefined);
      }
      return;
    }

    // Also guard against DB-side lingering active_socket_id on another room.
    const orphan = await seatModel.releaseSeatBySocketId(socketId);
    if (
      orphan &&
      orphan.released &&
      orphan.roomId !== targetRoomId &&
      orphan.isRoomActive &&
      orphan.expiresAt &&
      orphan.activeTargets.length > 0
    ) {
      await options.broadcaster
        .broadcastRoomStatus(orphan.activeTargets, {
          roomId: orphan.roomId,
          occupiedSeats: orphan.occupiedSeats,
          capacity: CHAT_V2_ROOM_CAPACITY,
          expiresAt: orphan.expiresAt,
        })
        .catch(() => undefined);
    }
  }

  return {
    async joinRoom({
      roomId,
      username,
      password,
      socketId,
      clientAddress,
      currentSeat,
    }): Promise<JoinRoomOutcome> {
      if (!options.isEnabled()) {
        return {
          ack: createChatV2ErrorAck('DEMO_DISABLED'),
          activeTargets: [],
        };
      }

      if (!options.broadcaster.isHealthy()) {
        const healthy = await options.broadcaster
          .checkHealth()
          .catch(() => false);
        if (!healthy) {
          options.onLog?.({
            event: 'join_adapter_unavailable',
            roomId,
            socketId,
            errorCode: 'ADAPTER_UNAVAILABLE',
          });
          return {
            ack: createChatV2ErrorAck('ADAPTER_UNAVAILABLE'),
            activeTargets: [],
          };
        }
      }

      try {
        const room = await roomModel.getRoomForAuth(roomId);
        if (!room) {
          return {
            ack: createChatV2ErrorAck('ROOM_NOT_FOUND'),
            activeTargets: [],
          };
        }
        if (!room.isActive) {
          return {
            ack: createChatV2ErrorAck('ROOM_ENDED'),
            activeTargets: [],
          };
        }

        const clientKeyHash = cryptoHelper.hashClientAddress(clientAddress);
        const reserved = await roomModel.reserveAuthAttempt({
          roomId,
          clientKeyHash,
          windowSeconds: authWindowSeconds,
          ipMaxAttempts,
          roomMaxAttempts,
        });

        if (!reserved.ok) {
          options.onLog?.({
            event: 'join_rate_limited',
            roomId,
            socketId,
            errorCode: 'RATE_LIMITED',
          });
          return {
            ack: createChatV2ErrorAck('RATE_LIMITED'),
            activeTargets: [],
          };
        }

        const passwordMatches = await cryptoHelper.verifyPassword(
          password,
          room.passwordHash,
        );
        if (!passwordMatches) {
          await roomModel
            .markAuthLockedIfNeeded({
              roomId,
              clientKeyHash,
              windowSeconds: authWindowSeconds,
              ipMaxAttempts,
              roomMaxAttempts,
            })
            .catch(() => undefined);

          options.onLog?.({
            event: 'join_invalid_password',
            roomId,
            socketId,
            errorCode: 'INVALID_PASSWORD',
          });
          return {
            ack: createChatV2ErrorAck('INVALID_PASSWORD'),
            activeTargets: [],
          };
        }

        await roomModel
          .resetClientAuthAttempts({ roomId, clientKeyHash })
          .catch(() => undefined);

        // Enforce 1-tab-1-room constraint before claiming new seat.
        await releasePreviousSeatIfAny(currentSeat, socketId, roomId);

        const seatId = crypto.randomUUID();
        const rejoinToken = cryptoHelper.generateRejoinToken();
        const rejoinTokenHash = cryptoHelper.hashRejoinToken(rejoinToken);

        const claimed = await seatModel.claimSeatAndFetchHistory({
          roomId,
          username,
          socketId,
          seatId,
          rejoinTokenHash,
          historyLimit,
        });

        if (!claimed.ok) {
          options.onLog?.({
            event: 'join_denied',
            roomId,
            socketId,
            errorCode: claimed.reason,
          });
          return {
            ack: createChatV2ErrorAck(claimed.reason),
            activeTargets: [],
          };
        }

        options.onLog?.({
          event: 'joined',
          roomId,
          socketId,
        });

        return {
          ack: {
            ok: true,
            room: claimed.room,
            seatNo: claimed.seat.seatNo,
            seatId: claimed.seat.seatId,
            rejoinToken,
            socketGeneration: claimed.seat.socketGeneration,
            messages: claimed.messages,
          },
          seat: claimed.seat,
          activeTargets: claimed.activeTargets,
        };
      } catch (error) {
        if (error instanceof ChatV2ServiceBusyError) {
          options.onLog?.({
            event: 'join_service_busy',
            roomId,
            socketId,
            errorCode: 'SERVICE_BUSY',
          });
          return {
            ack: createChatV2ErrorAck('SERVICE_BUSY'),
            activeTargets: [],
          };
        }
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'join_db_error',
            roomId,
            socketId,
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ack: createChatV2ErrorAck('DB_UNAVAILABLE'),
            activeTargets: [],
          };
        }
        options.onLog?.({
          event: 'join_internal_error',
          roomId,
          socketId,
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ack: createChatV2ErrorAck('INTERNAL_ERROR'),
          activeTargets: [],
        };
      }
    },

    async rejoinRoom({
      roomId,
      rejoinToken,
      socketId,
      currentSeat,
    }): Promise<RejoinRoomOutcome> {
      if (!options.isEnabled()) {
        return {
          ack: createChatV2ErrorAck('DEMO_DISABLED'),
          activeTargets: [],
          supersededTarget: null,
        };
      }

      if (!options.broadcaster.isHealthy()) {
        const healthy = await options.broadcaster
          .checkHealth()
          .catch(() => false);
        if (!healthy) {
          return {
            ack: createChatV2ErrorAck('ADAPTER_UNAVAILABLE'),
            activeTargets: [],
            supersededTarget: null,
          };
        }
      }

      try {
        // Release any seat in a different room first to honor 1-tab-1-room.
        if (currentSeat && currentSeat.roomId !== roomId) {
          await releasePreviousSeatIfAny(currentSeat, socketId, roomId);
        }

        const tokenHash = cryptoHelper.hashRejoinToken(rejoinToken);
        const newToken = cryptoHelper.generateRejoinToken();
        const newTokenHash = cryptoHelper.hashRejoinToken(newToken);

        const rejoined = await seatModel.rejoinSeatAndFetchHistory({
          roomId,
          tokenHash,
          newTokenHash,
          socketId,
          graceSeconds: previousTokenGraceSeconds,
          historyLimit,
        });

        if (!rejoined.ok) {
          options.onLog?.({
            event: 'rejoin_denied',
            roomId,
            socketId,
            errorCode: rejoined.reason,
          });
          return {
            ack: createChatV2ErrorAck(rejoined.reason),
            activeTargets: [],
            supersededTarget: null,
          };
        }

        options.onLog?.({
          event: rejoined.usedPreviousTokenGrace
            ? 'rejoined_grace_recovery'
            : 'rejoined',
          roomId,
          socketId,
        });

        return {
          ack: {
            ok: true,
            room: rejoined.room,
            seatNo: rejoined.seat.seatNo,
            seatId: rejoined.seat.seatId,
            rejoinToken: newToken,
            socketGeneration: rejoined.seat.socketGeneration,
            messages: rejoined.messages,
          },
          seat: rejoined.seat,
          activeTargets: rejoined.activeTargets,
          supersededTarget: rejoined.supersededTarget,
        };
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          return {
            ack: createChatV2ErrorAck('DB_UNAVAILABLE'),
            activeTargets: [],
            supersededTarget: null,
          };
        }
        return {
          ack: createChatV2ErrorAck('INTERNAL_ERROR'),
          activeTargets: [],
          supersededTarget: null,
        };
      }
    },

    async acknowledgeToken({
      roomId,
      socketGeneration,
      seat,
      socketId,
    }): Promise<ChatV2TokenAckResponse> {
      if (!options.isEnabled()) {
        return createChatV2ErrorAck('DEMO_DISABLED');
      }
      if (
        !seat ||
        seat.roomId !== roomId ||
        seat.socketGeneration !== socketGeneration
      ) {
        return { ok: true };
      }

      try {
        await seatModel.acknowledgeTokenRotation({
          roomId,
          seatId: seat.seatId,
          socketId,
          socketGeneration,
        });
        return { ok: true };
      } catch {
        return createChatV2ErrorAck('DB_UNAVAILABLE');
      }
    },

    async leaveRoom({ seat, socketId }): Promise<ChatV2LeaveAck> {
      if (!options.isEnabled()) {
        return createChatV2ErrorAck('DEMO_DISABLED');
      }
      if (!seat) {
        return { ok: true };
      }

      try {
        const result = await seatModel.releaseSeatExplicit({
          roomId: seat.roomId,
          seatId: seat.seatId,
          socketId,
          socketGeneration: seat.socketGeneration,
        });

        if (
          result.released &&
          result.isRoomActive &&
          result.expiresAt &&
          result.activeTargets.length > 0
        ) {
          await options.broadcaster
            .broadcastRoomStatus(result.activeTargets, {
              roomId: result.roomId,
              occupiedSeats: result.occupiedSeats,
              capacity: CHAT_V2_ROOM_CAPACITY,
              expiresAt: result.expiresAt,
            })
            .catch(() => undefined);
        }

        options.onLog?.({
          event: 'left_explicit',
          roomId: seat.roomId,
          socketId,
        });
        return { ok: true };
      } catch {
        return createChatV2ErrorAck('DB_UNAVAILABLE');
      }
    },

    async disconnectSocket({ seat, socketId }): Promise<void> {
      if (!seat) {
        return;
      }
      try {
        await seatModel.markSocketDisconnected({
          roomId: seat.roomId,
          seatId: seat.seatId,
          socketId,
          socketGeneration: seat.socketGeneration,
        });
        options.onLog?.({
          event: 'disconnected_seat_preserved',
          roomId: seat.roomId,
          socketId,
        });
      } catch {
        options.onLog?.({
          event: 'disconnect_update_failed',
          roomId: seat.roomId,
          socketId,
          errorCode: 'DB_UNAVAILABLE',
        });
      }
    },

    async notifyRoomStatus(targets, { roomId, occupiedSeats, expiresAt }) {
      if (targets.length === 0) {
        return;
      }
      await options.broadcaster
        .broadcastRoomStatus(targets, {
          roomId,
          occupiedSeats,
          capacity: CHAT_V2_ROOM_CAPACITY,
          expiresAt,
        })
        .catch(() => undefined);
    },

    async notifySuperseded(target, roomId) {
      await options.broadcaster
        .notifySuperseded(target, {
          roomId,
          reason: 'RECONNECTED_ELSEWHERE',
        })
        .catch(() => undefined);
    },
  };
}
