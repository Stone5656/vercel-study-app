import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import request from 'supertest';

import { createApp } from '../../src/app.js';
import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import {
  isAllowedChatV2Origin,
  isChatV2Enabled,
} from '../../src/apps/chat_v2/chatV2Middleware.js';
import { createChatV2RoomService } from '../../src/apps/chat_v2/chatV2RoomService.js';
import {
  CHAT_V2_MAX_ROOMS,
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  ChatV2ServiceBusyError,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
} from '../../src/apps/chat_v2/chatV2Types.js';

function createInMemoryRoomModel(): {
  model: ChatV2RoomModel;
  rooms: Map<string, ChatV2RoomSummary & { passwordHash: string }>;
  getCreateCalls: () => number;
} {
  const rooms = new Map<string, ChatV2RoomSummary & { passwordHash: string }>();
  let createCalls = 0;

  const model: ChatV2RoomModel = {
    async listActiveRooms() {
      return Array.from(rooms.values()).map((r) => ({
        id: r.id,
        name: r.name,
        durationMinutes: r.durationMinutes,
        occupiedSeats: r.occupiedSeats,
        capacity: r.capacity,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      }));
    },
    async createRoomWithinLimit({ name, passwordHash, durationMinutes }) {
      createCalls += 1;
      if (rooms.size >= CHAT_V2_MAX_ROOMS) {
        return { ok: false, reason: 'ROOM_LIMIT_REACHED' };
      }
      const id = crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + durationMinutes * 60_000);
      const record: ChatV2RoomSummary & { passwordHash: string } = {
        id,
        name,
        durationMinutes,
        occupiedSeats: 0,
        capacity: CHAT_V2_ROOM_CAPACITY,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        passwordHash,
      };
      rooms.set(id, record);
      return {
        ok: true,
        room: {
          id: record.id,
          name: record.name,
          durationMinutes: record.durationMinutes,
          occupiedSeats: 0,
          capacity: CHAT_V2_ROOM_CAPACITY,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        },
      };
    },
    async getRoomForAuth() {
      return null;
    },
    async reserveAuthAttempt() {
      return { ok: true, ipFailedCount: 1, roomFailedCount: 1 };
    },
    async markAuthLockedIfNeeded() {
      return undefined;
    },
    async resetClientAuthAttempts() {
      return undefined;
    },
    async endRoomManually(roomId) {
      if (!rooms.has(roomId)) {
        return { ok: false, reason: 'ROOM_NOT_FOUND' };
      }
      rooms.delete(roomId);
      return {
        ok: true,
        roomId,
        endedAt: new Date().toISOString(),
        affectedTargets: [],
      };
    },
  };

  return {
    model,
    rooms,
    getCreateCalls: () => createCalls,
  };
}

