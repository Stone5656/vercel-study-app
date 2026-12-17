import { createRoom, fetchRooms } from './api.js';
import { createChatV2Renderer } from './renderer.js';
import { createChatV2SocketClient } from './socketClient.js';
import {
  clearRejoinSession,
  createChatV2State,
  loadRejoinSession,
  saveRejoinSession,
} from './state.js';

function initChatV2App() {
  const root = document.getElementById('chat-v2-app');
  if (!root || root.dataset.chatV2Enabled !== 'true') {
    return;
  }

  const elements = {
    connectionState: document.getElementById('chat-v2-connection-state'),
    currentRoom: document.getElementById('chat-v2-current-room'),
    occupancy: document.getElementById('chat-v2-occupancy'),
    expiresAt: document.getElementById('chat-v2-expires-at'),
    statusBanner: document.getElementById('chat-v2-status-banner'),
    degradedBanner: document.getElementById('chat-v2-degraded-banner'),
    roomsSummary: document.getElementById('chat-v2-rooms-summary'),
    roomList: document.getElementById('chat-v2-room-list'),
    refreshRoomsButton: document.getElementById('chat-v2-refresh-rooms-button'),
    createForm: document.getElementById('chat-v2-create-form'),
    createName: document.getElementById('chat-v2-create-name'),
    createPassword: document.getElementById('chat-v2-create-password'),
    createDuration: document.getElementById('chat-v2-create-duration'),
    createButton: document.getElementById('chat-v2-create-button'),
    joinPanel: document.getElementById('chat-v2-join-panel'),
    joinTargetLabel: document.getElementById('chat-v2-join-target-label'),
    joinCancelButton: document.getElementById('chat-v2-join-cancel-button'),
    joinForm: document.getElementById('chat-v2-join-form'),
    joinUsername: document.getElementById('chat-v2-join-username'),
    joinPassword: document.getElementById('chat-v2-join-password'),
    joinSubmitButton: document.getElementById('chat-v2-join-submit-button'),
    syncButton: document.getElementById('chat-v2-sync-button'),
    leaveButton: document.getElementById('chat-v2-leave-button'),
    emptyMessage: document.getElementById('chat-v2-empty-message'),
    messagesList: document.getElementById('chat-v2-messages'),
    sendForm: document.getElementById('chat-v2-send-form'),
    commentInput: document.getElementById('chat-v2-comment'),
    sendButton: document.getElementById('chat-v2-send-button'),
    deliveryNote: document.getElementById('chat-v2-delivery-note'),
  };

  const store = createChatV2State();
  const renderer = createChatV2Renderer(elements);
  let rejoinInFlight = false;
  let supersededStop = false;

  function renderAll() {
    renderer.render(store, handleSelectJoinRoom);
  }

  function handleSelectJoinRoom(room) {
    store.state.selectedJoinRoom = room;
    store.state.statusBanner = null;
    if (elements.joinPassword) {
      elements.joinPassword.value = '';
    }
    renderAll();
    elements.joinUsername?.focus();
  }

  async function refreshRooms() {
    store.state.roomsStatus = 'LOADING_ROOMS';
    renderAll();

    const result = await fetchRooms();
    if (!result.ok) {
      store.state.roomsStatus = 'ERROR';
      store.state.statusBanner = {
        tone: 'error',
        message: result.error.message,
      };
      renderAll();
      return;
    }

    store.state.roomsStatus = 'READY';
    store.state.rooms = result.rooms;
    store.state.maxRooms = result.maxRooms;
    renderAll();
  }

  const socketClient =
    typeof window.io === 'function'
      ? createChatV2SocketClient({
          ioFactory: window.io,
          onConnect() {
            if (supersededStop) {
              return;
            }
            const saved = loadRejoinSession();
            if (
              saved &&
              !rejoinInFlight &&
              (store.state.participationState === 'DISCONNECTED' ||
                store.state.participationState === 'BROWSE_ONLY' ||
                store.state.participationState === 'CONNECTING')
            ) {
              void attemptRejoin(saved);
            }
          },
          onDisconnect() {
            socketClient.stopPeriodicSync();
            if (supersededStop) {
              return;
            }
            if (store.state.currentRoom) {
              store.state.participationState = 'DISCONNECTED';
              store.state.statusBanner = {
                tone: 'warning',
                message:
                  '通信が切断されました（席は保持されます）。再接続すると同じ席で復帰します。切断中は送信できません。',
              };
              renderAll();
            }
          },
          onConnectError(error) {
            const code = error?.data?.code;
            if (code === 'DEMO_DISABLED') {
              store.resetActiveRoom('DISABLED');
              clearRejoinSession();
              store.state.statusBanner = {
                tone: 'error',
                message:
                  error?.data?.message ??
                  'リアルタイムチャット V2 は現在利用できません',
              };
              renderAll();
            }
          },
          onMessageNew(payload) {
            if (
              !payload ||
              !payload.message ||
              !store.state.currentRoom ||
              payload.roomId !== store.state.currentRoom.id
            ) {
              return;
            }
            const accepted = store.mergeMessages(
              payload.roomId,
              store.state.roomViewToken,
              [payload.message],
            );
            if (accepted) {
              renderAll();
            }
          },
          onRoomStatus(payload) {
            if (
              !payload ||
              !store.state.currentRoom ||
              payload.roomId !== store.state.currentRoom.id
            ) {
              return;
            }
            const updated = store.updateCurrentRoomStatus(
              payload.roomId,
              store.state.roomViewToken,
              {
                occupiedSeats: payload.occupiedSeats,
                expiresAt: payload.expiresAt,
              },
            );
            if (updated) {
              renderAll();
            }
          },
          onRoomEnded(payload) {
            if (
              !payload ||
              !store.state.currentRoom ||
              payload.roomId !== store.state.currentRoom.id
            ) {
              return;
            }
            socketClient.stopPeriodicSync();
            clearRejoinSession();
            store.resetActiveRoom('ROOM_ENDED');
            store.state.statusBanner = {
              tone: 'error',
              message:
                payload.reason === 'manual_admin'
                  ? 'このルームは管理者により終了されました。'
                  : '開催時間が終了したためルームを退出しました。',
            };
            renderAll();
            void refreshRooms();
          },
          onSessionSuperseded(payload) {
            if (
              payload &&
              store.state.currentRoom &&
              payload.roomId !== store.state.currentRoom.id
            ) {
              return;
            }
            supersededStop = true;
            socketClient.disableReconnection();
            clearRejoinSession();
            store.resetActiveRoom('BROWSE_ONLY');
            store.state.statusBanner = {
              tone: 'warning',
              message:
                '別の接続で同じ席に再接続されたため、このタブの接続を終了しました。自動再接続を停止しました。',
            };
            renderAll();
          },
          onDeliveryDegraded(payload) {
            if (
              payload &&
              store.state.currentRoom &&
              payload.roomId !== store.state.currentRoom.id
            ) {
              return;
            }
            store.state.degradedMessage =
              'リアルタイム配信基盤が一時的に不安定です。10秒ごとの履歴同期または「履歴を再取得」で最新状態を確認してください。';
            renderAll();
          },
        })
      : null;

  async function syncCurrentRoomHistory() {
    if (
      !socketClient ||
      !store.state.currentRoom ||
      store.state.participationState !== 'JOINED'
    ) {
      return;
    }

    const roomId = store.state.currentRoom.id;
    const capturedViewToken = store.state.roomViewToken;

    const ack = await socketClient.syncHistory({ roomId });

    // Drop stale response if user switched or left the room while in flight.
    if (
      !store.state.currentRoom ||
      store.state.currentRoom.id !== roomId ||
      capturedViewToken !== store.state.roomViewToken
    ) {
      return;
    }

    if (!ack.ok) {
      if (ack.error?.code === 'ROOM_ENDED') {
        socketClient.stopPeriodicSync();
        clearRejoinSession();
        store.resetActiveRoom('ROOM_ENDED');
        store.state.statusBanner = {
          tone: 'error',
          message: ack.error.message,
        };
        renderAll();
        void refreshRooms();
      } else if (ack.error?.code === 'NOT_JOINED') {
        socketClient.stopPeriodicSync();
        clearRejoinSession();
        store.resetActiveRoom('BROWSE_ONLY');
        store.state.statusBanner = {
          tone: 'error',
          message: ack.error.message,
        };
        renderAll();
      }
      return;
    }

    store.mergeMessages(roomId, capturedViewToken, ack.messages);
    store.updateCurrentRoomStatus(roomId, capturedViewToken, {
      occupiedSeats: ack.occupiedSeats,
      expiresAt: ack.expiresAt,
    });
    store.state.degradedMessage = null;
    renderAll();
  }

  async function attemptRejoin(savedSession) {
    if (!socketClient || rejoinInFlight) {
      return;
    }
    rejoinInFlight = true;
    store.state.participationState = 'REJOINING';
    renderAll();

    try {
      const ack = await socketClient.rejoinRoom({
        roomId: savedSession.roomId,
        rejoinToken: savedSession.rejoinToken,
      });

      if (!ack.ok) {
        if (
          ack.error?.code === 'ROOM_ENDED' ||
          ack.error?.code === 'ROOM_NOT_FOUND' ||
          ack.error?.code === 'INVALID_TOKEN'
        ) {
          clearRejoinSession();
          store.resetActiveRoom(
            ack.error.code === 'ROOM_ENDED' ? 'ROOM_ENDED' : 'BROWSE_ONLY',
          );
          store.state.statusBanner = {
            tone: 'error',
            message: ack.error.message,
          };
          renderAll();
          void refreshRooms();
        } else {
          store.state.participationState = 'DISCONNECTED';
          store.state.statusBanner = {
            tone: 'warning',
            message: ack.error?.message ?? '再接続に失敗しました',
          };
          renderAll();
        }
        return;
      }

      saveRejoinSession(ack.room.id, ack.rejoinToken);
      store.enterRoom({
        room: ack.room,
        seatNo: ack.seatNo,
        seatId: ack.seatId,
        rejoinToken: ack.rejoinToken,
        socketGeneration: ack.socketGeneration,
        messages: ack.messages,
      });
      store.state.statusBanner = {
        tone: 'success',
        message: `同じ席（席#${ack.seatNo}）で再接続しました。`,
      };
      store.state.degradedMessage = null;
      renderAll();

      void socketClient.acknowledgeToken({
        roomId: ack.room.id,
        socketGeneration: ack.socketGeneration,
      });
      socketClient.startPeriodicSync(() => {
        void syncCurrentRoomHistory();
      });
      void refreshRooms();
    } finally {
      rejoinInFlight = false;
    }
  }

  elements.refreshRoomsButton?.addEventListener('click', () => {
    void refreshRooms();
  });

  elements.joinCancelButton?.addEventListener('click', () => {
    store.state.selectedJoinRoom = null;
    if (elements.joinPassword) {
      elements.joinPassword.value = '';
    }
    renderAll();
  });

  elements.createForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = elements.createName?.value ?? '';
    const password = elements.createPassword?.value ?? '';
    const durationRaw = elements.createDuration?.value ?? '';
    const durationMinutes =
      durationRaw.trim() === '' ? NaN : Number(durationRaw);

    if (elements.createButton) {
      elements.createButton.disabled = true;
    }

    try {
      const result = await createRoom({
        name,
        password,
        durationMinutes,
      });

      if (!result.ok) {
        store.state.statusBanner = {
          tone: 'error',
          message: result.error.message,
        };
        renderAll();
        return;
      }

      if (elements.createName) elements.createName.value = '';
      if (elements.createPassword) elements.createPassword.value = '';
      store.state.statusBanner = {
        tone: 'success',
        message: `ルーム「${result.room.name}」を作成しました。一覧からパスワードを入力して入室してください。`,
      };
      await refreshRooms();
    } finally {
      if (elements.createButton) {
        elements.createButton.disabled = false;
      }
    }
  });

  elements.joinForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!socketClient || !store.state.selectedJoinRoom) {
      return;
    }

    const targetRoom = store.state.selectedJoinRoom;
    const username = elements.joinUsername?.value ?? '';
    const password = elements.joinPassword?.value ?? '';

    if (elements.joinSubmitButton) {
      elements.joinSubmitButton.disabled = true;
    }

    supersededStop = false;

    try {
      // 1-tab-1-room: leave old room explicitly before joining another room.
      if (
        store.state.currentRoom &&
        store.state.currentRoom.id !== targetRoom.id
      ) {
        const oldRoomId = store.state.currentRoom.id;
        socketClient.stopPeriodicSync();
        clearRejoinSession();
        store.resetActiveRoom('JOINING');
        renderAll();
        await socketClient.leaveRoom({ roomId: oldRoomId });
      } else {
        store.state.participationState = 'JOINING';
        renderAll();
      }

      const ack = await socketClient.joinRoom({
        roomId: targetRoom.id,
        username,
        password,
      });

      if (elements.joinPassword) {
        elements.joinPassword.value = '';
      }

      if (!ack.ok) {
        const code = ack.error?.code;
        store.state.participationState =
          code === 'ROOM_FULL'
            ? 'ROOM_FULL'
            : code === 'ROOM_ENDED'
              ? 'ROOM_ENDED'
              : code === 'INVALID_PASSWORD' || code === 'RATE_LIMITED'
                ? 'AUTH_ERROR'
                : 'BROWSE_ONLY';
        store.state.statusBanner = {
          tone: 'error',
          message: ack.error?.message ?? '入室に失敗しました',
        };
        renderAll();
        if (code === 'ROOM_ENDED' || code === 'ROOM_NOT_FOUND') {
          void refreshRooms();
        }
        return;
      }

      saveRejoinSession(ack.room.id, ack.rejoinToken);
      store.enterRoom({
        room: ack.room,
        seatNo: ack.seatNo,
        seatId: ack.seatId,
        rejoinToken: ack.rejoinToken,
        socketGeneration: ack.socketGeneration,
        messages: ack.messages,
      });
      store.state.statusBanner = {
        tone: 'success',
        message: `ルーム「${ack.room.name}」に入室しました（席#${ack.seatNo}）。`,
      };
      store.state.degradedMessage = null;
      renderAll();

      socketClient.startPeriodicSync(() => {
        void syncCurrentRoomHistory();
      });
      void refreshRooms();
    } finally {
      if (elements.joinSubmitButton) {
        elements.joinSubmitButton.disabled = false;
      }
    }
  });

  elements.leaveButton?.addEventListener('click', async () => {
    if (!socketClient || !store.state.currentRoom) {
      return;
    }
    const leavingRoomId = store.state.currentRoom.id;
    socketClient.stopPeriodicSync();
    clearRejoinSession();
    store.resetActiveRoom('BROWSE_ONLY');
    renderAll();

    await socketClient.leaveRoom({ roomId: leavingRoomId });
    store.state.statusBanner = {
      tone: 'success',
      message: 'ルームから退室しました。',
    };
    renderAll();
    void refreshRooms();
  });

  elements.syncButton?.addEventListener('click', () => {
    void syncCurrentRoomHistory();
  });

  elements.sendForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (
      !socketClient ||
      !store.state.currentRoom ||
      store.state.participationState !== 'JOINED'
    ) {
      return;
    }

    const roomId = store.state.currentRoom.id;
    const capturedViewToken = store.state.roomViewToken;
    const comment = elements.commentInput?.value ?? '';

    if (elements.sendButton) {
      elements.sendButton.disabled = true;
    }

    try {
      const ack = await socketClient.sendMessage({ roomId, comment });

      if (
        !store.state.currentRoom ||
        store.state.currentRoom.id !== roomId ||
        capturedViewToken !== store.state.roomViewToken
      ) {
        return;
      }

      if (!ack.ok) {
        store.state.statusBanner = {
          tone: 'error',
          message: ack.error?.message ?? '送信に失敗しました',
        };
        if (ack.error?.code === 'ROOM_ENDED') {
          socketClient.stopPeriodicSync();
          clearRejoinSession();
          store.resetActiveRoom('ROOM_ENDED');
          void refreshRooms();
        } else if (ack.error?.code === 'NOT_JOINED') {
          socketClient.stopPeriodicSync();
          clearRejoinSession();
          store.resetActiveRoom('BROWSE_ONLY');
        }
        renderAll();
        return;
      }

      if (elements.commentInput) {
        elements.commentInput.value = '';
      }
      store.mergeMessages(roomId, capturedViewToken, [ack.message]);
      store.state.deliveryNote =
        ack.delivery === 'unconfirmed'
          ? '保存済み（配信未確認: 履歴同期で最新を確認してください）'
          : '';
      if (ack.delivery === 'unconfirmed') {
        store.state.degradedMessage =
          '投稿は保存されましたが、リアルタイム配信の確認に失敗しました。履歴同期で最新状態を取得できます。';
      }
      renderAll();
    } finally {
      if (
        elements.sendButton &&
        store.state.participationState === 'JOINED' &&
        store.state.currentRoom !== null
      ) {
        elements.sendButton.disabled = false;
      }
    }
  });

  renderAll();
  void refreshRooms();

  // If this tab already holds a rejoinToken in sessionStorage, connect and rejoin automatically.
  const existingSession = loadRejoinSession();
  if (existingSession && socketClient) {
    socketClient.connectIfNeeded();
  }
}

initChatV2App();
