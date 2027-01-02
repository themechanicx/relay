import { NextResponse } from 'next/server';
import {
  validateAndroidManifest,
  type ValidatedAndroidUpdate,
} from '@/lib/releaseMetadata';

export const dynamic = 'force-dynamic';

const MANIFEST_SOURCE_URL =
  'https://github.com/themechanicx/allgood/releases/latest/download/android-update.json';
const CACHE_TTL_MS = 3 * 60 * 1000;

let cachedPayload: { expiresAt: number; android: ValidatedAndroidUpdate } | null = null;

export async function GET() {
  const now = Date.now();
  if (cachedPayload && cachedPayload.expiresAt > now) {
    return NextResponse.json(
      { ok: true, android: cachedPayload.android },
      {
        headers: {
          'Cache-Control': 'public, max-age=120, s-maxage=300',
        },
      },
    );
  }

  try {
    const res = await fetch(MANIFEST_SOURCE_URL, {
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, android: null },
        {
          headers: {
            'Cache-Control': 'public, max-age=30',
          },
        },
      );
    }
    const data: unknown = await res.json();
    const android = validateAndroidManifest(data);
    if (!android) {
      return NextResponse.json(
        { ok: false, android: null },
        {
          headers: {
            'Cache-Control': 'public, max-age=30',
          },
        },
      );
    }
    cachedPayload = { expiresAt: now + CACHE_TTL_MS, android };
    return NextResponse.json(
      { ok: true, android },
      {
        headers: {
          'Cache-Control': 'public, max-age=120, s-maxage=300',
        },
      },
    );
  } catch {
    return NextResponse.json(
      { ok: false, android: null },
      {
        headers: {
          'Cache-Control': 'public, max-age=30',
        },
      },
    );
  }
}
