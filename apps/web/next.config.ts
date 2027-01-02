import type { NextConfig } from 'next';

const serverUrl = (process.env.SERVER_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const buildId =
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
  process.env.GITHUB_SHA?.slice(0, 12) ||
  `local-${Date.now()}`;

const isProd = process.env.NODE_ENV === 'production';
const allowLocalOrigins =
  !process.env.VERCEL &&
  (!isProd ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(process.env.SERVER_URL ?? '') ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(process.env.NEXT_PUBLIC_SOCKET_URL ?? ''));

const cspDirectives = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://accounts.google.com",
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' https://relay-server-dq37.onrender.com wss://relay-server-dq37.onrender.com https://accounts.google.com https: wss: data: blob:${
    allowLocalOrigins ? ' http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*' : ''
  }`,
  "frame-src 'self' https://accounts.google.com blob: https:",
  "frame-ancestors 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  ...(allowLocalOrigins ? [] : ['upgrade-insecure-requests']),
].join('; ');

const nextConfig: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ['@chat/shared'],
  // Note: Next.js 15.5.x experimental.sri causes SHA-256 mismatch on webpack chunks under Vercel edge delivery,
  // blocking JS hydration in browsers. Rely on strict CSP + HSTS + immutable hashed chunk URLs instead.
  env: {
    NEXT_PUBLIC_BUILD_ID: buildId,
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: cspDirectives,
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(self), microphone=(self), display-capture=(self), geolocation=(self), payment=(), usb=()',
          },
          ...(isProd
            ? [
                {
                  key: 'Strict-Transport-Security',
                  value: 'max-age=31536000; includeSubDomains',
                },
              ]
            : []),
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      // Scope COOP popup isolation to interactive/auth routes that use Google Identity popups,
      // avoiding unnecessary cross-origin browsing-context swaps on public landing pages.
      ...['/login', '/signup', '/auth/:path*', '/chat/:path*'].map((source) => ({
        source,
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
        ],
      })),
      {
        source: '/sw.js',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, no-store, must-revalidate',
          },
          {
            key: 'Service-Worker-Allowed',
            value: '/',
          },
        ],
      },
      {
        source: '/manifest.webmanifest',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, must-revalidate',
          },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${serverUrl}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