describe('TASK-CHAT-V2-A: Fail-closed gate, room list/create, validation, crypto', () => {
  const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });

  it('TST-CHAT-V2-01: fail-closed V2 gate denies default and production, allows local dev and verified protected preview', () => {
    assert.equal(isChatV2Enabled({}), false);
    assert.equal(
      isChatV2Enabled({
        NODE_ENV: 'development',
        CHAT_V2_DEMO_ENABLED: 'false',
      }),
      false,
    );
    assert.equal(
      isChatV2Enabled({
        NODE_ENV: 'development',
        CHAT_V2_DEMO_ENABLED: 'true',
      }),
      true,
    );
    // Production is ALWAYS disabled even when all flags are true
    assert.equal(
      isChatV2Enabled({
        NODE_ENV: 'development',
        CHAT_V2_DEMO_ENABLED: 'true',
        CHAT_V2_PREVIEW_ENABLED: 'true',
        CHAT_V2_PREVIEW_PROTECTION_VERIFIED: 'true',
        VERCEL_ENV: 'production',
      }),
      false,
    );
    // Preview requires BOTH preview flags
    assert.equal(
      isChatV2Enabled({
        NODE_ENV: 'production',
        VERCEL_ENV: 'preview',
        CHAT_V2_PREVIEW_ENABLED: 'true',
      }),
      false,
    );
    assert.equal(
      isChatV2Enabled({
        NODE_ENV: 'production',
        VERCEL_ENV: 'preview',
        CHAT_V2_PREVIEW_ENABLED: 'true',
        CHAT_V2_PREVIEW_PROTECTION_VERIFIED: 'true',
      }),
      true,
    );

    // Origin validation in preview requires matching origin
    assert.equal(
      isAllowedChatV2Origin(undefined, 'app.vercel.app', {
        VERCEL_ENV: 'preview',
        VERCEL_URL: 'app.vercel.app',
      }),
      false,
    );
    assert.equal(
      isAllowedChatV2Origin('https://evil.example', 'app.vercel.app', {
        VERCEL_ENV: 'preview',
        VERCEL_URL: 'app.vercel.app',
      }),
      false,
    );
    assert.equal(
      isAllowedChatV2Origin('https://app.vercel.app', 'app.vercel.app', {
        VERCEL_ENV: 'preview',
        VERCEL_URL: 'app.vercel.app',
      }),
      true,
    );
    assert.equal(
      isAllowedChatV2Origin('https://custom.example', 'app.vercel.app', {
        VERCEL_ENV: 'preview',
        CHAT_V2_ALLOWED_ORIGINS: 'https://custom.example',
      }),
      true,
    );
  });

  it('TST-CHAT-V2-01: GET /chat/v2 and /chat/v2/ return 503 when disabled and 200 + ES module assets when enabled', async () => {
    const { model } = createInMemoryRoomModel();
    const disabledApp = createApp({
      isChatV2Enabled: () => false,
      chatV2RoomService: createChatV2RoomService({
        roomModel: model,
        crypto: fastCrypto,
      }),
    });

    const disabledPage = await request(disabledApp).get('/chat/v2/');
    assert.equal(disabledPage.status, 503);
    assert.match(
      disabledPage.text,
      /リアルタイムチャット V2 は現在利用できません/,
    );
    assert.doesNotMatch(disabledPage.text, /\/chat_v2\/main\.js/);

    const disabledApi = await request(disabledApp).get('/api/chat/v2/rooms');
    assert.equal(disabledApi.status, 503);
    assert.equal(disabledApi.body.ok, false);
    assert.equal(disabledApi.body.error.code, 'DEMO_DISABLED');

    const enabledApp = createApp({
      isChatV2Enabled: () => true,
      chatV2RoomService: createChatV2RoomService({
        roomModel: model,
        crypto: fastCrypto,
      }),
    });

    const page = await request(enabledApp).get('/chat/v2/');
    const alias = await request(enabledApp).get('/chat/v2');
    assert.equal(page.status, 200);
    assert.equal(alias.status, 200);
    assert.match(page.text, /リアルタイムチャット V2/);
    assert.match(page.text, /type="module" src="\/chat_v2\/main\.js"/);

    for (const asset of [
      '/chat_v2/chat-v2.css',
      '/chat_v2/main.js',
      '/chat_v2/state.js',
      '/chat_v2/api.js',
      '/chat_v2/renderer.js',
    ]) {
      const res = await request(enabledApp).get(asset);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
    }
  });

  it('TST-CHAT-V2-02 / 03 / 05 / 11: creates rooms with valid duration 1 and 60, allows duplicate names, does not auto-join, hides password', async () => {
    const { model, rooms } = createInMemoryRoomModel();
    const app = createApp({
      isChatV2Enabled: () => true,
      chatV2RoomService: createChatV2RoomService({
        roomModel: model,
        crypto: fastCrypto,
      }),
    });

    const res1 = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send({
        name: '  勉強会ルーム  ',
        password: 'password1234',
        durationMinutes: 1,
      });

    assert.equal(res1.status, 201);
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.room.name, '勉強会ルーム');
    assert.equal(res1.body.room.durationMinutes, 1);
    assert.equal(res1.body.room.occupiedSeats, 0);
    assert.equal(res1.body.room.capacity, 5);
    assert.equal('password' in res1.body.room, false);
    assert.equal('passwordHash' in res1.body.room, false);

    // Duplicate room name with duration 60
    const res2 = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send({
        name: '勉強会ルーム',
        password: 'another-password-64',
        durationMinutes: 60,
      });

    assert.equal(res2.status, 201);
    assert.notEqual(res2.body.room.id, res1.body.room.id);
    assert.equal(res2.body.room.durationMinutes, 60);

    // Stored hash is scrypt format, never plaintext
    const stored = rooms.get(res1.body.room.id);
    assert.ok(stored);
    assert.match(stored.passwordHash, /^scrypt\$/);
    assert.equal(stored.passwordHash.includes('password1234'), false);

    // GET list returns 0-seat rooms without password fields
    const list = await request(app).get('/api/chat/v2/rooms');
    assert.equal(list.status, 200);
    assert.equal(list.body.ok, true);
    assert.equal(list.body.maxRooms, 5);
    assert.equal(list.body.rooms.length, 2);
    for (const room of list.body.rooms) {
      assert.equal('password' in room, false);
      assert.equal('passwordHash' in room, false);
      assert.equal(room.occupiedSeats, 0);
    }
  });

  it('TST-CHAT-V2-03 / 04: rejects invalid duration, room name, password, extra keys, bad JSON, >16 KiB, non-JSON with 0 DB calls', async () => {
    const { model, getCreateCalls } = createInMemoryRoomModel();
    const app = createApp({
      isChatV2Enabled: () => true,
      chatV2RoomService: createChatV2RoomService({
        roomModel: model,
        crypto: fastCrypto,
      }),
    });

    const invalidPayloads: unknown[] = [
      { name: 'Room', password: 'password1234' }, // missing duration
      { name: 'Room', password: 'password1234', durationMinutes: 0 },
      { name: 'Room', password: 'password1234', durationMinutes: -1 },
      { name: 'Room', password: 'password1234', durationMinutes: 61 },
      { name: 'Room', password: 'password1234', durationMinutes: 1.5 },
      { name: 'Room', password: 'password1234', durationMinutes: '10' },
      { name: '   ', password: 'password1234', durationMinutes: 10 },
      {
        name: '😀'.repeat(41),
        password: 'password1234',
        durationMinutes: 10,
      },
      { name: 'Room', password: 'short7!', durationMinutes: 10 }, // 7 chars
      {
        name: 'Room',
        password: 'a'.repeat(65),
        durationMinutes: 10,
      },
      { name: 'Room', password: ' password123', durationMinutes: 10 }, // leading space
      { name: 'Room', password: 'password123 ', durationMinutes: 10 }, // trailing space
      {
        name: 'Room',
        password: 'password1234',
        durationMinutes: 10,
        extra: 'forbidden',
      },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app)
        .post('/api/chat/v2/rooms')
        .set('Content-Type', 'application/json')
        .send(payload as object);
      assert.equal(
        res.status,
        422,
        `Expected 422 for payload ${JSON.stringify(payload)}, got ${res.status}`,
      );
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }

    // Boundary 40 astral emoji name & 8 / 64 password succeed
    const validEmoji = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send({
        name: '😀'.repeat(40),
        password: '🔐'.repeat(8),
        durationMinutes: 15,
      });
    assert.equal(validEmoji.status, 201);

    // Invalid JSON -> 400 INVALID_JSON (V2 error contract, NOT TODO contract)
    const badJson = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send('{broken');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.ok, false);
    assert.equal(badJson.body.error.code, 'INVALID_JSON');

    // Non-JSON Content-Type -> 415
    const wrongType = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'text/plain')
      .send('hello');
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.body.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    // Oversized > 16 KiB -> 413 PAYLOAD_TOO_LARGE
    const huge = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send({
        name: 'Room',
        password: 'password1234',
        durationMinutes: 10,
        pad: 'x'.repeat(17_000),
      });
    assert.equal(huge.status, 413);
    assert.equal(huge.body.ok, false);
    assert.equal(huge.body.error.code, 'PAYLOAD_TOO_LARGE');

    // Only the single valid emoji room hit the model
    assert.equal(getCreateCalls(), 1);
  });

  it('TST-CHAT-V2-08: rejects 6th room with 409 ROOM_LIMIT_REACHED and maps DB failure safely to 503', async () => {
    const { model } = createInMemoryRoomModel();
    const app = createApp({
      isChatV2Enabled: () => true,
      chatV2RoomService: createChatV2RoomService({
        roomModel: model,
        crypto: fastCrypto,
      }),
    });

    for (let i = 1; i <= 5; i += 1) {
      const res = await request(app)
        .post('/api/chat/v2/rooms')
        .set('Content-Type', 'application/json')
        .send({
          name: `Room ${i}`,
          password: 'password1234',
          durationMinutes: 10,
        });
      assert.equal(res.status, 201);
    }

    const sixth = await request(app)
      .post('/api/chat/v2/rooms')
      .set('Content-Type', 'application/json')
      .send({
        name: 'Room 6',
        password: 'password1234',
        durationMinutes: 10,
      });
    assert.equal(sixth.status, 409);
    assert.equal(sixth.body.ok, false);
    assert.equal(sixth.body.error.code, 'ROOM_LIMIT_REACHED');

    // DB failure returns safe 503 without leaking internals
    const failingModel: ChatV2RoomModel = {
      ...model,
      async listActiveRooms() {
        throw new ChatV2DatabaseError();
      },
    };
    const dbDownApp = createApp({
      isChatV2Enabled: () => true,
      chatV2RoomService: createChatV2RoomService({
        roomModel: failingModel,
        crypto: fastCrypto,
      }),
    });
    const listFail = await request(dbDownApp).get('/api/chat/v2/rooms');
    assert.equal(listFail.status, 503);
    assert.equal(listFail.body.error.code, 'DB_UNAVAILABLE');
  });

  it('chatV2Crypto: uses OWASP scrypt parameters by default and enforces semaphore queue limits', async () => {
    const owaspCrypto = createChatV2Crypto();
    const hash = await owaspCrypto.hashPassword('SecretPass123!');
    assert.match(hash, /^scrypt\$131072\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    assert.equal(
      await owaspCrypto.verifyPassword('SecretPass123!', hash),
      true,
    );
    assert.equal(
      await owaspCrypto.verifyPassword('WrongPass123!', hash),
      false,
    );
    assert.equal(
      await owaspCrypto.verifyPassword('SecretPass123!', 'malformed'),
      false,
    );

    // Concurrency & queue overflow rejects immediately with ChatV2ServiceBusyError
    const tightCrypto = createChatV2Crypto({
      N: 16384,
      r: 8,
      p: 1,
      maxConcurrent: 1,
      maxQueue: 1,
    });
    const settled = await Promise.allSettled([
      tightCrypto.hashPassword('password-a'),
      tightCrypto.hashPassword('password-b'),
      tightCrypto.hashPassword('password-c'),
    ]);
    const busyCount = settled.filter(
      (r) =>
        r.status === 'rejected' && r.reason instanceof ChatV2ServiceBusyError,
    ).length;
    assert.ok(busyCount >= 1);
  });

  it('keeps existing TOP, TODO, AI, Chat V1, 404, and TODO JSON error contract intact', async () => {
    const app = createApp({
      isChatEnabled: () => false,
      isChatV2Enabled: () => false,
    });

    const home = await request(app).get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /\/chat\/v2\//);

    const chatV1 = await request(app).get('/chat');
    assert.equal(chatV1.status, 503);

    const todoBadJson = await request(app)
      .post('/api/v1/todos')
      .set('Content-Type', 'application/json')
      .send('{bad');
    assert.equal(todoBadJson.status, 400);
    assert.equal(todoBadJson.body.code, 'BAD_REQUEST');

    const missing = await request(app).get('/does-not-exist-v2-check');
    assert.equal(missing.status, 404);
  });
});
