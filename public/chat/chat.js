(() => {
  'use strict';

  const MAX_HISTORY_ITEMS = 20;
  const DEFAULT_SYNC_INTERVAL_MS = 10_000;

  const STATE_LABELS = {
    DISCONNECTED: '未接続',
    CONNECTING: '接続中',
    JOINING: '入室確認中',
    JOINED: '参加中',
    FULL: '満席',
    DISABLED: '停止中',
    ERROR: 'エラー',
  };

  function compareMessages(a, b) {
    const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    const idA = BigInt(a.id);
    const idB = BigInt(b.id);
    if (idA < idB) return -1;
    if (idA > idB) return 1;
    return 0;
  }

  function mergeMessages(store, incoming) {
    for (const msg of incoming) {
      if (!msg || typeof msg.id !== 'string' || !/^[1-9]\d*$/.test(msg.id)) {
        continue;
      }
      store.set(msg.id, {
        id: msg.id,
        username: String(msg.username ?? ''),
        comment: String(msg.comment ?? ''),
        createdAt: String(msg.createdAt ?? ''),
      });
    }

    const sorted = Array.from(store.values()).sort(compareMessages);
    const trimmed =
      sorted.length > MAX_HISTORY_ITEMS
        ? sorted.slice(sorted.length - MAX_HISTORY_ITEMS)
        : sorted;

    store.clear();
    for (const item of trimmed) {
      store.set(item.id, item);
    }
    return trimmed;
  }

  function formatTimestamp(isoString) {
    const parsed = new Date(isoString);
    if (Number.isNaN(parsed.getTime())) {
      return isoString;
    }
    return parsed.toLocaleString('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function initChatApp() {
    const root = document.getElementById('chat-app');
    if (!root || root.dataset.chatEnabled !== 'true') {
      return;
    }

    if (typeof window.io !== 'function') {
      return;
    }

    const capacity = Number(root.dataset.capacity || '5');
    const maxUsername = Number(root.dataset.maxUsername || '30');
    const maxComment = Number(root.dataset.maxComment || '2000');
    const syncIntervalMs = Number(
      root.dataset.syncIntervalMs || String(DEFAULT_SYNC_INTERVAL_MS),
    );

    const stateEl = document.getElementById('chat-connection-state');
    const occupancyEl = document.getElementById('chat-occupancy');
    const statusBannerEl = document.getElementById('chat-status-banner');
    const degradedBannerEl = document.getElementById('chat-degraded-banner');
    const joinForm = document.getElementById('chat-join-form');
    const usernameInput = document.getElementById('chat-username');
    const joinButton = document.getElementById('chat-join-button');
    const retryButton = document.getElementById('chat-retry-button');
    const leaveButton = document.getElementById('chat-leave-button');
    const syncButton = document.getElementById('chat-sync-button');
    const emptyMessageEl = document.getElementById('chat-empty-message');
    const messagesListEl = document.getElementById('chat-messages');
    const sendForm = document.getElementById('chat-send-form');
    const commentInput = document.getElementById('chat-comment');
    const sendButton = document.getElementById('chat-send-button');
    const deliveryNoteEl = document.getElementById('chat-delivery-note');

    const messageStore = new Map();
    let pendingJoinMessages = [];
    let state = 'DISCONNECTED';
    let activeUsername = '';
    let shouldStayJoined = false;
    let sendInFlight = false;
    let syncTimerId = null;

    const socket = window.io({
      transports: ['websocket'],
      autoConnect: false,
    });

    function showStatusBanner(message, type) {
      if (!statusBannerEl) return;
      if (!message) {
        statusBannerEl.hidden = true;
        statusBannerEl.textContent = '';
        statusBannerEl.className = 'chat-banner';
        return;
      }
      statusBannerEl.hidden = false;
      statusBannerEl.textContent = message;
      statusBannerEl.className =
        type === 'error'
          ? 'chat-banner chat-banner-error'
          : type === 'warning'
            ? 'chat-banner chat-banner-warning'
            : 'chat-banner';
    }

    function showDegradedBanner(message) {
      if (!degradedBannerEl) return;
      if (!message) {
        degradedBannerEl.hidden = true;
        degradedBannerEl.textContent = '';
        return;
      }
      degradedBannerEl.hidden = false;
      degradedBannerEl.textContent = message;
    }

    function setOccupancy(occupied) {
      if (!occupancyEl) return;
      if (typeof occupied === 'number') {
        occupancyEl.textContent = `${occupied} / ${capacity}`;
      } else {
        occupancyEl.textContent = `- / ${capacity}`;
      }
    }

    function stopSyncTimer() {
      if (syncTimerId !== null) {
        window.clearInterval(syncTimerId);
        syncTimerId = null;
      }
    }

    function startSyncTimer() {
      stopSyncTimer();
      syncTimerId = window.setInterval(() => {
        if (state === 'JOINED' && socket.connected) {
          requestHistorySync(false);
        }
      }, syncIntervalMs);
    }

    function updateUiForState() {
      if (stateEl) {
        stateEl.textContent = STATE_LABELS[state] || state;
      }

      const isJoined = state === 'JOINED' && socket.connected;
      const isBusy = state === 'CONNECTING' || state === 'JOINING';

      if (usernameInput) {
        usernameInput.disabled = isJoined || isBusy;
      }
      if (joinButton) {
        joinButton.disabled = isJoined || isBusy;
        joinButton.hidden = isJoined;
      }
      if (retryButton) {
        retryButton.hidden = !(state === 'FULL' || state === 'ERROR');
        retryButton.disabled = isBusy;
      }
      if (leaveButton) {
        leaveButton.hidden = !isJoined;
        leaveButton.disabled = !isJoined;
      }
      if (syncButton) {
        syncButton.disabled = !isJoined;
      }
      if (commentInput) {
        commentInput.disabled = !isJoined;
      }
      if (sendButton) {
        sendButton.disabled = !isJoined || sendInFlight;
      }
    }

    function setState(nextState) {
      state = nextState;
      if (nextState !== 'JOINED') {
        stopSyncTimer();
      }
      updateUiForState();
    }

    function renderMessages(messages) {
      if (!messagesListEl || !emptyMessageEl) return;
      while (messagesListEl.firstChild) {
        messagesListEl.removeChild(messagesListEl.firstChild);
      }

      if (messages.length === 0) {
        emptyMessageEl.hidden = false;
        emptyMessageEl.textContent =
          state === 'JOINED'
            ? 'まだ投稿はありません。最初のコメントを送信してください。'
            : '入室すると最新の履歴が表示されます。';
        return;
      }

      emptyMessageEl.hidden = true;
      for (const msg of messages) {
        const li = document.createElement('li');
        li.className = 'chat-message-item';
        li.dataset.messageId = msg.id;

        const header = document.createElement('div');
        header.className = 'chat-message-header';

        const userSpan = document.createElement('span');
        userSpan.className = 'chat-message-username';
        userSpan.textContent = msg.username;

        const timeEl = document.createElement('time');
        timeEl.dateTime = msg.createdAt;
        timeEl.textContent = formatTimestamp(msg.createdAt);

        const body = document.createElement('p');
        body.className = 'chat-message-comment';
        body.textContent = msg.comment;

        header.appendChild(userSpan);
        header.appendChild(timeEl);
        li.appendChild(header);
        li.appendChild(body);
        messagesListEl.appendChild(li);
      }

      messagesListEl.scrollTop = messagesListEl.scrollHeight;
    }

    function applyIncomingMessages(incoming) {
      const merged = mergeMessages(messageStore, incoming);
      renderMessages(merged);
    }

    function emitJoin() {
      if (!activeUsername) {
        return;
      }
      pendingJoinMessages = [];
      setState('JOINING');
      showStatusBanner('入室処理中です...', 'info');

      socket.emit('chat:join', { username: activeUsername }, (ack) => {
        if (!ack || ack.ok !== true) {
          pendingJoinMessages = [];
          const code = ack && ack.error ? ack.error.code : 'INTERNAL_ERROR';
          const message =
            (ack && ack.error && ack.error.message) ||
            '入室に失敗しました。時間をおいて再試行してください';

          if (code === 'ROOM_FULL') {
            shouldStayJoined = false;
            messageStore.clear();
            renderMessages([]);
            setOccupancy(capacity);
            setState('FULL');
            showStatusBanner(message, 'warning');
          } else if (code === 'DEMO_DISABLED') {
            shouldStayJoined = false;
            setState('DISABLED');
            showStatusBanner(message, 'error');
          } else {
            shouldStayJoined = false;
            setState('ERROR');
            showStatusBanner(message, 'error');
          }
          return;
        }

        shouldStayJoined = true;
        showDegradedBanner('');
        showStatusBanner('', 'info');
        setOccupancy(ack.occupied);
        setState('JOINED');
        const buffered = pendingJoinMessages;
        pendingJoinMessages = [];
        applyIncomingMessages([...(ack.messages || []), ...buffered]);
        startSyncTimer();
      });
    }

    function requestHistorySync(isManual) {
      if (!socket.connected || state !== 'JOINED') {
        return;
      }

      socket.emit('chat:history:sync', {}, (ack) => {
        if (!ack || ack.ok !== true) {
          const code = ack && ack.error ? ack.error.code : 'INTERNAL_ERROR';
          const message =
            (ack && ack.error && ack.error.message) ||
            '履歴の再取得に失敗しました';
          if (code === 'NOT_JOINED') {
            setState('DISCONNECTED');
            showStatusBanner(message, 'warning');
          } else if (isManual) {
            showStatusBanner(message, 'error');
          } else {
            showDegradedBanner(
              '履歴の定期同期に失敗しました。次回の同期または手動再取得で確認してください。',
            );
          }
          return;
        }

        setOccupancy(ack.occupied);
        applyIncomingMessages(ack.messages || []);
        if (isManual) {
          showStatusBanner('最新履歴を再取得しました。', 'info');
        }
      });
    }

    function beginJoinFlow(rawUsername) {
      const trimmed = String(rawUsername || '').trim();
      const length = Array.from(trimmed).length;
      if (length < 1 || length > maxUsername) {
        showStatusBanner(
          `ユーザー名は1〜${maxUsername}文字で入力してください`,
          'error',
        );
        return;
      }

      activeUsername = trimmed;
      shouldStayJoined = true;
      showDegradedBanner('');

      if (socket.connected) {
        emitJoin();
      } else {
        setState('CONNECTING');
        showStatusBanner('サーバーへ接続しています...', 'info');
        socket.connect();
      }
    }

    // Register Socket.IO listeners exactly once to prevent duplicate delivery after reconnects.
    socket.on('connect', () => {
      if (shouldStayJoined && activeUsername) {
        emitJoin();
      } else {
        updateUiForState();
      }
    });

    socket.on('disconnect', () => {
      sendInFlight = false;
      if (state === 'JOINED' || state === 'JOINING' || state === 'CONNECTING') {
        setState('DISCONNECTED');
        showStatusBanner(
          'サーバーとの接続が切断されました。再接続後に自動で再入室を試みます（未送信メッセージの自動再送は行いません）。',
          'warning',
        );
      } else {
        updateUiForState();
      }
    });

    socket.on('connect_error', (err) => {
      sendInFlight = false;
      const errData = err && typeof err === 'object' ? err.data : null;
      const code = errData && errData.code ? errData.code : 'INTERNAL_ERROR';
      const message =
        (errData && errData.message) ||
        'サーバーへ接続できませんでした。時間をおいて再試行してください';

      if (code === 'DEMO_DISABLED') {
        shouldStayJoined = false;
        socket.disconnect();
        setState('DISABLED');
        showStatusBanner(message, 'error');
        return;
      }

      setState('ERROR');
      showStatusBanner(message, 'error');
    });

    socket.on('chat:message:new', (message) => {
      if (state === 'JOINING') {
        pendingJoinMessages.push(message);
        return;
      }
      if (state !== 'JOINED') {
        return;
      }
      applyIncomingMessages([message]);
    });

    socket.on('chat:room:status', (status) => {
      if (status && typeof status.occupied === 'number') {
        setOccupancy(status.occupied);
      }
    });

    socket.on('chat:delivery:degraded', () => {
      showDegradedBanner(
        'リアルタイム配信基盤で障害が発生しています。保存済みの投稿は定期同期または「履歴を再取得」で反映されます。',
      );
    });

    if (joinForm) {
      joinForm.addEventListener('submit', (event) => {
        event.preventDefault();
        beginJoinFlow(usernameInput ? usernameInput.value : '');
      });
    }

    if (retryButton) {
      retryButton.addEventListener('click', () => {
        beginJoinFlow(usernameInput ? usernameInput.value : activeUsername);
      });
    }

    if (leaveButton) {
      leaveButton.addEventListener('click', () => {
        shouldStayJoined = false;
        socket.emit('chat:leave', {}, () => {
          socket.disconnect();
          messageStore.clear();
          renderMessages([]);
          setOccupancy(null);
          showDegradedBanner('');
          showStatusBanner('退室しました。', 'info');
          setState('DISCONNECTED');
        });
      });
    }

    if (syncButton) {
      syncButton.addEventListener('click', () => {
        requestHistorySync(true);
      });
    }

    if (sendForm) {
      sendForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (state !== 'JOINED' || !socket.connected || sendInFlight) {
          return;
        }

        const rawComment = commentInput ? commentInput.value : '';
        const trimmed = rawComment.trim();
        const length = Array.from(trimmed).length;
        if (length < 1 || length > maxComment) {
          showStatusBanner(
            `コメントは1〜${maxComment}文字で入力してください`,
            'error',
          );
          return;
        }

        sendInFlight = true;
        updateUiForState();
        if (deliveryNoteEl) {
          deliveryNoteEl.textContent = '送信中...';
        }

        socket.emit('chat:message:send', { comment: trimmed }, (ack) => {
          sendInFlight = false;

          if (!ack || ack.ok !== true) {
            const code = ack && ack.error ? ack.error.code : 'INTERNAL_ERROR';
            const message =
              (ack && ack.error && ack.error.message) ||
              'コメントの送信に失敗しました';

            if (deliveryNoteEl) {
              deliveryNoteEl.textContent = '';
            }
            showStatusBanner(message, 'error');
            if (code === 'NOT_JOINED') {
              setState('DISCONNECTED');
            } else {
              updateUiForState();
            }
            return;
          }

          if (commentInput) {
            commentInput.value = '';
          }
          applyIncomingMessages([ack.message]);

          if (ack.delivery === 'unconfirmed') {
            if (deliveryNoteEl) {
              deliveryNoteEl.textContent =
                '保存済み（他参加者への即時配信は未確認）';
            }
            showDegradedBanner(
              '投稿はDBに保存されましたが、リアルタイム配信を確認できませんでした。',
            );
          } else {
            if (deliveryNoteEl) {
              deliveryNoteEl.textContent = '送信しました';
            }
            showStatusBanner('', 'info');
          }
          updateUiForState();
        });
      });
    }

    updateUiForState();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChatApp);
  } else {
    initChatApp();
  }
})();
