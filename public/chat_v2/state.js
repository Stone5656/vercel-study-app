export const CHAT_V2_HISTORY_LIMIT = 20;
export const CHAT_V2_SESSION_STORAGE_KEY = 'chat_v2_session_v1';

const POSITIVE_BIGINT_REGEX = /^[1-9]\d*$/;

export function compareMessages(a, b) {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) {
    return timeDiff;
  }
  const idA = POSITIVE_BIGINT_REGEX.test(String(a.id)) ? BigInt(a.id) : 0n;
  const idB = POSITIVE_BIGINT_REGEX.test(String(b.id)) ? BigInt(b.id) : 0n;
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

export function createChatV2State() {
  const state = {
    roomsStatus: 'IDLE',
    rooms: [],
    maxRooms: 5,
    participationState: 'BROWSE_ONLY',
    selectedJoinRoom: null,
    roomViewToken: 0,
    currentRoom: null,
    seatNo: null,
    seatId: null,
    socketGeneration: 0,
    rejoinToken: null,
    messageMap: new Map(),
    statusBanner: null,
    degradedMessage: null,
    deliveryNote: '',
  };

  function resetActiveRoom(nextParticipationState = 'BROWSE_ONLY') {
    state.roomViewToken += 1;
    state.participationState = nextParticipationState;
    state.currentRoom = null;
    state.seatNo = null;
    state.seatId = null;
    state.socketGeneration = 0;
    state.rejoinToken = null;
    state.messageMap.clear();
    state.deliveryNote = '';
    return state.roomViewToken;
  }

  function enterRoom({
    room,
    seatNo,
    seatId,
    rejoinToken,
    socketGeneration,
    messages,
  }) {
    state.roomViewToken += 1;
    state.participationState = 'JOINED';
    state.selectedJoinRoom = null;
    state.currentRoom = { ...room };
    state.seatNo = seatNo;
    state.seatId = seatId;
    state.rejoinToken = rejoinToken;
    state.socketGeneration = socketGeneration;
    state.messageMap.clear();
    mergeMessages(room.id, state.roomViewToken, messages);
    return state.roomViewToken;
  }

  function mergeMessages(roomId, expectedViewToken, incomingList) {
    if (
      !state.currentRoom ||
      state.currentRoom.id !== roomId ||
      expectedViewToken !== state.roomViewToken
    ) {
      return false;
    }

    for (const msg of incomingList) {
      if (!msg || msg.roomId !== roomId || !msg.id) {
        continue;
      }
      state.messageMap.set(String(msg.id), msg);
    }

    if (state.messageMap.size > CHAT_V2_HISTORY_LIMIT) {
      const sorted = Array.from(state.messageMap.values()).sort(
        compareMessages,
      );
      const trimmed = sorted.slice(-CHAT_V2_HISTORY_LIMIT);
      state.messageMap.clear();
      for (const item of trimmed) {
        state.messageMap.set(String(item.id), item);
      }
    }

    return true;
  }

  function getOrderedMessages() {
    return Array.from(state.messageMap.values()).sort(compareMessages);
  }

  function updateCurrentRoomStatus(
    roomId,
    expectedViewToken,
    { occupiedSeats, expiresAt },
  ) {
    if (
      !state.currentRoom ||
      state.currentRoom.id !== roomId ||
      expectedViewToken !== state.roomViewToken
    ) {
      return false;
    }
    state.currentRoom = {
      ...state.currentRoom,
      occupiedSeats,
      expiresAt: expiresAt ?? state.currentRoom.expiresAt,
    };
    return true;
  }

  return {
    state,
    resetActiveRoom,
    enterRoom,
    mergeMessages,
    getOrderedMessages,
    updateCurrentRoomStatus,
  };
}

export function saveRejoinSession(roomId, rejoinToken) {
  try {
    window.sessionStorage.setItem(
      CHAT_V2_SESSION_STORAGE_KEY,
      JSON.stringify({ roomId, rejoinToken }),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function loadRejoinSession() {
  try {
    const raw = window.sessionStorage.getItem(CHAT_V2_SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.roomId === 'string' &&
      typeof parsed.rejoinToken === 'string'
    ) {
      return {
        roomId: parsed.roomId,
        rejoinToken: parsed.rejoinToken,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearRejoinSession() {
  try {
    window.sessionStorage.removeItem(CHAT_V2_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
