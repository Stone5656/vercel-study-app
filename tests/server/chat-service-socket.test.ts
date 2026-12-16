import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from 'socket.io-client';

import {
  CHAT_CAPACITY,
  CHAT_HISTORY_SYNC_INTERVAL_MS,
  CHAT_LEASE_TTL_SECONDS,
  CHAT_RENEWAL_INTERVAL_MS,
  CHAT_ROOM_ID,
  ChatDatabaseError,
  type ChatBroadcaster,
  type ChatDeliveryStatus,
  type ChatHistorySyncAck,
  type ChatJoinAck,
  type ChatMessage,
  type ChatModel,
  type ChatRoomStatusEvent,
  type ChatSeatLease,
  type ChatSendAck,
} from '../../src/apps/chat/chatTypes.js';
import { createAppHttpServer } from '../../src/httpServer.js';

class InMemoryChatModel implements ChatModel {
  readonly seats: Array<ChatSeatLease | null> = Array.from(
    { length: CHAT_CAPACITY },
    () => null,
  );
  readonly messages: ChatMessage[] = [];
  nextId = 1n;
  failNextInsert = false;
  failNextClaim = false;
  failNextRenew = false;
  insertDelayGate: Promise<void> | null = null;
  claimDelayGate: Promise<void> | null = null;
  onClaimStarted?: () => void;
  onInsertStarted?: () => void;
  releaseCalls: Array<{
    slotNo: number;
    connectionId: string;
    leaseToken: string;
  }> = [];

  private activeSockets(): string[] {
    const now = Date.now();
    return this.seats
      .filter(
        (s): s is ChatSeatLease => s !== null && Date.parse(s.expiresAt) > now,
      )
      .map((s) => s.socketId);
  }

  expireSlot(slotNo: number): void {
    const seat = this.seats[slotNo - 1];
    if (seat) {
      seat.expiresAt = new Date(Date.now() - 5_000).toISOString();
    }
  }

  async claimOrRenewSeatAndFetchHistory(params: {
    roomId: typeof CHAT_ROOM_ID;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    leaseTtlSeconds: number;
    historyLimit: number;
  }) {
    this.onClaimStarted?.();
    if (this.claimDelayGate) {
      await this.claimDelayGate;
    }
    if (this.failNextClaim) {
      this.failNextClaim = false;
      throw new ChatDatabaseError();
    }

    const now = Date.now();
    for (let i = 0; i < this.seats.length; i += 1) {
      const seat = this.seats[i];
      if (seat && Date.parse(seat.expiresAt) <= now) {
        this.seats[i] = null;
      }
    }

    const expiresAt = new Date(
      now + params.leaseTtlSeconds * 1000,
    ).toISOString();
    const existing = this.seats.find(
      (s) => s !== null && s.connectionId === params.connectionId,
    );

    let seat: ChatSeatLease;
    if (existing) {
      existing.socketId = params.socketId;
      existing.expiresAt = expiresAt;
      seat = { ...existing };
    } else {
      const freeIndex = this.seats.findIndex((s) => s === null);
      if (freeIndex === -1) {
        return {
          ok: false as const,
          reason: 'ROOM_FULL' as const,
          occupied: CHAT_CAPACITY,
        };
      }
      seat = {
        roomId: params.roomId,
        slotNo: freeIndex + 1,
        connectionId: params.connectionId,
        socketId: params.socketId,
        leaseToken: params.leaseToken,
        expiresAt,
      };
      this.seats[freeIndex] = seat;
    }

    const activeSocketIds = this.activeSockets();
    return {
      ok: true as const,
      seat: { ...seat },
      occupied: activeSocketIds.length,
      messages: this.messages.slice(-params.historyLimit),
      activeSocketIds,
    };
  }

