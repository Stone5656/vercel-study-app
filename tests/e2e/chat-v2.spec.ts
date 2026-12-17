import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

import { createChatV2Crypto } from '../../src/apps/chat_v2/chatV2Crypto.js';
import {
  CHAT_V2_NAMESPACE,
  CHAT_V2_ROOM_CAPACITY,
  formatChatV2SeatChannel,
  type ChatV2Broadcaster,
  type ChatV2Message,
  type ChatV2MessageModel,
  type ChatV2RoomModel,
  type ChatV2RoomSummary,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
} from '../../src/apps/chat_v2/chatV2Types.js';
import {
  createAppHttpServer,
  type AppHttpServerInstance,
} from '../../src/httpServer.js';

type E2ESeat = {
  seatNo: number;
  seatId: string | null;
  username: string | null;
  rejoinTokenHash: string | null;
  previousRejoinTokenHash: string | null;
  previousTokenExpiresAtMs: number | null;
  activeSocketId: string | null;
  socketGeneration: number;
};

type E2ERoom = {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  seats: E2ESeat[];
  messages: ChatV2Message[];
};

class BrowserTestChatV2Backend {
  readonly rooms = new Map<string, E2ERoom>();
  nextId = 1n;

  seedMessages(roomId: string, count: number): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const baseMs = Date.parse('2026-12-17T00:00:00.000Z');
    for (let i = 1; i <= count; i += 1) {
      room.messages.push({
        id: (this.nextId++).toString(),
        roomId,
        username: 'SeedUser',
        comment: `SeedMsg-${i}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
  }

  private isActive(room: E2ERoom): boolean {
    return room.endedAt === null && Date.parse(room.expiresAt) > Date.now();
  }

  private summary(room: E2ERoom): ChatV2RoomSummary {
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

  private targets(room: E2ERoom): ChatV2SeatChannelTarget[] {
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
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
          .map((r) => this.summary(r)),
      createRoomWithinLimit: async ({
        name,
        passwordHash,
        durationMinutes,
      }) => {
        const active = Array.from(this.rooms.values()).filter((r) =>
          this.isActive(r),
        );
        if (active.length >= 5) {
          return { ok: false, reason: 'ROOM_LIMIT_REACHED' };
        }
        const id = crypto.randomUUID();
        const now = Date.now();
        const room: E2ERoom = {
          id,
          name,
          passwordHash,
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
      room: E2ERoom,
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
        const cur = room.seats.find(
          (s) => s.seatId !== null && s.rejoinTokenHash === tokenHash,
        );
        const prev = !cur
          ? room.seats.find(
              (s) =>
                s.seatId !== null &&
                s.previousRejoinTokenHash === tokenHash &&
                s.previousTokenExpiresAtMs !== null &&
                s.previousTokenExpiresAtMs > now,
            )
          : undefined;
        const matched = cur ?? prev;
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
        if (prev) {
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
          usedPreviousTokenGrace: Boolean(prev),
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

async function startLocalV2Server(
  backend: BrowserTestChatV2Backend,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{
  server: AppHttpServerInstance;
  baseUrl: string;
}> {
  const fastCrypto = createChatV2Crypto({ N: 1024, r: 8, p: 1 });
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
        holder
          .current!.io.of(CHAT_V2_NAMESPACE)
          .in(channels)
          .socketsLeave(channels);
      }
    },
    async notifySuperseded(target, payload) {
      const channel = formatChatV2SeatChannel(
        target.seatId,
        target.socketGeneration,
      );
      const nsp = holder.current!.io.of(CHAT_V2_NAMESPACE);
      nsp.to(channel).emit('chat_v2:session:superseded', payload);
      nsp.in(channel).socketsLeave(channel);
      setTimeout(() => {
        nsp.in(target.socketId).disconnectSockets(true);
      }, 40).unref();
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
    environment: {
      NODE_ENV: 'development',
      CHAT_V2_DEMO_ENABLED: 'true',
      ...extraEnv,
    },
    isChatEnabled: () => false,
    isChatV2Enabled: () => true,
    chatV2RoomModel: backend.createRoomModel(),
    chatV2SeatModel: backend.createSeatModel(),
    chatV2MessageModel: backend.createMessageModel(),
    chatV2Crypto: fastCrypto,
    chatV2Broadcaster: broadcaster,
  });
  holder.current = server;

  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.httpServer.address();
  if (!address || typeof address !== 'object') {
    throw new Error('Failed to bind ephemeral port');
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function createRoomInUi(
  page: Page,
  name: string,
  password: string,
  durationMinutes = 15,
): Promise<void> {
  await page.locator('#chat-v2-create-name').fill(name);
  await page.locator('#chat-v2-create-password').fill(password);
  await page.locator('#chat-v2-create-duration').fill(String(durationMinutes));
  await page.locator('#chat-v2-create-button').click();
  await expect(page.locator('#chat-v2-room-list')).toContainText(name);
}

async function joinRoomInUi(
  page: Page,
  roomName: string,
  username: string,
  password: string,
): Promise<void> {
  const row = page
    .locator('#chat-v2-room-list li')
    .filter({ hasText: roomName })
    .first();
  await row.locator('.chat-v2-room-join-button').click();
  await expect(page.locator('#chat-v2-join-panel')).toBeVisible();
  await page.locator('#chat-v2-join-username').fill(username);
  await page.locator('#chat-v2-join-password').fill(password);
  await page.locator('#chat-v2-join-submit-button').click();
  await expect(page.locator('#chat-v2-connection-state')).toHaveText('参加中');
}

test.describe('TASK-CHAT-V2-C: Browser E2E room create, messaging, isolation, history & room switch', () => {
  test('TST-CHAT-V2-05 / 22 / 23 / 26: creator does not auto-join, Room A exchanges XSS-safe messages, Room B stays isolated', async ({
    browser,
  }) => {
    const backend = new BrowserTestChatV2Backend();
    const { server, baseUrl } = await startLocalV2Server(backend);

    const ctxA1 = await browser.newContext();
    const ctxA2 = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA1 = await ctxA1.newPage();
    const pageA2 = await ctxA2.newPage();
    const pageB = await ctxB.newPage();

    try {
      await pageA1.goto(`${baseUrl}/chat/v2/`);
      await createRoomInUi(pageA1, 'Room Alpha', 'AlphaPass123!');
      await createRoomInUi(pageA1, 'Room Beta', 'BetaPass123!');

      // TST-CHAT-V2-05: creator is NOT auto-joined
      await expect(pageA1.locator('#chat-v2-connection-state')).toHaveText(
        '未入室',
      );
      await expect(pageA1.locator('#chat-v2-send-button')).toBeDisabled();

      // Join Room Alpha on A1 & A2, Room Beta on B
      await joinRoomInUi(
        pageA1,
        'Room Alpha',
        '<script>window.__xss=1</script>',
        'AlphaPass123!',
      );
      await pageA2.goto(`${baseUrl}/chat/v2/`);
      await joinRoomInUi(pageA2, 'Room Alpha', 'Bob', 'AlphaPass123!');
      await pageB.goto(`${baseUrl}/chat/v2/`);
      await joinRoomInUi(pageB, 'Room Beta', 'Carol', 'BetaPass123!');

      // A1 sends XSS string -> renders safely on A1 & A2 once each; Room Beta sees 0
      const xssText = '<img src=x onerror="window.__xss=2"> Hello Alpha!';
      await pageA1.locator('#chat-v2-comment').fill(xssText);
      await pageA1.locator('#chat-v2-send-button').click();

      await expect(pageA1.locator('#chat-v2-messages li')).toHaveCount(1);
      await expect(pageA2.locator('#chat-v2-messages li')).toHaveCount(1);
      await expect(
        pageA1.locator('#chat-v2-messages .chat-v2-message-comment').first(),
      ).toHaveText(xssText);
      await expect(
        pageA2.locator('#chat-v2-messages .chat-v2-message-comment').first(),
      ).toHaveText(xssText);
      await expect(pageB.locator('#chat-v2-messages li')).toHaveCount(0);

      // Verify zero XSS execution
      const xssA1 = await pageA1.evaluate(
        () => (window as unknown as { __xss?: unknown }).__xss,
      );
      const xssA2 = await pageA2.evaluate(
        () => (window as unknown as { __xss?: unknown }).__xss,
      );
      expect(xssA1).toBeUndefined();
      expect(xssA2).toBeUndefined();
    } finally {
      await ctxA1.close();
      await ctxA2.close();
      await ctxB.close();
      await server.close();
    }
  });

  test('TST-CHAT-V2-25 / 27 / 32: shows newest 20 of 25 oldest-first, deduplicates sync, and switches rooms without leaking old room messages', async ({
    browser,
  }) => {
    const backend = new BrowserTestChatV2Backend();
    const { server, baseUrl } = await startLocalV2Server(backend);

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await pageA.goto(`${baseUrl}/chat/v2/`);
      await createRoomInUi(pageA, 'History Alpha', 'AlphaPass123!');
      await createRoomInUi(pageA, 'Target Beta', 'BetaPass123!');

      const alphaRoom = Array.from(backend.rooms.values()).find(
        (r) => r.name === 'History Alpha',
      )!;
      backend.seedMessages(alphaRoom.id, 25);

      await joinRoomInUi(pageA, 'History Alpha', 'Alice', 'AlphaPass123!');
      const itemsA = pageA.locator('#chat-v2-messages li');
      await expect(itemsA).toHaveCount(20);
      await expect(
        itemsA.first().locator('.chat-v2-message-comment'),
      ).toHaveText('SeedMsg-6');
      await expect(
        itemsA.last().locator('.chat-v2-message-comment'),
      ).toHaveText('SeedMsg-25');

      // Manual sync returns overlapping 20 -> still 20 with zero duplicates
      await pageA.locator('#chat-v2-sync-button').click();
      await expect(itemsA).toHaveCount(20);

      // Page B joins History Alpha as well
      await pageB.goto(`${baseUrl}/chat/v2/`);
      await joinRoomInUi(pageB, 'History Alpha', 'Bob', 'AlphaPass123!');

      // Page A switches from History Alpha -> Target Beta (1-tab-1-room)
      await joinRoomInUi(pageA, 'Target Beta', 'Alice', 'BetaPass123!');
      await expect(pageA.locator('#chat-v2-current-room')).toContainText(
        'Target Beta',
      );
      await expect(pageA.locator('#chat-v2-messages li')).toHaveCount(0);

      // Bob posts in History Alpha -> Alice (now in Target Beta) MUST NOT see it
      await pageB.locator('#chat-v2-comment').fill('Late post in Alpha');
      await pageB.locator('#chat-v2-send-button').click();
      await expect(
        pageB
          .locator('#chat-v2-messages li')
          .last()
          .locator('.chat-v2-message-comment'),
      ).toHaveText('Late post in Alpha');

      await pageA.waitForTimeout(150);
      await expect(pageA.locator('#chat-v2-messages li')).toHaveCount(0);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await server.close();
    }
  });

  test('TST-CHAT-V2-28 / 29 / 32: disconnect preserves seat and disables send, reload & reconnect reuse same seat without duplicate listeners', async ({
    browser,
  }) => {
    const backend = new BrowserTestChatV2Backend();
    const { server, baseUrl } = await startLocalV2Server(backend);

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await pageA.goto(`${baseUrl}/chat/v2/`);
      await createRoomInUi(pageA, 'Reconnect Room', 'ReconPass123!');
      await joinRoomInUi(pageA, 'Reconnect Room', 'Alice', 'ReconPass123!');
      await expect(pageA.locator('#chat-v2-current-room')).toContainText(
        '席#1',
      );

      await pageB.goto(`${baseUrl}/chat/v2/`);
      await joinRoomInUi(pageB, 'Reconnect Room', 'Bob', 'ReconPass123!');
      await expect(pageB.locator('#chat-v2-occupancy')).toHaveText('2 / 5');

      // Server-side transport drop for Alice -> auto-reconnects to exact same seat#1
      const room = Array.from(backend.rooms.values())[0]!;
      const aliceSeat = room.seats.find((s) => s.username === 'Alice')!;
      const aliceSocketId = aliceSeat.activeSocketId!;
      server.io.of(CHAT_V2_NAMESPACE).sockets.get(aliceSocketId)?.conn.close();

      await pageB
        .locator('#chat-v2-comment')
        .fill('Posted during Alice reconnect');
      await pageB.locator('#chat-v2-send-button').click();

      await expect(pageA.locator('#chat-v2-connection-state')).toHaveText(
        '参加中',
      );
      await expect(pageA.locator('#chat-v2-current-room')).toContainText(
        '席#1',
      );
      await expect(pageA.locator('#chat-v2-occupancy')).toHaveText('2 / 5');
      await expect(pageA.locator('#chat-v2-messages li')).toHaveCount(1);
      await expect(
        pageA.locator('#chat-v2-messages .chat-v2-message-comment').first(),
      ).toHaveText('Posted during Alice reconnect');

      // Reload tab A (sessionStorage persists!) -> still reuses exact same seat#1 (occupancy stays 2/5)
      await pageA.reload();
      await expect(pageA.locator('#chat-v2-connection-state')).toHaveText(
        '参加中',
      );
      await expect(pageA.locator('#chat-v2-current-room')).toContainText(
        '席#1',
      );
      await expect(pageA.locator('#chat-v2-occupancy')).toHaveText('2 / 5');

      // New message from Bob arrives strictly once (no duplicate listeners)
      await pageB.locator('#chat-v2-comment').fill('After reload single');
      await pageB.locator('#chat-v2-send-button').click();
      await expect(pageA.locator('#chat-v2-messages li')).toHaveCount(2);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await server.close();
    }
  });

  test('TST-CHAT-V2-30 / 31: duplicated sessionStorage supersedes old tab without reconnect loop, and admin manual end kicks active tab', async ({
    browser,
  }) => {
    const backend = new BrowserTestChatV2Backend();
    const { server, baseUrl } = await startLocalV2Server(backend, {
      CHAT_V2_ADMIN_TOKEN: 'e2e-admin-secret',
    });

    const ctx1 = await browser.newContext();
    const ctx2 = await browser.newContext();
    const page1 = await ctx1.newPage();
    const page2 = await ctx2.newPage();

    try {
      await page1.goto(`${baseUrl}/chat/v2/`);
      await createRoomInUi(page1, 'Admin Room', 'AdminPass123!');
      await joinRoomInUi(page1, 'Admin Room', 'Alice', 'AdminPass123!');

      // Clone sessionStorage from tab 1 into tab 2 (simulates browser tab duplication)
      const clonedSession = await page1.evaluate(() =>
        window.sessionStorage.getItem('chat_v2_session_v1'),
      );
      expect(clonedSession).toBeTruthy();

      await page2.addInitScript((raw) => {
        window.sessionStorage.setItem('chat_v2_session_v1', raw);
      }, clonedSession!);
      await page2.goto(`${baseUrl}/chat/v2/`);

      // Tab 2 takes over seat#1; Tab 1 is superseded, sessionStorage cleared, send disabled
      await expect(page2.locator('#chat-v2-connection-state')).toHaveText(
        '参加中',
      );
      await expect(page2.locator('#chat-v2-current-room')).toContainText(
        '席#1',
      );
      await expect(page1.locator('#chat-v2-connection-state')).toHaveText(
        '未入室',
      );
      await expect(page1.locator('#chat-v2-send-button')).toBeDisabled();
      const tab1SessionAfter = await page1.evaluate(() =>
        window.sessionStorage.getItem('chat_v2_session_v1'),
      );
      expect(tab1SessionAfter).toBeNull();

      // Admin ends the room via authorized HTTP API -> Tab 2 receives ROOM_ENDED and send disabled
      const room = Array.from(backend.rooms.values())[0]!;
      const endRes = await page2.request.post(
        `${baseUrl}/api/chat/v2/admin/rooms/${room.id}/end`,
        {
          headers: { 'X-Chat-V2-Admin-Token': 'e2e-admin-secret' },
        },
      );
      expect(endRes.status()).toBe(200);

      await expect(page2.locator('#chat-v2-connection-state')).toHaveText(
        'ルーム終了',
      );
      await expect(page2.locator('#chat-v2-send-button')).toBeDisabled();
      const tab2SessionAfter = await page2.evaluate(() =>
        window.sessionStorage.getItem('chat_v2_session_v1'),
      );
      expect(tab2SessionAfter).toBeNull();
    } finally {
      await ctx1.close();
      await ctx2.close();
      await server.close();
    }
  });

  test('TST-CHAT-V2-17 / 19: admits 5 browser tabs, rejects 6th with ROOM_FULL, admits 6th after explicit leave', async ({
    browser,
  }) => {
    const backend = new BrowserTestChatV2Backend();
    const { server, baseUrl } = await startLocalV2Server(backend);

    const contexts = await Promise.all(
      Array.from({ length: 6 }, () => browser.newContext()),
    );
    const pages = await Promise.all(contexts.map((c) => c.newPage()));

    try {
      await pages[0]!.goto(`${baseUrl}/chat/v2/`);
      await createRoomInUi(pages[0]!, 'Five Seat Room', 'FivePass123!');

      for (let i = 0; i < 5; i += 1) {
        if (i > 0) {
          await pages[i]!.goto(`${baseUrl}/chat/v2/`);
        }
        await joinRoomInUi(
          pages[i]!,
          'Five Seat Room',
          `User${i + 1}`,
          'FivePass123!',
        );
      }
      await expect(pages[0]!.locator('#chat-v2-occupancy')).toHaveText('5 / 5');

      // 6th tab attempts join -> ROOM_FULL, 0 messages, send disabled
      const sixth = pages[5]!;
      await sixth.goto(`${baseUrl}/chat/v2/`);
      const row = sixth
        .locator('#chat-v2-room-list li')
        .filter({ hasText: 'Five Seat Room' })
        .first();
      await row.locator('.chat-v2-room-join-button').click();
      await sixth.locator('#chat-v2-join-username').fill('User6');
      await sixth.locator('#chat-v2-join-password').fill('FivePass123!');
      await sixth.locator('#chat-v2-join-submit-button').click();

      await expect(sixth.locator('#chat-v2-connection-state')).toHaveText(
        '満席',
      );
      await expect(sixth.locator('#chat-v2-send-button')).toBeDisabled();

      // User1 explicitly leaves -> frees 1 seat -> User6 joins
      await pages[0]!.locator('#chat-v2-leave-button').click();
      await expect(pages[0]!.locator('#chat-v2-connection-state')).toHaveText(
        '未入室',
      );

      await sixth.locator('#chat-v2-join-password').fill('FivePass123!');
      await sixth.locator('#chat-v2-join-submit-button').click();
      await expect(sixth.locator('#chat-v2-connection-state')).toHaveText(
        '参加中',
      );
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
      await server.close();
    }
  });
});
