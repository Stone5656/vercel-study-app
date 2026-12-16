export const CHAT_ROOM_ID = 'lobby' as const;
export const CHAT_CAPACITY = 5 as const;
export const CHAT_HISTORY_LIMIT = 20 as const;
export const CHAT_MAX_USERNAME_LENGTH = 30 as const;
export const CHAT_MAX_COMMENT_LENGTH = 2_000 as const;
export const CHAT_MAX_PAYLOAD_BYTES = 16_384 as const;
export const CHAT_LEASE_TTL_SECONDS = 30 as const;
export const CHAT_RENEWAL_INTERVAL_MS = 5_000 as const;
export const CHAT_HISTORY_SYNC_INTERVAL_MS = 10_000 as const;
export const CHAT_ADAPTER_TABLE_NAME = 'chat_socket_io_attachments' as const;

export type ChatRoomId = typeof CHAT_ROOM_ID;

export type ChatMessage = {
  id: string;
  username: string;
  comment: string;
  createdAt: string;
};

export type ChatErrorCode =
  | 'DEMO_DISABLED'
  | 'ROOM_FULL'
  | 'VALIDATION_ERROR'
  | 'PAYLOAD_TOO_LARGE'
  | 'NOT_JOINED'
  | 'DB_UNAVAILABLE'
  | 'ADAPTER_UNAVAILABLE'
  | 'DELIVERY_UNCONFIRMED'
  | 'INTERNAL_ERROR';

export type ChatErrorDetail = {
  code: ChatErrorCode;
  message: string;
};

export type ChatErrorAck = {
  ok: false;
  error: ChatErrorDetail;
};

export type ChatJoinSuccessAck = {
  ok: true;
  roomId: ChatRoomId;
  messages: ChatMessage[];
  occupied: number;
  capacity: typeof CHAT_CAPACITY;
  leaseToken: string;
};

export type ChatJoinAck = ChatJoinSuccessAck | ChatErrorAck;

export type ChatDeliveryStatus = 'published' | 'unconfirmed';

export type ChatSendSuccessAck = {
  ok: true;
  message: ChatMessage;
  delivery: ChatDeliveryStatus;
};

export type ChatSendAck = ChatSendSuccessAck | ChatErrorAck;

export type ChatHistorySyncSuccessAck = {
  ok: true;
  messages: ChatMessage[];
  occupied: number;
  capacity: typeof CHAT_CAPACITY;
};

export type ChatHistorySyncAck = ChatHistorySyncSuccessAck | ChatErrorAck;

export type ChatLeaveSuccessAck = {
  ok: true;
};

export type ChatLeaveAck = ChatLeaveSuccessAck | ChatErrorAck;

export type ChatDeliveryDegradedEvent = {
  reason: 'ADAPTER_UNAVAILABLE';
};

export type ChatRoomStatusEvent = {
  occupied: number;
  capacity: typeof CHAT_CAPACITY;
};

export type ChatSeatLease = {
  roomId: ChatRoomId;
  slotNo: number;
  connectionId: string;
  socketId: string;
  leaseToken: string;
  expiresAt: string;
};

export type ClaimSeatAndHistoryResult =
  | {
      ok: true;
      seat: ChatSeatLease;
      occupied: number;
      messages: ChatMessage[];
      activeSocketIds: string[];
    }
  | {
      ok: false;
      reason: 'ROOM_FULL';
      occupied: number;
    };

export type InsertMessageWithSeatResult =
  | {
      ok: true;
      message: ChatMessage;
      recipientSocketIds: string[];
      expiresAt: string;
    }
  | {
      ok: false;
      reason: 'NOT_JOINED';
    };

export type FetchHistoryWithSeatResult =
  | {
      ok: true;
      messages: ChatMessage[];
      occupied: number;
      expiresAt: string;
    }
  | {
      ok: false;
      reason: 'NOT_JOINED';
    };

export type ReleaseSeatResult = {
  released: boolean;
  occupied: number;
  activeSocketIds: string[];
};

export type LeaseRenewalRequest = {
  slotNo: number;
  connectionId: string;
  leaseToken: string;
};

export type RenewedLeaseRecord = {
  slotNo: number;
  connectionId: string;
  leaseToken: string;
  expiresAt: string;
};

export interface ChatModel {
  claimOrRenewSeatAndFetchHistory(params: {
    roomId: ChatRoomId;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    leaseTtlSeconds: number;
    historyLimit: number;
  }): Promise<ClaimSeatAndHistoryResult>;

  insertMessageWithSeatValidation(params: {
    roomId: ChatRoomId;
    slotNo: number;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    username: string;
    comment: string;
    leaseTtlSeconds: number;
  }): Promise<InsertMessageWithSeatResult>;

  fetchHistoryWithSeatValidation(params: {
    roomId: ChatRoomId;
    slotNo: number;
    connectionId: string;
    socketId: string;
    leaseToken: string;
    leaseTtlSeconds: number;
    historyLimit: number;
  }): Promise<FetchHistoryWithSeatResult>;

  releaseSeat(params: {
    roomId: ChatRoomId;
    slotNo: number;
    connectionId: string;
    leaseToken: string;
  }): Promise<ReleaseSeatResult>;

  renewLeasesBatch(params: {
    roomId: ChatRoomId;
    leases: LeaseRenewalRequest[];
    leaseTtlSeconds: number;
  }): Promise<RenewedLeaseRecord[]>;
}

export interface ChatBroadcaster {
  isHealthy(): boolean;
  checkHealth(): Promise<boolean>;
  broadcastMessage(
    recipientSocketIds: string[],
    message: ChatMessage,
  ): Promise<ChatDeliveryStatus>;
  broadcastRoomStatus(
    recipientSocketIds: string[],
    status: ChatRoomStatusEvent,
  ): Promise<void>;
  notifyLocalDegraded(
    socketIds: string[],
    payload: ChatDeliveryDegradedEvent,
  ): void;
}

export const CHAT_ERROR_MESSAGES: Record<ChatErrorCode, string> = {
  DEMO_DISABLED: 'チャット機能は現在利用できません',
  ROOM_FULL:
    '現在満席です（上限5人）。空きが出るまで待ってから再試行してください',
  VALIDATION_ERROR: '入力内容を確認してください',
  PAYLOAD_TOO_LARGE: '送信データが大きすぎます（上限16KiB）',
  NOT_JOINED: 'ルームに参加していません。再入室してください',
  DB_UNAVAILABLE: 'データベースを利用できないため処理できませんでした',
  ADAPTER_UNAVAILABLE:
    'リアルタイム配信基盤を利用できないため処理できませんでした',
  DELIVERY_UNCONFIRMED:
    '投稿は保存されましたが、リアルタイム配信を確認できませんでした',
  INTERNAL_ERROR: '処理中にエラーが発生しました',
};

export function createChatErrorAck(
  code: ChatErrorCode,
  message: string = CHAT_ERROR_MESSAGES[code],
): ChatErrorAck {
  return {
    ok: false,
    error: {
      code,
      message,
    },
  };
}

export class ChatDatabaseError extends Error {
  readonly code = 'DB_UNAVAILABLE' as const;

  constructor(message = CHAT_ERROR_MESSAGES.DB_UNAVAILABLE) {
    super(message);
    this.name = 'ChatDatabaseError';
  }
}