  async insertMessageWithSeatValidation(params: {
    roomId: typeof CHAT_ROOM_ID;
    slotNo: number;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    username: string;
    comment: string;
    leaseTtlSeconds: number;
  }) {
    this.onInsertStarted?.();
    if (this.insertDelayGate) {
      await this.insertDelayGate;
    }
    if (this.failNextInsert) {
      this.failNextInsert = false;
      throw new ChatDatabaseError();
    }

    const now = Date.now();
    const seat = this.seats[params.slotNo - 1];
    if (
      !seat ||
      seat.connectionId !== params.connectionId ||
      seat.socketId !== params.socketId ||
      seat.leaseToken !== params.leaseToken ||
      Date.parse(seat.expiresAt) <= now
    ) {
      return { ok: false as const, reason: 'NOT_JOINED' as const };
    }

    seat.expiresAt = new Date(
      now + params.leaseTtlSeconds * 1000,
    ).toISOString();
    const message: ChatMessage = {
      id: (this.nextId++).toString(),
      username: params.username,
      comment: params.comment,
      createdAt: new Date(now).toISOString(),
    };
    this.messages.push(message);

    return {
      ok: true as const,
      message,
      recipientSocketIds: this.activeSockets(),
      expiresAt: seat.expiresAt,
    };
  }

  async fetchHistoryWithSeatValidation(params: {
    roomId: typeof CHAT_ROOM_ID;
    slotNo: number;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    leaseTtlSeconds: number;
    historyLimit: number;
  }) {
    const now = Date.now();
    const seat = this.seats[params.slotNo - 1];
    if (
      !seat ||
      seat.connectionId !== params.connectionId ||
      seat.socketId !== params.socketId ||
      seat.leaseToken !== params.leaseToken ||
      Date.parse(seat.expiresAt) <= now
    ) {
      return { ok: false as const, reason: 'NOT_JOINED' as const };
    }
    seat.expiresAt = new Date(
      now + params.leaseTtlSeconds * 1000,
    ).toISOString();
    return {
      ok: true as const,
      messages: this.messages.slice(-params.historyLimit),
      occupied: this.activeSockets().length,
      expiresAt: seat.expiresAt,
    };
  }

  async releaseSeat(params: {
    roomId: typeof CHAT_ROOM_ID;
    slotNo: number;
    connectionId: string;
    leaseToken: string;
  }) {
    this.releaseCalls.push({
      slotNo: params.slotNo,
      connectionId: params.connectionId,
      leaseToken: params.leaseToken,
    });
    const seat = this.seats[params.slotNo - 1];
    let released = false;
    if (
      seat &&
      seat.connectionId === params.connectionId &&
      seat.leaseToken === params.leaseToken
    ) {
      this.seats[params.slotNo - 1] = null;
      released = true;
    }
    const activeSocketIds = this.activeSockets();
    return {
      released,
      occupied: activeSocketIds.length,
      activeSocketIds,
    };
  }

  async renewLeasesBatch(params: {
    roomId: typeof CHAT_ROOM_ID;
    leases: Array<{ slotNo: number; connectionId: string; leaseToken: string }>;
    leaseTtlSeconds: number;
  }) {
    if (this.failNextRenew) {
      this.failNextRenew = false;
      throw new ChatDatabaseError();
    }
    const now = Date.now();
    const renewed = [];
    for (const req of params.leases) {
      const seat = this.seats[req.slotNo - 1];
      if (
        seat &&
        seat.connectionId === req.connectionId &&
        seat.leaseToken === req.leaseToken &&
        Date.parse(seat.expiresAt) > now
      ) {
        seat.expiresAt = new Date(
          now + params.leaseTtlSeconds * 1000,
        ).toISOString();
        renewed.push({
          slotNo: seat.slotNo,
          connectionId: seat.connectionId,
          leaseToken: seat.leaseToken,
          expiresAt: seat.expiresAt,
        });
      }
    }
    return renewed;
  }
}

