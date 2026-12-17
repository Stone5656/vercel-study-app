import type { Namespace, Socket } from 'socket.io';

import type { ChatV2Crypto } from './chatV2Crypto.js';
import { createChatV2SocketGate, isChatV2Enabled } from './chatV2Middleware.js';
import {
  createChatV2SessionService,
  type ChatV2SessionService,
} from './chatV2SessionService.js';
import {
  CHAT_V2_EXPIRY_SWEEP_INTERVAL_MS,
  createChatV2ErrorAck,
  formatChatV2SeatChannel,
  type ChatV2ActiveSeat,
  type ChatV2Broadcaster,
  type ChatV2HistorySyncAck,
  type ChatV2LogEntry,
  type ChatV2MessageSendAck,
  type ChatV2RoomModel,
  type ChatV2SeatModel,
} from './chatV2Types.js';
import {
  validateJoinPayload,
  validateMessageSendPayload,
  validateRejoinPayload,
  validateRoomOnlyPayload,
  validateTokenAckPayload,
} from './chatV2Validator.js';

type ChatV2SocketState = {
  disconnected: boolean;
  superseded: boolean;
  seat: ChatV2ActiveSeat | null;
  channel: string | null;
  queue: Promise<void>;
};

export type ChatV2MessageServiceLike = {
  sendMessage(params: {
    seat: ChatV2ActiveSeat;
    socketId: string;
    roomId: string;
    comment: string;
  }): Promise<{
    ack: ChatV2MessageSendAck;
    seatInvalidated: boolean;
    roomEnded: boolean;
  }>;
  syncHistory(params: {
    seat: ChatV2ActiveSeat;
    socketId: string;
    roomId: string;
  }): Promise<{
    ack: ChatV2HistorySyncAck;
    seatInvalidated: boolean;
    roomEnded: boolean;
  }>;
};

export type AttachChatV2SocketOptions = {
  roomModel?: ChatV2RoomModel;
  seatModel?: ChatV2SeatModel;
  crypto?: ChatV2Crypto;
  broadcaster: ChatV2Broadcaster;
  messageService?: ChatV2MessageServiceLike;
  isEnabled?: () => boolean;
  environment?: NodeJS.ProcessEnv;
  authWindowSeconds?: number;
  ipMaxAttempts?: number;
  roomMaxAttempts?: number;
  previousTokenGraceSeconds?: number;
  expirySweepIntervalMs?: number;
  onLog?: (entry: ChatV2LogEntry) => void;
};

export type ChatV2SocketHandle = {
  sessionService: ChatV2SessionService;
  runExpirySweep: () => Promise<void>;
  close: () => Promise<void>;
};

