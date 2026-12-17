import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';

import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';

import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import {
  CHAT_V2_NAMESPACE,
  CHAT_V2_ROOM_CAPACITY,
  ChatV2DatabaseError,
  formatChatV2SeatChannel,
  type ChatV2Broadcaster,
  type ChatV2HistorySyncAck,
  type ChatV2JoinAck,
  type ChatV2Message,
  type ChatV2MessageModel,
  type ChatV2MessageNewEvent,
  type ChatV2MessageSendAck,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
} from '../../src/apps/chat_v2/chatV2Types.js';
import {
  createAppHttpServer,
  type AppHttpServerInstance,
} from '../../src/httpServer.js';

type SeatRow = {
  seatNo: number;
  seatId: string | null;
  username: string | null;
  rejoinTokenHash: string | null;
  activeSocketId: string | null;
  socketGeneration: number;
};

type RoomRow = {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  seats: SeatRow[];
  messages: ChatV2Message[];
};

class MessageTestBackend {
  readonly rooms = new Map<string, RoomRow>();
  nextId = 1n;
  deferredInsertGate: Promise<void> | null = null;
  failNextInsert = false;
  insertCalls = 0;

  addRoom(name: string, passwordHash: string): RoomRow {
    const id = crypto.randomUUID();
    const now = Date.now();
    const room: RoomRow = {
      id,
      name,
      passwordHash,
      durationMinutes: 15,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 15 * 60_000).toISOString(),
      endedAt: null,
      seats: Array.from({ length: CHAT_V2_ROOM_CAPACITY }, (_, idx) => ({
        seatNo: idx + 1,
        seatId: null,
        username: null,
        rejoinTokenHash: null,
        activeSocketId: null,
        socketGeneration: 0,
      })),
      messages: [],
    };
    this.rooms.set(id, room);
    return room;
  }

  private isActive(room: RoomRow): boolean {
    return room.endedAt === null && Date.parse(room.expiresAt) > Date.now();
  }

  private targets(room: RoomRow): ChatV2SeatChannelTarget[] {
    return room.seats
      .filter((s) => s.seatId !== null && s.activeSocketId !== null)
      .map((s) => ({
        seatId: s.seatId!,
        socketId: s.activeSocketId!,
        socketGeneration: s.socketGeneration,
      }));
  }

  private summary(room: RoomRow): ChatV2RoomSummary {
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
        const room = this.addRoom(name, passwordHash);
        room.durationMinutes = durationMinutes;
        return { ok: true, room: this.summary(room) };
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
      room: RoomRow,
      seatId: string,
      socketId: string,
      gen: number,
    ) => {
      const found = room.seats.find(
        (s) =>
          s.seatId === seatId &&
          s.activeSocketId === socketId &&
          s.socketGeneration === gen,
      );
      if (found) {
        found.seatId = null;
        found.username = null;
        found.rejoinTokenHash = null;
        found.activeSocketId = null;
        found.socketGeneration += 1;
      }
      return {
        released: Boolean(found),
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
        if (!room) return false;
        const seat = room.seats.find(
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
        this.insertCalls += 1;
        if (this.deferredInsertGate) {
          await this.deferredInsertGate;
        }
        if (this.failNextInsert) {
          this.failNextInsert = false;
          throw new ChatV2DatabaseError();
        }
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
        const message: ChatV2Message = {
          id: (this.nextId++).toString(),
          roomId,
          username: seat.username,
          comment,
          createdAt: new Date().toISOString(),
        };
        room.messages.push(message);
        return {
          ok: true,
          message,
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
  backend: MessageTestBackend,
  cryptoHelper: ReturnType<typeof createChatV2Crypto>,
  adapterControl: { healthy: boolean; failAfterCommit?: boolean } = {
    healthy: true,
  },
): Promise<{
  server: AppHttpServerInstance;
  port: number;
  getBroadcastCount: () => number;
}> {
  const holder: { current?: AppHttpServerInstance } = {};
  let broadcastCount = 0;

  const broadcaster: ChatV2Broadcaster = {
    isHealthy: () => adapterControl.healthy,
    checkHealth: async () => adapterControl.healthy,
    async broadcastMessage(targets, payload) {
      if (!adapterControl.healthy || adapterControl.failAfterCommit) {
        return 'unconfirmed';
      }
      broadcastCount += 1;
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
      if (!adapterControl.healthy) return;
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
    notifyLocalDegraded(socketIds, payload) {
      for (const id of socketIds) {
        holder
          .current!.io.of(CHAT_V2_NAMESPACE)
          .sockets.get(id)
          ?.emit('chat_v2:delivery:degraded', payload);
      }
    },
  };

  const server = createAppHttpServer({
    isChatEnabled: () => false,
    isChatV2Enabled: () => true,
    chatV2RoomModel: backend.createRoomModel(),
    chatV2SeatModel: backend.createSeatModel(),
    chatV2MessageModel: backend.createMessageModel(),
    chatV2Crypto: cryptoHelper,
    chatV2Broadcaster: broadcaster,
  });
  holder.current = server;

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.httpServer.address();
  assert.ok(address && typeof address === 'object');
  return {
    server,
    port: address.port,
    getBroadcastCount: () => broadcastCount,
  };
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

describe('TASK-CHAT-V2-C: Commit-after broadcast, room isolation, DB failure guard, boundaries & state dedup', () => {
  it('TST-CHAT-V2-22 / 23: waits for DB commit before ack/broadcast, delivers bidirectionally within Room A, and isolates Room B completely', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new MessageTestBackend();
    const roomA = backend.addRoom('Room A', hash);
    const roomB = backend.addRoom('Room B', hash);

    const { server, port } = await startServer(backend, fastCrypto);
    const [a1, a2, b1] = await Promise.all([
      connectClient(port),
      connectClient(port),
      connectClient(port),
    ]);

    try {
      const [j1, j2, j3] = await Promise.all([
        emitAck<ChatV2JoinAck>(a1, 'chat_v2:join', {
          roomId: roomA.id,
          username: 'Alice',
          password: 'RoomPass123!',
        }),
        emitAck<ChatV2JoinAck>(a2, 'chat_v2:join', {
          roomId: roomA.id,
          username: 'Bob',
          password: 'RoomPass123!',
        }),
        emitAck<ChatV2JoinAck>(b1, 'chat_v2:join', {
          roomId: roomB.id,
          username: 'Carol',
          password: 'RoomPass123!',
        }),
      ]);
      assert.equal(j1.ok, true);
      assert.equal(j2.ok, true);
      assert.equal(j3.ok, true);

      const receivedA1: ChatV2MessageNewEvent[] = [];
      const receivedA2: ChatV2MessageNewEvent[] = [];
      const receivedB1: ChatV2MessageNewEvent[] = [];
      a1.on('chat_v2:message:new', (e: ChatV2MessageNewEvent) =>
        receivedA1.push(e),
      );
      a2.on('chat_v2:message:new', (e: ChatV2MessageNewEvent) =>
        receivedA2.push(e),
      );
      b1.on('chat_v2:message:new', (e: ChatV2MessageNewEvent) =>
        receivedB1.push(e),
      );

      // Deferred DB commit Promise: verify 0 acks & 0 broadcasts before commit resolves
      let releaseCommit!: () => void;
      backend.deferredInsertGate = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });

      let sendAckResolved = false;
      const sendPromise = emitAck<ChatV2MessageSendAck>(
        a1,
        'chat_v2:message:send',
        { roomId: roomA.id, comment: '  Hello Room A!  ' },
      ).then((ack) => {
        sendAckResolved = true;
        return ack;
      });

      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sendAckResolved, false);
      assert.equal(receivedA1.length, 0);
      assert.equal(receivedA2.length, 0);
      assert.equal(receivedB1.length, 0);

      // Release commit -> ack & Room A broadcasts arrive once each; Room B stays 0
      releaseCommit();
      backend.deferredInsertGate = null;
      const ack1 = await sendPromise;
      assert.equal(ack1.ok, true);
      assert.equal(ack1.delivery, 'published');
      assert.equal(ack1.message.comment, 'Hello Room A!');
      assert.equal(ack1.message.roomId, roomA.id);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedA1.length, 1);
      assert.equal(receivedA2.length, 1);
      assert.equal(receivedB1.length, 0);

      // Room B sync confirms zero leakage from Room A
      const syncB = await emitAck<ChatV2HistorySyncAck>(
        b1,
        'chat_v2:history:sync',
        { roomId: roomB.id },
      );
      assert.equal(syncB.ok, true);
      assert.equal(syncB.messages.length, 0);

      // Opposite direction A2 -> A1
      const ack2 = await emitAck<ChatV2MessageSendAck>(
        a2,
        'chat_v2:message:send',
        { roomId: roomA.id, comment: 'Reply from Bob' },
      );
      assert.equal(ack2.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedA1.length, 2);
      assert.equal(receivedA2.length, 2);
      assert.equal(receivedB1.length, 0);
    } finally {
      a1.close();
      a2.close();
      b1.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-24 / 26: DB failure emits 0 broadcasts, post-commit adapter failure returns unconfirmed without local fallback, and comment boundaries reject before DB', async () => {
    const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
    const hash = await fastCrypto.hashPassword('RoomPass123!');
    const backend = new MessageTestBackend();
    const room = backend.addRoom('Room Fail', hash);
    const adapterControl = { healthy: true, failAfterCommit: false };

    const { server, port, getBroadcastCount } = await startServer(
      backend,
      fastCrypto,
      adapterControl,
    );
    const [c1, c2] = await Promise.all([
      connectClient(port),
      connectClient(port),
    ]);

    try {
      await emitAck<ChatV2JoinAck>(c1, 'chat_v2:join', {
        roomId: room.id,
        username: 'Alice',
        password: 'RoomPass123!',
      });
      await emitAck<ChatV2JoinAck>(c2, 'chat_v2:join', {
        roomId: room.id,
        username: 'Bob',
        password: 'RoomPass123!',
      });

      const receivedC2: ChatV2MessageNewEvent[] = [];
      c2.on('chat_v2:message:new', (e: ChatV2MessageNewEvent) =>
        receivedC2.push(e),
      );
      const degradedEvents: unknown[] = [];
      c1.on('chat_v2:delivery:degraded', (e) => degradedEvents.push(e));

      // TST-CHAT-V2-26: invalid comment boundaries never hit DB
      const badComments = ['', '   ', '🚀'.repeat(2001), 123];
      for (const bad of badComments) {
        const res = await emitAck<ChatV2MessageSendAck>(
          c1,
          'chat_v2:message:send',
          { roomId: room.id, comment: bad },
        );
        assert.equal(res.ok, false);
        assert.equal(res.error.code, 'VALIDATION_ERROR');
      }
      assert.equal(backend.insertCalls, 0);

      // Exact 2000 astral emoji succeeds
      const ok2000 = await emitAck<ChatV2MessageSendAck>(
        c1,
        'chat_v2:message:send',
        { roomId: room.id, comment: '🚀'.repeat(2000) },
      );
      assert.equal(ok2000.ok, true);
      assert.equal(getBroadcastCount(), 1);

      // TST-CHAT-V2-24: DB failure -> DB_UNAVAILABLE, 0 broadcasts
      backend.failNextInsert = true;
      const dbErr = await emitAck<ChatV2MessageSendAck>(
        c1,
        'chat_v2:message:send',
        { roomId: room.id, comment: 'should fail DB' },
      );
      assert.equal(dbErr.ok, false);
      assert.equal(dbErr.error.code, 'DB_UNAVAILABLE');
      assert.equal(getBroadcastCount(), 1);

      // Post-commit Adapter failure -> saved in DB, delivery='unconfirmed', NO local broadcast, history:sync recovers
      adapterControl.failAfterCommit = true;
      const unconfirmed = await emitAck<ChatV2MessageSendAck>(
        c1,
        'chat_v2:message:send',
        { roomId: room.id, comment: 'saved during adapter outage' },
      );
      assert.equal(unconfirmed.ok, true);
      assert.equal(unconfirmed.delivery, 'unconfirmed');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(degradedEvents.length, 1);
      assert.equal(receivedC2.length, 1); // Only the earlier published message

      const recovered = await emitAck<ChatV2HistorySyncAck>(
        c2,
        'chat_v2:history:sync',
        { roomId: room.id },
      );
      assert.equal(recovered.ok, true);
      assert.equal(
        recovered.messages.some(
          (m) => m.comment === 'saved during adapter outage',
        ),
        true,
      );
    } finally {
      c1.close();
      c2.close();
      await server.close();
    }
  });

  it('TST-CHAT-V2-27 / 32: client state.js deduplicates BIGINT IDs, maintains newest 20 ascending, and drops delayed events from previous room', async () => {
    const stateUrl = pathToFileURL(
      path.join(process.cwd(), 'public/chat_v2/state.js'),
    ).href;
    const { createChatV2State } = (await import(stateUrl)) as {
      createChatV2State: () => {
        state: { roomViewToken: number; currentRoom: { id: string } | null };
        enterRoom: (args: {
          room: {
            id: string;
            name: string;
            occupiedSeats: number;
            capacity: number;
            expiresAt: string;
          };
          seatNo: number;
          seatId: string;
          rejoinToken: string;
          socketGeneration: number;
          messages: ChatV2Message[];
        }) => number;
        mergeMessages: (
          roomId: string,
          expectedViewToken: number,
          incoming: ChatV2Message[],
        ) => boolean;
        getOrderedMessages: () => ChatV2Message[];
        updateCurrentRoomStatus: (
          roomId: string,
          expectedViewToken: number,
          status: { occupiedSeats: number; expiresAt: string },
        ) => boolean;
      };
    };

    const store = createChatV2State();
    const sameTs = '2026-12-17T12:00:00.000Z';
    const baseBigInt = 9007199254740993n; // > Number.MAX_SAFE_INTEGER

    const roomAViewToken = store.enterRoom({
      room: {
        id: 'room-a',
        name: 'Room A',
        occupiedSeats: 1,
        capacity: 5,
        expiresAt: '2026-12-17T12:15:00.000Z',
      },
      seatNo: 1,
      seatId: 'seat-a',
      rejoinToken: 'tok-a',
      socketGeneration: 1,
      messages: Array.from({ length: 25 }, (_, i) => ({
        id: (baseBigInt + BigInt(i)).toString(),
        roomId: 'room-a',
        username: 'U',
        comment: `msg-${i + 1}`,
        createdAt: sameTs,
      })),
    });

    // Duplicate overlapping message (same BIGINT id) + max 20 chronological ascending
    store.mergeMessages('room-a', roomAViewToken, [
      {
        id: (baseBigInt + 24n).toString(),
        roomId: 'room-a',
        username: 'U',
        comment: 'msg-25',
        createdAt: sameTs,
      },
    ]);
    const orderedA = store.getOrderedMessages();
    assert.equal(orderedA.length, 20);
    assert.equal(orderedA[0]?.comment, 'msg-6');
    assert.equal(orderedA[19]?.comment, 'msg-25');

    // Switch to Room B -> increments roomViewToken and resets messages
    const roomBViewToken = store.enterRoom({
      room: {
        id: 'room-b',
        name: 'Room B',
        occupiedSeats: 1,
        capacity: 5,
        expiresAt: '2026-12-17T12:15:00.000Z',
      },
      seatNo: 1,
      seatId: 'seat-b',
      rejoinToken: 'tok-b',
      socketGeneration: 1,
      messages: [],
    });
    assert.ok(roomBViewToken > roomAViewToken);

    // Delayed event from Room A (either old viewToken or wrong roomId) MUST be rejected
    assert.equal(
      store.mergeMessages('room-a', roomAViewToken, [
        {
          id: (baseBigInt + 100n).toString(),
          roomId: 'room-a',
          username: 'DelayedA',
          comment: 'late from A',
          createdAt: sameTs,
        },
      ]),
      false,
    );
    assert.equal(
      store.mergeMessages('room-a', roomBViewToken, [
        {
          id: (baseBigInt + 101n).toString(),
          roomId: 'room-a',
          username: 'DelayedA',
          comment: 'wrong room',
          createdAt: sameTs,
        },
      ]),
      false,
    );
    assert.equal(
      store.updateCurrentRoomStatus('room-a', roomAViewToken, {
        occupiedSeats: 5,
        expiresAt: sameTs,
      }),
      false,
    );
    assert.equal(store.getOrderedMessages().length, 0);
  });
});
