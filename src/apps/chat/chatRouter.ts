import express, { type Router } from 'express';

import { createChatController } from './chatController.js';
import { isChatDemoEnabled } from './chatMiddleware.js';

export type ChatRouterOptions = {
  isEnabled?: () => boolean;
};

export function createChatRouter(options: ChatRouterOptions = {}): Router {
  const router = express.Router();
  const isEnabled = options.isEnabled ?? (() => isChatDemoEnabled());
  const controller = createChatController({ isEnabled });

  router.get('/chat', controller.renderPage);
  router.get('/chat/', controller.renderPage);

  return router;
}
