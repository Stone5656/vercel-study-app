// src/app.ts

import express, { type Request, type Response } from 'express';

import path from 'node:path';
import { createAiRouter } from './apps/ai/aiRouter.js';
import { createAiV2Router } from './apps/ai/v2/aiV2Router.js';
import { createChatRouter } from './apps/chat/chatRouter.js';
import { createChatV2Router } from './apps/chat_v2/chatV2Router.js';
import type { ChatV2RoomService } from './apps/chat_v2/chatV2RoomService.js';
import { requirePool } from './db.js';
import {
  createTodoRouter,
  todoJsonErrorHandler,
} from './apps/todo/todoRouter.js';
import { createTodoRouterV2 } from './apps/todo/v2/todoRouterV2.js';

type Product = {
  id: number;
  name: string;
  price: number;
};

export type CreateAppOptions = {
  isChatEnabled?: () => boolean;
  isChatV2Enabled?: () => boolean;
  chatV2Environment?: NodeJS.ProcessEnv;
  chatV2RoomService?: ChatV2RoomService;
};

export function createApp(options: CreateAppOptions = {}) {
  const app = express();

  // V2 must own its guard and 16 KiB parser before shared body parsers run.
  app.use(createAiV2Router());

  // Chat V2 must own its fail-closed gate and 16 KiB JSON parser before shared express.json().
  app.use(
    createChatV2Router({
      isEnabled: options.isChatV2Enabled,
      environment: options.chatV2Environment,
      roomService: options.chatV2RoomService,
    }),
  );

  app.use(
    express.urlencoded({
      extended: true,
    }),
  );

  // AI routes must be mounted before the shared JSON parser so that their
  // dedicated 16 KiB parser can be added without changing the TODO APIs.
  app.use(createAiRouter());

  app.use(express.json());

  app.use(createTodoRouter());
  app.use(createTodoRouterV2());
  app.use(createChatRouter({ isEnabled: options.isChatEnabled }));
  app.use(todoJsonErrorHandler);

  app.use(express.static(path.join(process.cwd(), 'public')));

  app.set('view engine', 'ejs');
  app.set('views', path.join(process.cwd(), 'views'));

  app.get('/', (_req: Request, res: Response): void => {
    res.render('index', {
      title: 'Home',
    });
  });

  app.get(
    '/api/db-check',
    async (_req: Request, res: Response): Promise<void> => {
      try {
        await requirePool().query('SELECT 1 AS connection_test');
        res.status(200).json({ status: 'ok', database: 'connected' });
      } catch {
        res.status(503).json({ status: 'error', database: 'unavailable' });
      }
    },
  );

  app.get('/db-sample', async (_req: Request, res: Response): Promise<void> => {
    try {
      const result = await requirePool().query<Product>(
        'SELECT id, name, price FROM products ORDER BY id;',
      );
      res.render('db-sample', {
        title: '商品一覧',
        products: result.rows,
      });
    } catch {
      res.status(503).send('データベースを利用できません。');
    }
  });

  return app;
}

const app = createApp();

export { app };
export default app;
