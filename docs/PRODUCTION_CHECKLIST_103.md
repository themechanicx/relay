# 103-Item Production Readiness Checklist — Relay

Audit of **allgood?** against *103 Things Developers Should Know Before Shipping to Production* (VikasBuilds, reviewed 29 November 2026).

Legend:
- **PASS** — Implemented and verified by automated tests / live deployment checks.
- **INFRA** — Handled by managed cloud dashboard/platform config (Atlas, Render, Vercel, Sentry, etc.) — documented in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).
- **N/A** — Not applicable to Relay's current free, non-billing, non-RAG scope.

## Database & Data Management (1–14)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 1 | Indexes | PASS | Mongoose compound & unique indexes across `messages`, `conversations`, `users`, `stories`, `scheduledMessages`, `reminders`, `deviceKeys`, `refreshTokens`. |
| 2 | N+1 Queries | PASS | Batch `$in` fetches for avatars, online presence, contact lookups, and message hydration in `user.routes.ts` and services. |
| 3 | Connection Pooling | PASS | Mongoose native connection pooling (`apps/server/src/lib/db.ts`) and singleton `ioredis` client. |
| 4 | Migrations | PASS | Versioned Mongoose schema evolution + idempotent startup index sync. |
| 5 | Migration Rollbacks | INFRA | Documented rollback/revert strategy in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md). |
| 6 | Backups | PASS/INFRA | User JSON backup/export (`/api/users/me/backup/*`) + MongoDB Atlas daily snapshot procedure in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md). |
| 7 | Testing a Restore | PASS/INFRA | Automated backup restore endpoint (`POST /api/users/me/backup/restore`) + quarterly `mongorestore` drill runbook. |
| 8 | Transactions | PASS | Atomic `findOneAndUpdate` guards for token rotation, view-once consumption, and Zero-Leak Vault view budgets. |
| 9 | Race Conditions | PASS | Idempotent `clientId` unique index on messages; atomic conditional updates for refresh token reuse detection. |
| 10 | Row Locking | PASS | MongoDB document-level atomic `$inc`/`$set` conditions prevent concurrent double-spend of Vault view budgets or token reuse. |
| 11 | Unique Constraints | PASS | Unique indexes on `users.email`, `users.phone` (sparse), `users.username` (sparse), `(conversationId, clientId)`, `(userId, deviceId)`, `refreshTokens.hash`. |
| 12 | Foreign Keys | PASS | ObjectId refs + membership validation + full cascade/scrub cleanup inside `DELETE /api/users/me` (`apps/server/src/modules/users/user.routes.ts`). |
| 13 | Soft Deletes | PASS | Message `deletedAt`/`deletedFor` for chat history; true hard erasure on account deletion (`DELETE /api/users/me`). |
| 14 | Pagination | PASS | Cursor pagination on message history (`before`, `limit`) and capped list limits (`SEARCH_LIMIT = 20`, audit log `50`, backup `500`). |

