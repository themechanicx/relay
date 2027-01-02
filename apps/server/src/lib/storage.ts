import crypto from 'node:crypto';
import path from 'node:path';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { UploadKind } from '@chat/shared';
import { HttpError } from './errors.js';
import { UploadBlob } from '../modules/uploads/uploadBlob.model.js';

export const R2_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const R2_MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const LOCAL_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const LOCAL_MAX_AVATAR_BYTES = 2 * 1024 * 1024;

export const DEFAULT_ORPHAN_UPLOAD_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_LOCAL_USER_QUOTA_BYTES = 100 * 1024 * 1024;
export const DEFAULT_R2_USER_QUOTA_BYTES = 500 * 1024 * 1024;
export const DEFAULT_USER_MAX_ORPHANS = 20;
export const DEFAULT_LOCAL_PLATFORM_MAX_BYTES = 350 * 1024 * 1024;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getOrphanUploadTtlMs(): number {
  return readPositiveIntEnv('UPLOAD_ORPHAN_TTL_SECONDS', DEFAULT_ORPHAN_UPLOAD_TTL_SECONDS) * 1000;
}

export function getUserUploadQuotaBytes(mode: 'r2' | 'local'): number {
  return readPositiveIntEnv(
    'UPLOAD_USER_QUOTA_BYTES',
    mode === 'r2' ? DEFAULT_R2_USER_QUOTA_BYTES : DEFAULT_LOCAL_USER_QUOTA_BYTES,
  );
}

export function getUserMaxOrphanUploads(): number {
  return readPositiveIntEnv('UPLOAD_USER_MAX_ORPHANS', DEFAULT_USER_MAX_ORPHANS);
}

export function getPlatformUploadMaxBytes(mode: 'r2' | 'local'): number {
  const raw = process.env.UPLOAD_PLATFORM_MAX_BYTES;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return mode === 'r2' ? 0 : DEFAULT_LOCAL_PLATFORM_MAX_BYTES;
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/x-m4a',
  'audio/mp4a-latm',
]);
const DOC_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
  'application/x-zip-compressed',
]);

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mp4a-latm': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/zip': 'zip',
};

const STORAGE_KEY_RE = /^(attachment|avatar|voice)s\/([a-fA-F0-9]{24})\/[a-zA-Z0-9._-]+$/;
const SAFE_INLINE_MIMES = new Set([...IMAGE_MIMES, ...VIDEO_MIMES, ...AUDIO_MIMES]);
const PRESIGN_TTL_SEC = 3600;
const GET_URL_CACHE_MS = 30 * 60 * 1000;

