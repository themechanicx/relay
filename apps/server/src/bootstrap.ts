import crypto from 'node:crypto';
import http from 'node:http';
import type { MessageDTO } from '@chat/shared';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { connectDb as defaultConnectDb, disconnectDb as defaultDisconnectDb } from './db.js';
import { createLogger } from './lib/logger.js';
import { closePasswordWorkers } from './lib/password.js';
import { acquireRedisLease } from './lib/resilience.js';
import { createStorageService, type StorageService } from './lib/storage.js';
import { createTokenService } from './modules/auth/tokens.js';
import { signCallRejectToken } from './modules/calls/call.routes.js';
import { createCallService, type CallService } from './modules/calls/call.service.js';
import { createIceService } from './modules/calls/ice.service.js';
import { Conversation } from './modules/conversations/conversation.model.js';
import { createConversationService } from './modules/conversations/conversation.service.js';
import { createDemoBot, type DemoBot } from './modules/demo/bot.js';
import { runCleanup, scheduleCleanup } from './modules/demo/cleanup.js';
import { createMessageService } from './modules/messages/message.service.js';
import { createPushService, type PushService } from './modules/push/push.service.js';
import { cleanupOrphanUploads } from './modules/uploads/uploadCleanup.js';
import { User } from './modules/users/user.model.js';
import { createSocketEmitter } from './realtime/emitter.js';
import { registerRealtimeHandlers } from './realtime/handlers/index.js';
import { closeIO, createIO } from './realtime/io.js';
import { createPresenceService, type RedisPresenceService } from './realtime/presence.js';
import type { AppServer, RealtimeEmitter } from './realtime/types.js';
import {
  createRedisClient as defaultCreateRedisClient,
  disconnectRedis as defaultDisconnectRedis,
} from './redis.js';

export interface InMemoryResources {
  mongoUrl: string;
  redis: Redis;
  stopInMemoryMongo: () => Promise<void>;
}

export interface StartServerDeps {
  config?: AppConfig;
  logger?: Logger;
  createInMemoryResources?: () => Promise<InMemoryResources>;
  connectDb?: typeof defaultConnectDb;
  disconnectDb?: typeof defaultDisconnectDb;
  createRedisClient?: typeof defaultCreateRedisClient;
  disconnectRedis?: typeof defaultDisconnectRedis;
  exit?: (code: number) => void;
}

export async function listenHttpServer(
  httpServer: http.Server,
  port: number,
  host?: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      resolve();
    };

    httpServer.once('error', onError);
    httpServer.once('listening', onListening);

    if (host !== undefined) {
      httpServer.listen(port, host);
    } else {
      httpServer.listen(port);
    }
  });
}

async function defaultCreateInMemoryResources(): Promise<InMemoryResources> {
  const [{ MongoMemoryServer }, { default: RedisMock }] = await Promise.all([
    import('mongodb-memory-server'),
    import('ioredis-mock'),
  ]);
  const mongoServer = await MongoMemoryServer.create();
  return {
    mongoUrl: mongoServer.getUri(),
    redis: new RedisMock(),
    stopInMemoryMongo: async () => {
      await mongoServer.stop();
    },
  };
}

