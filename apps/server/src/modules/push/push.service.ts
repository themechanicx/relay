import crypto from 'node:crypto';
import type { PushSubscriptionInput } from '@chat/shared';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import * as webpush from 'web-push';
import { User } from '../users/user.model.js';
import { createFcmClient } from './fcm.js';

export interface PushConfig {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
  firebaseServiceAccountJson?: string;
  redis?: Redis;
  instanceId?: string;
  logger?: Logger;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  ttl?: number;
  callId?: string;
  callerName?: string;
  conversationId?: string;
  kind?: 'audio' | 'video';
  type?: 'call_invite' | 'call_ended' | 'message' | 'test';
  rejectToken?: string;
  userId?: string;
}

export interface PushTestResult {
  enabled: boolean;
  fcmEnabled: boolean;
  subscriptionCount: number;
  fcmTokenCount: number;
  sent: number;
  fcmSent: number;
  nativeSent?: number;
  failed: number;
  lastError: string | null;
}

export type NativePushListener = (data: Record<string, string>) => void;

export interface PushService {
  readonly enabled: boolean;
  readonly fcmEnabled: boolean;
  readonly publicKey: string | null;
  readonly isClusterRoutingEnabled?: boolean;
  saveSubscription(userId: string, sub: PushSubscriptionInput): Promise<void>;
  removeSubscription(userId: string, endpoint: string): Promise<void>;
  saveFcmToken(userId: string, token: string, platform: 'android' | 'ios'): Promise<void>;
  removeFcmToken(userId: string, token: string): Promise<void>;
  getSubscriptionCount(userId: string): Promise<number>;
  getFcmTokenCount(userId: string): Promise<number>;
  subscribeNativeStream(userId: string, onEvent: NativePushListener, onDisconnect?: () => void): () => void;
  disconnectNativeStreams(userId: string): void;
  clearPendingCall(callId: string, userIds: string[]): void;
  hasNativeListeners(userId?: string): boolean;
  getNativeStreamCount(userId: string): number;
  sendTestPush(userId: string): Promise<PushTestResult>;
  notifyUser(userId: string, payload: PushPayload): Promise<void>;
  close?(): Promise<void>;
}

const MAX_SUBSCRIPTIONS_PER_USER = 10;
const MAX_FCM_TOKENS_PER_USER = 10;
const MAX_NATIVE_STREAMS_PER_USER = 5;
const PENDING_CALL_TTL_MS = 45_000;
const PENDING_CALL_TTL_SEC = 45;

export const NATIVE_PUSH_CHANNEL = 'push:native:events';
export const NATIVE_COUNTS_KEY = 'push:native:counts';
const PENDING_CALL_KEY_PREFIX = 'push:pending_call:';

const SAFE_DECR_STREAM_LUA = `
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]))
local delta = tonumber(ARGV[2]) or 1
if not cur or cur <= delta then
  redis.call('HDEL', KEYS[1], ARGV[1])
  return 0
end
return redis.call('HINCRBY', KEYS[1], ARGV[1], -delta)
`;

type ClusterNativeEvent =
  | { kind: 'emit'; origin: string; userId: string; data: Record<string, string> }
  | { kind: 'dismiss'; origin: string; callId: string; userIds: string[] }
  | { kind: 'disconnect'; origin: string; userId: string };

