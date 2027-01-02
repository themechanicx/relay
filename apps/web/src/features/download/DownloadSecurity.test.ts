import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_RELEASE_FILES,
  DOWNLOAD_LINKS,
  GITHUB_REPO,
  PLATFORM_SECURITY_STATUS,
  RELEASE_PAGE_URL,
  RELEASE_TAG,
  SHA256SUMS_BUNDLE_URL,
  SHA256SUMS_URL,
} from '@/lib/downloads';
import { parseSha256Sums, validateAndroidManifest } from '@/lib/releaseMetadata';
import {
  detectStandaloneMode,
  getPwaFallbackInstructions,
  PWA_TRUST_COPY,
} from './pwaInstall';

describe('Download links and canonical metadata', () => {
  it('uses only themechanicx/allgood HTTPS GitHub release URLs', () => {
    const allUrls = [
      RELEASE_PAGE_URL,
      SHA256SUMS_URL,
      SHA256SUMS_BUNDLE_URL,
      ...Object.values(DOWNLOAD_LINKS),
    ];

    expect(GITHUB_REPO).toBe('themechanicx/allgood');
    expect(RELEASE_TAG).toBe('v1.2.3');
    expect(CANONICAL_RELEASE_FILES).toHaveLength(6);

    for (const url of allUrls) {
      expect(url.startsWith('https://github.com/themechanicx/allgood/releases/')).toBe(true);
      expect(url).not.toContain('themechanicx/relay');
    }

    for (const filename of CANONICAL_RELEASE_FILES) {
      expect(Object.values(DOWNLOAD_LINKS).some((u) => u.endsWith(`/${filename}`))).toBe(true);
    }
  });

  it('parses valid SHA256SUMS.txt lines and rejects malformed or unknown entries', () => {
    const validHash = 'a'.repeat(64);
    const upperHash = 'B'.repeat(64);
    const sample = [
      `${validHash}  AllGood-Android.apk`,
      `${upperHash} *AllGood-Windows-Setup.exe`,
      `${'c'.repeat(64)}  Unexpected-File.exe`,
      'not-a-hash  AllGood-Linux.AppImage',
      `${'d'.repeat(63)}  AllGood-macOS.dmg`,
      '',
    ].join('\n');

    expect(parseSha256Sums(sample)).toEqual({
      'AllGood-Android.apk': validHash,
      'AllGood-Windows-Setup.exe': 'b'.repeat(64),
    });
    expect(parseSha256Sums('')).toEqual({});
  });

  it('validates android-update.json strictly against themechanicx/allgood', () => {
    const valid = validateAndroidManifest({
      versionCode: 6,
      versionName: '1.2.3',
      apkUrl: 'https://github.com/themechanicx/allgood/releases/download/v1.2.3/AllGood-Android.apk',
      sha256: '0123456789abcdef'.repeat(4),
      sizeBytes: 12_345_678,
      releaseNotes: 'AllGood v1.2.3',
    });
    expect(valid).not.toBeNull();
    expect(valid?.versionName).toBe('1.2.3');

    const legacy = validateAndroidManifest({
      versionCode: 5,
      versionName: '1.2.2',
      apkUrl: 'https://github.com/themechanicx/relay/releases/download/v1.2.2/AllGood-Android.apk',
      sha256: '0123456789abcdef'.repeat(4),
      sizeBytes: 12_345_678,
    });
    expect(legacy).toBeNull();

    const httpUrl = validateAndroidManifest({
      versionCode: 6,
      versionName: '1.2.3',
      apkUrl: 'http://github.com/themechanicx/allgood/releases/download/v1.2.3/AllGood-Android.apk',
      sha256: '0123456789abcdef'.repeat(4),
      sizeBytes: 12_345_678,
    });
    expect(httpUrl).toBeNull();
  });
});

describe('PWA install helpers and honest download page copy', () => {
  it('detects standalone mode across iOS navigator.standalone and display-mode media query', () => {
    expect(detectStandaloneMode(null)).toBe(false);
    expect(detectStandaloneMode({ navigator: { standalone: true } })).toBe(true);
    expect(
      detectStandaloneMode({
        navigator: { standalone: false },
        matchMedia: () => ({ matches: true }),
      }),
    ).toBe(true);
    expect(
      detectStandaloneMode({
        navigator: { standalone: false },
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);
  });

  it('returns browser-specific fallback instructions for every OS', () => {
    expect(getPwaFallbackInstructions('ios').title).toMatch(/Safari/i);
    expect(getPwaFallbackInstructions('android').steps.join(' ')).toMatch(/Install app/i);
    expect(getPwaFallbackInstructions('mac').steps.join(' ')).toMatch(/Add to Dock/i);
    expect(getPwaFallbackInstructions('windows').steps.join(' ')).toMatch(/Chrome|Edge/i);
    expect(getPwaFallbackInstructions('linux').steps.join(' ')).toMatch(/Chrome|Edge/i);
    expect(PWA_TRUST_COPY).not.toMatch(/warning-free on every device/i);
  });

  it('removes misleading sideload and auto-update claims from download page files', () => {
    const downloadDir = path.resolve(import.meta.dirname);
    const sectionSrc = readFileSync(path.join(downloadDir, 'DownloadSection.tsx'), 'utf8');
    const pageSrc = readFileSync(path.resolve(downloadDir, '../../app/download/page.tsx'), 'utf8');
    const pwaSrc = readFileSync(path.join(downloadDir, 'PwaInstallCard.tsx'), 'utf8');

    for (const src of [sectionSrc, pageSrc, pwaSrc]) {
      expect(src).not.toContain('Safe sideload');
      expect(src).not.toContain('Auto-updates with every web release');
      expect(src).not.toMatch(/warning-free on every device/i);
      expect(src).not.toContain('themechanicx/relay');
    }

    expect(PLATFORM_SECURITY_STATUS.mac.label).toMatch(/Unsigned/i);
    expect(PLATFORM_SECURITY_STATUS.windows.label).toMatch(/Unsigned/i);
    expect(pwaSrc).toContain('Install AllGood Web App');
  });
});
