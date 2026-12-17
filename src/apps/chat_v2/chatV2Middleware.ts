import express, {
  type ErrorRequestHandler,
  type RequestHandler,
} from 'express';
import type { Socket } from 'socket.io';

import { chatV2Crypto } from './chatV2Crypto.js';
import {
  CHAT_V2_ERROR_MESSAGES,
  CHAT_V2_MAX_PAYLOAD_BYTES,
  createChatV2ErrorAck,
} from './chatV2Types.js';

export function isChatV2Enabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  if (environment.VERCEL_ENV === 'production') {
    return false;
  }

  if (
    environment.NODE_ENV === 'development' &&
    environment.CHAT_V2_DEMO_ENABLED === 'true' &&
    environment.VERCEL_ENV === undefined
  ) {
    return true;
  }

  if (
    environment.VERCEL_ENV === 'preview' &&
    environment.CHAT_V2_PREVIEW_ENABLED === 'true' &&
    environment.CHAT_V2_PREVIEW_PROTECTION_VERIFIED === 'true'
  ) {
    return true;
  }

  return false;
}

function parseOrigin(rawOrigin: string): string | null {
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function buildAllowedOrigins(
  hostHeader: string | undefined,
  environment: NodeJS.ProcessEnv,
): Set<string> {
  const allowed = new Set<string>();

  const configured = environment.CHAT_V2_ALLOWED_ORIGINS;
  if (configured) {
    for (const part of configured.split(',')) {
      const normalized = parseOrigin(part.trim());
      if (normalized) {
        allowed.add(normalized);
      }
    }
  }

  if (environment.VERCEL_URL) {
    const vercelOrigin = parseOrigin(`https://${environment.VERCEL_URL}`);
    if (vercelOrigin) {
      allowed.add(vercelOrigin);
    }
  }

  if (environment.VERCEL_ENV !== 'preview' && hostHeader) {
    const httpOrigin = parseOrigin(`http://${hostHeader}`);
    const httpsOrigin = parseOrigin(`https://${hostHeader}`);
    if (httpOrigin) {
      allowed.add(httpOrigin);
    }
    if (httpsOrigin) {
      allowed.add(httpsOrigin);
    }
  }

  return allowed;
}

export function isAllowedChatV2Origin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const isPreview = environment.VERCEL_ENV === 'preview';

  if (!originHeader) {
    return !isPreview;
  }

  const normalizedOrigin = parseOrigin(originHeader);
  if (!normalizedOrigin) {
    return false;
  }

  const allowed = buildAllowedOrigins(hostHeader, environment);
  return allowed.has(normalizedOrigin);
}

export const chatV2JsonParser = express.json({
  limit: CHAT_V2_MAX_PAYLOAD_BYTES,
  strict: false,
});

export const requireChatV2Json: RequestHandler = (req, res, next): void => {
  if (!req.is('application/json')) {
    res.status(415).json(createChatV2ErrorAck('UNSUPPORTED_MEDIA_TYPE'));
    return;
  }
  next();
};

export const chatV2JsonErrorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  next,
): void => {
  if (
    error instanceof SyntaxError &&
    'status' in error &&
    error.status === 400
  ) {
    res.status(400).json(createChatV2ErrorAck('INVALID_JSON'));
    return;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    error.type === 'entity.too.large'
  ) {
    res.status(413).json(createChatV2ErrorAck('PAYLOAD_TOO_LARGE'));
    return;
  }
  next(error);
};

export function createChatV2ApiGate(
  isEnabled: () => boolean = () => isChatV2Enabled(),
): RequestHandler {
  return (_req, res, next): void => {
    if (!isEnabled()) {
      res.status(503).json(createChatV2ErrorAck('DEMO_DISABLED'));
      return;
    }
    next();
  };
}

export function createChatV2OriginGuard(
  environment: NodeJS.ProcessEnv = process.env,
): RequestHandler {
  return (req, res, next): void => {
    const originHeader =
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const hostHeader =
      typeof req.headers.host === 'string' ? req.headers.host : undefined;

    if (!isAllowedChatV2Origin(originHeader, hostHeader, environment)) {
      res.status(403).json(createChatV2ErrorAck('INVALID_ORIGIN'));
      return;
    }
    next();
  };
}

export function createChatV2AdminGuard(
  environment: NodeJS.ProcessEnv = process.env,
): RequestHandler {
  return (req, res, next): void => {
    const expectedToken = environment.CHAT_V2_ADMIN_TOKEN?.trim();
    if (!expectedToken) {
      res.status(503).json(createChatV2ErrorAck('ADMIN_DISABLED'));
      return;
    }

    const providedHeader = req.header('x-chat-v2-admin-token');
    if (!chatV2Crypto.verifyAdminToken(providedHeader, expectedToken)) {
      res.status(401).json(createChatV2ErrorAck('UNAUTHORIZED'));
      return;
    }

    next();
  };
}

export function createChatV2SocketGate(
  isEnabled: () => boolean = () => isChatV2Enabled(),
  environment: NodeJS.ProcessEnv = process.env,
): (socket: Socket, next: (err?: Error) => void) => void {
  return (socket, next): void => {
    if (!isEnabled()) {
      const error = new Error(CHAT_V2_ERROR_MESSAGES.DEMO_DISABLED) as Error & {
        data?: { code: string; message: string };
      };
      error.data = {
        code: 'DEMO_DISABLED',
        message: CHAT_V2_ERROR_MESSAGES.DEMO_DISABLED,
      };
      next(error);
      return;
    }

    const originHeader =
      typeof socket.handshake.headers.origin === 'string'
        ? socket.handshake.headers.origin
        : undefined;
    const hostHeader =
      typeof socket.handshake.headers.host === 'string'
        ? socket.handshake.headers.host
        : undefined;

    if (!isAllowedChatV2Origin(originHeader, hostHeader, environment)) {
      const error = new Error(
        CHAT_V2_ERROR_MESSAGES.INVALID_ORIGIN,
      ) as Error & {
        data?: { code: string; message: string };
      };
      error.data = {
        code: 'INVALID_ORIGIN',
        message: CHAT_V2_ERROR_MESSAGES.INVALID_ORIGIN,
      };
      next(error);
      return;
    }

    next();
  };
}
