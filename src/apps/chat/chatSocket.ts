import crypto from 'node:crypto';
import type { Server, Socket } from 'socket.io';

import {
  validateHistorySyncPayload,
  validateJoinPayload,
  validateLeavePayload,
  validateSendPayload,
} from './chatController.js';
import { createChatSocketGate, isChatDemoEnabled } from './chatMiddleware.js';
import { createChatService, type ChatService } from './chatService.js';
import {
  CHAT_RENEWAL_INTERVAL_MS,
  CHAT_ROOM_ID,
  createChatErrorAck,
  type ChatBroadcaster,
  type ChatModel,
  type ChatSeatLease,
  type LeaseRenewalRequest,
} from './chatTypes.js';

type ActiveSocketSeat = ChatSeatLease & {
  username: string;
};

type ChatSocketState = {
  connectionId: string;
  disconnected: boolean;
  seat: ActiveSocketSeat | null;
  joinPromise: Promise<void> | null;
  joinAckPromise: Promise<
    Awaited<ReturnType<ChatService['join']>>['ack']
  > | null;
};

export type AttachChatSocketOptions = {
  model: ChatModel;
  broadcaster: ChatBroadcaster;
  isEnabled?: () => boolean;
  leaseTtlSeconds?: number;
  renewalIntervalMs?: number;
  healthCheckIntervalMs?: number;
  generateToken?: () => string;
  onLog?: (entry: { event: string; socketId?: string; code?: string }) => void;
};

export type ChatSocketHandle = {
  service: ChatService;
  runRenewalTick: () => Promise<void>;
  close: () => Promise<void>;
};

