import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';

import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import {
  CHAT_V2_NAMESPACE,
  CHAT_V2_ROOM_CAPACITY,
  formatChatV2SeatChannel,
  type ChatV2Broadcaster,
  type ChatV2JoinAck,
  type ChatV2LeaveAck,
  type ChatV2LogEntry,
  type ChatV2Message,
  type ChatV2RoomAuthRecord,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
} from '../../src/apps/chat_v2/chatV2Types.js';
import {
  createAppHttpServer,
  type AppHttpServerInstance,
} from '../../src/httpServer.js';

type InMemorySeat = {
  seatNo: number;
  seatId: string | null;
  username: string | null;
  rejoinTokenHash: string | null;
  previousRejoinTokenHash: string | null;
  previousTokenExpiresAtMs: number | null;
  activeSocketId: string | null;
  socketGeneration: number;
};

type InMemoryRoom = {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  seats: InMemorySeat[];
  messages: ChatV2Message[];
};

class InMemoryChatV2Backend {
  readonly rooms = new Map<string, InMemoryRoom>();
  readonly attempts = new Map<
    string,
    { failedCount: number; lockedUntilMs: number | null }
  >();
  verifyCalls = 0;

  addRoom(params: {
    name: string;
    passwordHash: string;
    durationMinutes?: number;
  }): InMemoryRoom {
    const id = crypto.randomUUID();
    const now = Date.now();
    const durationMinutes = params.durationMinutes ?? 15;
    const room: InMemoryRoom = {
      id,
      name: params.name,
      passwordHash: params.passwordHash,
      durationMinutes,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + durationMinutes * 60_000).toISOString(),
      endedAt: null,
      seats: Array.from({ length: CHAT_V2_ROOM_CAPACITY }, (_, idx) => ({
        seatNo: idx + 1,
        seatId: null,
        username: null,
        rejoinTokenHash: null,
        previousRejoinTokenHash: null,
        previousTokenExpiresAtMs: null,
        activeSocketId: null,
        socketGeneration: 0,
      })),
      messages: [],
    };
    this.rooms.set(id, room);
    return room;
  }

  private isRoomActive(room: InMemoryRoom): boolean {
    return room.endedAt === null && Date.parse(room.expiresAt) > Date.now();
  }

  private toSummary(room: InMemoryRoom): ChatV2RoomSummary {
    return {
      id: room.id,
      name: room.name,
      durationMinutes: room.durationMinutes,
      occupiedSeats: room.seats.filter((s) => s.seatId !== null).length,
      capacity: CHAT_V2_ROOM_CAPACITY,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
    };
  }

  private activeTargets(room: InMemoryRoom): ChatV2SeatChannelTarget[] {
    return room.seats
      .filter((s) => s.seatId !== null && s.activeSocketId !== null)
      .map((s) => ({
        seatId: s.seatId!,
        socketId: s.activeSocketId!,
        socketGeneration: s.socketGeneration,
      }));
  }

  createRoomModel(): ChatV2RoomModel {
    return {
      listActiveRooms: async () =>
        Array.from(this.rooms.values())
          .filter((r) => this.isRoomActive(r))
          .map((r) => this.toSummary(r)),
      createRoomWithinLimit: async ({
        name,
        passwordHash,
        durationMinutes,
      }) => {
        const activeCount = Array.from(this.rooms.values()).filter((r) =>
          this.isRoomActive(r),
        ).length;
        if (activeCount >= 5) {
          return { ok: false, reason: 'ROOM_LIMIT_REACHED' };
        }
        const room = this.addRoom({ name, passwordHash, durationMinutes });
        return { ok: true, room: this.toSummary(room) };
      },
      getRoomForAuth: async (roomId): Promise<ChatV2RoomAuthRecord | null> => {
        const room = this.rooms.get(roomId);
        if (!room) return null;
        return {
          id: room.id,
          name: room.name,
          passwordHash: room.passwordHash,
          durationMinutes: room.durationMinutes,
          createdAt: room.createdAt,
          expiresAt: room.expiresAt,
          endedAt: room.endedAt,
          isActive: this.isRoomActive(room),
        };
      },
      reserveAuthAttempt: async ({
        roomId,
        clientKeyHash,
        windowSeconds,
        ipMaxAttempts,
        roomMaxAttempts,
      }) => {
        const now = Date.now();
        const ipKey = `${roomId}:${clientKeyHash}`;
        const globalKey = `${roomId}:__room_global__`;
        const ipState = this.attempts.get(ipKey) ?? {
          failedCount: 0,
          lockedUntilMs: null,
        };
        const globalState = this.attempts.get(globalKey) ?? {
          failedCount: 0,
          lockedUntilMs: null,
        };

        if (
          (ipState.lockedUntilMs && ipState.lockedUntilMs > now) ||
          (globalState.lockedUntilMs && globalState.lockedUntilMs > now)
        ) {
          return { ok: false, reason: 'RATE_LIMITED' };
        }

        const nextIp = ipState.failedCount + 1;
        const nextGlobal = globalState.failedCount + 1;
        if (nextIp > ipMaxAttempts || nextGlobal > roomMaxAttempts) {
          if (nextIp > ipMaxAttempts) {
            ipState.lockedUntilMs = now + windowSeconds * 1000;
          }
          if (nextGlobal > roomMaxAttempts) {
            globalState.lockedUntilMs = now + windowSeconds * 1000;
          }
          this.attempts.set(ipKey, ipState);
          this.attempts.set(globalKey, globalState);
          return { ok: false, reason: 'RATE_LIMITED' };
        }

        ipState.failedCount = nextIp;
        globalState.failedCount = nextGlobal;
        this.attempts.set(ipKey, ipState);
        this.attempts.set(globalKey, globalState);
        return {
          ok: true,
          ipFailedCount: nextIp,
          roomFailedCount: nextGlobal,
        };
      },
      markAuthLockedIfNeeded: async ({
        roomId,
        clientKeyHash,
        windowSeconds,
        ipMaxAttempts,
        roomMaxAttempts,
      }) => {
        const now = Date.now();
        const ipState = this.attempts.get(`${roomId}:${clientKeyHash}`);
        if (ipState && ipState.failedCount >= ipMaxAttempts) {
          ipState.lockedUntilMs = now + windowSeconds * 1000;
        }
        const globalState = this.attempts.get(`${roomId}:__room_global__`);
        if (globalState && globalState.failedCount >= roomMaxAttempts) {
          globalState.lockedUntilMs = now + windowSeconds * 1000;
        }
      },
      resetClientAuthAttempts: async ({ roomId, clientKeyHash }) => {
        this.attempts.set(`${roomId}:${clientKeyHash}`, {
          failedCount: 0,
          lockedUntilMs: null,
        });
        const globalState = this.attempts.get(`${roomId}:__room_global__`);
        if (globalState && globalState.failedCount > 0) {
          globalState.failedCount -= 1;
        }
      },
      endRoomManually: async (roomId) => {
        const room = this.rooms.get(roomId);
        if (!room) return { ok: false, reason: 'ROOM_NOT_FOUND' };
        const targets = this.activeTargets(room);
        room.endedAt = new Date().toISOString();
        for (const s of room.seats) {
          if (s.seatId) {
            s.seatId = null;
            s.username = null;
            s.rejoinTokenHash = null;
            s.previousRejoinTokenHash = null;
            s.previousTokenExpiresAtMs = null;
            s.activeSocketId = null;
            s.socketGeneration += 1;
          }
        }
        return {
          ok: true,
          roomId,
          endedAt: room.endedAt,
          affectedTargets: targets,
        };
      },
    };
  }

  createSeatModel(): ChatV2SeatModel {
    const releaseSeat = (
      room: InMemoryRoom,
      seatId: string,
      socketId: string,
      socketGeneration: number,
    ) => {
      const seat = room.seats.find(
        (s) =>
          s.seatId === seatId &&
          s.activeSocketId === socketId &&
          s.socketGeneration === socketGeneration,
      );
      let released = false;
      if (seat) {
        seat.seatId = null;
        seat.username = null;
        seat.rejoinTokenHash = null;
        seat.previousRejoinTokenHash = null;
        seat.previousTokenExpiresAtMs = null;
        seat.activeSocketId = null;
        seat.socketGeneration += 1;
        released = true;
      }
      return {
        released,
        roomId: room.id,
        occupiedSeats: room.seats.filter((s) => s.seatId !== null).length,
        expiresAt: room.expiresAt,
        isRoomActive: this.isRoomActive(room),
        activeTargets: this.activeTargets(room),
      };
    };

    return {
      claimSeatAndFetchHistory: async ({
        roomId,
        username,
        socketId,
        seatId,
        rejoinTokenHash,
        historyLimit,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room) return { ok: false, reason: 'ROOM_NOT_FOUND' };
        if (!this.isRoomActive(room))
          return { ok: false, reason: 'ROOM_ENDED' };
        const free = room.seats.find((s) => s.seatId === null);
        if (!free) return { ok: false, reason: 'ROOM_FULL' };

        free.seatId = seatId;
        free.username = username;
        free.rejoinTokenHash = rejoinTokenHash;
        free.previousRejoinTokenHash = null;
        free.previousTokenExpiresAtMs = null;
        free.activeSocketId = socketId;
        free.socketGeneration += 1;

        return {
          ok: true,
          room: this.toSummary(room),
          seat: {
            roomId: room.id,
            seatNo: free.seatNo,
            seatId: free.seatId,
            username: free.username,
            socketGeneration: free.socketGeneration,
            expiresAt: room.expiresAt,
          },
          messages: room.messages.slice(-historyLimit),
          activeTargets: this.activeTargets(room),
        };
      },
      rejoinSeatAndFetchHistory: async () => ({
        ok: false,
        reason: 'INVALID_TOKEN',
      }),
      acknowledgeTokenRotation: async () => true,
      releaseSeatExplicit: async ({
        roomId,
        seatId,
        socketId,
        socketGeneration,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room) {
          return {
            released: false,
            roomId,
            occupiedSeats: 0,
            expiresAt: null,
            isRoomActive: false,
            activeTargets: [],
          };
        }
        return releaseSeat(room, seatId, socketId, socketGeneration);
      },
      releaseSeatBySocketId: async (socketId) => {
        for (const room of this.rooms.values()) {
          const found = room.seats.find((s) => s.activeSocketId === socketId);
          if (found && found.seatId) {
            return releaseSeat(
              room,
              found.seatId,
              socketId,
              found.socketGeneration,
            );
          }
        }
        return null;
      },
      markSocketDisconnected: async ({
        roomId,
        seatId,
        socketId,
        socketGeneration,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room) return false;
        const found = room.seats.find(
          (s) =>
            s.seatId === seatId &&
            s.activeSocketId === socketId &&
            s.socketGeneration === socketGeneration,
        );
        if (!found) return false;
        found.activeSocketId = null;
        return true;
      },
    };
  }
}

