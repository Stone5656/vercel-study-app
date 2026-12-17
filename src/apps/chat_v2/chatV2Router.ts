import express, { type Router } from 'express';

import { createChatV2Controller } from './chatV2Controller.js';
import {
  chatV2JsonErrorHandler,
  chatV2JsonParser,
  createChatV2AdminGuard,
  createChatV2ApiGate,
  createChatV2OriginGuard,
  isChatV2Enabled,
  requireChatV2Json,
} from './chatV2Middleware.js';
import {
  createChatV2RoomService,
  type ChatV2RoomService,
} from './chatV2RoomService.js';

export type ChatV2RouterOptions = {
  isEnabled?: () => boolean;
  environment?: NodeJS.ProcessEnv;
  roomService?: ChatV2RoomService;
};

export function createChatV2Router(options: ChatV2RouterOptions = {}): Router {
  const router = express.Router();
  const environment = options.environment ?? process.env;
  const isEnabled = options.isEnabled ?? (() => isChatV2Enabled(environment));
  const roomService = options.roomService ?? createChatV2RoomService();

  const controller = createChatV2Controller({
    isEnabled,
    roomService,
  });

  const apiGate = createChatV2ApiGate(isEnabled);
  const originGuard = createChatV2OriginGuard(environment);
  const adminGuard = createChatV2AdminGuard(environment);

  router.get('/chat/v2', controller.renderPage);
  router.get('/chat/v2/', controller.renderPage);

  router.get('/api/chat/v2/rooms', apiGate, controller.listRooms);
  router.post(
    '/api/chat/v2/rooms',
    apiGate,
    originGuard,
    requireChatV2Json,
    chatV2JsonParser,
    chatV2JsonErrorHandler,
    controller.createRoom,
  );

  router.post(
    '/api/chat/v2/admin/rooms/:roomId/end',
    apiGate,
    adminGuard,
    chatV2JsonParser,
    chatV2JsonErrorHandler,
    controller.endRoomManually,
  );

  return router;
}
