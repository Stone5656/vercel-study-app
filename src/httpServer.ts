import crypto from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/postgres-adapter';
import { Pool } from 'pg';
import { Server as SocketIOServer, type Namespace } from 'socket.io';

import { app as defaultApp, createApp } from './app.js';
import { isChatDemoEnabled } from './apps/chat/chatMiddleware.js';
import { chatModel } from './apps/chat/chatModel.js';
import {
  attachChatSocket,
  type ChatSocketHandle,
} from './apps/chat/chatSocket.js';
import type { ChatV2Crypto } from './apps/chat_v2/chatV2Crypto.js';
import { createChatV2MessageService } from './apps/chat_v2/chatV2MessageService.js';
import { isChatV2Enabled } from './apps/chat_v2/chatV2Middleware.js';
import {
  createChatV2RoomService,
  type ChatV2RoomService,
} from './apps/chat_v2/chatV2RoomService.js';
import {
  attachChatV2Socket,
  type ChatV2MessageServiceLike,
  type ChatV2SocketHandle,
} from './apps/chat_v2/chatV2Socket.js';
import {
  CHAT_V2_NAMESPACE,
  formatChatV2SeatChannel,
  type ChatV2Broadcaster,
  type ChatV2DeliveryDegradedEvent,
  type ChatV2DeliveryStatus,
  type ChatV2LogEntry,
  type ChatV2MessageModel,
  type ChatV2MessageNewEvent,
  type ChatV2RoomEndedEvent,
  type ChatV2RoomModel,
  type ChatV2RoomStatusEvent,
  type ChatV2SeatChannelTarget,
  type ChatV2SeatModel,
  type ChatV2SessionSupersededEvent,
} from './apps/chat_v2/chatV2Types.js';
import {
  CHAT_ADAPTER_TABLE_NAME,
  CHAT_MAX_PAYLOAD_BYTES,
  type ChatBroadcaster,
  type ChatDeliveryDegradedEvent,
  type ChatDeliveryStatus,
  type ChatMessage,
  type ChatModel,
  type ChatRoomStatusEvent,
} from './apps/chat/chatTypes.js';

export type PostgresAdapterController = {
  broadcaster: ChatBroadcaster;
  v2Broadcaster: ChatV2Broadcaster;
  pool: Pool;
  waitUntilReady: (timeoutMs?: number) => Promise<boolean>;
  isListenerActive: () => boolean;
  beginShutdown: () => void;
  close: () => Promise<void>;
};

export type AppHttpServerOptions = {
  app?: ReturnType<typeof createApp>;
  environment?: NodeJS.ProcessEnv;
  isChatEnabled?: () => boolean;
  isChatV2Enabled?: () => boolean;
  chatModel?: ChatModel;
  chatV2RoomModel?: ChatV2RoomModel;
  chatV2SeatModel?: ChatV2SeatModel;
  chatV2MessageModel?: ChatV2MessageModel;
  chatV2Crypto?: ChatV2Crypto;
  chatV2RoomService?: ChatV2RoomService;
  chatV2MessageService?: ChatV2MessageServiceLike;
  broadcaster?: ChatBroadcaster;
  chatV2Broadcaster?: ChatV2Broadcaster;
  adapterDatabaseUrl?: string;
  adapterChannelPrefix?: string;
  leaseTtlSeconds?: number;
  renewalIntervalMs?: number;
  healthCheckIntervalMs?: number;
  chatV2ExpirySweepIntervalMs?: number;
  chatV2AuthWindowSeconds?: number;
  chatV2IpMaxAttempts?: number;
  chatV2RoomMaxAttempts?: number;
  chatV2PreviousTokenGraceSeconds?: number;
  generateToken?: () => string;
  onLog?: (entry: { event: string; socketId?: string; code?: string }) => void;
  onChatV2Log?: (entry: ChatV2LogEntry) => void;
};

export type AppHttpServerInstance = {
  httpServer: HttpServer;
  io: SocketIOServer;
  chatSocket: ChatSocketHandle;
  chatV2Socket: ChatV2SocketHandle;
  broadcaster: ChatBroadcaster;
  chatV2Broadcaster: ChatV2Broadcaster;
  adapterController: PostgresAdapterController | null;
  close: () => Promise<void>;
};

