import crypto from 'node:crypto';

import {
  CHAT_CAPACITY,
  CHAT_HISTORY_LIMIT,
  CHAT_LEASE_TTL_SECONDS,
  CHAT_ROOM_ID,
  ChatDatabaseError,
  createChatErrorAck,
  type ChatBroadcaster,
  type ChatHistorySyncAck,
  type ChatJoinAck,
  type ChatLeaveAck,
  type ChatModel,
  type ChatSeatLease,
  type ChatSendAck,
  type LeaseRenewalRequest,
  type RenewedLeaseRecord,
} from './chatTypes.js';

export type ChatServiceOptions = {
  model: ChatModel;
  broadcaster: ChatBroadcaster;
  isEnabled: () => boolean;
  leaseTtlSeconds?: number;
  historyLimit?: number;
  generateToken?: () => string;
};

export type JoinOutcome =
  | {
      ack: Extract<ChatJoinAck, { ok: true }>;
      seat: ChatSeatLease;
      activeSocketIds: string[];
    }
  | {
      ack: Extract<ChatJoinAck, { ok: false }>;
      seat: null;
      activeSocketIds: [];
    };

export type SendOutcome = {
  ack: ChatSendAck;
  expiresAt?: string;
  seatInvalidated?: boolean;
};

export type HistorySyncOutcome = {
  ack: ChatHistorySyncAck;
  expiresAt?: string;
  seatInvalidated?: boolean;
};