export function createPushService(config: PushConfig): PushService {
  let webEnabled = Boolean(config.publicKey && config.privateKey && config.subject);
  const redis = config.redis;
  const instanceId = config.instanceId ?? crypto.randomUUID();
  const nativeListeners = new Map<string, Set<NativePushListener>>();
  const nativeDisconnects = new Map<string, Set<() => void>>();
  const pendingCalls = new Map<string, { data: Record<string, string>; expiresAt: number }>();
  let closed = false;
  let subClient: Redis | undefined;

  if (webEnabled) {
    try {
      webpush.setVapidDetails(config.subject!, config.publicKey!, config.privateKey!);
    } catch (err) {
      webEnabled = false;
      config.logger?.error({ err }, 'Invalid VAPID configuration; Web Push disabled');
    }
  }

  const fcm = createFcmClient(config.firebaseServiceAccountJson, config.logger);
  const anyEnabled = webEnabled || fcm.enabled;

  function pendingCallKey(userId: string): string {
    return `${PENDING_CALL_KEY_PREFIX}${userId}`;
  }

  function decrementClusterStreamCount(userId: string, delta: number): void {
    if (!redis || delta <= 0) return;
    if (typeof redis.eval === 'function') {
      void redis.eval(SAFE_DECR_STREAM_LUA, 1, NATIVE_COUNTS_KEY, userId, String(delta)).catch((err: unknown) => {
        config.logger?.warn({ err, userId }, 'Failed to decrement native push stream count in Redis');
      });
    } else {
      void redis.hincrby(NATIVE_COUNTS_KEY, userId, -delta).catch(() => undefined);
    }
  }

  function publishClusterEvent(event: ClusterNativeEvent): void {
    if (!redis || closed) return;
    void redis.publish(NATIVE_PUSH_CHANNEL, JSON.stringify(event)).catch((err: unknown) => {
      config.logger?.warn({ err, kind: event.kind }, 'Failed to publish native push event to Redis');
    });
  }

  function deliverToLocalListeners(userId: string, data: Record<string, string>): number {
    if (data.type === 'call_invite' && data.callId) {
      pendingCalls.set(userId, { data, expiresAt: Date.now() + PENDING_CALL_TTL_MS });
    } else if (data.type === 'call_ended') {
      const pending = pendingCalls.get(userId);
      if (!data.callId || pending?.data.callId === data.callId) {
        pendingCalls.delete(userId);
      }
    }
    const set = nativeListeners.get(userId);
    if (!set || set.size === 0) return 0;
    let delivered = 0;
    let dropped = 0;
    for (const listener of Array.from(set)) {
      try {
        listener(data);
        delivered += 1;
      } catch {
        set.delete(listener);
        dropped += 1;
      }
    }
    if (dropped > 0) {
      decrementClusterStreamCount(userId, dropped);
    }
    if (set.size === 0) nativeListeners.delete(userId);
    return delivered;
  }

  function clearLocalPendingCall(callId: string, userIds: string[]): void {
    const dismissPayload: Record<string, string> = {
      type: 'call_dismiss',
      callId,
    };
    for (const userId of userIds) {
      if (!userId) continue;
      const pending = pendingCalls.get(userId);
      if (pending && (!callId || pending.data.callId === callId)) {
        pendingCalls.delete(userId);
      }
      const set = nativeListeners.get(userId);
      if (!set || set.size === 0) continue;
      let dropped = 0;
      for (const listener of Array.from(set)) {
        try {
          listener(dismissPayload);
        } catch {
          set.delete(listener);
          dropped += 1;
        }
      }
      if (dropped > 0) {
        decrementClusterStreamCount(userId, dropped);
      }
      if (set.size === 0) nativeListeners.delete(userId);
    }
  }

  function disconnectLocalNativeStreams(userId: string): void {
    pendingCalls.delete(userId);
    const removedCount = nativeListeners.get(userId)?.size ?? 0;
    const disc = nativeDisconnects.get(userId);
    if (disc) {
      for (const fn of Array.from(disc)) {
        try {
          fn();
        } catch {
          // Ignore close errors.
        }
      }
      nativeDisconnects.delete(userId);
    }
    nativeListeners.delete(userId);
    if (removedCount > 0) {
      decrementClusterStreamCount(userId, removedCount);
    }
  }

  if (redis && typeof redis.duplicate === 'function') {
    try {
      subClient = redis.duplicate({ enableReadyCheck: false });
      const subscribeChannel = () => {
        if (closed || !subClient) return;
        void subClient.subscribe(NATIVE_PUSH_CHANNEL).catch((err: unknown) => {
          config.logger?.warn({ err }, 'Push Pub/Sub subscribe failed');
        });
      };
      subClient.on('error', (err) => {
        config.logger?.warn({ err }, 'Push Pub/Sub subscriber error');
      });
      subClient.on('ready', () => {
        subscribeChannel();
      });
      subClient.on('message', (channel: string, raw: string) => {
        if (channel !== NATIVE_PUSH_CHANNEL || closed) return;
        try {
          const event = JSON.parse(raw) as ClusterNativeEvent;
          if (!event || event.origin === instanceId) return;
          if (event.kind === 'emit') {
            deliverToLocalListeners(event.userId, event.data);
          } else if (event.kind === 'dismiss') {
            clearLocalPendingCall(event.callId, event.userIds);
          } else if (event.kind === 'disconnect') {
            disconnectLocalNativeStreams(event.userId);
          }
        } catch (err) {
          config.logger?.warn({ err }, 'Invalid Push Pub/Sub payload received');
        }
      });
      subscribeChannel();
    } catch (err) {
      config.logger?.warn({ err }, 'Unable to initialize Redis Push Pub/Sub; using local-only SSE');
      subClient = undefined;
    }
  }

  async function saveSubscription(userId: string, sub: PushSubscriptionInput): Promise<void> {
    const entry = {
      endpoint: sub.endpoint,
      keys: sub.keys,
      createdAt: new Date(),
    };
    await User.updateOne(
      { _id: userId },
      { $pull: { pushSubscriptions: { endpoint: sub.endpoint } } },
    ).exec();
    await User.updateOne(
      { _id: userId },
      {
        $push: {
          pushSubscriptions: {
            $each: [entry],
            $slice: -MAX_SUBSCRIPTIONS_PER_USER,
          },
        },
      },
    ).exec();
  }

  async function removeSubscription(userId: string, endpoint: string): Promise<void> {
    await User.updateOne(
      { _id: userId },
      { $pull: { pushSubscriptions: { endpoint } } },
    ).exec();
  }

  async function saveFcmToken(
    userId: string,
    token: string,
    platform: 'android' | 'ios',
  ): Promise<void> {
    const entry = { token, platform, updatedAt: new Date() };
    await User.updateOne(
      { _id: userId },
      { $pull: { fcmTokens: { token } } },
    ).exec();
    await User.updateOne(
      { _id: userId },
      {
        $push: {
          fcmTokens: {
            $each: [entry],
            $slice: -MAX_FCM_TOKENS_PER_USER,
          },
        },
      },
    ).exec();
  }

  async function removeFcmToken(userId: string, token: string): Promise<void> {
    await User.updateOne(
      { _id: userId },
      { $pull: { fcmTokens: { token } } },
    ).exec();
  }

  async function getSubscriptionCount(userId: string): Promise<number> {
    const user = await User.findById(userId, { pushSubscriptions: 1 }).lean();
    return user?.pushSubscriptions?.length ?? 0;
  }

  async function getFcmTokenCount(userId: string): Promise<number> {
    const user = await User.findById(userId, { fcmTokens: 1 }).lean();
    return user?.fcmTokens?.length ?? 0;
  }

  function prunePendingCall(userId: string): { data: Record<string, string>; expiresAt: number } | null {
    const entry = pendingCalls.get(userId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      pendingCalls.delete(userId);
      return null;
    }
    return entry;
  }

  function subscribeNativeStream(
    userId: string,
    onEvent: NativePushListener,
    onDisconnect?: () => void,
  ): () => void {
    let set = nativeListeners.get(userId);
    if (!set) {
      set = new Set();
      nativeListeners.set(userId, set);
    }
    let evicted = 0;
    if (set.size >= MAX_NATIVE_STREAMS_PER_USER) {
      const oldest = set.values().next().value;
      if (oldest) {
        set.delete(oldest);
        evicted = 1;
      }
    }
    set.add(onEvent);

    if (redis && evicted === 0) {
      void redis.hincrby(NATIVE_COUNTS_KEY, userId, 1).catch((err: unknown) => {
        config.logger?.warn({ err, userId }, 'Failed to increment native push stream count in Redis');
      });
    }

    if (onDisconnect) {
      let discSet = nativeDisconnects.get(userId);
      if (!discSet) {
        discSet = new Set();
        nativeDisconnects.set(userId, discSet);
      }
      discSet.add(onDisconnect);
    }

    let removed = false;
    const pending = prunePendingCall(userId);
    if (pending) {
      try {
        onEvent(pending.data);
      } catch {
        // Ignore write errors on immediately closed streams.
      }
    } else if (redis) {
      void redis
        .get(pendingCallKey(userId))
        .then((raw) => {
          if (!raw || removed) return;
          const parsed = JSON.parse(raw) as { data?: Record<string, string>; expiresAt?: number };
          if (!parsed?.data || (parsed.expiresAt && parsed.expiresAt <= Date.now())) return;
          if (!nativeListeners.get(userId)?.has(onEvent)) return;
          try {
            onEvent(parsed.data);
          } catch {
            // Ignore write errors on immediately closed streams.
          }
        })
        .catch(() => undefined);
    }

    return () => {
      if (removed) return;
      removed = true;
      const cur = nativeListeners.get(userId);
      let deleted = false;
      if (cur) {
        deleted = cur.delete(onEvent);
        if (cur.size === 0) nativeListeners.delete(userId);
      }
      if (deleted) {
        decrementClusterStreamCount(userId, 1);
      }
      if (onDisconnect) {
        const disc = nativeDisconnects.get(userId);
        if (disc) {
          disc.delete(onDisconnect);
          if (disc.size === 0) nativeDisconnects.delete(userId);
        }
      }
    };
  }

  function disconnectNativeStreams(userId: string): void {
    disconnectLocalNativeStreams(userId);
    if (redis) {
      void redis.del(pendingCallKey(userId)).catch(() => undefined);
      publishClusterEvent({ kind: 'disconnect', origin: instanceId, userId });
    }
  }

  function clearPendingCall(callId: string, userIds: string[]): void {
    clearLocalPendingCall(callId, userIds);
    if (redis && userIds.length > 0) {
      for (const userId of userIds) {
        if (!userId) continue;
        void redis
          .get(pendingCallKey(userId))
          .then((raw) => {
            if (!raw) return;
            try {
              const parsed = JSON.parse(raw) as { data?: Record<string, string> };
              if (!callId || parsed.data?.callId === callId) {
                return redis.del(pendingCallKey(userId));
              }
            } catch {
              return redis.del(pendingCallKey(userId));
            }
          })
          .catch(() => undefined);
      }
      publishClusterEvent({ kind: 'dismiss', origin: instanceId, callId, userIds });
    }
  }

  function hasNativeListeners(userId?: string): boolean {
    if (userId) return (nativeListeners.get(userId)?.size ?? 0) > 0;
    return nativeListeners.size > 0;
  }

  function getNativeStreamCount(userId: string): number {
    return nativeListeners.get(userId)?.size ?? 0;
  }

  function emitToNative(userId: string, data: Record<string, string>): number {
    const delivered = deliverToLocalListeners(userId, data);
    if (redis) {
      if (data.type === 'call_invite' && data.callId) {
        const record = JSON.stringify({ data, expiresAt: Date.now() + PENDING_CALL_TTL_MS });
        void redis.set(pendingCallKey(userId), record, 'EX', PENDING_CALL_TTL_SEC).catch(() => undefined);
      } else if (data.type === 'call_ended') {
        void redis
          .get(pendingCallKey(userId))
          .then((raw) => {
            if (!raw) return;
            try {
              const parsed = JSON.parse(raw) as { data?: Record<string, string> };
              if (!data.callId || parsed.data?.callId === data.callId) {
                return redis.del(pendingCallKey(userId));
              }
            } catch {
              return redis.del(pendingCallKey(userId));
            }
          })
          .catch(() => undefined);
      }
      publishClusterEvent({ kind: 'emit', origin: instanceId, userId, data });
    }
    return delivered;
  }

  function toFcmData(payload: PushPayload): Record<string, string> {
    const inferredType =
      payload.type ??
      (payload.callId && payload.rejectToken
        ? 'call_invite'
        : payload.tag?.startsWith('call-')
          ? 'call_ended'
          : 'message');
    return {
      type: inferredType,
      title: payload.title,
      body: payload.body,
      url: payload.url,
      tag: payload.tag ?? 'allgood',
      callId: payload.callId ?? '',
      callerName: payload.callerName ?? '',
      conversationId: payload.conversationId ?? '',
      kind: payload.kind ?? '',
      rejectToken: payload.rejectToken ?? '',
      userId: payload.userId ?? '',
    };
  }

  async function sendPayloadToUser(
    userId: string,
    payload: PushPayload,
    options?: { skipDbLookupWhenDisabled?: boolean },
  ): Promise<PushTestResult> {
    const fcmData = toFcmData(payload);
    const nativeSent = emitToNative(userId, fcmData);

    if (!anyEnabled && options?.skipDbLookupWhenDisabled) {
      return {
        enabled: false,
        fcmEnabled: false,
        subscriptionCount: 0,
        fcmTokenCount: 0,
        sent: 0,
        fcmSent: 0,
        nativeSent,
        failed: 0,
        lastError: null,
      };
    }

    const user = await User.findById(userId, { pushSubscriptions: 1, fcmTokens: 1 }).lean();
    const subs = user?.pushSubscriptions ?? [];
    const tokens = (user?.fcmTokens ?? []).map((t) => t.token);

    if (!anyEnabled) {
      return {
        enabled: false,
        fcmEnabled: false,
        subscriptionCount: subs.length,
        fcmTokenCount: tokens.length,
        sent: 0,
        fcmSent: 0,
        nativeSent,
        failed: 0,
        lastError: null,
      };
    }

    const deadEndpoints: string[] = [];
    let sent = 0;
    let fcmSent = 0;
    let failed = 0;
    let deadFcmCount = 0;
    let lastError: string | null = null;

    const webTask = (async () => {
      if (!webEnabled || subs.length === 0) return;
      const jsonPayload = JSON.stringify(payload);
      await Promise.allSettled(
        subs.map(async (sub) => {
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: sub.keys,
              },
              jsonPayload,
              {
                TTL: payload.ttl ?? 60,
                urgency: payload.urgency ?? 'normal',
              },
            );
            sent += 1;
          } catch (err: unknown) {
            failed += 1;
            const status =
              typeof err === 'object' && err !== null && 'statusCode' in err
                ? Number((err as { statusCode?: number }).statusCode)
                : 0;
            lastError = status ? `Web Push HTTP ${status}` : 'Web Push delivery failed';
            if (status === 404 || status === 410) {
              deadEndpoints.push(sub.endpoint);
            } else {
              config.logger?.warn({ err, userId, status }, 'Web Push send failed');
            }
          }
        }),
      );
      if (deadEndpoints.length > 0) {
        await User.updateOne(
          { _id: userId },
          { $pull: { pushSubscriptions: { endpoint: { $in: deadEndpoints } } } },
        ).exec();
      }
    })();

    const fcmTask = (async () => {
      if (!fcm.enabled || tokens.length === 0) return;
      const res = await fcm.sendDataToTokens(tokens, fcmData, {
        priority: payload.urgency === 'normal' ? 'NORMAL' : 'HIGH',
        ttlSeconds: payload.ttl ?? 60,
      });
      fcmSent += res.sent;
      failed += res.failed;
      if (res.lastError && !lastError) lastError = res.lastError;
      if (res.deadTokens.length > 0) {
        deadFcmCount = res.deadTokens.length;
        await User.updateOne(
          { _id: userId },
          { $pull: { fcmTokens: { token: { $in: res.deadTokens } } } },
        ).exec();
      }
    })();

    await Promise.all([webTask, fcmTask]);

    const remainingFcm = Math.max(0, tokens.length - deadFcmCount);
    return {
      enabled: webEnabled,
      fcmEnabled: fcm.enabled,
      subscriptionCount: Math.max(0, subs.length - deadEndpoints.length),
      fcmTokenCount: remainingFcm,
      sent,
      fcmSent,
      nativeSent,
      failed,
      lastError:
        sent + fcmSent + nativeSent === 0 && subs.length + tokens.length === 0
          ? 'No registered push subscriptions for this account.'
          : lastError,
    };
  }

  async function notifyUser(userId: string, payload: PushPayload): Promise<void> {
    if (
      !anyEnabled &&
      !hasNativeListeners(userId) &&
      payload.type !== 'call_invite' &&
      payload.type !== 'call_ended'
    ) {
      if (!redis) return;
      try {
        const remoteCount = Number(await redis.hget(NATIVE_COUNTS_KEY, userId));
        if (!(remoteCount > 0)) return;
      } catch {
        return;
      }
    }
    await sendPayloadToUser(userId, payload, { skipDbLookupWhenDisabled: true });
  }

  async function sendTestPush(userId: string): Promise<PushTestResult> {
    return sendPayloadToUser(userId, {
      type: 'test',
      title: 'allgood? Test Alert',
      body: 'Closed-app call & message alerts are active on this device.',
      url: '/chat',
      tag: 'allgood-test',
      urgency: 'high',
      ttl: 60,
    });
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const userId of Array.from(nativeListeners.keys())) {
      disconnectLocalNativeStreams(userId);
    }
    pendingCalls.clear();
    if (subClient) {
      const client = subClient;
      subClient = undefined;
      try {
        await client.unsubscribe(NATIVE_PUSH_CHANNEL);
      } catch {
        // Ignore unsubscribe failures during shutdown.
      }
      try {
        await client.quit();
      } catch {
        try {
          client.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
    }
  }

  return {
    enabled: anyEnabled,
    fcmEnabled: fcm.enabled,
    publicKey: webEnabled ? (config.publicKey ?? null) : null,
    isClusterRoutingEnabled: Boolean(redis && subClient),
    saveSubscription,
    removeSubscription,
    saveFcmToken,
    removeFcmToken,
    getSubscriptionCount,
    getFcmTokenCount,
    subscribeNativeStream,
    disconnectNativeStreams,
    clearPendingCall,
    hasNativeListeners,
    getNativeStreamCount,
    sendTestPush,
    notifyUser,
    close,
  };
}
