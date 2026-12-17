import crypto from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/postgres-adapter';
import { Pool } from 'pg';
import { Server as SocketIOServer } from 'socket.io';

import { app as defaultApp, createApp } from './app.js';
import { isChatDemoEnabled } from './apps/chat/chatMiddleware.js';
import { chatModel } from './apps/chat/chatModel.js';
import {
  attachChatSocket,
  type ChatSocketHandle,
} from './apps/chat/chatSocket.js';
import { isChatV2Enabled } from './apps/chat_v2/chatV2Middleware.js';
import type { ChatV2RoomService } from './apps/chat_v2/chatV2RoomService.js';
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
  chatV2RoomService?: ChatV2RoomService;
  broadcaster?: ChatBroadcaster;
  adapterDatabaseUrl?: string;
  adapterChannelPrefix?: string;
  leaseTtlSeconds?: number;
  renewalIntervalMs?: number;
  healthCheckIntervalMs?: number;
  generateToken?: () => string;
  onLog?: (entry: { event: string; socketId?: string; code?: string }) => void;
};

export type AppHttpServerInstance = {
  httpServer: HttpServer;
  io: SocketIOServer;
  chatSocket: ChatSocketHandle;
  broadcaster: ChatBroadcaster;
  adapterController: PostgresAdapterController | null;
  close: () => Promise<void>;
};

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

  return {
    broadcaster,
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
    },
    async close(): Promise<void> {
      closing = true;
      listenerReady = false;
      poolHealthy = false;
      stopAllTimers();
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
  const expressApp =
    options.app ??
    (options.isChatEnabled ||
    options.isChatV2Enabled ||
    options.chatV2RoomService ||
    options.environment
      ? createApp({
          isChatEnabled: isEnabled,
          isChatV2Enabled: isV2Enabled,
          chatV2Environment: environment,
          chatV2RoomService: options.chatV2RoomService,
        })
      : defaultApp);

  const httpServer = createServer(expressApp);
  const io = new SocketIOServer(httpServer, {
    transports: ['websocket'],
    maxHttpBufferSize: CHAT_MAX_PAYLOAD_BYTES,
    serveClient: true,
  });

  let adapterController: PostgresAdapterController | null = null;
  let broadcaster: ChatBroadcaster;

  if (options.broadcaster) {
    broadcaster = options.broadcaster;
  } else {
    const adapterUrl =
      options.adapterDatabaseUrl ?? environment.CHAT_ADAPTER_DATABASE_URL;
    if (adapterUrl && (isEnabled() || isV2Enabled())) {
      adapterController = createPostgresAdapterController(io, adapterUrl, {
        channelPrefix: options.adapterChannelPrefix,
        onError: () => {
          options.onLog?.({
            event: 'adapter_error',
            code: 'ADAPTER_UNAVAILABLE',
          });
        },
      });
      broadcaster = adapterController.broadcaster;
    } else {
      broadcaster = createUnavailableChatBroadcaster(io);
    }
  }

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

  return {
    httpServer,
    io,
    chatSocket,
    broadcaster,
    adapterController,
    async close(): Promise<void> {
      adapterController?.beginShutdown();
      await chatSocket.close();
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