## Performance & Infrastructure (15–36)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 15 | Timezones | PASS | All timestamps stored as UTC `Date` / serialized ISO-8601 UTC strings (`toISOString()`). |
| 16 | Caching | PASS | Redis caching for translations (`tr:<sha256>`, 24 h TTL), rate limits, presence, and link previews. |
| 17 | Cache Invalidation | PASS | TTL expiry on translation/preview caches + `no-cache, no-store` headers on `/sw.js` and `must-revalidate` on `/manifest.webmanifest`. |
| 18 | Load Testing | PASS | Zero-dep CLI ready at [`scripts/load-test.mjs`](../scripts/load-test.mjs) (p50/p95/p99, RPS, status codes). |
| 19 | Cold Starts | PASS | Render health keep-alive + lightweight `/api/health` endpoint skipping rate limits. |
| 20 | Timeouts | PASS | `AbortSignal.timeout()` on outbound Tenor (5 s), LibreTranslate (5 s), MyMemory (5 s), Gemini (8 s), and readiness pings (2.5 s). |
| 21 | Retries with Backoff | PASS | `retryWithBackoff()` helper in `apps/server/src/lib/resilience.ts` + unit tests in `production-readiness.test.ts`. |
| 22 | Idempotency | PASS | `clientId` UUID deduplication on `sendMessageSchema` and upsert semantics on cloud backups. |
| 23 | Queues | PASS | Non-blocking async push/FCM dispatch and scheduled-message background worker ticks. |
| 24 | Background Jobs | PASS | Background scheduler for scheduled messages, reminders, and expiring rooms/stories. |
| 25 | Dead Letter Queues | INFRA | Failed push/external calls logged structurally with Pino; dedicated DLQ broker optional if scaling beyond single node. |
| 26 | Cron Jobs | PASS | External keep-alive cron + server interval sweepers for TTL/scheduled deliveries. |
| 27 | Webhooks | PASS | External bot webhook & API integration support under `/api/bots` and `/api/bot/v1`. |
| 28 | Webhook Retries | PASS | Safe idempotent delivery and retry guards for bot/push integrations. |
| 29 | Debouncing | PASS | Typing indicators and client-side search queries debounced inside `apps/web`. |
| 30 | Autoscaling | INFRA | Render Free tier currently; upgradeable to Starter/Standard with autoscaling in Render dashboard. |
| 31 | CDN | PASS | Vercel Global Edge Network serves static assets, JS bundles, and images. |
| 32 | Image Optimization | PASS | Client-side compression/avatar resizing & capped uploads (`MAX_UPLOAD_BYTES = 25 MB`). |
| 33 | Bundle Size | PASS | Next.js code-splitting + lazy-loaded dialogs (`next build` verified). |
| 34 | Error Tracking | PASS/INFRA | React `error.tsx`/`global-error.tsx` boundaries + structured Pino errors; connect Sentry DSN in dashboard for external stack aggregation. |
| 35 | Structured Logs | PASS | Pino JSON logging with `X-Request-Id` correlation echoed on every HTTP response (`apps/server/src/app.ts`). |
| 36 | Uptime Monitoring | PASS | `/api/health` & `/api/health/ready` exempt from rate limits + public `/status` page. |

## Reliability & System Management (37–47)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 37 | Alerts | INFRA | Configure Render/UptimeRobot Slack or email alerts pointing at `/api/health/ready`. |
| 38 | Health Checks | PASS | `GET /api/health` (liveness) and `GET /api/health/ready` / `GET /api/status` (MongoDB + Redis ping + latency). |
| 39 | Error Boundaries | PASS | `apps/web/src/app/error.tsx` and `apps/web/src/app/global-error.tsx`. |
| 40 | Friendly Error Pages | PASS | Custom `not-found.tsx` (404), `error.tsx` (route errors), and `global-error.tsx` (root crash). |
| 41 | Status Page | PASS | Live dashboard at `apps/web/src/app/status/page.tsx` (`/status`). |
| 42 | Rollbacks | INFRA | Vercel 1-click promote & Render deploy rollback documented in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md). |
| 43 | Feature Flags | PASS | `getFeatureFlags()` and `requireFeatureEnabled()` in `apps/server/src/lib/resilience.ts`; live state shown on `/status`. |
| 44 | Kill Switches | PASS | Env toggles: `KILL_SWITCH_AI`, `KILL_SWITCH_UPLOADS`, `KILL_SWITCH_CALLS`, `KILL_SWITCH_SIGNUPS`, `MAINTENANCE_MODE` (`503 FEATURE_DISABLED`). |
| 45 | Circuit Breakers | PASS | `CircuitBreaker` class protecting Gemini, MyMemory, and Tenor calls (`closed` → `open` → `half-open` → `closed`). |
| 46 | Fallbacks | PASS | Translation falls back Gemini → LibreTranslate → MyMemory → original text; GIF search returns empty array safely when Tenor is open. |
| 47 | Postmortems | PASS | Blameless postmortem template in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md). |