function safeAck(ack: unknown, payload: unknown): void {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

function getSocketState(socket: Socket): ChatV2SocketState {
  const data = socket.data as { chatV2State?: ChatV2SocketState };
  if (!data.chatV2State) {
    data.chatV2State = {
      disconnected: false,
      superseded: false,
      seat: null,
      channel: null,
      queue: Promise.resolve(),
    };
  }
  return data.chatV2State;
}

function enqueueSocketTask(
  state: ChatV2SocketState,
  work: () => Promise<void>,
): void {
  state.queue = state.queue.then(work, work).catch(() => undefined);
}

export function attachChatV2Socket(
  namespace: Namespace,
  options: AttachChatV2SocketOptions,
): ChatV2SocketHandle {
  const environment = options.environment ?? process.env;
  const isEnabled = options.isEnabled ?? (() => isChatV2Enabled(environment));
  const expirySweepIntervalMs =
    options.expirySweepIntervalMs ?? CHAT_V2_EXPIRY_SWEEP_INTERVAL_MS;

  const sessionService = createChatV2SessionService({
    roomModel: options.roomModel,
    seatModel: options.seatModel,
    crypto: options.crypto,
    broadcaster: options.broadcaster,
    isEnabled,
    authWindowSeconds: options.authWindowSeconds,
    ipMaxAttempts: options.ipMaxAttempts,
    roomMaxAttempts: options.roomMaxAttempts,
    previousTokenGraceSeconds: options.previousTokenGraceSeconds,
    onLog: options.onLog,
  });

  const activeSockets = new Map<string, Socket>();
  let sweepInFlight = false;

  async function leaveCurrentChannel(socket: Socket): Promise<void> {
    const state = getSocketState(socket);
    const channel = state.channel;
    state.channel = null;
    if (channel) {
      try {
        await socket.leave(channel);
      } catch {
        // Ignore leave errors when socket is already closing.
      }
    }
  }

  async function invalidateSocketSeat(
    socket: Socket,
    emitRoomEndedForId?: string,
  ): Promise<void> {
    const state = getSocketState(socket);
    state.seat = null;
    await leaveCurrentChannel(socket);
    if (emitRoomEndedForId && socket.connected && !state.disconnected) {
      socket.emit('chat_v2:room:ended', {
        roomId: emitRoomEndedForId,
        reason: 'expired',
      });
    }
  }

  async function runExpirySweep(): Promise<void> {
    if (sweepInFlight) {
      return;
    }
    sweepInFlight = true;
    try {
      const now = Date.now();
      for (const socket of activeSockets.values()) {
        const state = getSocketState(socket);
        const seat = state.seat;
        if (!seat || state.disconnected || !socket.connected) {
          continue;
        }
        const expiresAtMs = Date.parse(seat.expiresAt);
        if (!Number.isNaN(expiresAtMs) && now >= expiresAtMs) {
          options.onLog?.({
            event: 'room_expired_evict',
            roomId: seat.roomId,
            socketId: socket.id,
          });
          await invalidateSocketSeat(socket, seat.roomId);
        }
      }
    } finally {
      sweepInFlight = false;
    }
  }

  let expiryTimer: NodeJS.Timeout | null = null;
  if (expirySweepIntervalMs > 0) {
    expiryTimer = setInterval(() => {
      void runExpirySweep();
    }, expirySweepIntervalMs);
    expiryTimer.unref();
  }

  namespace.use(createChatV2SocketGate(isEnabled, environment));

  namespace.on('connection', (socket) => {
    const state = getSocketState(socket);
    activeSockets.set(socket.id, socket);
    options.onLog?.({ event: 'v2_connected', socketId: socket.id });

    socket.on('chat_v2:join', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateJoinPayload(rawPayload);
      if (!validated.ok) {
        options.onLog?.({
          event: 'join_rejected',
          socketId: socket.id,
          errorCode: validated.error.code,
        });
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        if (!socket.connected || state.disconnected) {
          return;
        }

        const previousSeat = state.seat;
        const outcome = await sessionService.joinRoom({
          roomId: validated.value.roomId,
          username: validated.value.username,
          password: validated.value.password,
          socketId: socket.id,
          clientAddress: socket.handshake.address,
          currentSeat: previousSeat,
        });

        if (!outcome.ack.ok || !outcome.seat) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, outcome.ack);
          }
          return;
        }

        // If the socket disconnected before we could deliver the rejoinToken ack,
        // release the newly claimed seat so it does not leak permanently.
        if (!socket.connected || state.disconnected) {
          await leaveCurrentChannel(socket);
          state.seat = null;
          await sessionService.leaveRoom({
            seat: outcome.seat,
            socketId: socket.id,
          });
          options.onLog?.({
            event: 'join_compensated_release',
            roomId: outcome.seat.roomId,
            socketId: socket.id,
          });
          return;
        }

        await leaveCurrentChannel(socket);
        const nextChannel = formatChatV2SeatChannel(
          outcome.seat.seatId,
          outcome.seat.socketGeneration,
        );
        state.seat = outcome.seat;
        state.channel = nextChannel;
        await socket.join(nextChannel);

        if (!socket.connected || state.disconnected) {
          const seatToRelease = state.seat;
          state.seat = null;
          await leaveCurrentChannel(socket);
          await sessionService.leaveRoom({
            seat: seatToRelease,
            socketId: socket.id,
          });
          return;
        }

        safeAck(ack, outcome.ack);
        await sessionService.notifyRoomStatus(outcome.activeTargets, {
          roomId: outcome.ack.room.id,
          occupiedSeats: outcome.ack.room.occupiedSeats,
          expiresAt: outcome.ack.room.expiresAt,
        });
      });
    });

    socket.on('chat_v2:rejoin', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateRejoinPayload(rawPayload);
      if (!validated.ok) {
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        if (!socket.connected || state.disconnected) {
          return;
        }

        const outcome = await sessionService.rejoinRoom({
          roomId: validated.value.roomId,
          rejoinToken: validated.value.rejoinToken,
          socketId: socket.id,
          currentSeat: state.seat,
        });

        if (!outcome.ack.ok || !outcome.seat) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, outcome.ack);
          }
          return;
        }

        if (outcome.supersededTarget) {
          // Clear in-memory state if superseded socket lives on this same process.
          const localOld = activeSockets.get(outcome.supersededTarget.socketId);
          if (localOld) {
            const oldState = getSocketState(localOld);
            oldState.superseded = true;
            oldState.seat = null;
            oldState.channel = null;
          }
          await sessionService.notifySuperseded(
            outcome.supersededTarget,
            outcome.seat.roomId,
          );
        }

        // If this socket was itself superseded or disconnected mid-rejoin, do not join the channel.
        if (!socket.connected || state.disconnected || state.superseded) {
          if (!state.superseded) {
            await sessionService.disconnectSocket({
              seat: outcome.seat,
              socketId: socket.id,
            });
          }
          return;
        }

        await leaveCurrentChannel(socket);
        const nextChannel = formatChatV2SeatChannel(
          outcome.seat.seatId,
          outcome.seat.socketGeneration,
        );
        state.seat = outcome.seat;
        state.channel = nextChannel;
        await socket.join(nextChannel);

        if (!socket.connected || state.disconnected) {
          const seatToDisconnect = state.seat;
          state.seat = null;
          await leaveCurrentChannel(socket);
          await sessionService.disconnectSocket({
            seat: seatToDisconnect,
            socketId: socket.id,
          });
          return;
        }

        safeAck(ack, outcome.ack);
        await sessionService.notifyRoomStatus(outcome.activeTargets, {
          roomId: outcome.ack.room.id,
          occupiedSeats: outcome.ack.room.occupiedSeats,
          expiresAt: outcome.ack.room.expiresAt,
        });
      });
    });

    socket.on('chat_v2:token:ack', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateTokenAckPayload(rawPayload);
      if (!validated.ok) {
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        const result = await sessionService.acknowledgeToken({
          roomId: validated.value.roomId,
          socketGeneration: validated.value.socketGeneration,
          seat: state.seat,
          socketId: socket.id,
        });
        if (socket.connected && !state.disconnected) {
          safeAck(ack, result);
        }
      });
    });

    socket.on('chat_v2:leave', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateRoomOnlyPayload(rawPayload);
      if (!validated.ok) {
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        const seat = state.seat;
        if (!seat) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, { ok: true });
          }
          return;
        }

        if (seat.roomId !== validated.value.roomId) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('ROOM_MISMATCH'));
          }
          return;
        }

        state.seat = null;
        await leaveCurrentChannel(socket);
        const result = await sessionService.leaveRoom({
          seat,
          socketId: socket.id,
        });
        if (socket.connected && !state.disconnected) {
          safeAck(ack, result);
        }
      });
    });

    socket.on('chat_v2:message:send', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateMessageSendPayload(rawPayload);
      if (!validated.ok) {
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        if (!state.seat) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('NOT_JOINED'));
          }
          return;
        }
        if (state.seat.roomId !== validated.value.roomId) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('ROOM_MISMATCH'));
          }
          return;
        }
        if (!options.messageService) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('INTERNAL_ERROR'));
          }
          return;
        }

        const outcome = await options.messageService.sendMessage({
          seat: state.seat,
          socketId: socket.id,
          roomId: validated.value.roomId,
          comment: validated.value.comment,
        });

        if (outcome.seatInvalidated) {
          await invalidateSocketSeat(
            socket,
            outcome.roomEnded ? validated.value.roomId : undefined,
          );
        }

        if (socket.connected && !state.disconnected) {
          safeAck(ack, outcome.ack);
        }
      });
    });

    socket.on('chat_v2:history:sync', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatV2ErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateRoomOnlyPayload(rawPayload);
      if (!validated.ok) {
        safeAck(ack, validated);
        return;
      }

      enqueueSocketTask(state, async () => {
        if (!state.seat) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('NOT_JOINED'));
          }
          return;
        }
        if (state.seat.roomId !== validated.value.roomId) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('ROOM_MISMATCH'));
          }
          return;
        }
        if (!options.messageService) {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, createChatV2ErrorAck('INTERNAL_ERROR'));
          }
          return;
        }

        const outcome = await options.messageService.syncHistory({
          seat: state.seat,
          socketId: socket.id,
          roomId: validated.value.roomId,
        });

        if (outcome.seatInvalidated) {
          await invalidateSocketSeat(
            socket,
            outcome.roomEnded ? validated.value.roomId : undefined,
          );
        }

        if (socket.connected && !state.disconnected) {
          safeAck(ack, outcome.ack);
        }
      });
    });

    socket.on('disconnect', () => {
      state.disconnected = true;
      activeSockets.delete(socket.id);
      options.onLog?.({ event: 'v2_disconnected', socketId: socket.id });

      // Wait for any in-flight queue item, then preserve persistent seat (active_socket_id = NULL only).
      enqueueSocketTask(state, async () => {
        const seat = state.seat;
        state.seat = null;
        state.channel = null;
        if (seat) {
          await sessionService.disconnectSocket({
            seat,
            socketId: socket.id,
          });
        }
      });
    });
  });

  return {
    sessionService,
    runExpirySweep,
    async close(): Promise<void> {
      if (expiryTimer) {
        clearInterval(expiryTimer);
        expiryTimer = null;
      }
      activeSockets.clear();
    },
  };
}
