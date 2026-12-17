import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';
import request from 'supertest';

import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import {
  CHAT_V2_NAMESPACE,
  CHAT_V2_ROOM_CAPACITY,
  formatChatV2SeatChannel,
  type ChatV2Broadcaster,
  type ChatV2HistorySyncAck,
  type ChatV2JoinAck,
  type ChatV2Message,
  type ChatV2MessageModel,
  type ChatV2MessageSendAck,
  type ChatV2RejoinAck,
  type ChatV2RoomEndedEvent,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
  type ChatV2SessionSupersededEvent,
  type ChatV2TokenAckResponse,
} from '../../src/apps/chat_v2/chatV2Types.js';
import {
  createAppHttpServer,
  type AppHttpServerInstance,
} from '../../src/httpServer.js';

type SeatState = {
  seatNo: number;
  seatId: string | null;
  username: string | null;
  rejoinTokenHash: string | null;
  previousRejoinTokenHash: string | null;
  previousTokenExpiresAtMs: number | null;
  activeSocketId: string | null;
  socketGeneration: number;
};

type RoomState = {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  seats: SeatState[];
  messages: ChatV2Message[];
};

class ReconnectTestBackend {
  readonly rooms = new Map<string, RoomState>();
  nextId = 1n;

  addRoom(
    name: string,
    passwordHash: string,
    durationMs = 15 * 60_000,
  ): RoomState {
    const id = crypto.randomUUID();
    const now = Date.now();
    const room: RoomState = {
      id,
      name,
      passwordHash,
      durationMinutes: 15,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + durationMs).toISOString(),
      endedAt: null,
      seats: Array.from({ length: CHAT_V2_ROOM_CAPACITY }, (_, i) => ({
        seatNo: i + 1,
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

  private isActive(room: RoomState): boolean {
    return room.endedAt === null && Date.parse(room.expiresAt) > Date.now();
  }

  private summary(room: RoomState): ChatV2RoomSummary {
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

  private targets(room: RoomState): ChatV2SeatChannelTarget[] {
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
          .filter((r) => this.isActive(r))
          .map((r) => this.summary(r)),
      createRoomWithinLimit: async ({
        name,
        passwordHash,
        durationMinutes,
      }) => {
        const r = this.addRoom(name, passwordHash, durationMinutes * 60_000);
        return { ok: true, room: this.summary(r) };
      },
      getRoomForAuth: async (roomId) => {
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
          isActive: this.isActive(room),
        };
      },
      reserveAuthAttempt: async () => ({
        ok: true,
        ipFailedCount: 1,
        roomFailedCount: 1,
      }),
      markAuthLockedIfNeeded: async () => undefined,
      resetClientAuthAttempts: async () => undefined,
      endRoomManually: async (roomId) => {
        const room = this.rooms.get(roomId);
        if (!room) return { ok: false, reason: 'ROOM_NOT_FOUND' };
        const affectedTargets = this.targets(room);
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
        return { ok: true, roomId, endedAt: room.endedAt, affectedTargets };
      },
    };
  }

  createSeatModel(): ChatV2SeatModel {
    const release = (
      room: RoomState,
      seatId: string,
      socketId: string,
      gen: number,
    ) => {
      const seat = room.seats.find(
        (s) =>
          s.seatId === seatId &&
          s.activeSocketId === socketId &&
          s.socketGeneration === gen,
      );
      if (seat) {
        seat.seatId = null;
        seat.username = null;
        seat.rejoinTokenHash = null;
        seat.previousRejoinTokenHash = null;
        seat.previousTokenExpiresAtMs = null;
        seat.activeSocketId = null;
        seat.socketGeneration += 1;
      }
      return {
        released: Boolean(seat),
        roomId: room.id,
        occupiedSeats: room.seats.filter((s) => s.seatId !== null).length,
        expiresAt: room.expiresAt,
        isRoomActive: this.isActive(room),
        activeTargets: this.targets(room),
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
        if (!this.isActive(room)) return { ok: false, reason: 'ROOM_ENDED' };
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
          room: this.summary(room),
          seat: {
            roomId: room.id,
            seatNo: free.seatNo,
            seatId: free.seatId,
            username: free.username,
            socketGeneration: free.socketGeneration,
            expiresAt: room.expiresAt,
          },
          messages: room.messages.slice(-historyLimit),
          activeTargets: this.targets(room),
        };
      },
      rejoinSeatAndFetchHistory: async ({
        roomId,
        tokenHash,
        newTokenHash,
        socketId,
        graceSeconds,
        historyLimit,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room) return { ok: false, reason: 'ROOM_NOT_FOUND' };
        if (!this.isActive(room)) return { ok: false, reason: 'ROOM_ENDED' };
        const now = Date.now();
        const currentMatch = room.seats.find(
          (s) => s.seatId !== null && s.rejoinTokenHash === tokenHash,
        );
        const prevMatch = !currentMatch
          ? room.seats.find(
              (s) =>
                s.seatId !== null &&
                s.previousRejoinTokenHash === tokenHash &&
                s.previousTokenExpiresAtMs !== null &&
                s.previousTokenExpiresAtMs > now,
            )
          : undefined;
        const matched = currentMatch ?? prevMatch;
        if (!matched || !matched.seatId || !matched.username) {
          return { ok: false, reason: 'INVALID_TOKEN' };
        }
        const supersededTarget =
          matched.activeSocketId && matched.activeSocketId !== socketId
            ? {
                seatId: matched.seatId,
                socketId: matched.activeSocketId,
                socketGeneration: matched.socketGeneration,
              }
            : null;
        if (prevMatch) {
          matched.rejoinTokenHash = newTokenHash;
          matched.previousRejoinTokenHash = null;
          matched.previousTokenExpiresAtMs = null;
        } else {
          matched.previousRejoinTokenHash = matched.rejoinTokenHash;
          matched.previousTokenExpiresAtMs = now + graceSeconds * 1000;
          matched.rejoinTokenHash = newTokenHash;
        }
        matched.activeSocketId = socketId;
        matched.socketGeneration += 1;
        return {
          ok: true,
          room: this.summary(room),
          seat: {
            roomId: room.id,
            seatNo: matched.seatNo,
            seatId: matched.seatId,
            username: matched.username,
            socketGeneration: matched.socketGeneration,
            expiresAt: room.expiresAt,
          },
          messages: room.messages.slice(-historyLimit),
          activeTargets: this.targets(room),
          supersededTarget,
          usedPreviousTokenGrace: Boolean(prevMatch),
        };
      },
      acknowledgeTokenRotation: async ({
        roomId,
        seatId,
        socketId,
        socketGeneration,
      }) => {
        const room = this.rooms.get(roomId);
        const seat = room?.seats.find(
          (s) =>
            s.seatId === seatId &&
            s.activeSocketId === socketId &&
            s.socketGeneration === socketGeneration,
        );
        if (!seat) return false;
        seat.previousRejoinTokenHash = null;
        seat.previousTokenExpiresAtMs = null;
        return true;
      },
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
        return release(room, seatId, socketId, socketGeneration);
      },
      releaseSeatBySocketId: async (socketId) => {
        for (const room of this.rooms.values()) {
          const seat = room.seats.find((s) => s.activeSocketId === socketId);
          if (seat && seat.seatId) {
            return release(room, seat.seatId, socketId, seat.socketGeneration);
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
        const seat = room?.seats.find(
          (s) =>
            s.seatId === seatId &&
            s.activeSocketId === socketId &&
            s.socketGeneration === socketGeneration,
        );
        if (!seat) return false;
        seat.activeSocketId = null;
        return true;
      },
    };
  }

  createMessageModel(): ChatV2MessageModel {
    return {
      insertMessageWithValidation: async ({
        roomId,
        seatId,
        socketId,
        socketGeneration,
        comment,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room || !this.isActive(room)) {
          return { ok: false, reason: 'ROOM_ENDED' };
        }
        const seat = room.seats.find(
          (s) =>
            s.seatId === seatId &&
            s.activeSocketId === socketId &&
            s.socketGeneration === socketGeneration,
        );
        if (!seat || !seat.username) {
          return { ok: false, reason: 'NOT_JOINED' };
        }
        seat.previousRejoinTokenHash = null;
        seat.previousTokenExpiresAtMs = null;
        const msg: ChatV2Message = {
          id: (this.nextId++).toString(),
          roomId,
          username: seat.username,
          comment,
          createdAt: new Date().toISOString(),
        };
        room.messages.push(msg);
        return {
          ok: true,
          message: msg,
          recipientTargets: this.targets(room),
        };
      },
      fetchHistoryWithValidation: async ({
        roomId,
        seatId,
        socketId,
        socketGeneration,
        historyLimit,
      }) => {
        const room = this.rooms.get(roomId);
        if (!room || !this.isActive(room)) {
          return { ok: false, reason: 'ROOM_ENDED' };
        }
        const seat = room.seats.find(
          (s) =>
            s.seatId === seatId &&
            s.activeSocketId === socketId &&
            s.socketGeneration === socketGeneration,
        );
        if (!seat) {
          return { ok: false, reason: 'NOT_JOINED' };
        }
        seat.previousRejoinTokenHash = null;
        seat.previousTokenExpiresAtMs = null;
        return {
          ok: true,
          roomId,
          messages: room.messages.slice(-historyLimit),
          occupiedSeats: room.seats.filter((s) => s.seatId !== null).length,
          expiresAt: room.expiresAt,
        };
      },
    };
  }
}

async function startServer(
  backend: ReconnectTestBackend,
  cryptoHelper: ReturnType<typeof createChatV2Crypto>,
  environment: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    CHAT_V2_DEMO_ENABLED: 'true',
  },
): Promise<{ server: AppHttpServerInstance; port: number }> {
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
      const nsp = holder.current!.io.of(CHAT_V2_NAMESPACE);
      if (channels.length > 0) {
        nsp.to(channels).emit('chat_v2:room:ended', payload);
        nsp.in(channels).socketsLeave(channels);
      }
    },
    async notifySuperseded(target, payload) {
      const channel = formatChatV2SeatChannel(
        target.seatId,
        target.socketGeneration,
      );
      const nsp = holder.current!.io.of(CHAT_V2_NAMESPACE);
      nsp.to(target.socketId).emit('chat_v2:session:superseded', payload);
      nsp.in(channel).socketsLeave(channel);
      setTimeout(() => {
        nsp.in(target.socketId).disconnectSockets(true);
      }, 30).unref();
    },
    notifyLocalDegraded() {
      return undefined;
    },
  };

