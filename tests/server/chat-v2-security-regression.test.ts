import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import request from 'supertest';

import { createApp } from '../../src/app.js';

describe('TASK-CHAT-V2-E: Static security audit and cross-feature regression (TST-CHAT-V2-39 / 40)', () => {
  it('TST-CHAT-V2-39: enforces zero AI imports, zero scryptSync, zero innerHTML, zero unescaped EJS, and zero secret leaks', async () => {
    const serverFiles = [
      'src/apps/chat_v2/chatV2Types.ts',
      'src/apps/chat_v2/chatV2Middleware.ts',
      'src/apps/chat_v2/chatV2Validator.ts',
      'src/apps/chat_v2/chatV2Crypto.ts',
      'src/apps/chat_v2/chatV2RoomModel.ts',
      'src/apps/chat_v2/chatV2SeatModel.ts',
      'src/apps/chat_v2/chatV2MessageModel.ts',
      'src/apps/chat_v2/chatV2RoomService.ts',
      'src/apps/chat_v2/chatV2SessionService.ts',
      'src/apps/chat_v2/chatV2MessageService.ts',
      'src/apps/chat_v2/chatV2Controller.ts',
      'src/apps/chat_v2/chatV2Router.ts',
      'src/apps/chat_v2/chatV2Socket.ts',
      'src/httpServer.ts',
    ];

    for (const relPath of serverFiles) {
      const content = await fs.readFile(
        path.join(process.cwd(), relPath),
        'utf8',
      );
      assert.doesNotMatch(
        content,
        /@google\/genai|aiService|aiV2Service|GEMINI_API_KEY/,
        `${relPath} must not reference AI/Gemini`,
      );
      assert.doesNotMatch(
        content,
        /\bscryptSync\b/,
        `${relPath} must never call synchronous scryptSync`,
      );
    }

    const browserFiles = [
      'public/chat_v2/state.js',
      'public/chat_v2/api.js',
      'public/chat_v2/socketClient.js',
      'public/chat_v2/renderer.js',
      'public/chat_v2/main.js',
    ];

    for (const relPath of browserFiles) {
      const content = await fs.readFile(
        path.join(process.cwd(), relPath),
        'utf8',
      );
      assert.doesNotMatch(
        content,
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
        `${relPath} must only use textContent / createElement`,
      );
      assert.doesNotMatch(
        content,
        /DATABASE_URL|CHAT_ADAPTER_DATABASE_URL|CHAT_V2_ADMIN_TOKEN|GEMINI_API_KEY|@google\/genai/,
        `${relPath} must not expose secrets or AI references`,
      );
    }

    const ejsView = await fs.readFile(
      path.join(process.cwd(), 'views/chat_v2/index.ejs'),
      'utf8',
    );
    assert.doesNotMatch(
      ejsView,
      /<%-/,
      'views/chat_v2/index.ejs must not use unescaped EJS (<%-)',
    );
  });

  it('TST-CHAT-V2-40: preserves TOP, TODO V1/V2, AI V1/V2, Chat V1, 404, and JSON error contracts', async () => {
    const app = createApp({
      isChatEnabled: () => false,
      isChatV2Enabled: () => false,
    });

    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /My Express Site/);
    assert.match(home.text, /\/chat\/v2\//);

    const todo = await request(app).get('/todo');
    assert.equal(todo.status, 200);
    const todoV2 = await request(app).get('/todo-v2');
    assert.equal(todoV2.status, 200);

    const chatV1 = await request(app).get('/chat');
    assert.equal(chatV1.status, 503);
    const chatV2 = await request(app).get('/chat/v2/');
    assert.equal(chatV2.status, 503);

    const aiPage = await request(app).get('/ai/index.html');
    assert.equal(aiPage.status, 200);
    const aiV2Page = await request(app).get('/ai/v2/index.html');
    assert.equal(aiV2Page.status, 200);

    const todoBadJson = await request(app)
      .post('/api/v1/todos')
      .set('Content-Type', 'application/json')
      .send('{invalid');
    assert.equal(todoBadJson.status, 400);
    assert.equal(todoBadJson.body.code, 'BAD_REQUEST');

    const notFound = await request(app).get('/non-existent-route-chat-v2-reg');
    assert.equal(notFound.status, 404);
  });
});