export function createUnavailableChatV2Broadcaster(
  v2Namespace: Namespace,
): ChatV2Broadcaster {
  return {
    isHealthy(): boolean {
      return false;
    },
    async checkHealth(): Promise<boolean> {
      return false;
    },
    async broadcastMessage(): Promise<ChatV2DeliveryStatus> {
      return 'unconfirmed';
    },
    async broadcastRoomStatus(): Promise<void> {
      // Fail-closed: do not emit locally when shared adapter is unavailable.
    },
    async broadcastRoomEnded(): Promise<void> {
      // Fail-closed when shared adapter is unavailable.
    },
    async notifySuperseded(): Promise<void> {
      // Fail-closed when shared adapter is unavailable.
    },
    notifyLocalDegraded(
      socketIds: string[],
      payload: ChatV2DeliveryDegradedEvent,
    ): void {
      for (const socketId of socketIds) {
        const socket = v2Namespace.sockets.get(socketId);
        socket?.emit('chat_v2:delivery:degraded', payload);
      }
    },
  };
}

export function createUnavailableChatBroadcaster(
  io: SocketIOServer,
): ChatBroadcaster {
  return {
    isHealthy(): boolean {
      return false;
    },
    async checkHealth(): Promise<boolean> {
      return false;
    },
    async broadcastMessage(): Promise<ChatDeliveryStatus> {
      return 'unconfirmed';
    },
    async broadcastRoomStatus(): Promise<void> {
      // Fail-closed: do not emit locally when shared adapter is unavailable.
    },
    notifyLocalDegraded(
      socketIds: string[],
      payload: ChatDeliveryDegradedEvent,
    ): void {
      for (const socketId of socketIds) {
        const socket = io.sockets.sockets.get(socketId);
        socket?.emit('chat:delivery:degraded', payload);
      }
    },
  };
}

