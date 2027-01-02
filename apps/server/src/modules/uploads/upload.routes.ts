import { presignUploadSchema, type PresignUploadInput } from '@chat/shared';
import express, { Router, type RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { asyncHandler, HttpError } from '../../lib/errors.js';
import { rateLimit } from '../../lib/rateLimit.js';
import {
  getOrphanUploadTtlMs,
  isSafeInlineMime,
  isValidStorageKey,
  normalizeMime,
  sanitizeFileName,
  type StorageService,
} from '../../lib/storage.js';
import { validate } from '../../lib/validate.js';
import { Message } from '../messages/message.model.js';
import { UploadBlob } from './uploadBlob.model.js';

export interface UploadRouterDeps {
  redis: Redis;
  requireAuth: RequestHandler;
  storage: StorageService;
}

function readLocalKey(param: string | undefined): string {
  if (!param) return '';
  try {
    return decodeURIComponent(param);
  } catch {
    return '';
  }
}

export function createUploadRouter({ redis, requireAuth, storage }: UploadRouterDeps): Router {
  const router = Router();
  const presignLimit = rateLimit(redis, 'upload', 30, 60);
  const localPutLimit = rateLimit(redis, 'upload:put', 30, 60);
  const localGetLimit = rateLimit(redis, 'upload:get', 120, 60, { scope: 'ip' });

  router.post(
    '/presign',
    express.json({ limit: '100kb' }),
    requireAuth,
    presignLimit,
    validate(presignUploadSchema),
    asyncHandler(async (req, res) => {
      if (!req.userId) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
      }
      const input = req.body as PresignUploadInput;
      const result = await storage.presignUpload({
        userId: req.userId,
        kind: input.kind,
        fileName: sanitizeFileName(input.fileName),
        mime: input.mime,
        size: input.size,
      });
      res.status(200).json(result);
    }),
  );

  router.put(
    '/local/*',
    localPutLimit,
    express.raw({ type: () => true, limit: '10mb' }),
    asyncHandler(async (req, res) => {
      const key = readLocalKey((req.params as Record<string, string>)[0]);
      const op = String(req.query.op ?? '');
      const exp = Number.parseInt(String(req.query.exp ?? ''), 10);
      const mime = normalizeMime(String(req.query.mime ?? ''));
      const maxBytes = Number.parseInt(String(req.query.max ?? ''), 10);
      const sig = String(req.query.sig ?? '');

      if (
        op !== 'put' ||
        !isValidStorageKey(key) ||
        !Number.isFinite(maxBytes) ||
        maxBytes <= 0 ||
        !storage.verifyLocalSignature({ op: 'put', key, exp, mime, maxBytes, sig })
      ) {
        throw new HttpError(403, 'FORBIDDEN', 'Invalid or expired upload signature');
      }

      const contentTypeHeader = normalizeMime(String(req.headers['content-type'] ?? ''));
      if (contentTypeHeader && contentTypeHeader !== mime) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Content-Type does not match signed MIME type');
      }

      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Upload body is empty');
      }
      if (req.body.length > maxBytes) {
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'File exceeds allowed upload size');
      }

      const ownerMatch = /^(attachment|avatar|voice)s\/([a-fA-F0-9]{24})\//.exec(key);
      const ownerId = ownerMatch?.[2]?.toLowerCase() ?? '';
      const fileName = key.split('/').pop() ?? 'file';

      const exists = await UploadBlob.exists({ key });
      if (exists) {
        throw new HttpError(409, 'CONFLICT', 'Upload key has already been written');
      }

      await storage.assertQuotaAvailable(ownerId, req.body.length);

      await UploadBlob.create({
        key,
        mime,
        size: req.body.length,
        data: req.body,
        ownerId,
        fileName,
        referencedAt: null,
        expiresAt: new Date(Date.now() + getOrphanUploadTtlMs()),
      });

      res.status(200).json({ ok: true, key, size: req.body.length });
    }),
  );

  router.get(
    '/local/*',
    localGetLimit,
    asyncHandler(async (req, res) => {
      const key = readLocalKey((req.params as Record<string, string>)[0]);
      const op = String(req.query.op ?? '');
      const exp = Number.parseInt(String(req.query.exp ?? ''), 10);
      const sig = String(req.query.sig ?? '');

      if (
        op !== 'get' ||
        !isValidStorageKey(key) ||
        !storage.verifyLocalSignature({ op: 'get', key, exp, sig })
      ) {
        throw new HttpError(403, 'FORBIDDEN', 'Invalid or expired download signature');
      }

      const vaultMsg = await Message.findOne(
        { 'attachment.key': key, vault: { $ne: null } },
        { vault: 1 },
      ).lean();
      if (vaultMsg?.vault) {
        if (vaultMsg.vault.revokedAt) {
          throw new HttpError(410, 'VAULT_REVOKED', 'This Zero-Leak Vault file has been revoked');
        }
        if (vaultMsg.vault.expiresAt && new Date(vaultMsg.vault.expiresAt).getTime() <= Date.now()) {
          throw new HttpError(410, 'VAULT_EXPIRED', 'This Zero-Leak Vault file has expired');
        }
      }

      const blob = await UploadBlob.findOne({ key }).lean();
      if (!blob) {
        throw new HttpError(404, 'NOT_FOUND', 'File not found');
      }

      const rawData = blob.data as unknown;
      let buf: Buffer;
      if (Buffer.isBuffer(rawData)) {
        buf = rawData;
      } else if (rawData && typeof rawData === 'object' && 'buffer' in rawData) {
        const bin = rawData as { buffer: Uint8Array; position?: number };
        const len = bin.position ?? bin.buffer.byteLength;
        buf = Buffer.from(bin.buffer.buffer, bin.buffer.byteOffset, Math.min(len, bin.buffer.byteLength));
      } else {
        throw new HttpError(500, 'INTERNAL_ERROR', 'Corrupt upload blob');
      }
      const disposition = isSafeInlineMime(blob.mime) ? 'inline' : 'attachment';
      const safeName = sanitizeFileName(blob.fileName);

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', blob.mime);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);

      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        const total = buf.length;
        const spec = rangeHeader.slice('bytes='.length).split(',')[0]?.trim() ?? '';
        const match = /^(\d*)-(\d*)$/.exec(spec);
        if (!match || (match[1] === '' && match[2] === '')) {
          res.setHeader('Content-Range', `bytes */${total}`);
          res.status(416).end();
          return;
        }
        let start: number;
        let end: number;
        if (match[1] === '') {
          const suffix = Number.parseInt(match[2]!, 10);
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = Number.parseInt(match[1]!, 10);
          end = match[2] === '' ? total - 1 : Math.min(total - 1, Number.parseInt(match[2]!, 10));
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
          res.setHeader('Content-Range', `bytes */${total}`);
          res.status(416).end();
          return;
        }
        const chunk = buf.subarray(start, end + 1);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunk.length));
        res.status(206).send(chunk);
        return;
      }

      res.setHeader('Content-Length', String(buf.length));
      res.status(200).send(buf);
    }),
  );

  return router;
}
