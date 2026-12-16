import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';
import request from 'supertest';

import { createApp } from '../../src/app.js';
import { isChatDemoEnabled } from '../../src/apps/chat/chatMiddleware.js';
import type {
  ChatBroadcaster,
  ChatModel,
} from '../../src/apps/chat/chatTypes.js';
import { createAppHttpServer } from '../../src/httpServer.js';

function createFailingModel(): {
  model: ChatModel;
  getCallCount: () => number;
} {
  let calls = 0;
  const fail = async (): Promise<never> => {
    calls += 1;
    throw new Error('Model should not be called');
  };

  return {
    getCallCount: () => calls,
    model: {
      claimOrRenewSeatAndFetchHistory: fail,
      insertMessageWithSeatValidation: fail,
      fetchHistoryWithSeatValidation: fail,
      releaseSeat: fail,
      renewLeasesBatch: fail,
    },
  };
}

function createHealthyBroadcaster(): ChatBroadcaster {
  return {
    isHealthy: () => true,
    checkHealth: async () => true,
    broadcastMessage: async () => 'published',
    broadcastRoomStatus: async () => undefined,
    notifyLocalDegraded: () => undefined,
  };
}

async function listenOnEphemeralPort(
  instance: ReturnType<typeof createAppHttpServer>,
): Promise<number> {
  await new Promise<void>((resolve) => {
    instance.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = instance.httpServer.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

describe('TASK-CHAT-A: Express / EJS / Socket.IO / fail-closed gate', () => {
  it('TST-01: GET /chat and /chat/ render EJS and serve chat CSS/JS and socket.io client when enabled', async () => {
    const enabledApp = createApp({ isChatEnabled: () => true });
    const server = createAppHttpServer({
      app: enabledApp,
      isChatEnabled: () => true,
      chatModel: createFailingModel().model,
      broadcaster: createHealthyBroadcaster(),
    });

    try {
      const page = await request(server.httpServer).get('/chat');
      const aliasPage = await request(server.httpServer).get('/chat/');
      const css = await request(server.httpServer).get('/chat/chat.css');
      const js = await request(server.httpServer).get('/chat/chat.js');
      const socketClient = await request(server.httpServer).get(
        '/socket.io/socket.io.js',
      );

      assert.equal(page.status, 200);
      assert.match(page.text, /リアルタイムチャット/);
      assert.match(page.text, /href="\/"/);
      assert.match(page.text, /\/chat\/chat\.css/);
      assert.match(page.text, /\/chat\/chat\.js/);
      assert.match(page.text, /\/socket\.io\/socket\.io\.js/);
      assert.match(page.text, /data-chat-enabled="true"/);

      assert.equal(aliasPage.status, 200);
      assert.match(aliasPage.text, /リアルタイムチャット/);

      assert.equal(css.status, 200);
      assert.match(css.text, /\.chat-container/);

      assert.equal(js.status, 200);
      assert.match(js.text, /transports:\s*\['websocket'\]/);

      assert.equal(socketClient.status, 200);
      assert.match(socketClient.text, /io/);
    } finally {
      await server.close();
    }
  });

  it('TST-02: chat demo gate defaults to disabled and denies non-local/Vercel environments', () => {
    assert.equal(isChatDemoEnabled({}), false);
    assert.equal(
      isChatDemoEnabled({
        NODE_ENV: 'development',
        CHAT_DEMO_ENABLED: 'false',
      }),
      false,
    );
    assert.equal(
      isChatDemoEnabled({
        NODE_ENV: 'production',
        CHAT_DEMO_ENABLED: 'true',
      }),
      false,
    );
    assert.equal(
      isChatDemoEnabled({
        NODE_ENV: 'development',
        CHAT_DEMO_ENABLED: 'true',
        VERCEL_ENV: 'preview',
      }),
      false,
    );
    assert.equal(
      isChatDemoEnabled({
        NODE_ENV: 'development',
        CHAT_DEMO_ENABLED: 'true',
        VERCEL_ENV: 'production',
      }),
      false,
    );
    assert.equal(
      isChatDemoEnabled({
        NODE_ENV: 'development',
        CHAT_DEMO_ENABLED: 'true',
      }),
      true,
    );
  });

  it('TST-02: disabled chat returns 503 on GET /chat and rejects Socket.IO handshake before DB access', async () => {
    const { model, getCallCount } = createFailingModel();
    const server = createAppHttpServer({
      isChatEnabled: () => false,
      chatModel: model,
      broadcaster: createHealthyBroadcaster(),
    });

    try {
      const page = await request(server.httpServer).get('/chat');
      assert.equal(page.status, 503);
      assert.match(page.text, /チャット機能は現在利用できません/);
      assert.doesNotMatch(page.text, /\/socket\.io\/socket\.io\.js/);

      const port = await listenOnEphemeralPort(server);
      const client: ClientSocket = createSocketClient(
        `http://127.0.0.1:${port}`,
        {
          transports: ['websocket'],
          reconnection: false,
        },
      );

      const error = await new Promise<Error & { data?: { code?: string } }>(
        (resolve, reject) => {
          client.once('connect', () =>
            reject(new Error('Expected handshake denial')),
          );
          client.once('connect_error', (err) =>
            resolve(err as Error & { data?: { code?: string } }),
          );
        },
      );

      client.close();
      assert.equal(error.data?.code, 'DEMO_DISABLED');
      assert.equal(getCallCount(), 0);
    } finally {
      await server.close();
    }
  });

  it('TST-01: enabled local server accepts a WebSocket-only Socket.IO handshake', async () => {
    const server = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: createFailingModel().model,
      broadcaster: createHealthyBroadcaster(),
    });

    try {
      const port = await listenOnEphemeralPort(server);
      const client = createSocketClient(`http://127.0.0.1:${port}`, {
        transports: ['websocket'],
        reconnection: false,
      });

      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve());
        client.once('connect_error', reject);
      });

      assert.equal(client.connected, true);
      client.close();
    } finally {
      await server.close();
    }
  });

  it('TST-05: existing TOP, TODO, AI, 404 and JSON error contracts remain intact', async () => {
    const app = createApp({ isChatEnabled: () => false });

    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /My Express Site/);

    const todoPage = await request(app).get('/todo');
    assert.equal(todoPage.status, 200);

    const todoV2Page = await request(app).get('/todo-v2');
    assert.equal(todoV2Page.status, 200);

    const badJson = await request(app)
      .post('/api/v1/todos')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, 'BAD_REQUEST');

    const missing = await request(app).get('/does-not-exist-chat-regression');
    assert.equal(missing.status, 404);
  });

  it('TST-35 / TST-36: static security audit verifies no innerHTML, no unescaped EJS, no secrets, and no AI imports in chat files', async () => {
    const chatSourceFiles = [
      'src/apps/chat/chatTypes.ts',
      'src/apps/chat/chatMiddleware.ts',
      'src/apps/chat/chatController.ts',
      'src/apps/chat/chatRouter.ts',
      'src/apps/chat/chatModel.ts',
      'src/apps/chat/chatService.ts',
      'src/apps/chat/chatSocket.ts',
      'src/httpServer.ts',
      'public/chat/chat.js',
      'views/chat/index.ejs',
    ];

    for (const relPath of chatSourceFiles) {
      const content = await fs.readFile(
        path.join(process.cwd(), relPath),
        'utf8',
      );
      assert.doesNotMatch(
        content,
        /@google\/genai|aiService|aiV2Service|GEMINI_API_KEY/,
        `${relPath} must not reference AI/Gemini`,
      );
    }

    const browserJs = await fs.readFile(
      path.join(process.cwd(), 'public/chat/chat.js'),
      'utf8',
    );
    assert.doesNotMatch(
      browserJs,
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DATABASE_URL|GEMINI_API_KEY/,
    );

    const ejsView = await fs.readFile(
      path.join(process.cwd(), 'views/chat/index.ejs'),
      'utf8',
    );
    assert.doesNotMatch(ejsView, /<%-/);
  });
});
