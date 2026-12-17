import { chatV2MessageModel } from './chatV2MessageModel.js';
import type { ChatV2MessageServiceLike } from './chatV2Socket.js';
import {
  CHAT_V2_HISTORY_LIMIT,
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  createChatV2ErrorAck,
  type ChatV2Broadcaster,
  type ChatV2LogEntry,
  type ChatV2MessageModel,
} from './chatV2Types.js';

export type CreateChatV2MessageServiceOptions = {
  messageModel?: ChatV2MessageModel;
  broadcaster: ChatV2Broadcaster;
  isEnabled: () => boolean;
  historyLimit?: number;
  onLog?: (entry: ChatV2LogEntry) => void;
};

export function createChatV2MessageService(
  options: CreateChatV2MessageServiceOptions,
): ChatV2MessageServiceLike {
  const messageModel = options.messageModel ?? chatV2MessageModel;
  const historyLimit = options.historyLimit ?? CHAT_V2_HISTORY_LIMIT;

  return {
    async sendMessage({ seat, socketId, roomId, comment }) {
      if (!options.isEnabled()) {
        return {
          ack: createChatV2ErrorAck('DEMO_DISABLED'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }

      if (seat.roomId !== roomId) {
        return {
          ack: createChatV2ErrorAck('ROOM_MISMATCH'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }

      // Pre-commit Adapter health check (fail-closed: never write & silently drop broadcast).
      if (!options.broadcaster.isHealthy()) {
        const healthy = await options.broadcaster
          .checkHealth()
          .catch(() => false);
        if (!healthy) {
          options.broadcaster.notifyLocalDegraded([socketId], {
            roomId,
            reason: 'ADAPTER_UNAVAILABLE',
          });
          options.onLog?.({
            event: 'send_adapter_unavailable',
            roomId,
            socketId,
            errorCode: 'ADAPTER_UNAVAILABLE',
          });
          return {
            ack: createChatV2ErrorAck('ADAPTER_UNAVAILABLE'),
            seatInvalidated: false,
            roomEnded: false,
          };
        }
      }

      try {
        const inserted = await messageModel.insertMessageWithValidation({
          roomId,
          seatId: seat.seatId,
          socketId,
          socketGeneration: seat.socketGeneration,
          comment,
        });

        if (!inserted.ok) {
          const isEnded = inserted.reason === 'ROOM_ENDED';
          options.onLog?.({
            event: isEnded ? 'send_room_ended' : 'send_not_joined',
            roomId,
            socketId,
            errorCode: inserted.reason,
          });
          return {
            ack: createChatV2ErrorAck(inserted.reason),
            seatInvalidated: true,
            roomEnded: isEnded,
          };
        }

        // Broadcast strictly AFTER DB commit has succeeded.
        let delivery: 'published' | 'unconfirmed' = 'unconfirmed';
        try {
          delivery = await options.broadcaster.broadcastMessage(
            inserted.recipientTargets,
            {
              roomId,
              message: inserted.message,
            },
          );
        } catch {
          delivery = 'unconfirmed';
        }

        if (delivery === 'unconfirmed') {
          options.broadcaster.notifyLocalDegraded([socketId], {
            roomId,
            reason: 'ADAPTER_UNAVAILABLE',
          });
          options.onLog?.({
            event: 'send_broadcast_unconfirmed',
            roomId,
            socketId,
            errorCode: 'ADAPTER_UNAVAILABLE',
          });
        }

        return {
          ack: {
            ok: true,
            message: inserted.message,
            delivery,
          },
          seatInvalidated: false,
          roomEnded: false,
        };
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'send_db_error',
            roomId,
            socketId,
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ack: createChatV2ErrorAck('DB_UNAVAILABLE'),
            seatInvalidated: false,
            roomEnded: false,
          };
        }
        options.onLog?.({
          event: 'send_internal_error',
          roomId,
          socketId,
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ack: createChatV2ErrorAck('INTERNAL_ERROR'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }
    },

    async syncHistory({ seat, socketId, roomId }) {
      if (!options.isEnabled()) {
        return {
          ack: createChatV2ErrorAck('DEMO_DISABLED'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }

      if (seat.roomId !== roomId) {
        return {
          ack: createChatV2ErrorAck('ROOM_MISMATCH'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }

      try {
        const fetched = await messageModel.fetchHistoryWithValidation({
          roomId,
          seatId: seat.seatId,
          socketId,
          socketGeneration: seat.socketGeneration,
          historyLimit,
        });

        if (!fetched.ok) {
          const isEnded = fetched.reason === 'ROOM_ENDED';
          options.onLog?.({
            event: isEnded ? 'sync_room_ended' : 'sync_not_joined',
            roomId,
            socketId,
            errorCode: fetched.reason,
          });
          return {
            ack: createChatV2ErrorAck(fetched.reason),
            seatInvalidated: true,
            roomEnded: isEnded,
          };
        }

        return {
          ack: {
            ok: true,
            roomId: fetched.roomId,
            messages: fetched.messages,
            occupiedSeats: fetched.occupiedSeats,
            capacity: CHAT_V2_ROOM_CAPACITY,
            expiresAt: fetched.expiresAt,
          },
          seatInvalidated: false,
          roomEnded: false,
        };
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'sync_db_error',
            roomId,
            socketId,
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ack: createChatV2ErrorAck('DB_UNAVAILABLE'),
            seatInvalidated: false,
            roomEnded: false,
          };
        }
        options.onLog?.({
          event: 'sync_internal_error',
          roomId,
          socketId,
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ack: createChatV2ErrorAck('INTERNAL_ERROR'),
          seatInvalidated: false,
          roomEnded: false,
        };
      }
    },
  };
}
