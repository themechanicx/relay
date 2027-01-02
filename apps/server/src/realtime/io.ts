import type http from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import mongoose from 'mongoose';
import type { Logger } from 'pino';
import { Server } from 'socket.io';
import type { TokenService } from '../modules/auth/tokens.js';
import { Conversation } from '../modules/conversations/conversation.model.js';
import type { ConversationService } from '../modules/conversations/conversation.service.js';
import { User } from '../modules/users/user.model.js';
import { conversationRoom, createSocketEmitter, userRoom } from './emitter.js';
import type { AppServer, AppSocket, PresenceDisconnectResult, PresenceService, RealtimeEmitter } from './types.js';
import { getAllowedWebOrigins } from '../lib/origins.js';

export interface SocketHandlerContext {
  userId: string;
  io: AppServer;
  emitter: RealtimeEmitter;
  presence: PresenceService;
  conversationService: ConversationService;
}

export interface CreateIODeps {
  redis: Redis;
  tokenService: Pick<TokenService, 'verifyAccess'>;
  presence: PresenceService;
  conversationService: ConversationService;
  pubClient?: Redis;
  subClient?: Redis;
  webOrigin: string;
  logger?: Logger;
  registerHandlers?: (socket: AppSocket, ctx: SocketHandlerContext) => void;
  onUserConnected?: (userId: string) => void | Promise<void>;
  onUserOffline?: (userId: string) => void | Promise<void>;
}

const pendingCleanupsByIO = new WeakMap<AppServer, Set<Promise<void>>>();

async function disconnectPresence(
  presence: PresenceService,
  userId: string,
): Promise<PresenceDisconnectResult> {
  if (presence.disconnectWithTimestamp) {
    return presence.disconnectWithTimestamp(userId);
  }
  const wentOffline = await presence.disconnect(userId);
  return { wentOffline, lastSeen: wentOffline ? new Date() : null };
}