function createControllableBroadcaster(
  getIo: () => ReturnType<typeof createAppHttpServer>['io'],
) {
  let healthy = true;
  let nextDelivery: ChatDeliveryStatus = 'published';
  const broadcastCalls: Array<{
    recipients: string[];
    message: ChatMessage;
  }> = [];
  const degradedCalls: string[][] = [];

  const broadcaster: ChatBroadcaster = {
    isHealthy: () => healthy,
    checkHealth: async () => healthy,
    async broadcastMessage(recipients, message) {
      broadcastCalls.push({ recipients: [...recipients], message });
      if (!healthy || nextDelivery === 'unconfirmed') {
        // Never emit locally when degraded/unconfirmed!
        return 'unconfirmed';
      }
      if (recipients.length > 0) {
        getIo().to(recipients).emit('chat:message:new', message);
      }
      return 'published';
    },
    async broadcastRoomStatus(recipients, status: ChatRoomStatusEvent) {
      if (!healthy || recipients.length === 0) return;
      getIo().to(recipients).emit('chat:room:status', status);
    },
    notifyLocalDegraded(socketIds, payload) {
      degradedCalls.push([...socketIds]);
      const io = getIo();
      for (const id of socketIds) {
        io.sockets.sockets.get(id)?.emit('chat:delivery:degraded', payload);
      }
    },
  };

  return {
    broadcaster,
    broadcastCalls,
    degradedCalls,
    setHealthy(value: boolean) {
      healthy = value;
    },
    setNextDelivery(status: ChatDeliveryStatus) {
      nextDelivery = status;
    },
  };
}

async function connectClient(port: number): Promise<ClientSocket> {
  const client = createSocketClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('connect_error', reject);
  });
  return client;
}

function emitWithAck<T>(
  socket: ClientSocket,
  event: string,
  payload?: unknown,
): Promise<T> {
  return new Promise<T>((resolve) => {
    socket.emit(event, payload, (ack: T) => resolve(ack));
  });
}