function safeAck(ack: unknown, payload: unknown): void {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

function getSocketState(socket: Socket): ChatSocketState {
  const data = socket.data as { chatState?: ChatSocketState };
  if (!data.chatState) {
    data.chatState = {
      connectionId: crypto.randomUUID(),
      disconnected: false,
      seat: null,
      joinPromise: null,
      joinAckPromise: null,
    };
  }
  return data.chatState;
}

export function attachChatSocket(
  io: Server,
  options: AttachChatSocketOptions,
): ChatSocketHandle {
  const isEnabled = options.isEnabled ?? (() => isChatDemoEnabled());
  const renewalIntervalMs =
    options.renewalIntervalMs ?? CHAT_RENEWAL_INTERVAL_MS;
  const service = createChatService({
    model: options.model,
    broadcaster: options.broadcaster,
    isEnabled,
    leaseTtlSeconds: options.leaseTtlSeconds,
    generateToken: options.generateToken,
  });

  const activeSockets = new Map<string, Socket>();
  let renewalInFlight = false;

  const logEvent = (entry: {
    event: string;
    socketId?: string;
    code?: string;
  }): void => {
    options.onLog?.(entry);
  };

  async function releaseCurrentSeat(socket: Socket): Promise<void> {
    const state = getSocketState(socket);
    const seat = state.seat;
    state.seat = null;
    if (!seat) {
      return;
    }
    try {
      await socket.leave(CHAT_ROOM_ID);
    } catch {
      // Socket may already be disconnected.
    }
    await service.releaseSeat(seat);
  }

  async function evictExpiredSocket(socket: Socket): Promise<void> {
    const state = getSocketState(socket);
    state.seat = null;
    try {
      await socket.leave(CHAT_ROOM_ID);
    } catch {
      // Ignore leave error during eviction.
    }
    logEvent({
      event: 'lease_expired_evict',
      socketId: socket.id,
      code: 'NOT_JOINED',
    });
    socket.disconnect(true);
  }

  async function runRenewalTick(): Promise<void> {
    if (renewalInFlight) {
      return;
    }
    renewalInFlight = true;
    try {
      const tracked: Array<{
        socket: Socket;
        seat: ActiveSocketSeat;
      }> = [];

      for (const socket of activeSockets.values()) {
        const state = getSocketState(socket);
        if (!socket.connected || state.disconnected) {
          continue;
        }
        if (state.seat) {
          tracked.push({ socket, seat: state.seat });
        }
      }

      if (tracked.length === 0) {
        return;
      }

      const requests: LeaseRenewalRequest[] = tracked.map(({ seat }) => ({
        slotNo: seat.slotNo,
        connectionId: seat.connectionId,
        leaseToken: seat.leaseToken,
      }));

      try {
        const renewed = await service.renewInstanceLeases(requests);
        const renewedByKey = new Map(
          renewed.map((record) => [
            `${record.slotNo}:${record.connectionId}:${record.leaseToken}`,
            record,
          ]),
        );

        for (const { socket, seat } of tracked) {
          const state = getSocketState(socket);
          if (!state.seat || state.seat.leaseToken !== seat.leaseToken) {
            continue;
          }
          const key = `${seat.slotNo}:${seat.connectionId}:${seat.leaseToken}`;
          const matched = renewedByKey.get(key);
          if (matched) {
            state.seat.expiresAt = matched.expiresAt;
          } else {
            await evictExpiredSocket(socket);
          }
        }
      } catch {
        const now = Date.now();
        logEvent({ event: 'lease_renewal_failed', code: 'DB_UNAVAILABLE' });
        for (const { socket, seat } of tracked) {
          const expiresAtMs = Date.parse(seat.expiresAt);
          if (Number.isNaN(expiresAtMs) || now >= expiresAtMs) {
            await evictExpiredSocket(socket);
          }
        }
      }
    } finally {
      renewalInFlight = false;
    }
  }

  const renewalTimer = setInterval(() => {
    void runRenewalTick();
  }, renewalIntervalMs);
  renewalTimer.unref();

  let healthTimer: NodeJS.Timeout | null = null;
  if (
    options.healthCheckIntervalMs !== undefined &&
    options.healthCheckIntervalMs > 0
  ) {
    healthTimer = setInterval(() => {
      void options.broadcaster.checkHealth();
    }, options.healthCheckIntervalMs);
    healthTimer.unref();
  }

  io.use(createChatSocketGate(isEnabled));

  io.on('connection', (socket) => {
    const state = getSocketState(socket);
    activeSockets.set(socket.id, socket);
    logEvent({ event: 'connected', socketId: socket.id });

    socket.on('chat:join', (rawPayload: unknown, ack?: unknown) => {
      if (!isEnabled()) {
        safeAck(ack, createChatErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateJoinPayload(rawPayload);
      if (!validated.ok) {
        logEvent({
          event: 'join_rejected',
          socketId: socket.id,
          code: validated.error.code,
        });
        safeAck(ack, validated);
        return;
      }

      if (state.joinAckPromise) {
        void state.joinAckPromise.then((sharedAck) => {
          if (socket.connected && !state.disconnected) {
            safeAck(ack, sharedAck);
          }
        });
        return;
      }

      const runJoin = async () => {
        const outcome = await service.join({
          connectionId: state.connectionId,
          socketId: socket.id,
          username: validated.value.username,
        });

        if (!outcome.ack.ok || !outcome.seat) {
          logEvent({
            event: 'join_denied',
            socketId: socket.id,
            code: outcome.ack.ok ? 'INTERNAL_ERROR' : outcome.ack.error.code,
          });
          return outcome.ack;
        }

        if (!socket.connected || state.disconnected) {
          await service.releaseSeat(outcome.seat);
          logEvent({
            event: 'join_compensated_release',
            socketId: socket.id,
          });
          return createChatErrorAck('NOT_JOINED');
        }

        state.seat = {
          ...outcome.seat,
          username: validated.value.username,
        };
        await socket.join(CHAT_ROOM_ID);

        if (!socket.connected || state.disconnected) {
          await releaseCurrentSeat(socket);
          logEvent({
            event: 'join_post_room_compensated_release',
            socketId: socket.id,
          });
          return createChatErrorAck('NOT_JOINED');
        }

        await service.notifyJoinCommitted(
          outcome.activeSocketIds,
          outcome.ack.occupied,
        );
        logEvent({ event: 'joined', socketId: socket.id });
        return outcome.ack;
      };

      const joinAckPromise = runJoin().finally(() => {
        if (state.joinAckPromise === joinAckPromise) {
          state.joinAckPromise = null;
          state.joinPromise = null;
        }
      });

      state.joinAckPromise = joinAckPromise;
      state.joinPromise = joinAckPromise.then(() => undefined);

      void joinAckPromise.then((resultAck) => {
        if (socket.connected && !state.disconnected) {
          safeAck(ack, resultAck);
        }
      });
    });

    socket.on(
      'chat:message:send',
      async (rawPayload: unknown, ack?: unknown) => {
        if (!isEnabled()) {
          safeAck(ack, createChatErrorAck('DEMO_DISABLED'));
          return;
        }

        const validated = validateSendPayload(rawPayload);
        if (!validated.ok) {
          logEvent({
            event: 'send_rejected',
            socketId: socket.id,
            code: validated.error.code,
          });
          safeAck(ack, validated);
          return;
        }

        if (!state.seat) {
          safeAck(ack, createChatErrorAck('NOT_JOINED'));
          return;
        }

        const outcome = await service.sendMessage({
          seat: state.seat,
          socketId: socket.id,
          username: state.seat.username,
          comment: validated.value.comment,
        });

        if (outcome.seatInvalidated) {
          state.seat = null;
          try {
            await socket.leave(CHAT_ROOM_ID);
          } catch {
            // Ignore leave errors when seat is already invalidated.
          }
        } else if (outcome.expiresAt && state.seat) {
          state.seat.expiresAt = outcome.expiresAt;
        }

        if (!outcome.ack.ok) {
          logEvent({
            event: 'send_failed',
            socketId: socket.id,
            code: outcome.ack.error.code,
          });
        }

        if (socket.connected && !state.disconnected) {
          safeAck(ack, outcome.ack);
        }
      },
    );

    socket.on(
      'chat:history:sync',
      async (rawPayload: unknown, ack?: unknown) => {
        let payload = rawPayload;
        let callback = ack;
        if (typeof rawPayload === 'function' && ack === undefined) {
          payload = undefined;
          callback = rawPayload;
        }

        if (!isEnabled()) {
          safeAck(callback, createChatErrorAck('DEMO_DISABLED'));
          return;
        }

        const validated = validateHistorySyncPayload(payload);
        if (!validated.ok) {
          safeAck(callback, validated);
          return;
        }

        if (!state.seat) {
          safeAck(callback, createChatErrorAck('NOT_JOINED'));
          return;
        }

        const seatSnapshot = state.seat;
        const outcome = await service.syncHistory({
          seat: seatSnapshot,
          socketId: socket.id,
        });

        if (!socket.connected || state.disconnected) {
          await releaseCurrentSeat(socket);
          return;
        }

        if (outcome.seatInvalidated) {
          state.seat = null;
          try {
            await socket.leave(CHAT_ROOM_ID);
          } catch {
            // Ignore leave errors.
          }
        } else if (outcome.expiresAt && state.seat) {
          state.seat.expiresAt = outcome.expiresAt;
        }

        safeAck(callback, outcome.ack);
      },
    );

    socket.on('chat:leave', async (rawPayload: unknown, ack?: unknown) => {
      let payload = rawPayload;
      let callback = ack;
      if (typeof rawPayload === 'function' && ack === undefined) {
        payload = undefined;
        callback = rawPayload;
      }

      if (!isEnabled()) {
        safeAck(callback, createChatErrorAck('DEMO_DISABLED'));
        return;
      }

      const validated = validateLeavePayload(payload);
      if (!validated.ok) {
        safeAck(callback, validated);
        return;
      }

      if (state.joinPromise) {
        await state.joinPromise;
      }

      const seat = state.seat;
      state.seat = null;
      try {
        await socket.leave(CHAT_ROOM_ID);
      } catch {
        // Ignore leave errors.
      }
      const result = await service.releaseSeat(seat);
      if (socket.connected && !state.disconnected) {
        safeAck(callback, result);
      }
    });

    socket.on('disconnect', () => {
      state.disconnected = true;
      activeSockets.delete(socket.id);
      logEvent({ event: 'disconnected', socketId: socket.id });
      void releaseCurrentSeat(socket);
    });
  });

  return {
    service,
    runRenewalTick,
    async close(): Promise<void> {
      clearInterval(renewalTimer);
      if (healthTimer) {
        clearInterval(healthTimer);
        healthTimer = null;
      }
      activeSockets.clear();
    },
  };
}