export function createChatService(options: ChatServiceOptions) {
  const leaseTtlSeconds = options.leaseTtlSeconds ?? CHAT_LEASE_TTL_SECONDS;
  const historyLimit = options.historyLimit ?? CHAT_HISTORY_LIMIT;
  const generateToken = options.generateToken ?? (() => crypto.randomUUID());

  async function broadcastRoomStatusSafe(
    activeSocketIds: string[],
    occupied: number,
  ): Promise<void> {
    if (activeSocketIds.length === 0 || !options.broadcaster.isHealthy()) {
      return;
    }
    try {
      await options.broadcaster.broadcastRoomStatus(activeSocketIds, {
        occupied,
        capacity: CHAT_CAPACITY,
      });
    } catch {
      // Room status broadcast is best-effort; delivery health is tracked by broadcaster.
    }
  }

  return {
    leaseTtlSeconds,

    async join(params: {
      connectionId: string;
      socketId: string;
      username: string;
    }): Promise<JoinOutcome> {
      if (!options.isEnabled()) {
        return {
          ack: createChatErrorAck('DEMO_DISABLED'),
          seat: null,
          activeSocketIds: [],
        };
      }

      if (!options.broadcaster.isHealthy()) {
        return {
          ack: createChatErrorAck('ADAPTER_UNAVAILABLE'),
          seat: null,
          activeSocketIds: [],
        };
      }

      try {
        const result = await options.model.claimOrRenewSeatAndFetchHistory({
          roomId: CHAT_ROOM_ID,
          connectionId: params.connectionId,
          socketId: params.socketId,
          leaseToken: generateToken(),
          leaseTtlSeconds,
          historyLimit,
        });

        if (!result.ok) {
          return {
            ack: createChatErrorAck('ROOM_FULL'),
            seat: null,
            activeSocketIds: [],
          };
        }

        return {
          ack: {
            ok: true,
            roomId: CHAT_ROOM_ID,
            messages: result.messages,
            occupied: result.occupied,
            capacity: CHAT_CAPACITY,
            leaseToken: result.seat.leaseToken,
          },
          seat: result.seat,
          activeSocketIds: result.activeSocketIds,
        };
      } catch (error) {
        if (error instanceof ChatDatabaseError) {
          return {
            ack: createChatErrorAck('DB_UNAVAILABLE'),
            seat: null,
            activeSocketIds: [],
          };
        }
        return {
          ack: createChatErrorAck('INTERNAL_ERROR'),
          seat: null,
          activeSocketIds: [],
        };
      }
    },

    async notifyJoinCommitted(
      activeSocketIds: string[],
      occupied: number,
    ): Promise<void> {
      await broadcastRoomStatusSafe(activeSocketIds, occupied);
    },

    async sendMessage(params: {
      seat: ChatSeatLease | null;
      socketId: string;
      username: string;
      comment: string;
    }): Promise<SendOutcome> {
      if (!options.isEnabled()) {
        return { ack: createChatErrorAck('DEMO_DISABLED') };
      }

      if (!params.seat) {
        return { ack: createChatErrorAck('NOT_JOINED') };
      }

      if (!options.broadcaster.isHealthy()) {
        options.broadcaster.notifyLocalDegraded([params.socketId], {
          reason: 'ADAPTER_UNAVAILABLE',
        });
        return { ack: createChatErrorAck('ADAPTER_UNAVAILABLE') };
      }

      try {
        const result = await options.model.insertMessageWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: params.seat.slotNo,
          connectionId: params.seat.connectionId,
          socketId: params.socketId,
          leaseToken: params.seat.leaseToken,
          username: params.username,
          comment: params.comment,
          leaseTtlSeconds,
        });

        if (!result.ok) {
          return {
            ack: createChatErrorAck('NOT_JOINED'),
            seatInvalidated: true,
          };
        }

        const delivery = await options.broadcaster.broadcastMessage(
          result.recipientSocketIds,
          result.message,
        );

        if (delivery === 'unconfirmed') {
          options.broadcaster.notifyLocalDegraded([params.socketId], {
            reason: 'ADAPTER_UNAVAILABLE',
          });
        }

        return {
          ack: {
            ok: true,
            message: result.message,
            delivery,
          },
          expiresAt: result.expiresAt,
        };
      } catch (error) {
        if (error instanceof ChatDatabaseError) {
          return { ack: createChatErrorAck('DB_UNAVAILABLE') };
        }
        return { ack: createChatErrorAck('INTERNAL_ERROR') };
      }
    },

    async syncHistory(params: {
      seat: ChatSeatLease | null;
      socketId: string;
    }): Promise<HistorySyncOutcome> {
      if (!options.isEnabled()) {
        return { ack: createChatErrorAck('DEMO_DISABLED') };
      }

      if (!params.seat) {
        return { ack: createChatErrorAck('NOT_JOINED') };
      }

      try {
        const result = await options.model.fetchHistoryWithSeatValidation({
          roomId: CHAT_ROOM_ID,
          slotNo: params.seat.slotNo,
          connectionId: params.seat.connectionId,
          socketId: params.socketId,
          leaseToken: params.seat.leaseToken,
          leaseTtlSeconds,
          historyLimit,
        });

        if (!result.ok) {
          return {
            ack: createChatErrorAck('NOT_JOINED'),
            seatInvalidated: true,
          };
        }

        return {
          ack: {
            ok: true,
            messages: result.messages,
            occupied: result.occupied,
            capacity: CHAT_CAPACITY,
          },
          expiresAt: result.expiresAt,
        };
      } catch (error) {
        if (error instanceof ChatDatabaseError) {
          return { ack: createChatErrorAck('DB_UNAVAILABLE') };
        }
        return { ack: createChatErrorAck('INTERNAL_ERROR') };
      }
    },

    async releaseSeat(seat: ChatSeatLease | null): Promise<ChatLeaveAck> {
      if (!seat) {
        return { ok: true };
      }

      try {
        const result = await options.model.releaseSeat({
          roomId: seat.roomId,
          slotNo: seat.slotNo,
          connectionId: seat.connectionId,
          leaseToken: seat.leaseToken,
        });

        if (result.released) {
          await broadcastRoomStatusSafe(
            result.activeSocketIds,
            result.occupied,
          );
        }

        return { ok: true };
      } catch (error) {
        if (error instanceof ChatDatabaseError) {
          return createChatErrorAck('DB_UNAVAILABLE');
        }
        return createChatErrorAck('INTERNAL_ERROR');
      }
    },

    async renewInstanceLeases(
      leases: LeaseRenewalRequest[],
    ): Promise<RenewedLeaseRecord[]> {
      return options.model.renewLeasesBatch({
        roomId: CHAT_ROOM_ID,
        leases,
        leaseTtlSeconds,
      });
    },
  };
}

export type ChatService = ReturnType<typeof createChatService>;
