import { CANONICAL_RELEASE_FILES, GITHUB_REPO } from '@/lib/downloads';

export const ALLOWED_APK_PREFIXES = [`https://github.com/${GITHUB_REPO}/releases/`];
export const ALLOWED_RELEASE_PREFIX = `https://github.com/${GITHUB_REPO}/releases/`;

const CANONICAL_FILE_SET = new Set<string>(CANONICAL_RELEASE_FILES);
const SHA256_REGEX = /^[a-f0-9]{64}$/;
const SHA256SUM_LINE_RE = /^([a-fA-F0-9]{64})\s+\*?([^/\r\n]+)$/;

export interface ValidatedAndroidUpdate {
  versionCode: number;
  versionName: string;
  apkUrl: string;
  sha256: string;
  sizeBytes: number;
  releaseNotes: string;
}

export interface ReleaseMetadataPayload {
  ok: boolean;
  tagName: string;
  publishedAt: string | null;
  releaseUrl: string;
  checksumsAvailable: boolean;
  checksumsUrl: string | null;
  cosignBundleAvailable: boolean;
  cosignBundleUrl: string | null;
  checksums: Record<string, string>;
}

export function validateAndroidManifest(raw: unknown): ValidatedAndroidUpdate | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const versionCode = obj.versionCode;
  const versionName = obj.versionName;
  const apkUrl = obj.apkUrl;
  const sha256 = obj.sha256;
  const sizeBytes = obj.sizeBytes;
  const releaseNotes = obj.releaseNotes;

  if (typeof versionCode !== 'number' || !Number.isInteger(versionCode) || versionCode <= 0) {
    return null;
  }
  if (typeof versionName !== 'string' || !versionName.trim() || versionName.trim().length > 32) {
    return null;
  }
  if (
    typeof apkUrl !== 'string' ||
    !ALLOWED_APK_PREFIXES.some((prefix) => apkUrl.startsWith(prefix))
  ) {
    return null;
  }
  if (typeof sha256 !== 'string' || !SHA256_REGEX.test(sha256.trim().toLowerCase())) {
    return null;
  }
  if (
    typeof sizeBytes !== 'number' ||
    !Number.isFinite(sizeBytes) ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > 200_000_000
  ) {
    return null;
  }

  return {
    versionCode,
    versionName: versionName.trim(),
    apkUrl: apkUrl.trim(),
    sha256: sha256.trim().toLowerCase(),
    sizeBytes,
    releaseNotes: typeof releaseNotes === 'string' ? releaseNotes.trim().slice(0, 500) : '',
  };
}

export function parseSha256Sums(raw: string): Record<string, string> {
  if (!raw || typeof raw !== 'string') return {};
  const result: Record<string, string> = {};

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = SHA256SUM_LINE_RE.exec(line);
    if (!match) continue;
    const [, hashRaw, fileRaw] = match;
    const filename = fileRaw.trim();
    if (!CANONICAL_FILE_SET.has(filename)) continue;
    result[filename] = hashRaw.toLowerCase();
  }

  return result;
}

export function isAllowedReleaseAssetUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith(ALLOWED_RELEASE_PREFIX);
}
