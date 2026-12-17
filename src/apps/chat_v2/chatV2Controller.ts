import type { Request, Response } from 'express';

import type { ChatV2RoomService } from './chatV2RoomService.js';
import {
  CHAT_V2_ERROR_MESSAGES,
  CHAT_V2_MAX_COMMENT_LENGTH,
  CHAT_V2_MAX_DURATION_MINUTES,
  CHAT_V2_MAX_PASSWORD_LENGTH,
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_MAX_ROOM_NAME_LENGTH,
  CHAT_V2_MAX_USERNAME_LENGTH,
  CHAT_V2_MIN_DURATION_MINUTES,
  CHAT_V2_MIN_PASSWORD_LENGTH,
  CHAT_V2_ROOM_CAPACITY,
  createChatV2ErrorAck,
} from './chatV2Types.js';
import {
  isValidChatV2RoomId,
  validateCreateRoomPayload,
} from './chatV2Validator.js';

export type ChatV2Controller = {
  renderPage: (req: Request, res: Response) => void;
  listRooms: (req: Request, res: Response) => Promise<void>;
  createRoom: (req: Request, res: Response) => Promise<void>;
  endRoomManually: (req: Request, res: Response) => Promise<void>;
};

export function createChatV2Controller(options: {
  isEnabled: () => boolean;
  roomService: ChatV2RoomService;
}): ChatV2Controller {
  return {
    renderPage(_req: Request, res: Response): void {
      const enabled = options.isEnabled();
      res.status(enabled ? 200 : 503).render('chat_v2/index', {
        title: 'リアルタイムチャット V2',
        chatV2Enabled: enabled,
        disabledMessage: CHAT_V2_ERROR_MESSAGES.DEMO_DISABLED,
        maxRooms: CHAT_V2_MAX_ROOMS,
        capacity: CHAT_V2_ROOM_CAPACITY,
        maxRoomNameLength: CHAT_V2_MAX_ROOM_NAME_LENGTH,
        minPasswordLength: CHAT_V2_MIN_PASSWORD_LENGTH,
        maxPasswordLength: CHAT_V2_MAX_PASSWORD_LENGTH,
        minDurationMinutes: CHAT_V2_MIN_DURATION_MINUTES,
        maxDurationMinutes: CHAT_V2_MAX_DURATION_MINUTES,
        maxUsernameLength: CHAT_V2_MAX_USERNAME_LENGTH,
        maxCommentLength: CHAT_V2_MAX_COMMENT_LENGTH,
      });
    },

    async listRooms(_req: Request, res: Response): Promise<void> {
      const result = await options.roomService.listActiveRooms();
      if (!result.ok) {
        res.status(result.status).json({
          ok: false,
          error: result.error,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        rooms: result.rooms,
        maxRooms: result.maxRooms,
      });
    },

    async createRoom(req: Request, res: Response): Promise<void> {
      const validated = validateCreateRoomPayload(req.body);
      if (!validated.ok) {
        const status = validated.error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 422;
        res.status(status).json(validated);
        return;
      }

      const result = await options.roomService.createRoom(validated.value);
      if (!result.ok) {
        res.status(result.status).json({
          ok: false,
          error: result.error,
        });
        return;
      }

      res.status(201).json({
        ok: true,
        room: result.room,
      });
    },

    async endRoomManually(req: Request, res: Response): Promise<void> {
      const roomId = req.params.roomId;
      if (!isValidChatV2RoomId(roomId)) {
        res
          .status(422)
          .json(createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です'));
        return;
      }

      const result = await options.roomService.endRoomManually(roomId);
      if (!result.ok) {
        res.status(result.status).json({
          ok: false,
          error: result.error,
        });
        return;
      }

      res.status(200).json({
        ok: true,
        roomId: result.roomId,
        endedAt: result.endedAt,
      });
    },
  };
}
