import crypto from 'node:crypto';

import {
  CHAT_V2_SCRYPT_KEYLEN,
  CHAT_V2_SCRYPT_MAXMEM,
  CHAT_V2_SCRYPT_MAX_CONCURRENT,
  CHAT_V2_SCRYPT_MAX_QUEUE,
  CHAT_V2_SCRYPT_N,
  CHAT_V2_SCRYPT_P,
  CHAT_V2_SCRYPT_R,
  ChatV2ServiceBusyError,
} from './chatV2Types.js';

export type ChatV2ScryptOptions = {
  N?: number;
  r?: number;
  p?: number;
  keylen?: number;
  maxmem?: number;
  maxConcurrent?: number;
  maxQueue?: number;
};

export type ChatV2Crypto = {
  hashPassword(password: string): Promise<string>;
  verifyPassword(password: string, storedHash: string): Promise<boolean>;
  generateRejoinToken(): string;
  hashRejoinToken(token: string): string;
  hashClientAddress(rawAddress: string | undefined): string;
  verifyAdminToken(provided: string | undefined, expected: string): boolean;
};

type ScryptTask = {
  run: () => void;
};

function runScryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function normalizeRemoteAddress(rawAddress: string | undefined): string {
  if (!rawAddress || rawAddress.trim().length === 0) {
    return 'unknown';
  }
  const trimmed = rawAddress.trim().toLowerCase();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice('::ffff:'.length);
  }
  return trimmed;
}

export function createChatV2Crypto(
  options: ChatV2ScryptOptions = {},
): ChatV2Crypto {
  const costN = options.N ?? CHAT_V2_SCRYPT_N;
  const blockR = options.r ?? CHAT_V2_SCRYPT_R;
  const parallelP = options.p ?? CHAT_V2_SCRYPT_P;
  const keylen = options.keylen ?? CHAT_V2_SCRYPT_KEYLEN;
  const maxmem = options.maxmem ?? CHAT_V2_SCRYPT_MAXMEM;
  const maxConcurrent = options.maxConcurrent ?? CHAT_V2_SCRYPT_MAX_CONCURRENT;
  const maxQueue = options.maxQueue ?? CHAT_V2_SCRYPT_MAX_QUEUE;

  let activeCount = 0;
  const waitQueue: ScryptTask[] = [];

  function runWithSemaphore<T>(work: () => Promise<T>): Promise<T> {
    if (activeCount >= maxConcurrent && waitQueue.length >= maxQueue) {
      return Promise.reject(new ChatV2ServiceBusyError());
    }

    return new Promise<T>((resolve, reject) => {
      const execute = () => {
        activeCount += 1;
        work()
          .then(resolve, reject)
          .finally(() => {
            activeCount -= 1;
            const nextTask = waitQueue.shift();
            if (nextTask) {
              nextTask.run();
            }
          });
      };

      if (activeCount < maxConcurrent) {
        execute();
      } else {
        waitQueue.push({ run: execute });
      }
    });
  }

  return {
    async hashPassword(password: string): Promise<string> {
      return runWithSemaphore(async () => {
        const salt = crypto.randomBytes(16);
        const derived = await runScryptAsync(password, salt, keylen, {
          N: costN,
          r: blockR,
          p: parallelP,
          maxmem,
        });
        return `scrypt$${costN}$${blockR}$${parallelP}$${salt.toString('hex')}$${derived.toString('hex')}`;
      });
    },

    async verifyPassword(
      password: string,
      storedHash: string,
    ): Promise<boolean> {
      const parts = storedHash.split('$');
      if (parts.length !== 6 || parts[0] !== 'scrypt') {
        return false;
      }

      const parsedN = Number(parts[1]);
      const parsedR = Number(parts[2]);
      const parsedP = Number(parts[3]);
      const saltHex = parts[4];
      const expectedHex = parts[5];

      if (
        !Number.isInteger(parsedN) ||
        parsedN < 1024 ||
        parsedN > CHAT_V2_SCRYPT_N ||
        !Number.isInteger(parsedR) ||
        parsedR < 1 ||
        parsedR > 16 ||
        !Number.isInteger(parsedP) ||
        parsedP < 1 ||
        parsedP > 4 ||
        !saltHex ||
        !expectedHex ||
        !/^[0-9a-f]+$/i.test(saltHex) ||
        !/^[0-9a-f]+$/i.test(expectedHex) ||
        saltHex.length % 2 !== 0 ||
        expectedHex.length % 2 !== 0
      ) {
        return false;
      }

      const salt = Buffer.from(saltHex, 'hex');
      const expected = Buffer.from(expectedHex, 'hex');
      if (salt.length < 16 || expected.length < 16 || expected.length > 64) {
        return false;
      }

      return runWithSemaphore(async () => {
        const derived = await runScryptAsync(password, salt, expected.length, {
          N: parsedN,
          r: parsedR,
          p: parsedP,
          maxmem,
        });
        if (derived.length !== expected.length) {
          return false;
        }
        return crypto.timingSafeEqual(derived, expected);
      });
    },

    generateRejoinToken(): string {
      return crypto.randomBytes(32).toString('base64url');
    },

    hashRejoinToken(token: string): string {
      return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
    },

    hashClientAddress(rawAddress: string | undefined): string {
      const normalized = normalizeRemoteAddress(rawAddress);
      const digest = crypto
        .createHash('sha256')
        .update(normalized, 'utf8')
        .digest('hex');
      return `ip:${digest}`;
    },

    verifyAdminToken(provided: string | undefined, expected: string): boolean {
      if (!provided || !expected) {
        return false;
      }
      const providedDigest = crypto
        .createHash('sha256')
        .update(provided, 'utf8')
        .digest();
      const expectedDigest = crypto
        .createHash('sha256')
        .update(expected, 'utf8')
        .digest();
      return crypto.timingSafeEqual(providedDigest, expectedDigest);
    },
  };
}

export const chatV2Crypto: ChatV2Crypto = createChatV2Crypto();