async function startTestServer(params: {
  backend: InMemoryChatV2Backend;
  isChatV2Enabled?: () => boolean;
  onLog?: (entry: ChatV2LogEntry) => void;
  crypto?: ReturnType<typeof createChatV2Crypto>;
}): Promise<{
  server: AppHttpServerInstance;
  port: number;
}> {
  const holder: { current?: AppHttpServerInstance } = {};
  const broadcaster: ChatV2Broadcaster = {
    isHealthy: () => true,
    checkHealth: async () => true,
    async broadcastMessage(targets, payload) {
      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      if (channels.length > 0) {
        holder
          .current!.io.of(CHAT_V2_NAMESPACE)
          .to(channels)
          .emit('chat_v2:message:new', payload);
      }
      return 'published';
    },
    async broadcastRoomStatus(targets, payload) {
      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      if (channels.length > 0) {
        holder
          .current!.io.of(CHAT_V2_NAMESPACE)
          .to(channels)
          .emit('chat_v2:room:status', payload);
      }
    },
    async broadcastRoomEnded(targets, payload) {
      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      if (channels.length > 0) {
        holder
          .current!.io.of(CHAT_V2_NAMESPACE)
          .to(channels)
          .emit('chat_v2:room:ended', payload);
      }
    },
    async notifySuperseded(target, payload) {
      const channel = formatChatV2SeatChannel(
        target.seatId,
        target.socketGeneration,
      );
      holder
        .current!.io.of(CHAT_V2_NAMESPACE)
        .to(channel)
        .emit('chat_v2:session:superseded', payload);
    },
    notifyLocalDegraded() {
      return undefined;
    },
  };

  const server = createAppHttpServer({
    isChatEnabled: () => false,
    isChatV2Enabled: params.isChatV2Enabled ?? (() => true),
    chatV2RoomModel: params.backend.createRoomModel(),
    chatV2SeatModel: params.backend.createSeatModel(),
    chatV2Crypto: params.crypto,
    chatV2Broadcaster: broadcaster,
    onChatV2Log: params.onLog,
  });
  holder.current = server;

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.httpServer.address();
  assert.ok(address && typeof address === 'object');
  return { server, port: address.port };
}

