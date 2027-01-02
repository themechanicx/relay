'use client';

import type { ClientToServerEvents, ServerToClientEvents } from '@chat/shared';
import { io, type Socket } from 'socket.io-client';
import { redirectToLogin, refreshAccessToken } from '@/lib/api';
import { useAuth } from '@/stores/auth';

export type ChatSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let socketInstance: ChatSocket | null = null;

function resolveSocketUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SOCKET_URL?.trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }
  return 'http://localhost:4000';
}

export function getSocket(): ChatSocket {
  if (socketInstance) {
    return socketInstance;
  }

  const socketIsTabScopedDemo = useAuth.getState().tabScopedDemo;
  let refreshing = false;
  let retriedUnauthorized = false;

  const socket: ChatSocket = io(resolveSocketUrl(), {
    transports: ['websocket'],
    upgrade: false,
    withCredentials: true,
    autoConnect: true,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
    randomizationFactor: 0.5,
    timeout: 20_000,
    auth: (cb) => {
      cb({ token: useAuth.getState().accessToken ?? '' });
    },
  });

  socket.on('connect', () => {
    if (socketInstance !== socket) {
      return;
    }
    retriedUnauthorized = false;
  });

  socket.on('connect_error', (err) => {
    if (socketInstance !== socket || err.message !== 'UNAUTHORIZED') {
      return;
    }

    const versionAtError = useAuth.getState().sessionVersion;

    if (socketIsTabScopedDemo || useAuth.getState().tabScopedDemo) {
      socket.disconnect();
      if (useAuth.getState().clearIfVersion(versionAtError)) {
        redirectToLogin();
      }
      return;
    }

    if (refreshing) {
      return;
    }

    if (retriedUnauthorized) {
      socket.disconnect();
      if (useAuth.getState().clearIfVersion(versionAtError)) {
        redirectToLogin();
      }
      return;
    }

    refreshing = true;
    void refreshAccessToken(versionAtError)
      .then(() => {
        if (socketInstance !== socket) {
          return;
        }
        retriedUnauthorized = true;
        socket.connect();
      })
      .catch(() => {
        if (socketInstance !== socket) {
          return;
        }
        socket.disconnect();
        if (useAuth.getState().clearIfVersion(versionAtError)) {
          redirectToLogin();
        }
      })
      .finally(() => {
        if (socketInstance !== socket) {
          return;
        }
        refreshing = false;
      });
  });

  socketInstance = socket;
  return socket;
}

export function disconnectSocket(): void {
  if (!socketInstance) {
    return;
  }
  const active = socketInstance;
  socketInstance = null;
  active.removeAllListeners();
  active.disconnect();
}
