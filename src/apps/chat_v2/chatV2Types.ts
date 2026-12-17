import type { QueryResult, QueryResultRow } from 'pg';

export const CHAT_V2_NAMESPACE = '/chat-v2';
export const CHAT_V2_MAX_ROOMS = 5;
export const CHAT_V2_ROOM_CAPACITY = 5;
export const CHAT_V2_HISTORY_LIMIT = 20;
export const CHAT_V2_MAX_PAYLOAD_BYTES = 16_384;

export const CHAT_V2_MIN_ROOM_NAME_LENGTH = 1;
export const CHAT_V2_MAX_ROOM_NAME_LENGTH = 40;
export const CHAT_V2_MIN_PASSWORD_LENGTH = 8;
export const CHAT_V2_MAX_PASSWORD_LENGTH = 64;
export const CHAT_V2_MIN_DURATION_MINUTES = 1;
export const CHAT_V2_MAX_DURATION_MINUTES = 60;
export const CHAT_V2_MIN_USERNAME_LENGTH = 1;
export const CHAT_V2_MAX_USERNAME_LENGTH = 30;
export const CHAT_V2_MIN_COMMENT_LENGTH = 1;
export const CHAT_V2_MAX_COMMENT_LENGTH = 2_000;

export const CHAT_V2_AUTH_WINDOW_SECONDS = 300;
export const CHAT_V2_AUTH_IP_MAX_ATTEMPTS = 5;
export const CHAT_V2_AUTH_ROOM_MAX_ATTEMPTS = 20;
export const CHAT_V2_AUTH_ROOM_GLOBAL_KEY = '__room_global__';

export const CHAT_V2_PREVIOUS_TOKEN_GRACE_SECONDS = 30;
export const CHAT_V2_HISTORY_SYNC_INTERVAL_MS = 10_000;
export const CHAT_V2_EXPIRY_SWEEP_INTERVAL_MS = 1_500;

export const CHAT_V2_SCRYPT_N = 131_072;
export const CHAT_V2_SCRYPT_R = 8;
export const CHAT_V2_SCRYPT_P = 1;
export const CHAT_V2_SCRYPT_KEYLEN = 32;
export const CHAT_V2_SCRYPT_MAXMEM = 256 * 1024 * 1024;
export const CHAT_V2_SCRYPT_MAX_CONCURRENT = 2;
export const CHAT_V2_SCRYPT_MAX_QUEUE = 8;

export type ChatV2ErrorCode =
  | 'DEMO_DISABLED'
  | 'ADMIN_DISABLED'
  | 'UNAUTHORIZED'
  | 'INVALID_ORIGIN'
  | 'INVALID_JSON'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'VALIDATION_ERROR'
  | 'ROOM_LIMIT_REACHED'
  | 'ROOM_NOT_FOUND'
  | 'ROOM_ENDED'
  | 'ROOM_FULL'
  | 'ROOM_MISMATCH'
  | 'INVALID_PASSWORD'
  | 'RATE_LIMITED'
  | 'INVALID_TOKEN'
  | 'NOT_JOINED'
  | 'ADAPTER_UNAVAILABLE'
  | 'SERVICE_BUSY'
  | 'DB_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export const CHAT_V2_ERROR_MESSAGES: Record<ChatV2ErrorCode, string> = {
  DEMO_DISABLED: 'リアルタイムチャット V2 は現在利用できません',
  ADMIN_DISABLED: '管理機能は現在無効化されています',
  UNAUTHORIZED: '認証に失敗しました',
  INVALID_ORIGIN: '許可されていない接続元からのリクエストです',
  INVALID_JSON: 'JSONの形式が不正です',
  UNSUPPORTED_MEDIA_TYPE: 'JSON形式で送信してください',
  PAYLOAD_TOO_LARGE: '送信データが大きすぎます',
  VALIDATION_ERROR: '入力内容を確認してください',
  ROOM_LIMIT_REACHED:
    '開催中のルームが上限（5部屋）に達しているため作成できません',
  ROOM_NOT_FOUND: '指定されたルームは見つかりません',
  ROOM_ENDED: 'このルームは終了しました',
  ROOM_FULL: 'このルームは満席（最大5席）です',
  ROOM_MISMATCH: '現在参加中のルームと一致しません',
  INVALID_PASSWORD: 'パスワードが正しくありません',
  RATE_LIMITED:
    'パスワードの誤入力が続いたため一時的に入室を制限しています。しばらくしてから再試行してください',
  INVALID_TOKEN:
    '再入室資格が無効または失効しています。パスワードを入力して再入室してください',
  NOT_JOINED: 'ルームに参加していません',
  ADAPTER_UNAVAILABLE:
    'リアルタイム配信基盤が一時的に利用できません。しばらくしてから再試行してください',
  SERVICE_BUSY: '認証処理が混雑しています。少し時間をおいて再試行してください',
  DB_UNAVAILABLE:
    'データベースが一時的に利用できません。しばらくしてから再試行してください',
  INTERNAL_ERROR: '処理中にエラーが発生しました',
};

