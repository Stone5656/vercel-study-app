import { chatV2Crypto, type ChatV2Crypto } from './chatV2Crypto.js';
import { chatV2RoomModel } from './chatV2RoomModel.js';
import {
  CHAT_V2_MAX_ROOMS,
  ChatV2DatabaseError,
  ChatV2ServiceBusyError,
  createChatV2ErrorAck,
  type ChatV2Broadcaster,
  type ChatV2ErrorAck,
  type ChatV2LogEntry,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
} from './chatV2Types.js';

export type ListRoomsServiceResult =
  | {
      ok: true;
      rooms: ChatV2RoomSummary[];
      maxRooms: typeof CHAT_V2_MAX_ROOMS;
    }
  | (ChatV2ErrorAck & { status: number });

export type CreateRoomServiceResult =
  | {
      ok: true;
      room: ChatV2RoomSummary;
    }
  | (ChatV2ErrorAck & { status: number });

export type EndRoomServiceResult =
  | {
      ok: true;
      roomId: string;
      endedAt: string;
    }
  | (ChatV2ErrorAck & { status: number });

export type ChatV2RoomService = {
  listActiveRooms(): Promise<ListRoomsServiceResult>;
  createRoom(params: {
    name: string;
    password: string;
    durationMinutes: number;
  }): Promise<CreateRoomServiceResult>;
  endRoomManually(roomId: string): Promise<EndRoomServiceResult>;
};

export type CreateChatV2RoomServiceOptions = {
  roomModel?: ChatV2RoomModel;
  crypto?: ChatV2Crypto;
  getBroadcaster?: () => ChatV2Broadcaster | null;
  onLog?: (entry: ChatV2LogEntry) => void;
};

export function createChatV2RoomService(
  options: CreateChatV2RoomServiceOptions = {},
): ChatV2RoomService {
  const roomModel = options.roomModel ?? chatV2RoomModel;
  const cryptoHelper = options.crypto ?? chatV2Crypto;

  return {
    async listActiveRooms(): Promise<ListRoomsServiceResult> {
      try {
        const rooms = await roomModel.listActiveRooms();
        return {
          ok: true,
          rooms,
          maxRooms: CHAT_V2_MAX_ROOMS,
        };
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'rooms_list_db_error',
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ...createChatV2ErrorAck('DB_UNAVAILABLE'),
            status: 503,
          };
        }
        options.onLog?.({
          event: 'rooms_list_internal_error',
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ...createChatV2ErrorAck('INTERNAL_ERROR'),
          status: 500,
        };
      }
    },

    async createRoom({
      name,
      password,
      durationMinutes,
    }): Promise<CreateRoomServiceResult> {
      try {
        const passwordHash = await cryptoHelper.hashPassword(password);
        const result = await roomModel.createRoomWithinLimit({
          name,
          passwordHash,
          durationMinutes,
        });

        if (!result.ok) {
          options.onLog?.({
            event: 'room_create_limit_reached',
            errorCode: 'ROOM_LIMIT_REACHED',
          });
          return {
            ...createChatV2ErrorAck('ROOM_LIMIT_REACHED'),
            status: 409,
          };
        }

        options.onLog?.({
          event: 'room_created',
          roomId: result.room.id,
        });
        return {
          ok: true,
          room: result.room,
        };
      } catch (error) {
        if (error instanceof ChatV2ServiceBusyError) {
          options.onLog?.({
            event: 'room_create_busy',
            errorCode: 'SERVICE_BUSY',
          });
          return {
            ...createChatV2ErrorAck('SERVICE_BUSY'),
            status: 503,
          };
        }
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'room_create_db_error',
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ...createChatV2ErrorAck('DB_UNAVAILABLE'),
            status: 503,
          };
        }
        options.onLog?.({
          event: 'room_create_internal_error',
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ...createChatV2ErrorAck('INTERNAL_ERROR'),
          status: 500,
        };
      }
    },

    async endRoomManually(roomId: string): Promise<EndRoomServiceResult> {
      try {
        const result = await roomModel.endRoomManually(roomId);
        if (!result.ok) {
          options.onLog?.({
            event: 'room_end_not_found',
            roomId,
            errorCode: 'ROOM_NOT_FOUND',
          });
          return {
            ...createChatV2ErrorAck('ROOM_NOT_FOUND'),
            status: 404,
          };
        }

        const broadcaster = options.getBroadcaster?.() ?? null;
        if (broadcaster && result.affectedTargets.length > 0) {
          await broadcaster
            .broadcastRoomEnded(result.affectedTargets, {
              roomId: result.roomId,
              reason: 'manual_admin',
            })
            .catch(() => undefined);
        }

        options.onLog?.({
          event: 'room_ended_manual_admin',
          roomId: result.roomId,
        });
        return {
          ok: true,
          roomId: result.roomId,
          endedAt: result.endedAt,
        };
      } catch (error) {
        if (error instanceof ChatV2DatabaseError) {
          options.onLog?.({
            event: 'room_end_db_error',
            roomId,
            errorCode: 'DB_UNAVAILABLE',
          });
          return {
            ...createChatV2ErrorAck('DB_UNAVAILABLE'),
            status: 503,
          };
        }
        options.onLog?.({
          event: 'room_end_internal_error',
          roomId,
          errorCode: 'INTERNAL_ERROR',
        });
        return {
          ...createChatV2ErrorAck('INTERNAL_ERROR'),
          status: 500,
        };
      }
    },
  };
}