export function createPostgresAdapterController(
  io: SocketIOServer,
  connectionString: string,
  options: {
    channelPrefix?: string;
    onError?: () => void;
  } = {},
): PostgresAdapterController {
  const applicationName = `chat_adapter_${crypto.randomBytes(6).toString('hex')}`;
  const pool = new Pool({
    connectionString,
    max: 3,
    application_name: applicationName,
    connectionTimeoutMillis: 3_000,
    query_timeout: 5_000,
  });

  let listenerReady = false;
  let poolHealthy = false;
  let errorSequence = 0;
  let closing = false;
  let recoveryTimer: NodeJS.Timeout | null = null;
  let healthProbeInFlight: Promise<boolean> | null = null;
  const pendingProbeTimers = new Set<NodeJS.Timeout>();

  const stopAllTimers = (): void => {
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = null;
    }
    for (const timer of pendingProbeTimers) {
      clearTimeout(timer);
    }
    pendingProbeTimers.clear();
  };

  const stopRecoveryTimer = (): void => {
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = null;
    }
  };

  const probeListenerHealth = async (): Promise<boolean> => {
    if (closing) {
      return false;
    }
    if (healthProbeInFlight) {
      return healthProbeInFlight;
    }

    healthProbeInFlight = (async () => {
      try {
        const result = await pool.query<{ listener_count: number }>(
          `SELECT count(*)::int AS listener_count
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND application_name = $1
             AND state = 'idle'
             AND query LIKE 'LISTEN %'`,
          [applicationName],
        );
        const activeCount = result.rows[0]?.listener_count ?? 0;
        poolHealthy = true;
        listenerReady = activeCount >= 1;
        if (listenerReady) {
          stopRecoveryTimer();
        }
        return listenerReady;
      } catch {
        poolHealthy = false;
        listenerReady = false;
        return false;
      } finally {
        healthProbeInFlight = null;
      }
    })();

    return healthProbeInFlight;
  };

  const ensureRecoveryPolling = (): void => {
    if (closing || recoveryTimer) {
      return;
    }
    recoveryTimer = setInterval(() => {
      void probeListenerHealth();
    }, 250);
    recoveryTimer.unref();
  };

  const markUnhealthy = (): void => {
    errorSequence += 1;
    poolHealthy = false;
    listenerReady = false;
    options.onError?.();
    ensureRecoveryPolling();
  };

  pool.on('error', () => {
    if (!closing) {
      markUnhealthy();
    }
  });

  // Observe client lifecycle via pg.Pool's official 'connect' event without patching pool.connect.
  pool.on('connect', (client) => {
    client.on('end', () => {
      if (!closing && client.listenerCount('notification') > 0) {
        markUnhealthy();
      }
    });
    client.on('error', () => {
      if (!closing) {
        markUnhealthy();
      }
    });

    if (!closing && !listenerReady) {
      const timer = setTimeout(() => {
        pendingProbeTimers.delete(timer);
        if (!closing) {
          void probeListenerHealth();
        }
      }, 60);
      timer.unref();
      pendingProbeTimers.add(timer);
    }
  });

  io.adapter(
    createAdapter(pool, {
      tableName: CHAT_ADAPTER_TABLE_NAME,
      channelPrefix: options.channelPrefix ?? 'socket.io',
      errorHandler: () => {
        if (!closing) {
          markUnhealthy();
        }
      },
    }),
  );

  // Kick off initial readiness polling until the adapter's LISTEN client is active.
  ensureRecoveryPolling();

  const isHealthy = (): boolean => !closing && listenerReady && poolHealthy;

  const broadcaster: ChatBroadcaster = {
    isHealthy,
    checkHealth: probeListenerHealth,
    async broadcastMessage(
      recipientSocketIds: string[],
      message: ChatMessage,
    ): Promise<ChatDeliveryStatus> {
      if (recipientSocketIds.length === 0) {
        return isHealthy() ? 'published' : 'unconfirmed';
      }

      if (!isHealthy()) {
        return 'unconfirmed';
      }

      const healthyNow = await probeListenerHealth();
      if (!healthyNow) {
        return 'unconfirmed';
      }

      const errorCountBefore = errorSequence;
      io.to(recipientSocketIds).emit('chat:message:new', message);

      // Allow asynchronous pg_notify promise microtask to surface immediate errors.
      await new Promise((resolve) => setTimeout(resolve, 10));

      if (errorSequence !== errorCountBefore || !isHealthy()) {
        return 'unconfirmed';
      }
      return 'published';
    },
    async broadcastRoomStatus(
      recipientSocketIds: string[],
      status: ChatRoomStatusEvent,
    ): Promise<void> {
      if (recipientSocketIds.length === 0 || !isHealthy()) {
        return;
      }
      io.to(recipientSocketIds).emit('chat:room:status', status);
    },
    notifyLocalDegraded(
      socketIds: string[],
      payload: ChatDeliveryDegradedEvent,
    ): void {
      for (const socketId of socketIds) {
        const socket = io.sockets.sockets.get(socketId);
        socket?.emit('chat:delivery:degraded', payload);
      }
    },
  };

  // Access /chat-v2 AFTER io.adapter(...) so the namespace attaches to the shared PostgresAdapter.
  const v2Namespace = io.of(CHAT_V2_NAMESPACE);
  const pendingDisconnectTimers = new Set<NodeJS.Timeout>();

  const stopAllDisconnectTimers = (): void => {
    for (const timer of pendingDisconnectTimers) {
      clearTimeout(timer);
    }
    pendingDisconnectTimers.clear();
  };

  const v2Broadcaster: ChatV2Broadcaster = {
    isHealthy,
    checkHealth: probeListenerHealth,
    async broadcastMessage(
      targets: ChatV2SeatChannelTarget[],
      payload: ChatV2MessageNewEvent,
    ): Promise<ChatV2DeliveryStatus> {
      if (targets.length === 0) {
        return isHealthy() ? 'published' : 'unconfirmed';
      }
      if (!isHealthy()) {
        return 'unconfirmed';
      }

      const healthyNow = await probeListenerHealth();
      if (!healthyNow) {
        return 'unconfirmed';
      }

      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      const errorCountBefore = errorSequence;
      v2Namespace.to(channels).emit('chat_v2:message:new', payload);

      await new Promise((resolve) => setTimeout(resolve, 10));

      if (errorSequence !== errorCountBefore || !isHealthy()) {
        return 'unconfirmed';
      }
      return 'published';
    },
    async broadcastRoomStatus(
      targets: ChatV2SeatChannelTarget[],
      payload: ChatV2RoomStatusEvent,
    ): Promise<void> {
      if (targets.length === 0 || !isHealthy()) {
        return;
      }
      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      v2Namespace.to(channels).emit('chat_v2:room:status', payload);
    },
    async broadcastRoomEnded(
      targets: ChatV2SeatChannelTarget[],
      payload: ChatV2RoomEndedEvent,
    ): Promise<void> {
      if (targets.length === 0 || !isHealthy()) {
        return;
      }
      const channels = targets.map((t) =>
        formatChatV2SeatChannel(t.seatId, t.socketGeneration),
      );
      const targetSocketIds = targets.map((t) => t.socketId);
      // Emit directly to target socket IDs so concurrent pg_notify REMOTE_LEAVE on
      // generation channels cannot overtake and suppress the room:ended notification.
      v2Namespace.to(targetSocketIds).emit('chat_v2:room:ended', payload);
      v2Namespace.in(channels).socketsLeave(channels);
      for (const target of targets) {
        const localSocket = v2Namespace.sockets.get(target.socketId);
        if (localSocket) {
          const data = localSocket.data as {
            chatV2State?: { seat: unknown; channel: unknown };
          };
          if (data.chatV2State) {
            data.chatV2State.seat = null;
            data.chatV2State.channel = null;
          }
        }
      }
    },
    async notifySuperseded(
      target: ChatV2SeatChannelTarget,
      payload: ChatV2SessionSupersededEvent,
    ): Promise<void> {
      if (!isHealthy()) {
        return;
      }
      const channel = formatChatV2SeatChannel(
        target.seatId,
        target.socketGeneration,
      );
      // Emit directly to target.socketId (always joined on connect across all processes)
      // so even a sub-millisecond concurrent rejoin race delivers the superseded notice.
      v2Namespace
        .to(target.socketId)
        .emit('chat_v2:session:superseded', payload);
      v2Namespace.in(channel).socketsLeave(channel);

      const timer = setTimeout(() => {
        pendingDisconnectTimers.delete(timer);
        if (!closing) {
          v2Namespace.in(target.socketId).disconnectSockets(true);
        }
      }, 40);
      timer.unref();
      pendingDisconnectTimers.add(timer);
    },
    notifyLocalDegraded(
      socketIds: string[],
      payload: ChatV2DeliveryDegradedEvent,
    ): void {
      for (const socketId of socketIds) {
        const socket = v2Namespace.sockets.get(socketId);
        socket?.emit('chat_v2:delivery:degraded', payload);
      }
    },
  };

  return {
    broadcaster,
    v2Broadcaster,
    pool,
    isListenerActive: () => listenerReady,
    async waitUntilReady(timeoutMs = 5_000): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (!closing && Date.now() < deadline) {
        if (await probeListenerHealth()) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return isHealthy();
    },
    beginShutdown(): void {
      closing = true;
      listenerReady = false;
      poolHealthy = false;
      stopAllTimers();
      stopAllDisconnectTimers();
    },
    async close(): Promise<void> {
      closing = true;
      listenerReady = false;
      poolHealthy = false;
      stopAllTimers();
      stopAllDisconnectTimers();
      await pool.end().catch(() => undefined);
    },
  };
}

