export const CHAT_V2_NAMESPACE = '/chat-v2';
export const CHAT_V2_SYNC_INTERVAL_MS = 10_000;

export function createChatV2SocketClient({
  ioFactory,
  onConnect,
  onDisconnect,
  onConnectError,
  onMessageNew,
  onRoomStatus,
  onRoomEnded,
  onSessionSuperseded,
  onDeliveryDegraded,
}) {
  let socket = null;
  let syncTimer = null;
  let autoReconnectBlocked = false;

  function ensureSocket() {
    if (socket) {
      return socket;
    }

    socket = ioFactory(CHAT_V2_NAMESPACE, {
      transports: ['websocket'],
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 3_000,
    });

    // Register listeners strictly once on single socket instance to prevent duplicates across reconnects.
    socket.on('connect', () => {
      onConnect?.();
    });

    socket.on('disconnect', (reason) => {
      onDisconnect?.(reason);
    });

    socket.on('connect_error', (error) => {
      onConnectError?.(error);
    });

    socket.on('chat_v2:message:new', (payload) => {
      onMessageNew?.(payload);
    });

    socket.on('chat_v2:room:status', (payload) => {
      onRoomStatus?.(payload);
    });

    socket.on('chat_v2:room:ended', (payload) => {
      onRoomEnded?.(payload);
    });

    socket.on('chat_v2:session:superseded', (payload) => {
      autoReconnectBlocked = true;
      if (socket) {
        socket.io.opts.reconnection = false;
      }
      onSessionSuperseded?.(payload);
    });

    socket.on('chat_v2:delivery:degraded', (payload) => {
      onDeliveryDegraded?.(payload);
    });

    return socket;
  }

  function connectIfNeeded() {
    const s = ensureSocket();
    if (autoReconnectBlocked) {
      autoReconnectBlocked = false;
      s.io.opts.reconnection = true;
    }
    if (!s.connected) {
      s.connect();
    }
    return s;
  }

  function waitForConnected(timeoutMs = 6_000) {
    const s = connectIfNeeded();
    if (s.connected) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.off('connect', handleConnect);
        s.off('connect_error', handleError);
        resolve(ok);
      };

      const handleConnect = () => done(true);
      const handleError = () => done(false);

      const timer = setTimeout(() => done(false), timeoutMs);
      s.once('connect', handleConnect);
      s.once('connect_error', handleError);
    });
  }

  function emitWithAck(eventName, payload, timeoutMs = 8_000) {
    const s = ensureSocket();
    if (!s.connected) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'NOT_JOINED',
          message: '通信が切断されています',
        },
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: 'サーバーからの応答がタイムアウトしました',
          },
        });
      }, timeoutMs);

      s.emit(eventName, payload, (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(
          response ?? {
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: 'サーバー応答を受信できませんでした',
            },
          },
        );
      });
    });
  }

  function startPeriodicSync(callback) {
    stopPeriodicSync();
    syncTimer = setInterval(() => {
      callback();
    }, CHAT_V2_SYNC_INTERVAL_MS);
  }

  function stopPeriodicSync() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function disableReconnection() {
    autoReconnectBlocked = true;
    stopPeriodicSync();
    if (socket) {
      socket.io.opts.reconnection = false;
    }
  }

  return {
    connectIfNeeded,
    waitForConnected,
    startPeriodicSync,
    stopPeriodicSync,
    disableReconnection,
    isConnected() {
      return Boolean(socket && socket.connected);
    },
    async joinRoom({ roomId, username, password }) {
      const connected = await waitForConnected();
      if (!connected) {
        return {
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: 'リアルタイム通信へ接続できませんでした',
          },
        };
      }
      return emitWithAck('chat_v2:join', { roomId, username, password });
    },
    async rejoinRoom({ roomId, rejoinToken }) {
      const connected = await waitForConnected();
      if (!connected) {
        return {
          ok: false,
          error: {
            code: 'INTERNAL_ERROR',
            message: '再接続できませんでした',
          },
        };
      }
      return emitWithAck('chat_v2:rejoin', { roomId, rejoinToken });
    },
    async acknowledgeToken({ roomId, socketGeneration }) {
      return emitWithAck('chat_v2:token:ack', { roomId, socketGeneration });
    },
    async sendMessage({ roomId, comment }) {
      return emitWithAck('chat_v2:message:send', { roomId, comment });
    },
    async syncHistory({ roomId }) {
      return emitWithAck('chat_v2:history:sync', { roomId });
    },
    async leaveRoom({ roomId }) {
      return emitWithAck('chat_v2:leave', { roomId });
    },
  };
}
