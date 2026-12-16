import type { Request, Response } from 'express';

import {
  CHAT_CAPACITY,
  CHAT_ERROR_MESSAGES,
  CHAT_MAX_COMMENT_LENGTH,
  CHAT_MAX_PAYLOAD_BYTES,
  CHAT_MAX_USERNAME_LENGTH,
  CHAT_ROOM_ID,
  createChatErrorAck,
  type ChatErrorAck,
} from './chatTypes.js';

type ValidationResult<T> = { ok: true; value: T } | ChatErrorAck;

const POSITIVE_BIGINT_REGEX = /^[1-9]\d*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function checkPayloadBytes(payload: unknown): ChatErrorAck | null {
  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return createChatErrorAck('VALIDATION_ERROR');
  }

  if (typeof serialized !== 'string') {
    return createChatErrorAck('VALIDATION_ERROR');
  }

  if (Buffer.byteLength(serialized, 'utf8') > CHAT_MAX_PAYLOAD_BYTES) {
    return createChatErrorAck('PAYLOAD_TOO_LARGE');
  }

  return null;
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowedKeys: readonly string[],
): ChatErrorAck | null {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return createChatErrorAck(
        'VALIDATION_ERROR',
        '許可されていない項目が含まれています',
      );
    }
  }
  return null;
}

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function validateJoinPayload(
  raw: unknown,
): ValidationResult<{ username: string }> {
  if (!isPlainObject(raw)) {
    return createChatErrorAck(
      'VALIDATION_ERROR',
      'ユーザー名を入力してください',
    );
  }

  const sizeError = checkPayloadBytes(raw);
  if (sizeError) {
    return sizeError;
  }

  const keyError = validateAllowedKeys(raw, ['username']);
  if (keyError) {
    return keyError;
  }

  if (typeof raw.username !== 'string') {
    return createChatErrorAck(
      'VALIDATION_ERROR',
      'ユーザー名は文字列で入力してください',
    );
  }

  const trimmed = raw.username.trim();
  const length = countCodePoints(trimmed);
  if (length < 1 || length > CHAT_MAX_USERNAME_LENGTH) {
    return createChatErrorAck(
      'VALIDATION_ERROR',
      `ユーザー名は1〜${CHAT_MAX_USERNAME_LENGTH}文字で入力してください`,
    );
  }

  return { ok: true, value: { username: trimmed } };
}

export function validateSendPayload(
  raw: unknown,
): ValidationResult<{ comment: string }> {
  if (!isPlainObject(raw)) {
    return createChatErrorAck('VALIDATION_ERROR', 'コメントを入力してください');
  }

  const sizeError = checkPayloadBytes(raw);
  if (sizeError) {
    return sizeError;
  }

  const keyError = validateAllowedKeys(raw, ['comment']);
  if (keyError) {
    return keyError;
  }

  if (typeof raw.comment !== 'string') {
    return createChatErrorAck(
      'VALIDATION_ERROR',
      'コメントは文字列で入力してください',
    );
  }

  const trimmed = raw.comment.trim();
  const length = countCodePoints(trimmed);
  if (length < 1 || length > CHAT_MAX_COMMENT_LENGTH) {
    return createChatErrorAck(
      'VALIDATION_ERROR',
      `コメントは1〜${CHAT_MAX_COMMENT_LENGTH}文字で入力してください`,
    );
  }

  return { ok: true, value: { comment: trimmed } };
}

export function validateHistorySyncPayload(
  raw: unknown,
): ValidationResult<{ afterId?: string }> {
  if (raw === undefined) {
    return { ok: true, value: {} };
  }

  if (!isPlainObject(raw)) {
    return createChatErrorAck('VALIDATION_ERROR');
  }

  const sizeError = checkPayloadBytes(raw);
  if (sizeError) {
    return sizeError;
  }

  const keyError = validateAllowedKeys(raw, ['afterId']);
  if (keyError) {
    return keyError;
  }

  if (raw.afterId !== undefined) {
    if (
      typeof raw.afterId !== 'string' ||
      !POSITIVE_BIGINT_REGEX.test(raw.afterId)
    ) {
      return createChatErrorAck('VALIDATION_ERROR');
    }
    return { ok: true, value: { afterId: raw.afterId } };
  }

  return { ok: true, value: {} };
}

export function validateLeavePayload(
  raw: unknown,
): ValidationResult<Record<string, never>> {
  if (raw === undefined) {
    return { ok: true, value: {} };
  }

  if (!isPlainObject(raw)) {
    return createChatErrorAck('VALIDATION_ERROR');
  }

  const sizeError = checkPayloadBytes(raw);
  if (sizeError) {
    return sizeError;
  }

  const keyError = validateAllowedKeys(raw, []);
  if (keyError) {
    return keyError;
  }

  return { ok: true, value: {} };
}

export function createChatController(options: { isEnabled: () => boolean }) {
  return {
    renderPage(_req: Request, res: Response): void {
      const chatEnabled = options.isEnabled();
      res.status(chatEnabled ? 200 : 503).render('chat/index', {
        title: 'リアルタイムチャット',
        chatEnabled,
        disabledMessage: CHAT_ERROR_MESSAGES.DEMO_DISABLED,
        roomId: CHAT_ROOM_ID,
        capacity: CHAT_CAPACITY,
        maxUsernameLength: CHAT_MAX_USERNAME_LENGTH,
        maxCommentLength: CHAT_MAX_COMMENT_LENGTH,
      });
    },
  };
}