export function normalizeMime(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function isAllowedMime(kind: UploadKind, mime: string): boolean {
  const norm = normalizeMime(mime);
  if (kind === 'avatar') return IMAGE_MIMES.has(norm);
  if (kind === 'voice') return AUDIO_MIMES.has(norm);
  return IMAGE_MIMES.has(norm) || VIDEO_MIMES.has(norm) || AUDIO_MIMES.has(norm) || DOC_MIMES.has(norm);
}

export function isSafeInlineMime(mime: string): boolean {
  return SAFE_INLINE_MIMES.has(normalizeMime(mime));
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[\r\n\0"\\]/g, '_').trim();
  return base.slice(0, 120) || 'file';
}

export function isValidStorageKey(key: string): boolean {
  return STORAGE_KEY_RE.test(key) && !key.includes('..');
}

export function assertKeyOwnedBy(key: string, userId: string, expectedKind?: UploadKind): void {
  const match = STORAGE_KEY_RE.exec(key);
  if (!match || key.includes('..')) {
    throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid storage object key');
  }
  const kindPart = match[1] as UploadKind;
  const ownerId = match[2]!.toLowerCase();
  if (ownerId !== userId.toLowerCase()) {
    throw new HttpError(403, 'FORBIDDEN', 'You do not own this uploaded file');
  }
  if (expectedKind && kindPart !== expectedKind) {
    throw new HttpError(400, 'VALIDATION_ERROR', `Expected ${expectedKind} upload key`);
  }
}

export interface StorageConfig {
  r2Endpoint?: string;
  r2AccessKeyId?: string;
  r2SecretAccessKey?: string;
  r2Bucket?: string;
  r2PublicUrl?: string;
  signingSecret: string;
}

export interface PresignUploadResult {
  key: string;
  uploadUrl: string;
  downloadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  maxBytes: number;
  storageMode: 'r2' | 'local';
}

export interface VerifyLocalSigParams {
  op: 'put' | 'get';
  key: string;
  exp: number;
  mime?: string;
  maxBytes?: number;
  sig: string;
}

export interface StorageService {
  readonly mode: 'r2' | 'local';
  maxBytesFor(kind: UploadKind): number;
  presignUpload(input: {
    userId: string;
    kind: UploadKind;
    fileName: string;
    mime: string;
    size: number;
  }): Promise<PresignUploadResult>;
  getDownloadUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string>;
  getDownloadUrls(keys: string[]): Promise<Map<string, string>>;
  deleteKeys(keys: string[]): Promise<void>;
  markReferenced(keys: string[]): Promise<void>;
  assertQuotaAvailable(userId: string, incomingBytes: number): Promise<void>;
  verifyLocalSignature(params: VerifyLocalSigParams): boolean;
}

export function createStorageService(config: StorageConfig): StorageService {
  const hasR2 = Boolean(
    config.r2Endpoint &&
      config.r2AccessKeyId &&
      config.r2SecretAccessKey &&
      config.r2Bucket,
  );

  const s3Client = hasR2
    ? new S3Client({
        region: 'auto',
        endpoint: config.r2Endpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId: config.r2AccessKeyId!,
          secretAccessKey: config.r2SecretAccessKey!,
        },
      })
    : null;

  const bucket = config.r2Bucket ?? '';
  const hmacKey = crypto.createHash('sha256').update(`relay-storage:${config.signingSecret}`).digest();
  const signedGetCache = new Map<string, { url: string; expiresAt: number }>();

  function maxBytesFor(kind: UploadKind): number {
    if (hasR2) {
      return kind === 'avatar' ? R2_MAX_AVATAR_BYTES : R2_MAX_FILE_BYTES;
    }
    return kind === 'avatar' ? LOCAL_MAX_AVATAR_BYTES : LOCAL_MAX_FILE_BYTES;
  }

  function signLocalPayload(
    op: 'put' | 'get',
    key: string,
    exp: number,
    mime = '',
    maxBytes = 0,
  ): string {
    const payload = `${op}\n${key}\n${exp}\n${normalizeMime(mime)}\n${maxBytes}`;
    return crypto.createHmac('sha256', hmacKey).update(payload).digest('base64url');
  }

  function buildLocalUrl(
    op: 'put' | 'get',
    key: string,
    exp: number,
    mime = '',
    maxBytes = 0,
  ): string {
    const sig = signLocalPayload(op, key, exp, mime, maxBytes);
    const params = new URLSearchParams({
      op,
      exp: String(exp),
      sig,
    });
    if (op === 'put') {
      params.set('mime', normalizeMime(mime));
      params.set('max', String(maxBytes));
    }
    const encodedPath = key.split('/').map(encodeURIComponent).join('/');
    return `/api/uploads/local/${encodedPath}?${params.toString()}`;
  }

  function verifyLocalSignature(params: VerifyLocalSigParams): boolean {
    if (!isValidStorageKey(params.key)) return false;
    if (!Number.isFinite(params.exp) || params.exp < Math.floor(Date.now() / 1000)) return false;
    if (!params.sig) return false;

    const expected = signLocalPayload(
      params.op,
      params.key,
      params.exp,
      params.op === 'put' ? params.mime ?? '' : '',
      params.op === 'put' ? params.maxBytes ?? 0 : 0,
    );
    const expectedBuf = Buffer.from(expected);
    const actualBuf = Buffer.from(params.sig);
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  async function getDownloadUrl(
    key: string,
    opts?: { expiresInSeconds?: number },
  ): Promise<string> {
    if (!isValidStorageKey(key)) {
      return '';
    }
    const requestedTtl =
      opts?.expiresInSeconds && Number.isFinite(opts.expiresInSeconds)
        ? Math.max(30, Math.min(PRESIGN_TTL_SEC, Math.floor(opts.expiresInSeconds)))
        : null;
    const ttlSec = requestedTtl ?? PRESIGN_TTL_SEC;
    if (!requestedTtl) {
      const cached = signedGetCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.url;
      }
    }

    let url: string;
    if (s3Client) {
      const isDoc = !/\.(jpe?g|png|webp|gif|mp4|mov|webm|ogg|m4a|aac|mp3|wav)$/i.test(key);
      url = await getSignedUrl(
        s3Client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(isDoc ? { ResponseContentDisposition: 'attachment' } : {}),
        }),
        { expiresIn: ttlSec },
      );
    } else {
      const exp = Math.floor(Date.now() / 1000) + ttlSec;
      url = buildLocalUrl('get', key, exp);
    }

    if (!requestedTtl) {
      if (signedGetCache.size > 5000) {
        const now = Date.now();
        for (const [k, v] of signedGetCache) {
          if (v.expiresAt <= now) signedGetCache.delete(k);
        }
      }
      signedGetCache.set(key, { url, expiresAt: Date.now() + GET_URL_CACHE_MS });
    }
    return url;
  }

  async function getDownloadUrls(keys: string[]): Promise<Map<string, string>> {
    const unique = Array.from(new Set(keys.filter((k) => k && isValidStorageKey(k))));
    const result = new Map<string, string>();
    await Promise.all(
      unique.map(async (key) => {
        const url = await getDownloadUrl(key);
        if (url) result.set(key, url);
      }),
    );
    return result;
  }

  async function markReferenced(keys: string[]): Promise<void> {
    if (s3Client) return;
    const valid = Array.from(new Set(keys.filter((k) => isValidStorageKey(k))));
    if (valid.length === 0) return;
    await UploadBlob.updateMany(
      { key: { $in: valid } },
      { $set: { referencedAt: new Date(), expiresAt: null } },
    ).exec();
  }

  async function assertQuotaAvailable(userId: string, incomingBytes: number): Promise<void> {
    if (s3Client) return;
    const ownerId = userId.toLowerCase();
    const userQuotaBytes = getUserUploadQuotaBytes('local');
    const maxOrphans = getUserMaxOrphanUploads();
    const platformMaxBytes = getPlatformUploadMaxBytes('local');

    const [userUsageRows, platformUsageRows] = await Promise.all([
      UploadBlob.aggregate<{ totalBytes: number; orphanCount: number }>([
        { $match: { ownerId } },
        {
          $group: {
            _id: null,
            totalBytes: { $sum: '$size' },
            orphanCount: {
              $sum: {
                $cond: [{ $eq: ['$referencedAt', null] }, 1, 0],
              },
            },
          },
        },
      ]).exec(),
      platformMaxBytes > 0
        ? UploadBlob.aggregate<{ totalBytes: number }>([
            {
              $group: {
                _id: null,
                totalBytes: { $sum: '$size' },
              },
            },
          ]).exec()
        : Promise.resolve([]),
    ]);

    const userTotalBytes = userUsageRows[0]?.totalBytes ?? 0;
    const userOrphanCount = userUsageRows[0]?.orphanCount ?? 0;
    if (userOrphanCount >= maxOrphans) {
      throw new HttpError(
        429,
        'ORPHAN_UPLOAD_LIMIT',
        'Too many unattached uploads pending; wait or attach existing uploads first',
      );
    }
    if (userTotalBytes + incomingBytes > userQuotaBytes) {
      throw new HttpError(
        413,
        'STORAGE_QUOTA_EXCEEDED',
        'Per-user storage quota exceeded',
      );
    }
    const platformTotalBytes = platformUsageRows[0]?.totalBytes ?? 0;
    if (platformMaxBytes > 0 && platformTotalBytes + incomingBytes > platformMaxBytes) {
      throw new HttpError(
        507,
        'PLATFORM_STORAGE_FULL',
        'Temporary media storage capacity reached; configure object storage (R2)',
      );
    }
  }

  async function presignUpload(input: {
    userId: string;
    kind: UploadKind;
    fileName: string;
    mime: string;
    size: number;
  }): Promise<PresignUploadResult> {
    const mime = normalizeMime(input.mime);
    if (!isAllowedMime(input.kind, mime)) {
      throw new HttpError(400, 'UNSUPPORTED_FILE_TYPE', `File type "${mime || 'unknown'}" is not allowed`);
    }

    const maxBytes = maxBytesFor(input.kind);
    if (input.size <= 0 || input.size > maxBytes) {
      const maxMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
      throw new HttpError(400, 'FILE_TOO_LARGE', `File exceeds the ${maxMb} MB limit`);
    }

    await assertQuotaAvailable(input.userId, input.size);

    const ext = EXT_BY_MIME[mime] ?? 'bin';
    const key = `${input.kind}s/${input.userId.toLowerCase()}/${crypto.randomUUID()}.${ext}`;
    const exp = Math.floor(Date.now() / 1000) + PRESIGN_TTL_SEC;

    if (s3Client) {
      const uploadUrl = await getSignedUrl(
        s3Client,
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          ContentType: mime,
          ContentLength: input.size,
        }),
        { expiresIn: PRESIGN_TTL_SEC },
      );
      const downloadUrl = await getDownloadUrl(key);
      return {
        key,
        uploadUrl,
        downloadUrl,
        method: 'PUT',
        headers: { 'Content-Type': mime },
        maxBytes,
        storageMode: 'r2',
      };
    }

    const uploadUrl = buildLocalUrl('put', key, exp, mime, maxBytes);
    const downloadUrl = buildLocalUrl('get', key, exp);
    return {
      key,
      uploadUrl,
      downloadUrl,
      method: 'PUT',
      headers: { 'Content-Type': mime },
      maxBytes,
      storageMode: 'local',
    };
  }

  async function deleteKeys(keys: string[]): Promise<void> {
    const valid = Array.from(new Set(keys.filter((k) => isValidStorageKey(k))));
    if (valid.length === 0) return;

    for (const k of valid) {
      signedGetCache.delete(k);
    }

    if (s3Client) {
      for (let i = 0; i < valid.length; i += 1000) {
        const chunk = valid.slice(i, i + 1000);
        await s3Client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: chunk.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
        );
      }
      return;
    }

    await UploadBlob.deleteMany({ key: { $in: valid } }).exec();
  }

  return {
    mode: hasR2 ? 'r2' : 'local',
    maxBytesFor,
    presignUpload,
    getDownloadUrl,
    getDownloadUrls,
    deleteKeys,
    markReferenced,
    assertQuotaAvailable,
    verifyLocalSignature,
  };
}
