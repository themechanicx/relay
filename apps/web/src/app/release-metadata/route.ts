import { NextResponse } from 'next/server';
import { GITHUB_REPO } from '@/lib/downloads';
import {
  isAllowedReleaseAssetUrl,
  parseSha256Sums,
  type ReleaseMetadataPayload,
} from '@/lib/releaseMetadata';

export const dynamic = 'force-dynamic';

const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const CACHE_TTL_MS = 3 * 60 * 1000;

interface GitHubReleaseAsset {
  name?: unknown;
  browser_download_url?: unknown;
}

interface GitHubReleaseResponse {
  tag_name?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

let cachedMetadata: { expiresAt: number; payload: ReleaseMetadataPayload } | null = null;

export async function GET() {
  const now = Date.now();
  if (cachedMetadata && cachedMetadata.expiresAt > now) {
    return NextResponse.json(cachedMetadata.payload, {
      headers: {
        'Cache-Control': 'public, max-age=120, s-maxage=300',
      },
    });
  }

  try {
    const releaseRes = await fetch(LATEST_RELEASE_API, {
      signal: AbortSignal.timeout(5000),
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AllGoodWeb/1.2.3',
      },
      cache: 'no-store',
    });

    if (!releaseRes.ok) {
      return NextResponse.json(
        {
          ok: false,
          tagName: '',
          publishedAt: null,
          releaseUrl: `https://github.com/${GITHUB_REPO}/releases/latest`,
          checksumsAvailable: false,
          checksumsUrl: null,
          cosignBundleAvailable: false,
          cosignBundleUrl: null,
          checksums: {},
        } satisfies ReleaseMetadataPayload,
        {
          headers: {
            'Cache-Control': 'public, max-age=30',
          },
        },
      );
    }

    const releaseJson = (await releaseRes.json()) as GitHubReleaseResponse;
    const tagName = typeof releaseJson.tag_name === 'string' ? releaseJson.tag_name.trim() : '';
    const publishedAt =
      typeof releaseJson.published_at === 'string' ? releaseJson.published_at : null;
    const releaseUrl = isAllowedReleaseAssetUrl(releaseJson.html_url)
      ? releaseJson.html_url
      : `https://github.com/${GITHUB_REPO}/releases/latest`;

    const assets = Array.isArray(releaseJson.assets)
      ? (releaseJson.assets as GitHubReleaseAsset[])
      : [];

    const sumsAsset = assets.find((asset) => asset?.name === 'SHA256SUMS.txt');
    const cosignAsset = assets.find((asset) => asset?.name === 'SHA256SUMS.txt.sigstore.json');

    const checksumsUrl = isAllowedReleaseAssetUrl(sumsAsset?.browser_download_url)
      ? sumsAsset.browser_download_url
      : null;
    const cosignBundleUrl = isAllowedReleaseAssetUrl(cosignAsset?.browser_download_url)
      ? cosignAsset.browser_download_url
      : null;

    let checksums: Record<string, string> = {};
    if (checksumsUrl) {
      const sumsRes = await fetch(checksumsUrl, {
        signal: AbortSignal.timeout(5000),
        headers: {
          Accept: 'text/plain',
          'User-Agent': 'AllGoodWeb/1.2.3',
        },
        cache: 'no-store',
      });
      if (sumsRes.ok) {
        const rawSums = await sumsRes.text();
        checksums = parseSha256Sums(rawSums.slice(0, 64 * 1024));
      }
    }

    const payload: ReleaseMetadataPayload = {
      ok: true,
      tagName,
      publishedAt,
      releaseUrl,
      checksumsAvailable: Object.keys(checksums).length > 0,
      checksumsUrl,
      cosignBundleAvailable: Boolean(cosignBundleUrl),
      cosignBundleUrl,
      checksums,
    };

    cachedMetadata = { expiresAt: now + CACHE_TTL_MS, payload };
    return NextResponse.json(payload, {
      headers: {
        'Cache-Control': 'public, max-age=120, s-maxage=300',
      },
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        tagName: '',
        publishedAt: null,
        releaseUrl: `https://github.com/${GITHUB_REPO}/releases/latest`,
        checksumsAvailable: false,
        checksumsUrl: null,
        cosignBundleAvailable: false,
        cosignBundleUrl: null,
        checksums: {},
      } satisfies ReleaseMetadataPayload,
      {
        headers: {
          'Cache-Control': 'public, max-age=30',
        },
      },
    );
  }
}
