import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  countCodePoints,
  validateHistorySyncPayload,
  validateJoinPayload,
  validateLeavePayload,
  validateSendPayload,
} from '../../src/apps/chat/chatController.js';
import {
  CHAT_MAX_COMMENT_LENGTH,
  CHAT_MAX_PAYLOAD_BYTES,
  CHAT_MAX_USERNAME_LENGTH,
} from '../../src/apps/chat/chatTypes.js';

describe('TASK-CHAT-C: Socket event payload validation', () => {
  it('TST-11: validates username boundaries (1, 30, 31 incl astral Unicode), trimming, type, and blank input', () => {
    assert.deepEqual(validateJoinPayload({ username: '  A  ' }), {
      ok: true,
      value: { username: 'A' },
    });

    const thirtyEmoji = '😀'.repeat(CHAT_MAX_USERNAME_LENGTH);
    assert.equal(countCodePoints(thirtyEmoji), 30);
    assert.deepEqual(validateJoinPayload({ username: ` ${thirtyEmoji} ` }), {
      ok: true,
      value: { username: thirtyEmoji },
    });

    const thirtyOneEmoji = '😀'.repeat(CHAT_MAX_USERNAME_LENGTH + 1);
    const tooLong = validateJoinPayload({ username: thirtyOneEmoji });
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.error.code, 'VALIDATION_ERROR');

    for (const invalid of [
      null,
      undefined,
      'string',
      [],
      {},
      { username: 123 },
      { username: '' },
      { username: '   \t\n\u3000  ' },
      { username: 'ok', extra: true },
    ]) {
      const result = validateJoinPayload(invalid);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'VALIDATION_ERROR');
    }
  });

  it('TST-12: validates comment boundaries (1, 2000, 2001 incl astral Unicode), trimming, and whitespace-only', () => {
    assert.deepEqual(validateSendPayload({ comment: '\n こんにちは \t' }), {
      ok: true,
      value: { comment: 'こんにちは' },
    });

    const maxAscii = 'a'.repeat(CHAT_MAX_COMMENT_LENGTH);
    assert.deepEqual(validateSendPayload({ comment: maxAscii }), {
      ok: true,
      value: { comment: maxAscii },
    });

    // 2000 4-byte emoji is 8000 UTF-8 bytes (< 16384 bytes) and 2000 code points
    const maxEmoji = '🚀'.repeat(CHAT_MAX_COMMENT_LENGTH);
    assert.equal(countCodePoints(maxEmoji), 2000);
    assert.deepEqual(validateSendPayload({ comment: ` ${maxEmoji} ` }), {
      ok: true,
      value: { comment: maxEmoji },
    });

    const tooLong = validateSendPayload({
      comment: '🚀'.repeat(CHAT_MAX_COMMENT_LENGTH + 1),
    });
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.error.code, 'VALIDATION_ERROR');

    for (const invalid of [
      null,
      undefined,
      42,
      [],
      {},
      { comment: '' },
      { comment: '   \r\n\t\u3000 ' },
      { comment: true },
      { comment: 'ok', role: 'admin' },
    ]) {
      const result = validateSendPayload(invalid);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'VALIDATION_ERROR');
    }
  });

  it('TST-13: enforces 16 KiB UTF-8 JSON payload limit and rejects unexpected fields', () => {
    const oversized = { comment: 'a'.repeat(CHAT_MAX_PAYLOAD_BYTES + 1) };
    const result = validateSendPayload(oversized);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'PAYLOAD_TOO_LARGE');

    const oversizedJoin = { username: 'a'.repeat(CHAT_MAX_PAYLOAD_BYTES + 1) };
    const joinResult = validateJoinPayload(oversizedJoin);
    assert.equal(joinResult.ok, false);
    assert.equal(joinResult.error.code, 'PAYLOAD_TOO_LARGE');

    assert.deepEqual(validateHistorySyncPayload(undefined), {
      ok: true,
      value: {},
    });
    assert.deepEqual(validateHistorySyncPayload({}), {
      ok: true,
      value: {},
    });
    assert.deepEqual(
      validateHistorySyncPayload({ afterId: '123456789012345' }),
      {
        ok: true,
        value: { afterId: '123456789012345' },
      },
    );

    for (const badSync of [
      { afterId: '0' },
      { afterId: '-5' },
      { afterId: '12abc' },
      { afterId: 10 },
      { extra: 'nope' },
    ]) {
      const r = validateHistorySyncPayload(badSync);
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'VALIDATION_ERROR');
    }

    assert.deepEqual(validateLeavePayload({}), { ok: true, value: {} });
    assert.equal(validateLeavePayload({ extra: 1 }).ok, false);
  });
});
