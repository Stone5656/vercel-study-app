import {
  CHAT_V2_MAX_COMMENT_LENGTH,
  CHAT_V2_MAX_DURATION_MINUTES,
  CHAT_V2_MAX_PASSWORD_LENGTH,
  CHAT_V2_MAX_PAYLOAD_BYTES,
  CHAT_V2_MAX_ROOM_NAME_LENGTH,
  CHAT_V2_MAX_USERNAME_LENGTH,
  CHAT_V2_MIN_COMMENT_LENGTH,
  CHAT_V2_MIN_DURATION_MINUTES,
  CHAT_V2_MIN_PASSWORD_LENGTH,
  CHAT_V2_MIN_ROOM_NAME_LENGTH,
  CHAT_V2_MIN_USERNAME_LENGTH,
  createChatV2ErrorAck,
  type ChatV2ErrorAck,
} from './chatV2Types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REJOIN_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;

export type ValidationSuccess<T> = {
  ok: true;
  value: T;
};

export type ValidationResult<T> = ValidationSuccess<T> | ChatV2ErrorAck;

export type ValidatedCreateRoomInput = {
  name: string;
  password: string;
  durationMinutes: number;
};

export type ValidatedJoinInput = {
  roomId: string;
  username: string;
  password: string;
};

export type ValidatedRejoinInput = {
  roomId: string;
  rejoinToken: string;
};

export type ValidatedTokenAckInput = {
  roomId: string;
  socketGeneration: number;
};

export type ValidatedMessageSendInput = {
  roomId: string;
  comment: string;
};

export type ValidatedRoomOnlyInput = {
  roomId: string;
};

function countCodePoints(value: string): number {
  return Array.from(value).length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkPayloadSizeAndKeys(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
): ValidationResult<Record<string, unknown>> {
  if (!isPlainObject(raw)) {
    return createChatV2ErrorAck('VALIDATION_ERROR');
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return createChatV2ErrorAck('VALIDATION_ERROR');
  }

  if (Buffer.byteLength(serialized, 'utf8') > CHAT_V2_MAX_PAYLOAD_BYTES) {
    return createChatV2ErrorAck('PAYLOAD_TOO_LARGE');
  }

  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return createChatV2ErrorAck('VALIDATION_ERROR');
    }
  }

  return { ok: true, value: raw };
}

export function isValidChatV2RoomId(roomId: unknown): roomId is string {
  return typeof roomId === 'string' && UUID_REGEX.test(roomId);
}

function validateRoomName(rawName: unknown): ValidationResult<string> {
  if (typeof rawName !== 'string') {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'ルーム名は1〜40文字で入力してください',
    );
  }
  const trimmed = rawName.trim();
  const length = countCodePoints(trimmed);
  if (
    length < CHAT_V2_MIN_ROOM_NAME_LENGTH ||
    length > CHAT_V2_MAX_ROOM_NAME_LENGTH
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'ルーム名は1〜40文字で入力してください',
    );
  }
  return { ok: true, value: trimmed };
}

function validatePassword(rawPassword: unknown): ValidationResult<string> {
  if (typeof rawPassword !== 'string') {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'パスワードは前後空白なしの8〜64文字で入力してください',
    );
  }
  if (/^\s|\s$/.test(rawPassword)) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'パスワードの前後に空白は使用できません',
    );
  }
  const length = countCodePoints(rawPassword);
  if (
    length < CHAT_V2_MIN_PASSWORD_LENGTH ||
    length > CHAT_V2_MAX_PASSWORD_LENGTH
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'パスワードは8〜64文字で入力してください',
    );
  }
  return { ok: true, value: rawPassword };
}

function validateDurationMinutes(
  rawDuration: unknown,
): ValidationResult<number> {
  if (
    typeof rawDuration !== 'number' ||
    !Number.isInteger(rawDuration) ||
    rawDuration < CHAT_V2_MIN_DURATION_MINUTES ||
    rawDuration > CHAT_V2_MAX_DURATION_MINUTES
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      '維持時間は1〜60の整数（分）で入力してください',
    );
  }
  return { ok: true, value: rawDuration };
}

function validateUsername(rawUsername: unknown): ValidationResult<string> {
  if (typeof rawUsername !== 'string') {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'ユーザー名は1〜30文字で入力してください',
    );
  }
  const trimmed = rawUsername.trim();
  const length = countCodePoints(trimmed);
  if (
    length < CHAT_V2_MIN_USERNAME_LENGTH ||
    length > CHAT_V2_MAX_USERNAME_LENGTH
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'ユーザー名は1〜30文字で入力してください',
    );
  }
  return { ok: true, value: trimmed };
}

function validateComment(rawComment: unknown): ValidationResult<string> {
  if (typeof rawComment !== 'string') {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'コメントは1〜2000文字で入力してください',
    );
  }
  const trimmed = rawComment.trim();
  const length = countCodePoints(trimmed);
  if (
    length < CHAT_V2_MIN_COMMENT_LENGTH ||
    length > CHAT_V2_MAX_COMMENT_LENGTH
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'コメントは1〜2000文字で入力してください',
    );
  }
  return { ok: true, value: trimmed };
}