export function createIO(httpServer: http.Server, deps: CreateIODeps): AppServer {
  const allowedOrigins = getAllowedWebOrigins(deps.webOrigin);
  const io: AppServer = new Server(httpServer, {
    maxHttpBufferSize: 128 * 1024,
    pingInterval: 20_000,
    pingTimeout: 25_000,
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: false,
    },
    cors: {
      origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
      credentials: true,
    },
  });

  if (deps.pubClient && deps.subClient) {
    io.adapter(createAdapter(deps.pubClient, deps.subClient));
  }

  const emitter = createSocketEmitter(io);
  const pendingCleanups = new Set<Promise<void>>();
  pendingCleanupsByIO.set(io, pendingCleanups);

  io.use(async (socket, next) => {
    try {
      const token: unknown = socket.handshake.auth?.token;
      if (typeof token !== 'string' || token.trim().length === 0) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const payload = deps.tokenService.verifyAccess(token);
      if (!mongoose.isValidObjectId(payload.sub)) {
        next(new Error('UNAUTHORIZED'));
        return;
      }
      const userId = new mongoose.Types.ObjectId(payload.sub).toString();

      const exists = await User.exists({ _id: userId });
      if (!exists) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      socket.data.userId = userId;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    let disconnected = false;
    let countedOnline = false;
    let cleanupPromise: Promise<void> | null = null;

    const cleanupPresence = (): Promise<void> => {
      if (cleanupPromise) {
        return cleanupPromise;
      }
      if (!countedOnline) {
        return Promise.resolve();
      }

      const runCleanup = async (): Promise<void> => {
        try {
          const { wentOffline, lastSeen } = await disconnectPresence(deps.presence, userId);
          if (wentOffline) {
            if (deps.onUserOffline) {
              await Promise.resolve(deps.onUserOffline(userId)).catch((err: unknown) => {
                deps.logger?.error({ err, userId }, 'onUserOffline hook failed');
              });
            }
            const actor = await User.findById(userId, { 'privacy.showLastSeen': 1, blockedUserIds: 1 }).lean();
            if (actor?.privacy?.showLastSeen === 'nobody') return;
            const peerIds = await deps.conversationService.getPeerUserIds(userId);
            const blockedByMe = new Set((actor?.blockedUserIds ?? []).map((id) => id.toString()));
            const peersWhoBlocked =
              peerIds.length > 0
                ? await User.find({ _id: { $in: peerIds }, blockedUserIds: userId }, { _id: 1 }).lean()
                : [];
            const blockedMe = new Set(peersWhoBlocked.map((p) => p._id.toString()));
            const payload = {
              userId,
              online: false,
              lastSeen: (lastSeen ?? new Date()).toISOString(),
            };
            for (const peerId of peerIds) {
              if (!blockedByMe.has(peerId) && !blockedMe.has(peerId)) {
                emitter.toUser(peerId, 'presence', payload);
              }
            }
          }
        } catch (err) {
          deps.logger?.error(
            { err, userId, socketId: socket.id },
            'Failed to clean up socket presence',
          );
        }
      };

      const tracked = runCleanup().finally(() => {
        pendingCleanups.delete(tracked);
      });
      cleanupPromise = tracked;
      pendingCleanups.add(tracked);
      return tracked;
    };

    // Attach disconnect listener and feature handlers synchronously before any awaits
    // so immediate disconnects or early events after `connect` are never missed.
    socket.on('disconnect', () => {
      disconnected = true;
      void cleanupPresence();
    });

    deps.registerHandlers?.(socket, {
      userId,
      io,
      emitter,
      presence: deps.presence,
      conversationService: deps.conversationService,
    });

    // Join `user:<id>` immediately before querying conversations so newly created
    // conversations during setup can still pull this socket into `conv:<id>`.
    const userRoomJoin = socket.join(userRoom(userId));

    void (async () => {
      try {
        await userRoomJoin;

        if (!disconnected && socket.connected && deps.onUserConnected) {
          await Promise.resolve(deps.onUserConnected(userId)).catch((err: unknown) => {
            deps.logger?.error({ err, userId }, 'onUserConnected hook failed');
          });
        }

        const convs = await Conversation.find({
          'members.userId': userId,
          $or: [{ isEphemeralRoom: { $ne: true } }, { expiresAt: { $gt: new Date() } }],
        })
          .select({ _id: 1 })
          .lean();

        if (disconnected || !socket.connected) {
          return;
        }

        if (convs.length > 0) {
          await socket.join(convs.map((c) => conversationRoom(c._id.toString())));
        }

        if (disconnected || !socket.connected) {
          return;
        }

        const becameOnline = await deps.presence.connect(userId);
        countedOnline = true;

        if (disconnected || !socket.connected) {
          await cleanupPresence();
          return;
        }

        if (becameOnline) {
          const actor = await User.findById(userId, { 'privacy.showLastSeen': 1, blockedUserIds: 1 }).lean();
          if (actor?.privacy?.showLastSeen !== 'nobody') {
            const peerIds = await deps.conversationService.getPeerUserIds(userId);
            const blockedByMe = new Set((actor?.blockedUserIds ?? []).map((id) => id.toString()));
            const peersWhoBlocked =
              peerIds.length > 0
                ? await User.find({ _id: { $in: peerIds }, blockedUserIds: userId }, { _id: 1 }).lean()
                : [];
            const blockedMe = new Set(peersWhoBlocked.map((p) => p._id.toString()));
            if (!disconnected && socket.connected) {
              const payload = { userId, online: true, lastSeen: null };
              for (const peerId of peerIds) {
                if (!blockedByMe.has(peerId) && !blockedMe.has(peerId)) {
                  emitter.toUser(peerId, 'presence', payload);
                }
              }
            }
          }
        }
      } catch (err) {
        deps.logger?.error(
          { err, userId, socketId: socket.id },
          'Failed to initialize socket connection',
        );
        disconnected = true;
        socket.disconnect(true);
        if (countedOnline) {
          await cleanupPresence();
        }
      }
    })();
  });

  return io;
}

export async function closeIO(io: AppServer): Promise<void> {
  // Use `.local` so shutting down one replica never broadcasts REMOTE_DISCONNECT
  // across Redis Pub/Sub to clients connected to healthy sibling replicas.
  io.local.disconnectSockets(true);
  await new Promise<void>((resolve, reject) => {
    io.close((err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(err);
        return;
      }
      resolve();
    });
    // Release HTTP/1.1 keep-alive sockets immediately so graceful drain never stalls until timeout.
    (io as unknown as { httpServer?: http.Server }).httpServer?.closeIdleConnections?.();
  });

  const pendingCleanups = pendingCleanupsByIO.get(io);
  if (pendingCleanups) {
    while (pendingCleanups.size > 0) {
      await Promise.allSettled([...pendingCleanups]);
    }
  }
}