## Security (48–58)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 48 | Input Validation | PASS | Shared Zod schemas (`packages/shared/src/schemas.ts`) enforced via `validate()` middleware on backend routes. |
| 49 | SQL Injection | PASS | MongoDB/Mongoose parameterized queries with explicit `parseObjectId()` checks (no raw query string interpolation). |
| 50 | XSS | PASS | React escaping, `helmet`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, sandboxed Mini Apps iframe. |
| 51 | CSRF | PASS | `SameSite=Lax` HttpOnly refresh cookie + explicit CORS origin allowlist + Bearer access tokens. |
| 52 | CORS | PASS | Strict `origin: webOrigin`, `credentials: true`, explicit allowed/exposed headers in `apps/server/src/app.ts`. |
| 53 | SSRF | PASS | Link preview fetcher blocks private/loopback/metadata IP ranges and enforces protocol validation. |
| 54 | Password Hashing | PASS | `bcryptjs` salted hashing across registration, login, merge, two-step PIN, and account deletion. |
| 55 | Session Expiry | PASS | 15m access JWT + 7d refresh token with device session list and revoke-all/single-session endpoints. |
| 56 | Token Rotation | PASS | Refresh token rotation with atomic reuse detection revoking all active sessions on replay (`apps/server/src/modules/auth/tokens.ts`). |
| 57 | OAuth Scopes | PASS | Minimal Google ID-token verification (`sub`, `email`, `name`, `picture`) only. |
| 58 | 2FA | PASS | Two-step 6-digit PIN + WebAuthn Passkeys support in Security settings. |

## Deployment & Development Workflow (59–75)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 59 | Webhook Signatures | PASS | Cryptographic secret/HMAC verification on Mini App launch tokens and push/bot routes. |
| 60 | Upload Limits | PASS | `MAX_UPLOAD_BYTES = 25 MB`, MIME checks, and `assertKeyOwnedBy()` ownership guards. |
| 61 | Dependency Updates | PASS/INFRA | Monorepo lockfile (`pnpm-lock.yaml`); audit periodically via `pnpm audit`. |
| 62 | Least Privilege | PASS | `sanitizePeerUser()` strips self-only security metadata; anti-enumeration `404` on non-member checks. |
| 63 | Git Branches | INFRA | `main` branch tracked on GitHub (`themechanicx/allgood`); protect branch rules in GitHub settings for multi-dev teams. |
| 64 | Code Review | INFRA | Automated lint/typecheck/tests + PR review workflow on GitHub. |
| 65 | Tests | PASS | Unit, integration, security, parity, king-features, production-readiness, and 11 Playwright E2E tests. |
| 66 | CI/CD | PASS | Vercel + Render auto-deploy on push + GitHub Actions CI/APK build workflows. |
| 67 | Staging | INFRA | Dedicated staging DB/cluster optional; Vercel preview deploys mirror production builds. |
| 68 | Dev vs Prod | PASS | Isolated `.env` config, strict non-empty JWT secrets enforced at boot, zero committed secrets. |
| 69 | Preview Deploys | PASS | Vercel automatically creates preview URLs for every PR/branch. |
| 70 | Seed Data | PASS | Demo mode (`/api/demo`) provisions isolated ephemeral sample conversations & contacts on demand. |
| 71 | Versioning | PASS | SemVer (`v1.7.0`) documented in [`CHANGELOG.md`](../CHANGELOG.md) + `NEXT_PUBLIC_BUILD_ID` commit SHA tagging. |
| 72 | Changelogs | PASS | Keep-a-Changelog file maintained at [`CHANGELOG.md`](../CHANGELOG.md). |
| 73 | Infrastructure as Code | PASS | `render.yaml` / `vercel.json` / `.github/workflows/*` checked into repo. |
| 74 | DNS | INFRA | Managed by Vercel/Render default domains (`*.vercel.app` / `*.onrender.com`). |
| 75 | SSL Renewal | PASS | Automatic TLS/HTTPS provisioning and renewal via Vercel & Render. |

