function formatTimestamp(isoString) {
  if (!isoString) {
    return '-';
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return String(isoString);
  }
  return date.toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getStateLabel(participationState) {
  switch (participationState) {
    case 'CONNECTING':
      return '接続中';
    case 'JOINING':
      return '入室確認中';
    case 'REJOINING':
      return '再接続中';
    case 'JOINED':
      return '参加中';
    case 'DISCONNECTED':
      return '切断中（席保持）';
    case 'ROOM_FULL':
      return '満席';
    case 'ROOM_ENDED':
      return 'ルーム終了';
    case 'AUTH_ERROR':
      return '認証エラー';
    case 'DISABLED':
      return '停止中';
    default:
      return '未入室';
  }
}

export function createChatV2Renderer(elements) {
  function renderBanner(banner) {
    const el = elements.statusBanner;
    if (!el) return;
    if (!banner || !banner.message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'chat-v2-banner';
      return;
    }
    el.hidden = false;
    el.textContent = banner.message;
    const toneClass =
      banner.tone === 'error'
        ? 'chat-v2-banner-error'
        : banner.tone === 'warning'
          ? 'chat-v2-banner-warning'
          : banner.tone === 'success'
            ? 'chat-v2-banner-success'
            : '';
    el.className = toneClass ? `chat-v2-banner ${toneClass}` : 'chat-v2-banner';
  }

  function renderDegradedBanner(message) {
    const el = elements.degradedBanner;
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = message;
  }

  function renderHeader(state) {
    if (elements.connectionState) {
      elements.connectionState.textContent = getStateLabel(
        state.participationState,
      );
    }

    if (elements.currentRoom) {
      if (state.currentRoom) {
        const shortId = state.currentRoom.id.slice(-4);
        const seatLabel = state.seatNo ? ` / 席#${state.seatNo}` : '';
        elements.currentRoom.textContent = `${state.currentRoom.name} (#${shortId}${seatLabel})`;
      } else {
        elements.currentRoom.textContent = '未参加';
      }
    }

    if (elements.occupancy) {
      if (state.currentRoom) {
        elements.occupancy.textContent = `${state.currentRoom.occupiedSeats} / ${state.currentRoom.capacity}`;
      } else {
        elements.occupancy.textContent = '- / 5';
      }
    }

    if (elements.expiresAt) {
      elements.expiresAt.textContent = state.currentRoom
        ? formatTimestamp(state.currentRoom.expiresAt)
        : '-';
    }
  }

  function renderRooms(state, onSelectJoin) {
    if (elements.roomsSummary) {
      if (state.roomsStatus === 'LOADING_ROOMS') {
        elements.roomsSummary.textContent = '開催中のルームを読み込んでいます…';
      } else if (state.roomsStatus === 'ERROR') {
        elements.roomsSummary.textContent =
          'ルーム一覧を取得できませんでした。';
      } else if (state.rooms.length === 0) {
        elements.roomsSummary.textContent = `開催中のルームはありません（0 / ${state.maxRooms} 部屋）`;
      } else {
        elements.roomsSummary.textContent = `開催中: ${state.rooms.length} / ${state.maxRooms} 部屋`;
      }
    }

    const listEl = elements.roomList;
    if (!listEl) return;
    listEl.replaceChildren();

    for (const room of state.rooms) {
      const li = document.createElement('li');
      li.className = 'chat-v2-room-item';
      li.dataset.roomId = room.id;

      const isCurrent = state.currentRoom && state.currentRoom.id === room.id;
      if (isCurrent) {
        li.classList.add('chat-v2-room-item-active');
      }

      const info = document.createElement('div');
      info.className = 'chat-v2-room-info';

      const nameEl = document.createElement('span');
      nameEl.className = 'chat-v2-room-name';
      nameEl.textContent = `${room.name} (#${room.id.slice(-4)})`;

      const subEl = document.createElement('span');
      subEl.className = 'chat-v2-room-sub';
      subEl.textContent = `参加席: ${room.occupiedSeats} / ${room.capacity} ・ 終了予定: ${formatTimestamp(room.expiresAt)}`;

      info.appendChild(nameEl);
      info.appendChild(subEl);

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'chat-v2-room-join-button';
      joinBtn.dataset.roomId = room.id;
      if (isCurrent && state.participationState === 'JOINED') {
        joinBtn.textContent = '参加中';
        joinBtn.disabled = true;
      } else {
        joinBtn.textContent = '入室する';
        joinBtn.addEventListener('click', () => {
          onSelectJoin(room);
        });
      }

      li.appendChild(info);
      li.appendChild(joinBtn);
      listEl.appendChild(li);
    }
  }

  function renderJoinPanel(state) {
    if (!elements.joinPanel) return;
    if (!state.selectedJoinRoom) {
      elements.joinPanel.hidden = true;
      return;
    }

    elements.joinPanel.hidden = false;
    if (elements.joinTargetLabel) {
      const room = state.selectedJoinRoom;
      elements.joinTargetLabel.textContent = `対象ルーム: ${room.name} (#${room.id.slice(-4)}) ・ 席 ${room.occupiedSeats}/${room.capacity}`;
    }
  }

  function renderMessages(state, orderedMessages) {
    const listEl = elements.messagesList;
    if (!listEl) return;
    listEl.replaceChildren();

    if (elements.emptyMessage) {
      if (!state.currentRoom) {
        elements.emptyMessage.hidden = false;
        elements.emptyMessage.textContent =
          'ルームに入室すると最新の履歴が表示されます。';
      } else if (orderedMessages.length === 0) {
        elements.emptyMessage.hidden = false;
        elements.emptyMessage.textContent = 'まだ投稿はありません。';
      } else {
        elements.emptyMessage.hidden = true;
      }
    }

    for (const msg of orderedMessages) {
      const li = document.createElement('li');
      li.className = 'chat-v2-message-item';
      li.dataset.messageId = String(msg.id);

      const meta = document.createElement('div');
      meta.className = 'chat-v2-message-meta';

      const userEl = document.createElement('strong');
      userEl.className = 'chat-v2-message-username';
      userEl.textContent = msg.username;

      const timeEl = document.createElement('span');
      timeEl.className = 'chat-v2-message-time';
      timeEl.textContent = formatTimestamp(msg.createdAt);

      meta.appendChild(userEl);
      meta.appendChild(timeEl);

      const commentEl = document.createElement('p');
      commentEl.className = 'chat-v2-message-comment';
      commentEl.textContent = msg.comment;

      li.appendChild(meta);
      li.appendChild(commentEl);
      listEl.appendChild(li);
    }
  }

  function renderControls(state) {
    const canSend =
      state.participationState === 'JOINED' && state.currentRoom !== null;
    if (elements.commentInput) {
      elements.commentInput.disabled = !canSend;
    }
    if (elements.sendButton) {
      elements.sendButton.disabled = !canSend;
    }
    if (elements.syncButton) {
      elements.syncButton.disabled = !canSend;
    }
    if (elements.leaveButton) {
      elements.leaveButton.hidden = !canSend;
    }
    if (elements.deliveryNote) {
      elements.deliveryNote.textContent = state.deliveryNote || '';
    }
  }

  return {
    render(store, onSelectJoin) {
      renderBanner(store.state.statusBanner);
      renderDegradedBanner(store.state.degradedMessage);
      renderHeader(store.state);
      renderRooms(store.state, onSelectJoin);
      renderJoinPanel(store.state);
      renderMessages(store.state, store.getOrderedMessages());
      renderControls(store.state);
    },
  };
}
