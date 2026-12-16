import type { Socket } from 'socket.io';

import { CHAT_ERROR_MESSAGES } from './chatTypes.js';

export function isChatDemoEnabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    environment.NODE_ENV === 'development' &&
    environment.CHAT_DEMO_ENABLED === 'true' &&
    environment.VERCEL_ENV === undefined
  );
}

export function createChatSocketGate(
  isEnabled: () => boolean = () => isChatDemoEnabled(),
): (socket: Socket, next: (err?: Error) => void) => void {
  return (_socket, next): void => {
    if (!isEnabled()) {
      const error = new Error(CHAT_ERROR_MESSAGES.DEMO_DISABLED) as Error & {
        data?: { code: string; message: string };
      };
      error.data = {
        code: 'DEMO_DISABLED',
        message: CHAT_ERROR_MESSAGES.DEMO_DISABLED,
      };
      next(error);
      return;
    }
    next();
  };
}
