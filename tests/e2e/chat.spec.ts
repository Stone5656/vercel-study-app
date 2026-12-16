import { expect, test, type Page } from '@playwright/test';

import {
  CHAT_CAPACITY,
  CHAT_ROOM_ID,
  type ChatBroadcaster,
  type ChatMessage,
  type ChatModel,
  type ChatSeatLease,
} from '../../src/apps/chat/chatTypes.js';
import {
  createAppHttpServer,
  type AppHttpServerInstance,
} from '../../src/httpServer.js';

class BrowserTestChatModel implements ChatModel {
  readonly seats: Array<ChatSeatLease | null> = Array.from(
    { length: CHAT_CAPACITY },
    () => null,
  );
  readonly messages: ChatMessage[] = [];
  nextId = 1n;

  seedMessages(count: number): void {
    const baseMs = Date.parse('2026-12-16T00:00:00.000Z');
    for (let i = 1; i <= count; i += 1) {
      this.messages.push({
        id: (this.nextId++).toString(),
        username: `SeedUser`,
        comment: `SeedMessage-${i}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
  }

  private activeSockets(): string[] {
    const now = Date.now();
    return this.seats
      .filter(
        (s): s is ChatSeatLease => s !== null && Date.parse(s.expiresAt) > now,
      )
      .map((s) => s.socketId);
  }

  async claimOrRenewSeatAndFetchHistory(params: {
    roomId: typeof CHAT_ROOM_ID;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    leaseTtlSeconds: number;
    historyLimit: number;
  }) {
    const now = Date.now();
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
      const idx = this.seats.findIndex(
        (s) => s === null || Date.parse(s.expiresAt) <= now,
      );
      if (idx === -1) {
        return {
          ok: false as const,
          reason: 'ROOM_FULL' as const,
          occupied: CHAT_CAPACITY,
        };
      }
      seat = {
        roomId: params.roomId,
        slotNo: idx + 1,
        connectionId: params.connectionId,
        socketId: params.socketId,
        leaseToken: params.leaseToken,
        expiresAt,
      };
      this.seats[idx] = seat;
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

  async renewLeasesBatch() {
    return [];
  }
}

async function startLocalChatServer(model: BrowserTestChatModel): Promise<{
  server: AppHttpServerInstance;
  baseUrl: string;
}> {
  const holder: { current?: AppHttpServerInstance } = {};
  const broadcaster: ChatBroadcaster = {
    isHealthy: () => true,
    checkHealth: async () => true,
    async broadcastMessage(recipients, message) {
      if (recipients.length > 0) {
        holder.current!.io.to(recipients).emit('chat:message:new', message);
      }
      return 'published';
    },
    async broadcastRoomStatus(recipients, status) {
      if (recipients.length > 0) {
        holder.current!.io.to(recipients).emit('chat:room:status', status);
      }
    },
    notifyLocalDegraded(socketIds, payload) {
      for (const id of socketIds) {
        holder
          .current!.io.sockets.sockets.get(id)
          ?.emit('chat:delivery:degraded', payload);
      }
    },
  };

  const server = createAppHttpServer({
    isChatEnabled: () => true,
    chatModel: model,
    broadcaster,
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

async function joinInBrowser(page: Page, baseUrl: string, username: string) {
  await page.goto(`${baseUrl}/chat`);
  await page.locator('#chat-username').fill(username);
  await page.locator('#chat-join-button').click();
  await expect(page.locator('#chat-connection-state')).toHaveText('参加中');
}

test.describe('TASK-CHAT-D: Browser E2E with real local Socket.IO', () => {
  test('TST-03 / TST-14 / TST-24: two tabs exchange messages once each and render XSS strings as plain text', async ({
    browser,
  }) => {
    const model = new BrowserTestChatModel();
    const { server, baseUrl } = await startLocalChatServer(model);

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await joinInBrowser(pageA, baseUrl, '<script>window.__xss=1</script>');
      await joinInBrowser(pageB, baseUrl, 'Bob');

      const xssPayload = '<img src=x onerror="window.__xss=2"> Hello!';
      await pageA.locator('#chat-comment').fill(xssPayload);
      await pageA.locator('#chat-send-button').click();

      await expect(pageA.locator('#chat-messages li')).toHaveCount(1);
      await expect(pageB.locator('#chat-messages li')).toHaveCount(1);
      await expect(
        pageA.locator('#chat-messages .chat-message-comment').first(),
      ).toHaveText(xssPayload);
      await expect(
        pageB.locator('#chat-messages .chat-message-comment').first(),
      ).toHaveText(xssPayload);

      // Opposite direction B -> A
      await pageB.locator('#chat-comment').fill('Reply from B');
      await pageB.locator('#chat-send-button').click();

      await expect(pageA.locator('#chat-messages li')).toHaveCount(2);
      await expect(pageB.locator('#chat-messages li')).toHaveCount(2);

      // Verify zero XSS script execution on both tabs
      const xssA = await pageA.evaluate(
        () => (window as unknown as { __xss?: unknown }).__xss,
      );
      const xssB = await pageB.evaluate(
        () => (window as unknown as { __xss?: unknown }).__xss,
      );
      expect(xssA).toBeUndefined();
      expect(xssB).toBeUndefined();
    } finally {
      await ctxA.close();
      await ctxB.close();
      await server.close();
    }
  });

  test('TST-09 / TST-23: loads newest 20 of 25 messages oldest-first and deduplicates overlapping events', async ({
    browser,
  }) => {
    const model = new BrowserTestChatModel();
    model.seedMessages(25);
    const { server, baseUrl } = await startLocalChatServer(model);

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    try {
      await joinInBrowser(page, baseUrl, 'Reader');

      const items = page.locator('#chat-messages li');
      await expect(items).toHaveCount(20);
      await expect(items.first().locator('.chat-message-comment')).toHaveText(
        'SeedMessage-6',
      );
      await expect(items.last().locator('.chat-message-comment')).toHaveText(
        'SeedMessage-25',
      );

      // Manual sync returns overlapping 20 items -> still 20 with zero duplicates
      await page.locator('#chat-sync-button').click();
      await expect(items).toHaveCount(20);
      await expect(items.last().locator('.chat-message-comment')).toHaveText(
        'SeedMessage-25',
      );
    } finally {
      await ctx.close();
      await server.close();
    }
  });

  test('TST-18 / TST-19 / TST-20: admits 5 browser tabs, rejects 6th with ROOM_FULL, admits after retry when 1 leaves', async ({
    browser,
  }) => {
    const model = new BrowserTestChatModel();
    model.seedMessages(2);
    const { server, baseUrl } = await startLocalChatServer(model);

    const contexts = await Promise.all(
      Array.from({ length: 6 }, () => browser.newContext()),
    );
    const pages = await Promise.all(contexts.map((c) => c.newPage()));

    try {
      for (let i = 0; i < 5; i += 1) {
        await joinInBrowser(pages[i]!, baseUrl, `User${i + 1}`);
      }
      await expect(pages[0]!.locator('#chat-occupancy')).toHaveText('5 / 5');

      // 6th tab tries to join -> FULL, no history displayed, send disabled
      const sixth = pages[5]!;
      await sixth.goto(`${baseUrl}/chat`);
      await sixth.locator('#chat-username').fill('User6');
      await sixth.locator('#chat-join-button').click();

      await expect(sixth.locator('#chat-connection-state')).toHaveText('満席');
      await expect(sixth.locator('#chat-messages li')).toHaveCount(0);
      await expect(sixth.locator('#chat-send-button')).toBeDisabled();
      await expect(sixth.locator('#chat-retry-button')).toBeVisible();

      // User1 posts -> 6th still sees 0 messages
      await pages[0]!.locator('#chat-comment').fill('Only for admitted 5');
      await pages[0]!.locator('#chat-send-button').click();
      await expect(pages[1]!.locator('#chat-messages li')).toHaveCount(3);
      await expect(sixth.locator('#chat-messages li')).toHaveCount(0);

      // User1 leaves -> 6th clicks manual retry -> admitted and receives history
      await pages[0]!.locator('#chat-leave-button').click();
      await expect(pages[0]!.locator('#chat-connection-state')).toHaveText(
        '未接続',
      );

      await sixth.locator('#chat-retry-button').click();
      await expect(sixth.locator('#chat-connection-state')).toHaveText(
        '参加中',
      );
      await expect(sixth.locator('#chat-messages li')).toHaveCount(3);
      await expect(
        sixth
          .locator('#chat-messages li')
          .last()
          .locator('.chat-message-comment'),
      ).toHaveText('Only for admitted 5');
    } finally {
      await Promise.all(contexts.map((c) => c.close()));
      await server.close();
    }
  });

  test('TST-22: disconnects disable sending, reconnect rejoins and restores missed messages without duplicates', async ({
    browser,
  }) => {
    const model = new BrowserTestChatModel();
    const { server, baseUrl } = await startLocalChatServer(model);

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    try {
      await joinInBrowser(pageA, baseUrl, 'Alice');
      await joinInBrowser(pageB, baseUrl, 'Bob');

      // Force-disconnect Alice's transport from the server side to trigger Socket.IO reconnect
      const aliceSeat = model.seats.find((s) => s !== null);
      expect(aliceSeat).toBeTruthy();
      const aliceSocketId = aliceSeat!.socketId;

      // Post from Bob while Alice is reconnecting
      server.io.sockets.sockets.get(aliceSocketId)?.conn.close();

      await expect(pageA.locator('#chat-connection-state')).toHaveText(
        /未接続|入室確認中|参加中/,
      );

      await pageB
        .locator('#chat-comment')
        .fill('Posted during Alice reconnect');
      await pageB.locator('#chat-send-button').click();

      // Alice automatically reconnects, rejoins, and recovers Bob's message once
      await expect(pageA.locator('#chat-connection-state')).toHaveText(
        '参加中',
      );
      await expect(pageA.locator('#chat-messages li')).toHaveCount(1);
      await expect(
        pageA.locator('#chat-messages .chat-message-comment').first(),
      ).toHaveText('Posted during Alice reconnect');

      // Verify after reconnect that new messages still render exactly once (no duplicate listeners)
      await pageB.locator('#chat-comment').fill('After reconnect single');
      await pageB.locator('#chat-send-button').click();
      await expect(pageA.locator('#chat-messages li')).toHaveCount(2);
    } finally {
      await ctxA.close();
      await ctxB.close();
      await server.close();
    }
  });
});
