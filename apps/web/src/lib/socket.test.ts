import { afterEach, describe, expect, it, vi } from 'vitest';

const ioMock = vi.fn((_url?: string, _opts?: Record<string, unknown>) => ({
  on: vi.fn(),
  disconnect: vi.fn(),
  connect: vi.fn(),
  removeAllListeners: vi.fn(),
}));

vi.mock('socket.io-client', () => ({
  io: (url?: string, opts?: Record<string, unknown>) => ioMock(url, opts),
}));

import { disconnectSocket, getSocket } from './socket';

describe('Socket.IO client transport configuration (C-4)', () => {
  afterEach(() => {
    disconnectSocket();
    ioMock.mockClear();
  });

  it('enforces stateless WebSocket-only transport with upgrade disabled for multi-replica compatibility', () => {
    getSocket();
    expect(ioMock).toHaveBeenCalledTimes(1);
    const options = ioMock.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
    expect(options?.transports).toEqual(['websocket']);
    expect(options?.upgrade).toBe(false);
    expect(options?.withCredentials).toBe(true);
    expect(options?.reconnection).toBe(true);
  });
});
