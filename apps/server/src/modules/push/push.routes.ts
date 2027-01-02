import {
  deleteFcmTokenSchema,
  deletePushSubscriptionSchema,
  fcmTokenSchema,
  pushSubscriptionSchema,
  type FcmTokenInput,
  type PushSubscriptionInput,
} from '@chat/shared';
import { Router, type RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import { asyncHandler, HttpError } from '../../lib/errors.js';
import { rateLimit } from '../../lib/rateLimit.js';
import { deriveSubKey } from '../../lib/secrets.js';
import { assertSafePublicUrl } from '../../lib/ssrf.js';
import { validate } from '../../lib/validate.js';
import { User } from '../users/user.model.js';
import type { PushService } from './push.service.js';

export interface PushRouterDeps {
  redis?: Redis;
  requireAuth: RequestHandler;
  pushService: PushService;
  streamSigningSecret?: string;
}

const NATIVE_STREAM_TTL_SECONDS = 14 * 24 * 60 * 60;

export function createPushRouter({
  redis,
  requireAuth,
  pushService,
  streamSigningSecret,
}: PushRouterDeps): Router {
  const router = Router();
  const testPushLimit = rateLimit(redis, 'push:test', 5, 60, { scope: 'userOrIp' });
  const streamTokenLimit = rateLimit(redis, 'push:stream-token', 20, 60, { scope: 'userOrIp' });
  const streamConnectLimit = rateLimit(redis, 'push:stream-connect', 30, 60, { scope: 'ip' });

  router.get('/vapid-public-key', (_req, res) => {
    res.status(200).json({
      enabled: Boolean(pushService.publicKey),
      publicKey: pushService.publicKey,
    });
  });

  router.get(
    '/status',
    requireAuth,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const [subscriptionCount, fcmTokenCount] = await Promise.all([
        pushService.getSubscriptionCount(req.userId),
        pushService.getFcmTokenCount(req.userId),
      ]);
      res.status(200).json({
        enabled: pushService.enabled,
        fcmEnabled: pushService.fcmEnabled,
        subscriptionCount,
        fcmTokenCount,
      });
    }),
  );

  router.post(
    '/test',
    requireAuth,
    testPushLimit,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const result = await pushService.sendTestPush(req.userId);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/subscribe',
    requireAuth,
    validate(pushSubscriptionSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const sub = req.body as PushSubscriptionInput;
      await assertSafePublicUrl(sub.endpoint, {
        requireHttps: true,
        skipDnsLookup: process.env.NODE_ENV === 'test',
      });
      await pushService.saveSubscription(req.userId, sub);
      res.status(200).json({ ok: true });
    }),
  );

  router.delete(
    '/subscribe',
    requireAuth,
    validate(deletePushSubscriptionSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const { endpoint } = req.body as { endpoint: string };
      await pushService.removeSubscription(req.userId, endpoint);
      res.status(200).json({ ok: true });
    }),
  );

  router.post(
    '/fcm-token',
    requireAuth,
    validate(fcmTokenSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const body = req.body as FcmTokenInput;
      await pushService.saveFcmToken(req.userId, body.token, body.platform);
      res.status(200).json({ ok: true });
    }),
  );

  router.delete(
    '/fcm-token',
    requireAuth,
    validate(deleteFcmTokenSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const { token } = req.body as { token: string };
      await pushService.removeFcmToken(req.userId, token);
      res.status(200).json({ ok: true });
    }),
  );

  // Zero-Firebase native background call/message SSE endpoints
  router.post(
    '/native-stream-token',
    requireAuth,
    streamTokenLimit,
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      if (!streamSigningSecret) {
        throw new HttpError(503, 'UNAVAILABLE', 'Native stream signing is not configured');
      }
      const user = await User.findById(req.userId, { nativePushEpoch: 1 }).lean();
      if (!user) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Account not found');
      }
      const derivedKey = deriveSubKey(streamSigningSecret, 'relay:native-push-jwt');
      const streamToken = jwt.sign(
        { sub: req.userId, type: 'native_push', ep: user.nativePushEpoch ?? 1 },
        derivedKey,
        { algorithm: 'HS256', expiresIn: NATIVE_STREAM_TTL_SECONDS },
      );
      res.status(200).json({
        streamToken,
        expiresInSeconds: NATIVE_STREAM_TTL_SECONDS,
      });
    }),
  );

  router.get(
    '/stream',
    streamConnectLimit,
    asyncHandler(async (req, res) => {
      if (!streamSigningSecret) {
        throw new HttpError(503, 'UNAVAILABLE', 'Native stream signing is not configured');
      }
      const header = req.headers.authorization;
      const token =
        typeof header === 'string' && header.startsWith('Bearer ')
          ? header.slice(7).trim()
          : '';
      if (!token) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Missing stream token');
      }
      let userId = '';
      let tokenEpoch = 0;
      const derivedKey = deriveSubKey(streamSigningSecret, 'relay:native-push-jwt');
      try {
        const decoded = jwt.verify(token, derivedKey, { algorithms: ['HS256'] });
        if (
          typeof decoded !== 'object' ||
          decoded === null ||
          decoded.type !== 'native_push' ||
          typeof decoded.sub !== 'string' ||
          decoded.sub.length === 0 ||
          typeof decoded.ep !== 'number'
        ) {
          throw new Error('Invalid stream token payload');
        }
        userId = decoded.sub;
        tokenEpoch = decoded.ep;
      } catch {
        throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or expired stream token');
      }

      const user = await User.findById(userId, { nativePushEpoch: 1 }).lean();
      if (!user || (user.nativePushEpoch ?? 1) !== tokenEpoch) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Stream token revoked');
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Content-Encoding', 'identity');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write(': connected\n\n');

      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let cleaned = false;
      let unsubscribe: () => void = () => {};
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (keepAlive) {
          clearInterval(keepAlive);
          keepAlive = undefined;
        }
        unsubscribe();
      };

      unsubscribe = pushService.subscribeNativeStream(
        userId,
        (data) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
          }
        },
        () => {
          cleanup();
          if (!res.writableEnded) {
            res.end();
          }
        },
      );

      keepAlive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': ping\n\n');
        }
      }, 25_000);
      keepAlive.unref?.();

      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
  );

  return router;
}