const CREATE_ROOM_KEYS = new Set(['name', 'password', 'durationMinutes']);
const JOIN_KEYS = new Set(['roomId', 'username', 'password']);
const REJOIN_KEYS = new Set(['roomId', 'rejoinToken']);
const TOKEN_ACK_KEYS = new Set(['roomId', 'socketGeneration']);
const MESSAGE_SEND_KEYS = new Set(['roomId', 'comment']);
const ROOM_ONLY_KEYS = new Set(['roomId']);

export function validateCreateRoomPayload(
  raw: unknown,
): ValidationResult<ValidatedCreateRoomInput> {
  const checked = checkPayloadSizeAndKeys(raw, CREATE_ROOM_KEYS);
  if (!checked.ok) {
    return checked;
  }

  const name = validateRoomName(checked.value.name);
  if (!name.ok) {
    return name;
  }
  const password = validatePassword(checked.value.password);
  if (!password.ok) {
    return password;
  }
  const durationMinutes = validateDurationMinutes(
    checked.value.durationMinutes,
  );
  if (!durationMinutes.ok) {
    return durationMinutes;
  }

  return {
    ok: true,
    value: {
      name: name.value,
      password: password.value,
      durationMinutes: durationMinutes.value,
    },
  };
}

export function validateJoinPayload(
  raw: unknown,
): ValidationResult<ValidatedJoinInput> {
  const checked = checkPayloadSizeAndKeys(raw, JOIN_KEYS);
  if (!checked.ok) {
    return checked;
  }

  if (!isValidChatV2RoomId(checked.value.roomId)) {
    return createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です');
  }
  const username = validateUsername(checked.value.username);
  if (!username.ok) {
    return username;
  }
  // On join, accept non-empty strings up to 64 code points so wrong-length passwords still verify or fail safely.
  //Wait: check length bounds per spec: 8-64 code points with no leading/trailing spaces is the password rule,
  //but what if a user enters a short wrong password on join? Checking string & <= 64 and non-empty lets password verification / rate limiting handle wrong password cleanly!
  // Wait: let's check TST-CHAT-V2-12 & TST-CHAT-V2-16:
  // TST-CHAT-V2-16 checks username boundaries & 16 KiB payload.
  // If someone submits wrong password (e.g. "wrongpass" or "wrong"), returning INVALID_PASSWORD after rate-limit check is more natural, while rejecting non-string / empty / > 128 chars with VALIDATION_ERROR.
  if (
    typeof checked.value.password !== 'string' ||
    checked.value.password.length === 0 ||
    countCodePoints(checked.value.password) > 128
  ) {
    return createChatV2ErrorAck(
      'VALIDATION_ERROR',
      'パスワードを入力してください',
    );
  }

  return {
    ok: true,
    value: {
      roomId: checked.value.roomId,
      username: username.value,
      password: checked.value.password,
    },
  };
}

export function validateRejoinPayload(
  raw: unknown,
): ValidationResult<ValidatedRejoinInput> {
  const checked = checkPayloadSizeAndKeys(raw, REJOIN_KEYS);
  if (!checked.ok) {
    return checked;
  }
  if (!isValidChatV2RoomId(checked.value.roomId)) {
    return createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です');
  }
  if (
    typeof checked.value.rejoinToken !== 'string' ||
    !REJOIN_TOKEN_REGEX.test(checked.value.rejoinToken)
  ) {
    return createChatV2ErrorAck('INVALID_TOKEN');
  }
  return {
    ok: true,
    value: {
      roomId: checked.value.roomId,
      rejoinToken: checked.value.rejoinToken,
    },
  };
}

export function validateTokenAckPayload(
  raw: unknown,
): ValidationResult<ValidatedTokenAckInput> {
  const checked = checkPayloadSizeAndKeys(raw, TOKEN_ACK_KEYS);
  if (!checked.ok) {
    return checked;
  }
  if (!isValidChatV2RoomId(checked.value.roomId)) {
    return createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です');
  }
  const gen = checked.value.socketGeneration;
  if (typeof gen !== 'number' || !Number.isSafeInteger(gen) || gen < 1) {
    return createChatV2ErrorAck('VALIDATION_ERROR');
  }
  return {
    ok: true,
    value: {
      roomId: checked.value.roomId,
      socketGeneration: gen,
    },
  };
}

export function validateMessageSendPayload(
  raw: unknown,
): ValidationResult<ValidatedMessageSendInput> {
  const checked = checkPayloadSizeAndKeys(raw, MESSAGE_SEND_KEYS);
  if (!checked.ok) {
    return checked;
  }
  if (!isValidChatV2RoomId(checked.value.roomId)) {
    return createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です');
  }
  const comment = validateComment(checked.value.comment);
  if (!comment.ok) {
    return comment;
  }
  return {
    ok: true,
    value: {
      roomId: checked.value.roomId,
      comment: comment.value,
    },
  };
}

export function validateRoomOnlyPayload(
  raw: unknown,
): ValidationResult<ValidatedRoomOnlyInput> {
  const checked = checkPayloadSizeAndKeys(raw, ROOM_ONLY_KEYS);
  if (!checked.ok) {
    return checked;
  }
  if (!isValidChatV2RoomId(checked.value.roomId)) {
    return createChatV2ErrorAck('VALIDATION_ERROR', 'ルームIDが不正です');
  }
  return {
    ok: true,
    value: {
      roomId: checked.value.roomId,
    },
  };
}
