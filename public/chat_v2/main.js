import { createRoom, fetchRooms } from './api.js';
import { createChatV2Renderer } from './renderer.js';
import { createChatV2State } from './state.js';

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

  renderAll();
  void refreshRooms();
}

initChatV2App();