async function connectV2Client(port: number): Promise<ClientSocket> {
  const client = createSocketClient(
    `http://127.0.0.1:${port}${CHAT_V2_NAMESPACE}`,
    {
      transports: ['websocket'],
      reconnection: false,
    },
  );
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', reject);
  });
  return client;
}

function emitAck<T>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
): Promise<T> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack: T) => resolve(ack));
  });
}

describe('TASK-CHAT-V2-B: Password auth, rate limiting, 5-seat limit, explicit leave, 1-tab-1-room', () => {
  it('TST-CHAT-V2-12 / 13 / 14 / 16: verifies password, hides secrets in ack/logs, rejects unjoined & invalid username/payload', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const backend = new InMemoryChatV2Backend();
    const secretPw = 'CorrectHorse123!';
    const hash = await fastCrypto.hashPassword(secretPw);
    const room = backend.addRoom({ name: 'Auth Room', passwordHash: hash });
    const logs: ChatV2LogEntry[] = [];

    const { server, port } = await startTestServer({
      backend,
      crypto: fastCrypto,
      onLog: (entry) => logs.push(entry),
    });

    const client = await connectV2Client(port);
    try {
      // TST-CHAT-V2-14: unjoined socket rejected with NOT_JOINED
      const unjoinedSend = await emitAck<{
        ok: boolean;
        error?: { code: string };
      }>(client, 'chat_v2:message:send', {
        roomId: room.id,
        comment: 'sneaky',
      });
      assert.equal(unjoinedSend.ok, false);
      assert.equal(unjoinedSend.error?.code, 'NOT_JOINED');

      const unjoinedSync = await emitAck<{
        ok: boolean;
        error?: { code: string };
      }>(client, 'chat_v2:history:sync', { roomId: room.id });
      assert.equal(unjoinedSync.ok, false);
      assert.equal(unjoinedSync.error?.code, 'NOT_JOINED');

      // TST-CHAT-V2-16: username boundaries & 16 KiB limit
      const badUsername = await emitAck<ChatV2JoinAck>(client, 'chat_v2:join', {
        roomId: room.id,
        username: '😀'.repeat(31),
        password: secretPw,
      });
      assert.equal(badUsername.ok, false);
      assert.equal(badUsername.error.code, 'VALIDATION_ERROR');

      const blankUsername = await emitAck<ChatV2JoinAck>(
        client,
        'chat_v2:join',
        {
          roomId: room.id,
          username: '   ',
          password: secretPw,
        },
      );
      assert.equal(blankUsername.ok, false);
      assert.equal(blankUsername.error.code, 'VALIDATION_ERROR');

      // Wrong password -> INVALID_PASSWORD, 0 seats claimed
      const wrongAck = await emitAck<ChatV2JoinAck>(client, 'chat_v2:join', {
        roomId: room.id,
        username: 'Alice',
        password: 'WrongPassword999',
      });
      assert.equal(wrongAck.ok, false);
      assert.equal(wrongAck.error.code, 'INVALID_PASSWORD');
      assert.equal(room.seats.filter((s) => s.seatId !== null).length, 0);

      // Correct password with 30 astral emoji username -> joins
      const okAck = await emitAck<ChatV2JoinAck>(client, 'chat_v2:join', {
        roomId: room.id,
        username: '😀'.repeat(30),
        password: secretPw,
      });
      assert.equal(okAck.ok, true);
      assert.equal(okAck.seatNo, 1);
      assert.equal(okAck.room.occupiedSeats, 1);
      assert.ok(okAck.rejoinToken.length >= 32);

      // TST-CHAT-V2-13: plaintext password never appears in ack or logs
      assert.equal(JSON.stringify(okAck).includes(secretPw), false);
      assert.equal(JSON.stringify(logs).includes(secretPw), false);
      assert.equal(JSON.stringify(logs).includes('WrongPassword999'), false);
    } finally {
      client.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-15: rate limits after 5 failed attempts without invoking scrypt on subsequent attempts', async () => {
    const baseCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    let verifyCount = 0;
    const countedCrypto = {
      ...baseCrypto,
      async verifyPassword(pw: string, hash: string) {
        verifyCount += 1;
        return baseCrypto.verifyPassword(pw, hash);
      },
    };
    const backend = new InMemoryChatV2Backend();
    const hash = await baseCrypto.hashPassword('ValidPass123!');
    const room = backend.addRoom({ name: 'Rate Room', passwordHash: hash });

    const { server, port } = await startTestServer({
      backend,
      crypto: countedCrypto,
    });

    const client = await connectV2Client(port);
    try {
      for (let i = 1; i <= 5; i += 1) {
        const res = await emitAck<ChatV2JoinAck>(client, 'chat_v2:join', {
          roomId: room.id,
          username: 'Brute',
          password: `WrongPass-${i}`,
        });
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'INVALID_PASSWORD');
      }
      assert.equal(verifyCount, 5);

      // 6th attempt -> RATE_LIMITED without calling verifyPassword
      const blocked = await emitAck<ChatV2JoinAck>(client, 'chat_v2:join', {
        roomId: room.id,
        username: 'Brute',
        password: 'ValidPass123!',
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, 'RATE_LIMITED');
      assert.equal(verifyCount, 5);
    } finally {
      client.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-17 / 19 / 20: enforces 5-seat cap, explicit leave frees 1 seat, and 1-tab-1-room releases old room', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const backend = new InMemoryChatV2Backend();
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const roomA = backend.addRoom({ name: 'Room A', passwordHash: hash });
    const roomB = backend.addRoom({ name: 'Room B', passwordHash: hash });

    const { server, port } = await startTestServer({
      backend,
      crypto: fastCrypto,
    });

    const clients = await Promise.all(
      Array.from({ length: 6 }, () => connectV2Client(port)),
    );
    try {
      for (let i = 0; i < 5; i += 1) {
        const ack = await emitAck<ChatV2JoinAck>(clients[i]!, 'chat_v2:join', {
          roomId: roomA.id,
          username: `User${i + 1}`,
          password: 'RoomPass123!',
        });
        assert.equal(ack.ok, true);
        assert.equal(ack.seatNo, i + 1);
      }

      // 6th client gets ROOM_FULL
      const sixthAck = await emitAck<ChatV2JoinAck>(
        clients[5]!,
        'chat_v2:join',
        {
          roomId: roomA.id,
          username: 'User6',
          password: 'RoomPass123!',
        },
      );
      assert.equal(sixthAck.ok, false);
      assert.equal(sixthAck.error.code, 'ROOM_FULL');

      // Client 1 explicitly leaves -> frees 1 seat -> Client 6 joins
      const leaveAck = await emitAck<ChatV2LeaveAck>(
        clients[0]!,
        'chat_v2:leave',
        { roomId: roomA.id },
      );
      assert.equal(leaveAck.ok, true);
      assert.equal(roomA.seats.filter((s) => s.seatId !== null).length, 4);

      const sixthRetry = await emitAck<ChatV2JoinAck>(
        clients[5]!,
        'chat_v2:join',
        {
          roomId: roomA.id,
          username: 'User6',
          password: 'RoomPass123!',
        },
      );
      assert.equal(sixthRetry.ok, true);
      assert.equal(roomA.seats.filter((s) => s.seatId !== null).length, 5);

      // TST-CHAT-V2-20: Client 2 (currently in Room A) joins Room B -> Room A drops to 4, Room B becomes 1
      const moveAck = await emitAck<ChatV2JoinAck>(
        clients[1]!,
        'chat_v2:join',
        {
          roomId: roomB.id,
          username: 'User2',
          password: 'RoomPass123!',
        },
      );
      assert.equal(moveAck.ok, true);
      assert.equal(roomA.seats.filter((s) => s.seatId !== null).length, 4);
      assert.equal(roomB.seats.filter((s) => s.seatId !== null).length, 1);
    } finally {
      for (const c of clients) c.close();
      await server.close();
    }
  });
});