export type ChatV2ErrorPayload = {
  code: ChatV2ErrorCode;
  message: string;
};

export type ChatV2ErrorAck = {
  ok: false;
  error: ChatV2ErrorPayload;
};

export function createChatV2ErrorAck(
  code: ChatV2ErrorCode,
  message: string = CHAT_V2_ERROR_MESSAGES[code],
): ChatV2ErrorAck {
  return {
    ok: false,
    error: {
      code,
      message,
    },
  };
}

export class ChatV2DatabaseError extends Error {
  readonly code = 'DB_UNAVAILABLE' as const;

  constructor() {
    super(CHAT_V2_ERROR_MESSAGES.DB_UNAVAILABLE);
    this.name = 'ChatV2DatabaseError';
  }
}

export class ChatV2ServiceBusyError extends Error {
  readonly code = 'SERVICE_BUSY' as const;

  constructor() {
    super(CHAT_V2_ERROR_MESSAGES.SERVICE_BUSY);
    this.name = 'ChatV2ServiceBusyError';
  }
}

export type ChatV2RoomSummary = {
  id: string;
  name: string;
  durationMinutes: number;
  occupiedSeats: number;
  capacity: typeof CHAT_V2_ROOM_CAPACITY;
  createdAt: string;
  expiresAt: string;
};

export type ChatV2Message = {
  id: string;
  roomId: string;
  username: string;
  comment: string;
  createdAt: string;
};

export type ChatV2DeliveryStatus = 'published' | 'unconfirmed';

export type ChatV2SeatChannelTarget = {
  seatId: string;
  socketGeneration: number;
  socketId: string;
};

export function formatChatV2SeatChannel(
  seatId: string,
  socketGeneration: number,
): string {
  return `seat:${seatId}:gen:${socketGeneration}`;
}

export type ChatV2MessageNewEvent = {
  roomId: string;
  message: ChatV2Message;
};

export type ChatV2RoomStatusEvent = {
  roomId: string;
  occupiedSeats: number;
  capacity: typeof CHAT_V2_ROOM_CAPACITY;
  expiresAt: string;
};

export type ChatV2RoomEndedEvent = {
  roomId: string;
  reason: 'expired' | 'manual_admin';
};

export type ChatV2SessionSupersededEvent = {
  roomId: string;
  reason: 'RECONNECTED_ELSEWHERE';
};

export type ChatV2DeliveryDegradedEvent = {
  roomId: string;
  reason: 'ADAPTER_UNAVAILABLE';
};

export type ChatV2JoinAck =
  | {
      ok: true;
      room: ChatV2RoomSummary;
      seatNo: number;
      seatId: string;
      rejoinToken: string;
      socketGeneration: number;
      messages: ChatV2Message[];
    }
  | ChatV2ErrorAck;

export type ChatV2RejoinAck = ChatV2JoinAck;

export type ChatV2TokenAckResponse =
  | {
      ok: true;
    }
  | ChatV2ErrorAck;

export type ChatV2MessageSendAck =
  | {
      ok: true;
      message: ChatV2Message;
      delivery: ChatV2DeliveryStatus;
    }
  | ChatV2ErrorAck;

export type ChatV2HistorySyncAck =
  | {
      ok: true;
      roomId: string;
      messages: ChatV2Message[];
      occupiedSeats: number;
      capacity: typeof CHAT_V2_ROOM_CAPACITY;
      expiresAt: string;
    }
  | ChatV2ErrorAck;

export type ChatV2LeaveAck =
  | {
      ok: true;
    }
  | ChatV2ErrorAck;

export type ChatV2LogEntry = {
  event: string;
  roomId?: string;
  socketId?: string;
  errorCode?: ChatV2ErrorCode;
};

export type ChatV2QueryableClient = {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
  release: () => void;
};

export type ChatV2PoolLike = {
  connect(): Promise<ChatV2QueryableClient>;
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
};

export type CreateRoomWithinLimitResult =
  | {
      ok: true;
      room: ChatV2RoomSummary;
    }
  | {
      ok: false;
      reason: 'ROOM_LIMIT_REACHED';
    };

export type EndRoomManuallyResult =
  | {
      ok: true;
      roomId: string;
      endedAt: string;
      affectedTargets: ChatV2SeatChannelTarget[];
    }
  | {
      ok: false;
      reason: 'ROOM_NOT_FOUND';
    };

export type ChatV2RoomAuthRecord = {
  id: string;
  name: string;
  passwordHash: string;
  durationMinutes: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
  isActive: boolean;
};

export type ChatV2AuthAttemptReserveResult =
  | {
      ok: true;
      ipFailedCount: number;
      roomFailedCount: number;
    }
  | {
      ok: false;
      reason: 'RATE_LIMITED';
    };