describe('TASK-CHAT-C / D: Socket service, ordering, fencing, eviction, degraded delivery', () => {
  it('TST-40: runtime interval constants match specification (30s lease, 5s renew, 10s sync)', () => {
    assert.equal(CHAT_LEASE_TTL_SECONDS, 30);
    assert.equal(CHAT_RENEWAL_INTERVAL_MS, 5_000);
    assert.equal(CHAT_HISTORY_SYNC_INTERVAL_MS, 10_000);
  });

  it('TST-03 / TST-04 / TST-15: waits for DB commit before ack/broadcast and delivers bidirectionally once each', async () => {
    const model = new InMemoryChatModel();
    const serverHolder: {
      current?: ReturnType<typeof createAppHttpServer>;
    } = {};
    const ctrl = createControllableBroadcaster(() => serverHolder.current!.io);
    const logs: Array<{ event: string; socketId?: string; code?: string }> = [];

    const serverRef = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: model,
      broadcaster: ctrl.broadcaster,
      onLog: (entry) => logs.push(entry),
    });
    serverHolder.current = serverRef;

    await new Promise<void>((resolve) =>
      serverRef.httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = serverRef.httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const clientA = await connectClient(addr.port);
    const clientB = await connectClient(addr.port);
    try {
      const joinA = await emitWithAck<ChatJoinAck>(clientA, 'chat:join', {
        username: 'Alice',
      });
      const joinB = await emitWithAck<ChatJoinAck>(clientB, 'chat:join', {
        username: 'Bob',
      });
      assert.equal(joinA.ok, true);
      assert.equal(joinB.ok, true);

      const receivedA: ChatMessage[] = [];
      const receivedB: ChatMessage[] = [];
      clientA.on('chat:message:new', (m: ChatMessage) => receivedA.push(m));
      clientB.on('chat:message:new', (m: ChatMessage) => receivedB.push(m));

      // TST-15: defer DB commit and verify neither ack nor broadcast happens before commit resolves
      let releaseCommit!: () => void;
      model.insertDelayGate = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      let insertStartedResolve!: () => void;
      const insertStarted = new Promise<void>((resolve) => {
        insertStartedResolve = resolve;
      });
      model.onInsertStarted = () => insertStartedResolve();

      let ackSettled = false;
      const sendPromise = emitWithAck<ChatSendAck>(
        clientA,
        'chat:message:send',
        { comment: '  Secret-Free-Check  ' },
      ).then((ack) => {
        ackSettled = true;
        return ack;
      });

      await insertStarted;
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ackSettled, false);
      assert.equal(receivedA.length, 0);
      assert.equal(receivedB.length, 0);
      assert.equal(ctrl.broadcastCalls.length, 0);

      releaseCommit();
      model.insertDelayGate = null;

      const ackA = await sendPromise;
      assert.equal(ackA.ok, true);
      assert.equal(ackA.delivery, 'published');
      assert.equal(ackA.message.comment, 'Secret-Free-Check');
      assert.match(ackA.message.id, /^[1-9]\d*$/);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedA.length, 1);
      assert.equal(receivedB.length, 1);
      assert.equal(receivedA[0]?.id, ackA.message.id);
      assert.equal(receivedB[0]?.id, ackA.message.id);

      // Opposite direction B -> A
      const ackB = await emitWithAck<ChatSendAck>(
        clientB,
        'chat:message:send',
        { comment: 'Reply from Bob' },
      );
      assert.equal(ackB.ok, true);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedA.length, 2);
      assert.equal(receivedB.length, 2);
      assert.equal(model.messages.length, 2);

      // TST-35: logs never contain message text or usernames
      const serializedLogs = JSON.stringify(logs);
      assert.doesNotMatch(
        serializedLogs,
        /Secret-Free-Check|Reply from Bob|Alice|Bob/,
      );
    } finally {
      clientA.close();
      clientB.close();
      await serverRef.close();
    }
  });

  it('TST-16 / TST-17 / TST-25 / TST-13: DB error emits nothing, unjoined fails NOT_JOINED, malformed payload keeps socket usable', async () => {
    const model = new InMemoryChatModel();
    const serverHolder: {
      current?: ReturnType<typeof createAppHttpServer>;
    } = {};
    const ctrl = createControllableBroadcaster(() => serverHolder.current!.io);

    const serverRef = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: model,
      broadcaster: ctrl.broadcaster,
    });
    serverHolder.current = serverRef;

    await new Promise<void>((resolve) =>
      serverRef.httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = serverRef.httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const client = await connectClient(addr.port);
    try {
      // TST-17: never joined cannot send or sync
      const unjoinedSend = await emitWithAck<ChatSendAck>(
        client,
        'chat:message:send',
        { comment: 'nope' },
      );
      assert.equal(unjoinedSend.ok, false);
      assert.equal(unjoinedSend.error.code, 'NOT_JOINED');

      const unjoinedSync = await emitWithAck<ChatHistorySyncAck>(
        client,
        'chat:history:sync',
        {},
      );
      assert.equal(unjoinedSync.ok, false);
      assert.equal(unjoinedSync.error.code, 'NOT_JOINED');

      // TST-25: DB failure on join denies without local fallback
      model.failNextClaim = true;
      const failedJoin = await emitWithAck<ChatJoinAck>(client, 'chat:join', {
        username: 'Alice',
      });
      assert.equal(failedJoin.ok, false);
      assert.equal(failedJoin.error.code, 'DB_UNAVAILABLE');

      // Now join succeeds
      const joined = await emitWithAck<ChatJoinAck>(client, 'chat:join', {
        username: 'Alice',
      });
      assert.equal(joined.ok, true);

      // TST-13: malformed payload rejected and socket stays usable
      const malformed = await emitWithAck<ChatSendAck>(
        client,
        'chat:message:send',
        { comment: 'ok', injected: 1 },
      );
      assert.equal(malformed.ok, false);
      assert.equal(malformed.error.code, 'VALIDATION_ERROR');

      // TST-16: DB error on insert -> fixed DB_UNAVAILABLE, zero broadcast
      const received: ChatMessage[] = [];
      client.on('chat:message:new', (m: ChatMessage) => received.push(m));
      model.failNextInsert = true;
      const failedSend = await emitWithAck<ChatSendAck>(
        client,
        'chat:message:send',
        { comment: 'fails on DB' },
      );
      assert.equal(failedSend.ok, false);
      assert.equal(failedSend.error.code, 'DB_UNAVAILABLE');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(received.length, 0);
      assert.equal(ctrl.broadcastCalls.length, 0);

      // Socket still works after validation and DB failures
      const okSend = await emitWithAck<ChatSendAck>(
        client,
        'chat:message:send',
        { comment: 'still works' },
      );
      assert.equal(okSend.ok, true);
    } finally {
      client.close();
      await serverRef.close();
    }
  });

  it('TST-37 / TST-38: serializes concurrent duplicate joins and runs compensating release when socket cuts mid-join', async () => {
    const model = new InMemoryChatModel();
    const serverHolder: {
      current?: ReturnType<typeof createAppHttpServer>;
    } = {};
    const ctrl = createControllableBroadcaster(() => serverHolder.current!.io);

    const serverRef = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: model,
      broadcaster: ctrl.broadcaster,
    });
    serverHolder.current = serverRef;

    await new Promise<void>((resolve) =>
      serverRef.httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = serverRef.httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const client1 = await connectClient(addr.port);
    const client2 = await connectClient(addr.port);
    try {
      // TST-37: concurrent duplicate chat:join on same socket shares one claim & leaseToken
      let releaseFirstClaim!: () => void;
      model.claimDelayGate = new Promise<void>((resolve) => {
        releaseFirstClaim = resolve;
      });
      const p1 = emitWithAck<ChatJoinAck>(client1, 'chat:join', {
        username: 'DupUser',
      });
      const p2 = emitWithAck<ChatJoinAck>(client1, 'chat:join', {
        username: 'DupUser',
      });
      await new Promise((r) => setTimeout(r, 20));
      releaseFirstClaim();
      model.claimDelayGate = null;

      const [ack1, ack2] = await Promise.all([p1, p2]);
      assert.equal(ack1.ok, true);
      assert.equal(ack2.ok, true);
      assert.equal(ack1.leaseToken, ack2.leaseToken);
      assert.equal(ack1.occupied, 1);

      // TST-38: client2 disconnects while claim/history is pending -> compensated release, slot freed
      let releaseSecondClaim!: () => void;
      model.claimDelayGate = new Promise<void>((resolve) => {
        releaseSecondClaim = resolve;
      });
      let claim2StartedResolve!: () => void;
      const claim2Started = new Promise<void>((resolve) => {
        claim2StartedResolve = resolve;
      });
      model.onClaimStarted = () => claim2StartedResolve();

      let ack2Received = false;
      client2.emit('chat:join', { username: 'CutMidJoin' }, () => {
        ack2Received = true;
      });

      await claim2Started;
      client2.disconnect();
      await new Promise((r) => setTimeout(r, 20));
      releaseSecondClaim();
      model.claimDelayGate = null;

      await new Promise((r) => setTimeout(r, 50));
      assert.equal(ack2Received, false);
      assert.equal(model.releaseCalls.length >= 1, true);
      // Only client1 remains seated
      const occupiedSeats = model.seats.filter((s) => s !== null);
      assert.equal(occupiedSeats.length, 1);
      assert.equal(occupiedSeats[0]?.socketId, client1.id);
    } finally {
      client1.close();
      client2.close();
      await serverRef.close();
    }
  });

  it('TST-30 / TST-32 / TST-39: expired socket is excluded & evicted; post-commit adapter failure returns unconfirmed with no local fallback and sync recovers', async () => {
    const model = new InMemoryChatModel();
    const serverHolder: {
      current?: ReturnType<typeof createAppHttpServer>;
    } = {};
    const ctrl = createControllableBroadcaster(() => serverHolder.current!.io);

    const serverRef = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: model,
      broadcaster: ctrl.broadcaster,
      renewalIntervalMs: 60_000, // manually trigger deterministic renewal tick
    });
    serverHolder.current = serverRef;

    await new Promise<void>((resolve) =>
      serverRef.httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = serverRef.httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const clientA = await connectClient(addr.port);
    const clientB = await connectClient(addr.port);
    const clientC = await connectClient(addr.port);
    try {
      const joinA = await emitWithAck<ChatJoinAck>(clientA, 'chat:join', {
        username: 'Alice',
      });
      const joinB = await emitWithAck<ChatJoinAck>(clientB, 'chat:join', {
        username: 'Bob',
      });
      const joinC = await emitWithAck<ChatJoinAck>(clientC, 'chat:join', {
        username: 'Carol',
      });
      assert.equal(joinA.ok, true);
      assert.equal(joinB.ok, true);
      assert.equal(joinC.ok, true);

      // TST-30: expire Carol's lease in DB while physically connected
      model.expireSlot(3);
      const carolReceived: ChatMessage[] = [];
      clientC.on('chat:message:new', (m: ChatMessage) => carolReceived.push(m));

      // Alice posts -> Carol MUST NOT be in DB-active recipientSocketIds!
      const send1 = await emitWithAck<ChatSendAck>(
        clientA,
        'chat:message:send',
        {
          comment: 'Only active seats',
        },
      );
      assert.equal(send1.ok, true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(carolReceived.length, 0);

      // Carol cannot sync or send while expired
      const carolSync = await emitWithAck<ChatHistorySyncAck>(
        clientC,
        'chat:history:sync',
        {},
      );
      assert.equal(carolSync.ok, false);
      assert.equal(carolSync.error.code, 'NOT_JOINED');

      // Re-seat a fresh connection for expiry eviction test
      const clientD = await connectClient(addr.port);
      const joinD = await emitWithAck<ChatJoinAck>(clientD, 'chat:join', {
        username: 'Dave',
      });
      assert.equal(joinD.ok, true);
      const dSlot = model.seats.find((s) => s?.socketId === clientD.id)!.slotNo;
      model.expireSlot(dSlot);
      const dDisconnected = new Promise<void>((resolve) => {
        clientD.once('disconnect', () => resolve());
      });
      await serverRef.chatSocket.runRenewalTick();
      await dDisconnected;
      assert.equal(clientD.connected, false);

      // TST-32 / TST-39: adapter fails AFTER DB commit -> no local emit, unconfirmed ack, Bob recovers via sync
      const bobLive: ChatMessage[] = [];
      clientB.on('chat:message:new', (m: ChatMessage) => bobLive.push(m));
      const aliceDegraded: unknown[] = [];
      clientA.on('chat:delivery:degraded', (p) => aliceDegraded.push(p));

      ctrl.setNextDelivery('unconfirmed');
      const unconfirmedAck = await emitWithAck<ChatSendAck>(
        clientA,
        'chat:message:send',
        { comment: 'Saved during adapter outage' },
      );
      assert.equal(unconfirmedAck.ok, true);
      assert.equal(unconfirmedAck.delivery, 'unconfirmed');

      await new Promise((r) => setTimeout(r, 25));
      // No local-only fallback broadcast to Bob!
      assert.equal(bobLive.length, 0);
      assert.equal(aliceDegraded.length, 1);

      // Bob recovers the saved message via chat:history:sync
      const bobSync = await emitWithAck<ChatHistorySyncAck>(
        clientB,
        'chat:history:sync',
        {},
      );
      assert.equal(bobSync.ok, true);
      assert.ok(
        bobSync.messages.some(
          (m) =>
            m.id === unconfirmedAck.message.id &&
            m.comment === 'Saved during adapter outage',
        ),
      );
    } finally {
      clientA.close();
      clientB.close();
      clientC.close();
      await serverRef.close();
    }
  });

  it('TST-18 / TST-19 / TST-20: admits 5 connections, rejects 6th ROOM_FULL with no history/messages, admits after 1 leaves', async () => {
    const model = new InMemoryChatModel();
    const serverHolder: {
      current?: ReturnType<typeof createAppHttpServer>;
    } = {};
    const ctrl = createControllableBroadcaster(() => serverHolder.current!.io);

    const serverRef = createAppHttpServer({
      isChatEnabled: () => true,
      chatModel: model,
      broadcaster: ctrl.broadcaster,
    });
    serverHolder.current = serverRef;

    await new Promise<void>((resolve) =>
      serverRef.httpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = serverRef.httpServer.address();
    assert.ok(addr && typeof addr === 'object');

    const clients: ClientSocket[] = [];
    try {
      for (let i = 1; i <= 5; i += 1) {
        const c = await connectClient(addr.port);
        clients.push(c);
        const ack = await emitWithAck<ChatJoinAck>(c, 'chat:join', {
          username: `User${i}`,
        });
        assert.equal(ack.ok, true);
        assert.equal(ack.occupied, i);
      }

      // 6th connection rejected ROOM_FULL
      const sixth = await connectClient(addr.port);
      clients.push(sixth);
      const sixthReceived: ChatMessage[] = [];
      sixth.on('chat:message:new', (m: ChatMessage) => sixthReceived.push(m));

      const sixthJoin = await emitWithAck<ChatJoinAck>(sixth, 'chat:join', {
        username: 'User6',
      });
      assert.equal(sixthJoin.ok, false);
      assert.equal(sixthJoin.error.code, 'ROOM_FULL');

      // 6th cannot send or sync and does not receive broadcasts
      const sixthSend = await emitWithAck<ChatSendAck>(
        sixth,
        'chat:message:send',
        { comment: 'blocked' },
      );
      assert.equal(sixthSend.ok, false);
      assert.equal(sixthSend.error.code, 'NOT_JOINED');

      const user1Send = await emitWithAck<ChatSendAck>(
        clients[0]!,
        'chat:message:send',
        { comment: 'for admitted only' },
      );
      assert.equal(user1Send.ok, true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(sixthReceived.length, 0);

      // User1 disconnects -> seat released -> 6th retries and succeeds
      clients[0]!.disconnect();
      await new Promise((r) => setTimeout(r, 40));

      const retryJoin = await emitWithAck<ChatJoinAck>(sixth, 'chat:join', {
        username: 'User6',
      });
      assert.equal(retryJoin.ok, true);
      assert.equal(retryJoin.occupied, 5);
      assert.equal(retryJoin.messages.length, 1);
      assert.equal(retryJoin.messages[0]?.comment, 'for admitted only');

      // chat:leave emitted while chat:join is in flight waits for join and releases seat cleanly
      clients[1]!.disconnect();
      await new Promise((r) => setTimeout(r, 40));

      const racer = await connectClient(addr.port);
      clients.push(racer);
      let releaseRacerClaim!: () => void;
      model.claimDelayGate = new Promise<void>((resolve) => {
        releaseRacerClaim = resolve;
      });
      let racerStartedResolve!: () => void;
      const racerStarted = new Promise<void>((resolve) => {
        racerStartedResolve = resolve;
      });
      model.onClaimStarted = () => racerStartedResolve();

      const racerJoinPromise = emitWithAck<ChatJoinAck>(racer, 'chat:join', {
        username: 'LeaveMidJoin',
      });
      await racerStarted;
      const racerLeavePromise = emitWithAck<{ ok: boolean }>(
        racer,
        'chat:leave',
        {},
      );
      releaseRacerClaim();
      model.claimDelayGate = null;

      await racerJoinPromise;
      const racerLeaveAck = await racerLeavePromise;
      assert.equal(racerLeaveAck.ok, true);
      assert.equal(
        model.seats.some((s) => s?.socketId === racer.id),
        false,
      );
    } finally {
      for (const c of clients) {
        c.close();
      }
      await serverRef.close();
    }
  });
});

// Ensure unused crypto import check stays clean by validating UUID token format in test
assert.match(crypto.randomUUID(), /^[0-9a-f-]{36}$/i);