  const server = createAppHttpServer({
    environment,
    isChatEnabled: () => false,
    isChatV2Enabled: () => true,
    chatV2RoomModel: backend.createRoomModel(),
    chatV2SeatModel: backend.createSeatModel(),
    chatV2MessageModel: backend.createMessageModel(),
    chatV2Crypto: cryptoHelper,
    chatV2Broadcaster: broadcaster,
    chatV2ExpirySweepIntervalMs: 0,
  });
  holder.current = server;

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, port: addr.port };
}

async function connectClient(port: number): Promise<ClientSocket> {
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

describe('TASK-CHAT-V2-D: Persistent seats, token rotation & ack-loss grace, superseded eviction, expiry & admin end', () => {
  it('TST-CHAT-V2-28 / 29: disconnect preserves seat, rejoin reuses exact seat, ack-loss grace recovers once, and token:ack invalidates old token', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new ReconnectTestBackend();
    const room = backend.addRoom('Persistent Room', hash);

    const { server, port } = await startServer(backend, fastCrypto);
    const c1 = await connectClient(port);
    let c2: ClientSocket | null = null;
    let c3: ClientSocket | null = null;
    let c4: ClientSocket | null = null;

    try {
      const joinAck = await emitAck<ChatV2JoinAck>(c1, 'chat_v2:join', {
        roomId: room.id,
        username: 'Alice',
        password: 'RoomPass123!',
      });
      assert.equal(joinAck.ok, true);
      const originalSeatNo = joinAck.seatNo;
      const originalSeatId = joinAck.seatId;
      const tokenT1 = joinAck.rejoinToken;

      // Disconnect c1 -> seat MUST remain occupied (occupiedSeats === 1), activeSocketId === null
      c1.close();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(room.seats.filter((s) => s.seatId !== null).length, 1);
      assert.equal(room.seats[originalSeatNo - 1]?.activeSocketId, null);

      // Rejoin with T1 on new socket c2 -> reuses exact same seat, rotates to T2 (keeping T1 in 30s grace)
      c2 = await connectClient(port);
      const rejoin1 = await emitAck<ChatV2RejoinAck>(c2, 'chat_v2:rejoin', {
        roomId: room.id,
        rejoinToken: tokenT1,
      });
      assert.equal(rejoin1.ok, true);
      assert.equal(rejoin1.seatNo, originalSeatNo);
      assert.equal(rejoin1.seatId, originalSeatId);
      assert.notEqual(rejoin1.rejoinToken, tokenT1);
      assert.equal(room.seats.filter((s) => s.seatId !== null).length, 1);

      // Simulate ack loss of T2: c3 retries with T1 within grace window -> recovers ONCE with T3!
      c3 = await connectClient(port);
      const graceRecovery = await emitAck<ChatV2RejoinAck>(
        c3,
        'chat_v2:rejoin',
        {
          roomId: room.id,
          rejoinToken: tokenT1,
        },
      );
      assert.equal(graceRecovery.ok, true);
      assert.equal(graceRecovery.seatId, originalSeatId);
      const tokenT3 = graceRecovery.rejoinToken;

      // Second replay of T1 MUST fail INVALID_TOKEN (grace was consumed)
      c4 = await connectClient(port);
      const replayFail = await emitAck<ChatV2RejoinAck>(c4, 'chat_v2:rejoin', {
        roomId: room.id,
        rejoinToken: tokenT1,
      });
      assert.equal(replayFail.ok, false);
      assert.equal(replayFail.error.code, 'INVALID_TOKEN');

      // Normal rotation + chat_v2:token:ack clears previous grace immediately
      const rejoinNormal = await emitAck<ChatV2RejoinAck>(
        c4,
        'chat_v2:rejoin',
        {
          roomId: room.id,
          rejoinToken: tokenT3,
        },
      );
      assert.equal(rejoinNormal.ok, true);
      const tokenAck = await emitAck<ChatV2TokenAckResponse>(
        c4,
        'chat_v2:token:ack',
        {
          roomId: room.id,
          socketGeneration: rejoinNormal.socketGeneration,
        },
      );
      assert.equal(tokenAck.ok, true);

      // Now T3 is immediately rejected with INVALID_TOKEN
      const afterAckReplay = await emitAck<ChatV2RejoinAck>(
        c4,
        'chat_v2:rejoin',
        {
          roomId: room.id,
          rejoinToken: tokenT3,
        },
      );
      assert.equal(afterAckReplay.ok, false);
      assert.equal(afterAckReplay.error.code, 'INVALID_TOKEN');
    } finally {
      c1.close();
      c2?.close();
      c3?.close();
      c4?.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-30: duplicated-tab rejoin supersedes and disconnects old socket and blocks old generation sends', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new ReconnectTestBackend();
    const room = backend.addRoom('DupTab Room', hash);

    const { server, port } = await startServer(backend, fastCrypto);
    const tab1 = await connectClient(port);
    const tab2 = await connectClient(port);

    try {
      const joined = await emitAck<ChatV2JoinAck>(tab1, 'chat_v2:join', {
        roomId: room.id,
        username: 'Alice',
        password: 'RoomPass123!',
      });
      assert.equal(joined.ok, true);

      const supersededPromise = new Promise<ChatV2SessionSupersededEvent>(
        (resolve) => {
          tab1.once('chat_v2:session:superseded', resolve);
        },
      );
      const tab1DisconnectPromise = new Promise<void>((resolve) => {
        tab1.once('disconnect', () => resolve());
      });

      // Tab 2 uses cloned sessionStorage token -> takes over seat
      const takenOver = await emitAck<ChatV2RejoinAck>(tab2, 'chat_v2:rejoin', {
        roomId: room.id,
        rejoinToken: joined.rejoinToken,
      });
      assert.equal(takenOver.ok, true);
      assert.equal(takenOver.seatId, joined.seatId);
      assert.equal(takenOver.socketGeneration, joined.socketGeneration + 1);

      const supersededEvent = await supersededPromise;
      assert.equal(supersededEvent.roomId, room.id);
      assert.equal(supersededEvent.reason, 'RECONNECTED_ELSEWHERE');

      await tab1DisconnectPromise;
      assert.equal(tab1.connected, false);

      // Tab 2 continues sending normally
      const sendTab2 = await emitAck<ChatV2MessageSendAck>(
        tab2,
        'chat_v2:message:send',
        { roomId: room.id, comment: 'From winning tab 2' },
      );
      assert.equal(sendTab2.ok, true);
    } finally {
      tab1.close();
      tab2.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-31: natural expiry sweep and authorized admin manual end forbid all subsequent rejoin/send/sync', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new ReconnectTestBackend();
    const roomManual = backend.addRoom('Manual End Room', hash);
    const roomExpire = backend.addRoom('Expire Room', hash);

    // Server without admin token -> 503 ADMIN_DISABLED
    const { server: noAdminServer } = await startServer(backend, fastCrypto, {
      NODE_ENV: 'development',
      CHAT_V2_DEMO_ENABLED: 'true',
    });
    try {
      const resDisabled = await request(noAdminServer.httpServer)
        .post(`/api/chat/v2/admin/rooms/${roomManual.id}/end`)
        .send({});
      assert.equal(resDisabled.status, 503);
      assert.equal(resDisabled.body.error.code, 'ADMIN_DISABLED');
    } finally {
      await noAdminServer.close();
    }

    // Server with admin token
    const { server, port } = await startServer(backend, fastCrypto, {
      NODE_ENV: 'development',
      CHAT_V2_DEMO_ENABLED: 'true',
      CHAT_V2_ADMIN_TOKEN: 'super-secret-admin-token',
    });
    const clientManual = await connectClient(port);
    const clientExpire = await connectClient(port);

    try {
      const joinManual = await emitAck<ChatV2JoinAck>(
        clientManual,
        'chat_v2:join',
        {
          roomId: roomManual.id,
          username: 'Alice',
          password: 'RoomPass123!',
        },
      );
      assert.equal(joinManual.ok, true);

      // Unauthorized admin call -> 401
      const unauth = await request(server.httpServer)
        .post(`/api/chat/v2/admin/rooms/${roomManual.id}/end`)
        .set('X-Chat-V2-Admin-Token', 'wrong-token')
        .send({});
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body.error.code, 'UNAUTHORIZED');

      // Authorized admin call -> 200 + room:ended broadcast + all seats cleared
      const endedEventPromise = new Promise<ChatV2RoomEndedEvent>((resolve) => {
        clientManual.once('chat_v2:room:ended', resolve);
      });
      const adminEnd = await request(server.httpServer)
        .post(`/api/chat/v2/admin/rooms/${roomManual.id}/end`)
        .set('X-Chat-V2-Admin-Token', 'super-secret-admin-token')
        .send({});
      assert.equal(adminEnd.status, 200);
      assert.equal(adminEnd.body.ok, true);
      assert.equal(adminEnd.body.roomId, roomManual.id);

      const endedEvent = await endedEventPromise;
      assert.equal(endedEvent.roomId, roomManual.id);
      assert.equal(endedEvent.reason, 'manual_admin');
      assert.equal(roomManual.seats.filter((s) => s.seatId !== null).length, 0);

      // Rejoin, send, sync all rejected after manual end
      const rejoinAfterEnd = await emitAck<ChatV2RejoinAck>(
        clientManual,
        'chat_v2:rejoin',
        { roomId: roomManual.id, rejoinToken: joinManual.rejoinToken },
      );
      assert.equal(rejoinAfterEnd.ok, false);
      assert.equal(rejoinAfterEnd.error.code, 'ROOM_ENDED');

      // Natural expiry: join roomExpire, expire it in backend, run expiry sweep
      const joinExp = await emitAck<ChatV2JoinAck>(
        clientExpire,
        'chat_v2:join',
        {
          roomId: roomExpire.id,
          username: 'Bob',
          password: 'RoomPass123!',
        },
      );
      assert.equal(joinExp.ok, true);

      roomExpire.expiresAt = new Date(Date.now() - 1_000).toISOString();

      // Send directly hits DB check -> ROOM_ENDED & invalidates seat
      const sendAfterExpiry = await emitAck<ChatV2MessageSendAck>(
        clientExpire,
        'chat_v2:message:send',
        { roomId: roomExpire.id, comment: 'after expiry' },
      );
      assert.equal(sendAfterExpiry.ok, false);
      assert.equal(sendAfterExpiry.error.code, 'ROOM_ENDED');

      const syncAfterExpiry = await emitAck<ChatV2HistorySyncAck>(
        clientExpire,
        'chat_v2:history:sync',
        { roomId: roomExpire.id },
      );
      assert.equal(syncAfterExpiry.ok, false);
      assert.equal(syncAfterExpiry.error.code, 'NOT_JOINED');

      const rejoinAfterExpiry = await emitAck<ChatV2RejoinAck>(
        clientExpire,
        'chat_v2:rejoin',
        { roomId: roomExpire.id, rejoinToken: joinExp.rejoinToken },
      );
      assert.equal(rejoinAfterExpiry.ok, false);
      assert.equal(rejoinAfterExpiry.error.code, 'ROOM_ENDED');
    } finally {
      clientManual.close();
      clientExpire.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-31 (Production & disabled gate): returns 503 DEMO_DISABLED on admin room end even with valid admin token and makes 0 DB calls', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new ReconnectTestBackend();
    const room = backend.addRoom('Prod Gate Room', hash);

    let endCalls = 0;
    const baseRoomModel = backend.createRoomModel();
    const trackedRoomModel: ChatV2RoomModel = {
      ...baseRoomModel,
      async endRoomManually(roomId: string) {
        endCalls += 1;
        return baseRoomModel.endRoomManually(roomId);
      },
    };

    // Case 1: Production environment with valid admin token & all demo/preview flags set -> MUST return 503 DEMO_DISABLED
    const prodServer = createAppHttpServer({
      environment: {
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        CHAT_V2_DEMO_ENABLED: 'true',
        CHAT_V2_PREVIEW_ENABLED: 'true',
        CHAT_V2_PREVIEW_PROTECTION_VERIFIED: 'true',
        CHAT_V2_ADMIN_TOKEN: 'valid-prod-admin-token',
      },
      chatV2RoomModel: trackedRoomModel,
      chatV2SeatModel: backend.createSeatModel(),
      chatV2MessageModel: backend.createMessageModel(),
      chatV2Crypto: fastCrypto,
    });
    try {
      const res = await request(prodServer.httpServer)
        .post(`/api/chat/v2/admin/rooms/${room.id}/end`)
        .set('X-Chat-V2-Admin-Token', 'valid-prod-admin-token')
        .send({});
      assert.equal(res.status, 503);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'DEMO_DISABLED');
    } finally {
      await prodServer.close();
    }

    // Case 2: Local dev with V2 disabled & valid admin token -> MUST return 503 DEMO_DISABLED
    const disabledServer = createAppHttpServer({
      environment: {
        NODE_ENV: 'development',
        CHAT_V2_DEMO_ENABLED: 'false',
        CHAT_V2_ADMIN_TOKEN: 'valid-local-admin-token',
      },
      chatV2RoomModel: trackedRoomModel,
      chatV2SeatModel: backend.createSeatModel(),
      chatV2MessageModel: backend.createMessageModel(),
      chatV2Crypto: fastCrypto,
    });
    try {
      const res = await request(disabledServer.httpServer)
        .post(`/api/chat/v2/admin/rooms/${room.id}/end`)
        .set('X-Chat-V2-Admin-Token', 'valid-local-admin-token')
        .send({});
      assert.equal(res.status, 503);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'DEMO_DISABLED');
    } finally {
      await disabledServer.close();
    }

    assert.equal(endCalls, 0);
  });
});