export async function startServer(deps: StartServerDeps = {}): Promise<{
  httpServer: http.Server;
  shutdown: (signal: string) => Promise<void>;
}> {
  const logger = deps.logger ?? createLogger({ level: 'info' });
  const config = deps.config ?? loadConfig();
  const connectDb = deps.connectDb ?? defaultConnectDb;
  const disconnectDb = deps.disconnectDb ?? defaultDisconnectDb;
  const createRedisClient = deps.createRedisClient ?? defaultCreateRedisClient;
  const disconnectRedis = deps.disconnectRedis ?? defaultDisconnectRedis;
  const createInMemoryResources = deps.createInMemoryResources ?? defaultCreateInMemoryResources;
  const exitProcess = deps.exit ?? ((code: number) => process.exit(code));

  let mongoUrl: string;
  let redis: Redis;
  let pubClient: Redis | undefined;
  let subClient: Redis | undefined;
  let stopInMemoryMongo: (() => Promise<void>) | null = null;

  if (config.USE_IN_MEMORY_DB) {
    logger.warn('Starting with USE_IN_MEMORY_DB=true (non-production local mode)');
    const inMem = await createInMemoryResources();
    mongoUrl = inMem.mongoUrl;
    redis = inMem.redis;
    stopInMemoryMongo = inMem.stopInMemoryMongo;
  } else {
    mongoUrl = config.MONGO_URL!;
    redis = createRedisClient(config.REDIS_URL!);
    pubClient = redis.duplicate();
    // Disable readyCheck (INFO) on subscriber-mode connections to prevent
    // "Connection in subscriber mode, only subscriber commands may be used" crashes on fast Linux RTT.
    subClient = redis.duplicate({ enableReadyCheck: false });
    pubClient.on('error', (err) => {
      logger.error({ err }, 'Redis pub client error');
    });
    subClient.on('error', (err) => {
      logger.error({ err }, 'Redis sub client error');
    });
  }

  const cleanupResources = async () => {
    const results = await Promise.allSettled([
      pubClient ? disconnectRedis(pubClient) : Promise.resolve(),
      subClient ? disconnectRedis(subClient) : Promise.resolve(),
      disconnectRedis(redis),
      disconnectDb(),
      stopInMemoryMongo ? stopInMemoryMongo() : Promise.resolve(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.error({ err: result.reason }, 'Error cleaning up resources');
      }
    }
  };

  let httpServer: http.Server;
  let io: AppServer | undefined;
  let bot: DemoBot | undefined;
  let callService: CallService | undefined;
  let pushService: PushService | undefined;
  let presence: RedisPresenceService | undefined;
  let stopCleanup: (() => void) | undefined;
  let ephemeralTimer: ReturnType<typeof setInterval> | undefined;
  let scheduledTimer: ReturnType<typeof setInterval> | undefined;
  let reminderTimer: ReturnType<typeof setInterval> | undefined;
  let orphanUploadTimer: ReturnType<typeof setInterval> | undefined;
  let storage: StorageService | undefined;

  try {
    await connectDb(mongoUrl);
    logger.info('Connected to MongoDB');

    const isProd = config.NODE_ENV === 'production';
    const instanceId = crypto.randomBytes(4).toString('hex');
    presence = createPresenceService(redis);
    storage = createStorageService({
      r2Endpoint: config.R2_ENDPOINT,
      r2AccessKeyId: config.R2_ACCESS_KEY_ID,
      r2SecretAccessKey: config.R2_SECRET_ACCESS_KEY,
      r2Bucket: config.R2_BUCKET,
      r2PublicUrl: config.R2_PUBLIC_URL,
      signingSecret: config.JWT_REFRESH_SECRET,
    });
    logger.info({ storageMode: storage.mode }, 'Storage service initialized');
    if (isProd && storage.mode === 'local') {
      logger.warn(
        'Production server is using local MongoDB UploadBlob storage. Configure Cloudflare R2 (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET) for production binary object storage.',
      );
    }

    const iceService = createIceService({
      meteredAppName: config.METERED_APP_NAME,
      meteredApiKey: config.METERED_API_KEY,
      turnUrl: config.TURN_URL,
      turnUsername: config.TURN_USERNAME,
      turnCredential: config.TURN_CREDENTIAL,
      logger,
    });

    pushService = createPushService({
      publicKey: config.VAPID_PUBLIC_KEY,
      privateKey: config.VAPID_PRIVATE_KEY,
      subject: config.VAPID_SUBJECT,
      firebaseServiceAccountJson: config.FIREBASE_SERVICE_ACCOUNT_JSON,
      redis,
      instanceId,
      logger,
    });
    const activePushService = pushService;

    const tokenService = createTokenService({
      accessSecret: config.JWT_ACCESS_SECRET,
      refreshSecret: config.JWT_REFRESH_SECRET,
      isProd,
    });

    let socketEmitter: RealtimeEmitter | null = null;
    const emitter: RealtimeEmitter = {
      toUser(userId, event, ...args) {
        socketEmitter?.toUser(userId, event, ...args);
      },
      toConversation(conversationId, event, ...args) {
        socketEmitter?.toConversation(conversationId, event, ...args);
      },
      async joinConversation(userIds, conversationId) {
        await socketEmitter?.joinConversation(userIds, conversationId);
      },
      async leaveConversation(userId, conversationId) {
        await socketEmitter?.leaveConversation(userId, conversationId);
      },
    };

    const messageService = createMessageService({ storage, emitter, pushService: activePushService });

    const conversationService = createConversationService({
      messageService,
      emitter,
      presence,
      storage,
      onMemberRemoved: (convId, userId) => callService?.leaveByConversation(convId, userId),
    });

    callService = createCallService({
      redis,
      emitter,
      messageService,
      presence,
      storage,
      onCallResolved: (callId, userIds) => activePushService.clearPendingCall(callId, userIds),
      onCallInvite: async (call, recipientIds) => {
        const initiator = call.participants.find((p) => p.userId === call.initiatorId);
        const expSec = Math.floor(Date.now() / 1000) + 120;
        // Always send high-priority push even if presence says online, so phones whose background
        // WebSocket hasn't timed out yet still ring reliably when data is active.
        await Promise.allSettled(
          recipientIds.map((recipientId) =>
            activePushService.notifyUser(recipientId, {
              type: 'call_invite',
              title: `Incoming ${call.kind} call`,
              body: `${initiator?.name ?? 'Someone'} is calling you on allgood?`,
              url: `/chat/${call.conversationId}?incomingCall=${encodeURIComponent(call.callId)}`,
              tag: `call-${call.callId}`,
              urgency: 'high',
              ttl: 60,
              callId: call.callId,
              callerName: initiator?.name ?? 'allgood? Caller',
              conversationId: call.conversationId,
              kind: call.kind,
              userId: recipientId,
              rejectToken: signCallRejectToken(
                call.callId,
                recipientId,
                config.JWT_REFRESH_SECRET,
                expSec,
              ),
            }),
          ),
        );
      },
      onCallEnded: async (call, _reason, missedRecipientIds) => {
        const initiator = call.participants.find((p) => p.userId === call.initiatorId);
        await Promise.allSettled(
          missedRecipientIds.map((recipientId) =>
            activePushService.notifyUser(recipientId, {
              type: 'call_ended',
              title: 'Missed call',
              body: `Missed ${call.kind} call from ${initiator?.name ?? 'Someone'}`,
              url: `/chat/${call.conversationId}`,
              tag: `call-${call.callId}`,
              callId: call.callId,
              callerName: initiator?.name ?? 'allgood? Caller',
              conversationId: call.conversationId,
              kind: call.kind,
              urgency: 'normal',
              ttl: 3600,
            }),
          ),
        );
      },
    });

    bot = createDemoBot({
      emitter,
      messageService,
      enabled: config.DEMO_BOT_ENABLED,
      logger,
    });

    const onMessage = async (conversationId: string, message: MessageDTO) => {
      await bot?.onMessage(conversationId, message);
      if (
        (!activePushService.enabled &&
          !activePushService.hasNativeListeners() &&
          !activePushService.isClusterRoutingEnabled) ||
        message.silent ||
        !message.senderId
      ) {
        return;
      }

      const conv = await Conversation.findById(conversationId, { members: 1, name: 1, type: 1 }).lean();
      if (!conv) return;
      const recipientIds = conv.members
        .map((m) => m.userId.toString())
        .filter((id) => id !== message.senderId);
      if (recipientIds.length === 0) return;

      const sender = await User.findById(message.senderId, { name: 1 }).lean();
      const body = message.encryptedPayload
        ? 'Encrypted message'
        : message.viewOnce
          ? message.type === 'video'
            ? 'Sent a view-once video'
            : 'Sent a view-once photo'
          : message.ephemeral
            ? 'Sent a whisper message'
            : message.type === 'image'
              ? 'Sent a photo'
              : message.type === 'video'
                ? 'Sent a video'
                : message.type === 'audio'
                  ? 'Sent a voice message'
                  : message.type === 'file'
                    ? `Sent ${message.attachment?.name ?? 'a file'}`
                    : message.type === 'poll'
                      ? `Poll: ${message.poll?.question ?? ''}`
                      : message.type === 'checklist'
                        ? `Checklist: ${message.checklist?.title ?? ''}`
                        : message.type === 'event'
                          ? `Event: ${message.event?.title ?? ''}`
                          : message.type === 'location'
                            ? 'Shared a location'
                            : message.type === 'contact'
                              ? `Shared contact: ${message.contactCard?.name ?? ''}`
                              : message.type === 'sticker'
                                ? `${message.sticker?.emoji ?? ''} Sticker`
                                : message.text.slice(0, 120) || 'New message';

      const memberMetaMap = new Map(
        conv.members.map((m) => [
          m.userId.toString(),
          {
            locked: Boolean(m.locked),
            muted: Boolean(m.mutedUntil && new Date(m.mutedUntil).getTime() > Date.now()),
            highlightsOnly: m.notifyMode === 'highlights',
          },
        ]),
      );
      const recipientPrivacyDocs =
        recipientIds.length > 0
          ? await User.find(
              { _id: { $in: recipientIds } },
              { 'privacy.hideMessagePreview': 1, name: 1, username: 1 },
            ).lean()
          : [];
      const hidePreviewMap = new Map(
        recipientPrivacyDocs.map((u) => [
          u._id.toString(),
          Boolean(u.privacy?.hideMessagePreview),
        ]),
      );
      const recipientIdentityMap = new Map(
        recipientPrivacyDocs.map((u) => [
          u._id.toString(),
          { name: u.name ?? '', username: u.username ?? '' },
        ]),
      );
      const msgTextLower = (message.text ?? '').toLowerCase();

      // Always send high-priority push even if presence still shows online (Socket.IO ping timeout
      // can stay online ~45s after app close); sw.js suppresses duplicates when actively viewing this chat.
      await Promise.allSettled(
        recipientIds.map(async (recipientId) => {
          const meta = memberMetaMap.get(recipientId);
          if (meta?.muted) return;
          if (meta?.highlightsOnly && conv.type === 'group') {
            const ident = recipientIdentityMap.get(recipientId);
            const mentioned = Boolean(
              ident &&
                ((ident.name && msgTextLower.includes(`@${ident.name.toLowerCase()}`)) ||
                  (ident.username && msgTextLower.includes(`@${ident.username.toLowerCase()}`))),
            );
            const isReplyToMe = message.replyTo?.senderId === recipientId;
            if (!mentioned && !isReplyToMe) return;
          }
          const isLocked = meta?.locked === true;
          const hidePreview = isLocked || hidePreviewMap.get(recipientId) === true;
          await activePushService.notifyUser(recipientId, {
            type: 'message',
            title: isLocked
              ? 'allgood?'
              : conv.type === 'group'
                ? (conv.name ?? 'allgood? group')
                : (sender?.name ?? 'allgood?'),
            body: hidePreview
              ? 'New message'
              : conv.type === 'group'
                ? `${sender?.name ?? 'Member'}: ${body}`
                : body,
            url: `/chat/${conversationId}`,
            conversationId,
            tag: `conv-${conversationId}`,
            urgency: 'high',
            ttl: 3600,
          });
        }),
      );
    };

    const app = createApp({
      redis,
      emitter,
      presence,
      storage,
      iceService,
      callService,
      pushService: activePushService,
      conversationService,
      messageService,
      webOrigin: config.WEB_ORIGIN,
      googleClientId: config.GOOGLE_CLIENT_ID,
      logger,
      jwtAccessSecret: config.JWT_ACCESS_SECRET,
      jwtRefreshSecret: config.JWT_REFRESH_SECRET,
      isProd,
      trustProxy: config.TRUST_PROXY,
      instanceId,
    });

    httpServer = http.createServer(app);
    // Keep upstream keep-alive longer than Render/Cloudflare proxy idle timeouts (~60s)
    // to prevent premature connection reset races under concurrent load.
    httpServer.keepAliveTimeout = 65_000;
    httpServer.headersTimeout = 66_000;
    io = createIO(httpServer, {
      redis,
      tokenService,
      presence,
      conversationService,
      pubClient,
      subClient,
      webOrigin: config.WEB_ORIGIN,
      logger,
      onUserConnected: async (userId) => {
        await callService?.handleUserReconnect(userId);
        const pending = (await callService?.getPendingIncomingForUser(userId)) ?? [];
        for (const call of pending) {
          emitter.toUser(userId, 'call:incoming', call);
        }
      },
      onUserOffline: (userId) => callService?.handleUserDisconnect(userId),
      registerHandlers: registerRealtimeHandlers({
        redis,
        messageService,
        callService,
        logger,
        onMessage,
      }),
    });
    socketEmitter = createSocketEmitter(io);

    await listenHttpServer(httpServer, config.PORT);
    void runCleanup(new Date(), storage)
      .then((result) => {
        if (
          result.usersDeleted > 0 ||
          result.conversationsDeleted > 0 ||
          result.messagesDeleted > 0
        ) {
          logger.info(result, 'Initial demo/room cleanup completed');
        }
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'Initial demo/room cleanup failed');
      });
    stopCleanup = scheduleCleanup({ logger, storage });

    ephemeralTimer = setInterval(() => {
      void (async () => {
        if (!(await acquireRedisLease(redis, 'sweep:ephemeral', 4_500))) return;
        await messageService.burnExpiredEphemerals();
      })().catch((err: unknown) => {
        logger.error({ err }, 'Whisper burn sweep failed');
      });
    }, 5_000);
    ephemeralTimer.unref?.();

    scheduledTimer = setInterval(() => {
      void (async () => {
        if (!(await acquireRedisLease(redis, 'sweep:scheduled', 9_000))) return;
        await messageService.processDueScheduled();
      })().catch((err: unknown) => {
        logger.error({ err }, 'Scheduled message sweep failed');
      });
    }, 10_000);
    scheduledTimer.unref?.();

    reminderTimer = setInterval(() => {
      void (async () => {
        if (!(await acquireRedisLease(redis, 'sweep:reminders', 14_000))) return;
        await messageService.processDueReminders();
      })().catch((err: unknown) => {
        logger.error({ err }, 'Reminder sweep failed');
      });
    }, 15_000);
    reminderTimer.unref?.();

    orphanUploadTimer = setInterval(() => {
      void (async () => {
        if (!(await acquireRedisLease(redis, 'sweep:orphan-uploads', 14 * 60_000))) return;
        const result = await cleanupOrphanUploads(new Date(), storage);
        if (result.deleted > 0 || result.promoted > 0) {
          logger.info(result, 'Orphan upload sweep completed');
        }
      })().catch((err: unknown) => {
        logger.error({ err }, 'Orphan upload sweep failed');
      });
    }, 15 * 60_000);
    orphanUploadTimer.unref?.();

    logger.info({ port: config.PORT, env: config.NODE_ENV }, 'allgood? server listening');
  } catch (err) {
    bot?.stop();
    callService?.stopAllTimers();
    stopCleanup?.();
    if (ephemeralTimer) clearInterval(ephemeralTimer);
    if (scheduledTimer) clearInterval(scheduledTimer);
    if (reminderTimer) clearInterval(reminderTimer);
    if (orphanUploadTimer) clearInterval(orphanUploadTimer);
    await pushService?.close?.().catch((closeErr: unknown) => {
      logger.error({ err: closeErr }, 'Error closing push service after startup failure');
    });
    await presence?.cleanupInstance().catch((cleanErr: unknown) => {
      logger.error({ err: cleanErr }, 'Error cleaning up presence after startup failure');
    });
    if (io) {
      await closeIO(io).catch((closeErr: unknown) => {
        logger.error({ err: closeErr }, 'Error closing Socket.IO after startup failure');
      });
    }
    await cleanupResources();
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down server');

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      exitProcess(1);
    }, 10_000);
    forceTimer.unref();

    try {
      bot?.stop();
      callService?.stopAllTimers();
      stopCleanup?.();
      if (ephemeralTimer) clearInterval(ephemeralTimer);
      if (scheduledTimer) clearInterval(scheduledTimer);
      if (reminderTimer) clearInterval(reminderTimer);
      if (orphanUploadTimer) clearInterval(orphanUploadTimer);
      // Close local SSE streams BEFORE closing HTTP/Socket.IO so active /api/push/stream
      // connections end immediately instead of deadlocking httpServer.close() until forceTimer.
      await pushService?.close?.();
      if (io) {
        await closeIO(io);
      } else {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((err) => (err ? reject(err) : resolve()));
          httpServer.closeIdleConnections?.();
        });
      }
      await presence?.cleanupInstance();
      await closePasswordWorkers();
      await cleanupResources();
      clearTimeout(forceTimer);
      logger.info('Shutdown complete');
      exitProcess(0);
    } catch (err) {
      clearTimeout(forceTimer);
      logger.error({ err }, 'Error during shutdown');
      exitProcess(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  return { httpServer, shutdown };
}