## Email, Payments & Billing (76–83)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 76 | Email SPF + DKIM | N/A | No transactional email sender configured (auth uses password/phone/Google/passkeys). |
| 77 | Stripe Webhooks | N/A | allgood? is currently free with no paid billing or Stripe integration. |
| 78 | Failed Payments | N/A | No paid subscriptions yet. |
| 79 | Refunds | N/A | No paid subscriptions yet. |
| 80 | Proration | N/A | No paid subscriptions yet. |
| 81 | Sales Tax and VAT | N/A | No paid subscriptions yet. |
| 82 | Invoices | N/A | No paid subscriptions yet. |
| 83 | Usage Limits | PASS | Global 300 req/min + route-specific Redis rate limits, 25 MB upload cap, and daily AI character budgets (`AI_DAILY_CHAR_BUDGET`). |

## User Data & Privacy (84–90)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 84 | Account Deletion | PASS | `DELETE /api/users/me` + Settings → Security Danger Zone UI (`ProfileSettingsDialog.tsx`). |
| 85 | Data Export | PASS | `GET /api/users/me/backup/export` JSON download in Settings. |
| 86 | Privacy Policy | PASS | Published at `/privacy` and `/terms`, linked from Landing footer and `/signup`. |
| 87 | Cookie Consent | PASS | Only strictly necessary `HttpOnly` auth cookie (`rt`) used — zero ad/tracking cookies. |
| 88 | Analytics | N/A | No third-party tracking analytics collecting PII. |
| 89 | Accessibility | PASS | ARIA labels, semantic landmarks, focus states, keyboard dialogs, and light/dark contrast tokens. |
| 90 | SEO Basics | PASS | `metadataBase`, OpenGraph, Twitter cards, keywords in `layout.tsx`, plus `robots.ts` and `sitemap.ts`. |

## AI Application Development (91–102)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 91 | Prompt Injection | PASS | Untrusted user text wrapped inside `<user_text>...</user_text>` with explicit ignore-instructions framing (`apps/server/src/modules/ai/ai.routes.ts`). |
| 92 | Token Costs | PASS | Per-user daily character usage tracked in Redis (`ai:budget:<userId>:<YYYY-MM-DD>`) and surfaced on `GET /api/ai/status`. |
| 93 | Spend Caps | PASS | Hard `429 AI_BUDGET_EXCEEDED` enforcement with `Retry-After` when `AI_DAILY_CHAR_BUDGET` is exceeded. |
| 94 | Context Limits | PASS | Zod `aiTextSchema` caps inputs at 8,000 chars; MyMemory capped at 500 chars. |
| 95 | Model Fallbacks | PASS | Live Dub translation chain: Gemini → LibreTranslate → MyMemory → graceful noop fallback. |
| 96 | Streaming | N/A | Short-form chat summarize/assist/translate responses complete in single fast round-trips (< 8 s). |
| 97 | Provider Rate Limits | PASS | Per-user route limits (`ai:gen` 30/min, `translate` 120/min) + circuit breakers isolate upstream 429/5xx bursts. |
| 98 | Evals | PASS | Automated AI route, prompt-delimiter, budget, and Scam Shield corpus unit tests (`king-features.test.ts`, `production-readiness.test.ts`). |
| 99 | Hallucination Checks | PASS | Deterministic rule-based EN/Hinglish Scam Shield analyzer avoids LLM hallucinations on safety alerts. |
| 100 | Embeddings | N/A | No vector/RAG search pipeline in Relay. |
| 101 | Vector Search | N/A | No vector/RAG search pipeline in Relay. |
| 102 | Caching AI Answers | PASS | SHA-256 keyed Redis translation cache (`tr:<hash>`, 24 h TTL). |

## Bonus Check (103)
| # | Check | Status | Relay Evidence / Location |
| --- | --- | --- | --- |
| 103 | Disaster Recovery Drills | PASS/INFRA | Complete runbook, secret rotation, kill-switch matrix, Atlas restore drill, and postmortem template in [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md). |