export function createAppHttpServer(
  options: AppHttpServerOptions = {},
): AppHttpServerInstance {
  const environment = options.environment ?? process.env;
  const isEnabled =
    options.isChatEnabled ?? (() => isChatDemoEnabled(environment));
  const isV2Enabled =
    options.isChatV2Enabled ?? (() => isChatV2Enabled(environment));

  const v2BroadcasterHolder: { current: ChatV2Broadcaster | null } = {
    current: null,
  };

  const chatV2RoomService =
    options.chatV2RoomService ??
    createChatV2RoomService({
      roomModel: options.chatV2RoomModel,
      crypto: options.chatV2Crypto,
      getBroadcaster: () => v2BroadcasterHolder.current,
      onLog: options.onChatV2Log,
    });

  const expressApp =
    options.app ??
    (options.isChatEnabled ||
    options.isChatV2Enabled ||
    options.chatV2RoomService ||
    options.chatV2RoomModel ||
    options.chatV2Crypto ||
    options.environment ||
    isV2Enabled()
      ? createApp({
          isChatEnabled: isEnabled,
          isChatV2Enabled: isV2Enabled,
          chatV2Environment: environment,
          chatV2RoomService,
        })
      : defaultApp);

  const httpServer = createServer(expressApp);
  const io = new SocketIOServer(httpServer, {
    transports: ['websocket'],
    maxHttpBufferSize: CHAT_MAX_PAYLOAD_BYTES,
    serveClient: true,
  });

  let adapterController: PostgresAdapterController | null = null;

  const isMockedV1Only =
    Boolean(options.broadcaster) &&
    !options.chatV2Broadcaster &&
    !options.isChatV2Enabled &&
    !options.adapterDatabaseUrl;
  const isMockedV2Only =
    Boolean(options.chatV2Broadcaster) &&
    !options.broadcaster &&
    !options.isChatEnabled &&
    !options.adapterDatabaseUrl;

  const adapterUrl =
    options.adapterDatabaseUrl ??
    (isMockedV1Only || isMockedV2Only
      ? undefined
      : environment.CHAT_ADAPTER_DATABASE_URL);
  const v1NeedsAdapter = isEnabled() && !options.broadcaster;
  const v2NeedsAdapter = isV2Enabled() && !options.chatV2Broadcaster;
  const needAdapter = Boolean(adapterUrl) && (v1NeedsAdapter || v2NeedsAdapter);

  if (needAdapter && adapterUrl) {
    adapterController = createPostgresAdapterController(io, adapterUrl, {
      channelPrefix: options.adapterChannelPrefix,
      onError: () => {
        options.onLog?.({
          event: 'adapter_error',
          code: 'ADAPTER_UNAVAILABLE',
        });
        options.onChatV2Log?.({
          event: 'adapter_error',
          errorCode: 'ADAPTER_UNAVAILABLE',
        });
      },
    });
  }

  const v2Namespace = io.of(CHAT_V2_NAMESPACE);

  const broadcaster: ChatBroadcaster =
    options.broadcaster ??
    adapterController?.broadcaster ??
    createUnavailableChatBroadcaster(io);

  const chatV2Broadcaster: ChatV2Broadcaster =
    options.chatV2Broadcaster ??
    adapterController?.v2Broadcaster ??
    createUnavailableChatV2Broadcaster(v2Namespace);

  v2BroadcasterHolder.current = chatV2Broadcaster;

  const chatSocket = attachChatSocket(io, {
    model: options.chatModel ?? chatModel,
    broadcaster,
    isEnabled,
    leaseTtlSeconds: options.leaseTtlSeconds,
    renewalIntervalMs: options.renewalIntervalMs,
    healthCheckIntervalMs: options.healthCheckIntervalMs,
    generateToken: options.generateToken,
    onLog: options.onLog,
  });

  const chatV2MessageService =
    options.chatV2MessageService ??
    createChatV2MessageService({
      messageModel: options.chatV2MessageModel,
      broadcaster: chatV2Broadcaster,
      isEnabled: isV2Enabled,
      onLog: options.onChatV2Log,
    });

  const chatV2Socket = attachChatV2Socket(v2Namespace, {
    roomModel: options.chatV2RoomModel,
    seatModel: options.chatV2SeatModel,
    crypto: options.chatV2Crypto,
    broadcaster: chatV2Broadcaster,
    messageService: chatV2MessageService,
    isEnabled: isV2Enabled,
    environment,
    authWindowSeconds: options.chatV2AuthWindowSeconds,
    ipMaxAttempts: options.chatV2IpMaxAttempts,
    roomMaxAttempts: options.chatV2RoomMaxAttempts,
    previousTokenGraceSeconds: options.chatV2PreviousTokenGraceSeconds,
    expirySweepIntervalMs: options.chatV2ExpirySweepIntervalMs,
    onLog: options.onChatV2Log,
  });

  return {
    httpServer,
    io,
    chatSocket,
    chatV2Socket,
    broadcaster,
    chatV2Broadcaster,
    adapterController,
    async close(): Promise<void> {
      adapterController?.beginShutdown();
      await chatSocket.close();
      await chatV2Socket.close();
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
      if (httpServer.listening) {
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        });
      }
      if (adapterController) {
        await adapterController.close();
      }
    },
  };
}