export type ChatV2RoomModel = {
  listActiveRooms(): Promise<ChatV2RoomSummary[]>;
  createRoomWithinLimit(params: {
    name: string;
    passwordHash: string;
    durationMinutes: number;
  }): Promise<CreateRoomWithinLimitResult>;
  getRoomForAuth(roomId: string): Promise<ChatV2RoomAuthRecord | null>;
  reserveAuthAttempt(params: {
    roomId: string;
    clientKeyHash: string;
    windowSeconds: number;
    ipMaxAttempts: number;
    roomMaxAttempts: number;
  }): Promise<ChatV2AuthAttemptReserveResult>;
  markAuthLockedIfNeeded(params: {
    roomId: string;
    clientKeyHash: string;
    windowSeconds: number;
    ipMaxAttempts: number;
    roomMaxAttempts: number;
  }): Promise<void>;
  resetClientAuthAttempts(params: {
    roomId: string;
    clientKeyHash: string;
  }): Promise<void>;
  endRoomManually(roomId: string): Promise<EndRoomManuallyResult>;
};

export type ChatV2ActiveSeat = {
  roomId: string;
  seatNo: number;
  seatId: string;
  username: string;
  socketGeneration: number;
  expiresAt: string;
};

export type ClaimSeatResult =
  | {
      ok: true;
      room: ChatV2RoomSummary;
      seat: ChatV2ActiveSeat;
      messages: ChatV2Message[];
      activeTargets: ChatV2SeatChannelTarget[];
    }
  | {
      ok: false;
      reason: 'ROOM_NOT_FOUND' | 'ROOM_ENDED' | 'ROOM_FULL';
    };

export type RejoinSeatResult =
  | {
      ok: true;
      room: ChatV2RoomSummary;
      seat: ChatV2ActiveSeat;
      messages: ChatV2Message[];
      activeTargets: ChatV2SeatChannelTarget[];
      supersededTarget: ChatV2SeatChannelTarget | null;
      usedPreviousTokenGrace: boolean;
    }
  | {
      ok: false;
      reason: 'ROOM_NOT_FOUND' | 'ROOM_ENDED' | 'INVALID_TOKEN';
    };

export type ReleaseSeatExplicitResult = {
  released: boolean;
  roomId: string;
  occupiedSeats: number;
  expiresAt: string | null;
  isRoomActive: boolean;
  activeTargets: ChatV2SeatChannelTarget[];
};

export type ChatV2SeatModel = {
  claimSeatAndFetchHistory(params: {
    roomId: string;
    username: string;
    socketId: string;
    seatId: string;
    rejoinTokenHash: string;
    historyLimit: number;
  }): Promise<ClaimSeatResult>;
  rejoinSeatAndFetchHistory(params: {
    roomId: string;
    tokenHash: string;
    newTokenHash: string;
    socketId: string;
    graceSeconds: number;
    historyLimit: number;
  }): Promise<RejoinSeatResult>;
  acknowledgeTokenRotation(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
  }): Promise<boolean>;
  releaseSeatExplicit(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
  }): Promise<ReleaseSeatExplicitResult>;
  releaseSeatBySocketId(
    socketId: string,
  ): Promise<ReleaseSeatExplicitResult | null>;
  markSocketDisconnected(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
  }): Promise<boolean>;
};

export type InsertMessageV2Result =
  | {
      ok: true;
      message: ChatV2Message;
      recipientTargets: ChatV2SeatChannelTarget[];
    }
  | {
      ok: false;
      reason: 'NOT_JOINED' | 'ROOM_ENDED';
    };

export type FetchHistoryV2Result =
  | {
      ok: true;
      roomId: string;
      messages: ChatV2Message[];
      occupiedSeats: number;
      expiresAt: string;
    }
  | {
      ok: false;
      reason: 'NOT_JOINED' | 'ROOM_ENDED';
    };

export type ChatV2MessageModel = {
  insertMessageWithValidation(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
    comment: string;
  }): Promise<InsertMessageV2Result>;
  fetchHistoryWithValidation(params: {
    roomId: string;
    seatId: string;
    socketId: string;
    socketGeneration: number;
    historyLimit: number;
  }): Promise<FetchHistoryV2Result>;
};

export type ChatV2Broadcaster = {
  isHealthy(): boolean;
  checkHealth(): Promise<boolean>;
  broadcastMessage(
    targets: ChatV2SeatChannelTarget[],
    payload: ChatV2MessageNewEvent,
  ): Promise<ChatV2DeliveryStatus>;
  broadcastRoomStatus(
    targets: ChatV2SeatChannelTarget[],
    payload: ChatV2RoomStatusEvent,
  ): Promise<void>;
  broadcastRoomEnded(
    targets: ChatV2SeatChannelTarget[],
    payload: ChatV2RoomEndedEvent,
  ): Promise<void>;
  notifySuperseded(
    target: ChatV2SeatChannelTarget,
    payload: ChatV2SessionSupersededEvent,
  ): Promise<void>;
  notifyLocalDegraded(
    socketIds: string[],
    payload: ChatV2DeliveryDegradedEvent,
  ): void;
};
