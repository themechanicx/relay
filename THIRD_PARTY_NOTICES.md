# Third-Party Software Notices

This file is generated automatically by [`scripts/compliance/generate-license-inventory.mjs`](scripts/compliance/generate-license-inventory.mjs) from actual installed workspace packages and manifests.

## Ownership Separation
- **AllGood-owned code and brand assets:** Covered by the root [`LICENSE`](LICENSE) (Proprietary, Copyright (c) 2027 Mohidul Alom Laskar (AllGood), All Rights Reserved). AllGood makes **no** claim of exclusive ownership over any third-party component listed below.
- **Third-party code, SDKs, fonts, and icons:** Remain the property of their respective copyright holders and are licensed strictly under their upstream license terms.

## Summary
| Scope | Total | Permissive | Weak Copyleft | Strong Copyleft | Unknown / Special Review |
| --- | ---: | ---: | ---: | ---: | ---: |
| Monorepo (pnpm workspace) | 526 | 522 | 4 | 0 | 0 |
| Desktop (Electron / npm) | 364 | 364 | 0 | 0 | 0 |
| Android (Gradle direct) | 9 | 6 | 1 | 0 | 2 |
| **Combined** | **899** | **892** | **5** | **0** | **2** |

> Structured machine-readable output: [`docs/compliance/license-inventory.json`](docs/compliance/license-inventory.json).

## Flagged Licenses (Copyleft, Missing, or Special Terms)
| Ecosystem | Package | Version | License | Category |
| --- | --- | --- | --- | --- |
| npm/pnpm | `caniuse-lite` | `1.0.30001835` | CC-BY-4.0 | weakCopyleft |
| npm/pnpm | `lightningcss` | `1.33.0` | MPL-2.0 | weakCopyleft |
| npm/pnpm | `lightningcss-win32-x64-msvc` | `1.33.0` | MPL-2.0 | weakCopyleft |
| npm/pnpm | `web-push` | `4.0.0` | MPL-2.0 | weakCopyleft |
| android/gradle | `com.google.firebase:firebase-bom:33.7.0` | `33.7.0` | Apache-2.0 (Proprietary Google Play Services runtime notes apply) | unknownOrUnclear |
| android/gradle | `com.google.firebase:firebase-messaging-ktx` | `bom-managed` | Apache-2.0 (Proprietary Google Play Services runtime notes apply) | unknownOrUnclear |
| android/gradle | `junit:junit:4.13.2` | `4.13.2` | EPL-1.0 | weakCopyleft |

## Fonts, Icons & Bundled Third-Party Assets
| Component | Location | License | Owner |
| --- | --- | --- | --- |
| Inter font (via next/font/google) | `apps/web/src/app/layout.tsx` | OFL-1.1 | Rasmus Andersson / Google Fonts |
| Lucide icons (lucide-react) | `apps/web/package.json` | ISC | Lucide Contributors |
| Electron runtime binaries | `desktop/package.json (electron ^33.2.0)` | MIT (plus Chromium/Node bundled third-party notices) | OpenJS Foundation / Electron Contributors |

## AllGood-Owned Brand & Media Assets
- `apps/web/public/allgood-logo-dark.svg`
- `apps/web/public/allgood-logo-light.svg`
- `apps/web/public/favicon.ico`
- `apps/web/public/icon-192.png`
- `apps/web/public/icon-512.png`
- `apps/web/public/icon-maskable-512.png`
- `apps/web/public/icon.svg`
- `apps/web/public/sounds/relay-notification.wav`
- `apps/web/public/sounds/relay-ringtone.wav`
- `desktop/assets/icon.png`
- `desktop/assets/relay_call_ringtone.wav`
- `desktop/assets/relay_notification.wav`
- `apps/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png`
- `apps/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png`
- `apps/android/app/src/main/res/raw/relay_call_ringtone.wav`
- `apps/android/app/src/main/res/raw/relay_notification.wav`

## Direct Dependencies Across Workspaces
| Workspace | Package | Range | Type |
| --- | --- | --- | --- |
| root/npm | `@eslint/js` | `^9.18.0` | dev |
| root/npm | `eslint` | `^9.18.0` | dev |
| root/npm | `prettier` | `^3.4.2` | dev |
| root/npm | `typescript` | `^5.7.3` | dev |
| root/npm | `typescript-eslint` | `^8.20.0` | dev |
| root/npm | `vitest` | `^3.0.4` | dev |
| server/npm | `@aws-sdk/client-s3` | `^3.1197.0` | runtime |
| server/npm | `@aws-sdk/s3-request-presigner` | `^3.1197.0` | runtime |
| server/npm | `@socket.io/redis-adapter` | `^8.3.0` | runtime |
| server/npm | `bcryptjs` | `2.4.3` | runtime |
| server/npm | `cookie-parser` | `^1.4.7` | runtime |
| server/npm | `cors` | `^2.8.5` | runtime |
| server/npm | `dotenv` | `^16.4.7` | runtime |
| server/npm | `express` | `^4.21.2` | runtime |
| server/npm | `helmet` | `^8.0.0` | runtime |
| server/npm | `ioredis` | `^5.4.2` | runtime |
| server/npm | `jsonwebtoken` | `9.0.2` | runtime |
| server/npm | `mongoose` | `^8.24.15` | runtime |
| server/npm | `pino` | `^9.6.0` | runtime |
| server/npm | `pino-http` | `^10.4.0` | runtime |
| server/npm | `socket.io` | `^4.8.4` | runtime |
| server/npm | `web-push` | `^4.0.0` | runtime |
| server/npm | `zod` | `^3.24.0` | runtime |
| server/npm | `@types/bcryptjs` | `2.4.6` | dev |
| server/npm | `@types/cookie-parser` | `^1.4.8` | dev |
| server/npm | `@types/cors` | `^2.8.17` | dev |
| server/npm | `@types/express` | `^4.17.21` | dev |
| server/npm | `@types/jsonwebtoken` | `9.0.7` | dev |
| server/npm | `@types/node` | `^22.10.5` | dev |
| server/npm | `@types/supertest` | `^6.0.2` | dev |
| server/npm | `@types/web-push` | `^3.6.4` | dev |
| server/npm | `ioredis-mock` | `^8.9.0` | dev |
| server/npm | `mongodb-memory-server` | `^10.1.4` | dev |
| server/npm | `socket.io-client` | `^4.8.4` | dev |
| server/npm | `supertest` | `^7.0.0` | dev |
| server/npm | `tsx` | `^4.19.2` | dev |
| server/npm | `typescript` | `^5.7.3` | dev |
| server/npm | `vitest` | `^3.0.4` | dev |
| web/npm | `@radix-ui/react-avatar` | `^1.1.3` | runtime |
| web/npm | `@radix-ui/react-dialog` | `^1.1.6` | runtime |
| web/npm | `@radix-ui/react-dropdown-menu` | `^2.1.6` | runtime |
| web/npm | `@radix-ui/react-slot` | `^1.1.2` | runtime |
| web/npm | `@radix-ui/react-tooltip` | `^1.1.8` | runtime |
| web/npm | `@tanstack/react-query` | `^5.66.0` | runtime |
| web/npm | `class-variance-authority` | `^0.7.1` | runtime |
| web/npm | `clsx` | `^2.1.1` | runtime |
| web/npm | `lucide-react` | `^0.475.0` | runtime |
| web/npm | `next` | `^15.2.0` | runtime |
| web/npm | `next-themes` | `^0.4.4` | runtime |
| web/npm | `qrcode` | `^1.5.4` | runtime |
| web/npm | `react` | `^19.0.0` | runtime |
| web/npm | `react-dom` | `^19.0.0` | runtime |
| web/npm | `socket.io-client` | `^4.8.1` | runtime |
| web/npm | `sonner` | `^2.0.1` | runtime |
| web/npm | `tailwind-merge` | `^3.0.2` | runtime |
| web/npm | `zustand` | `^5.0.3` | runtime |
| web/npm | `@playwright/test` | `^1.66.1` | dev |
| web/npm | `@tailwindcss/postcss` | `^4.0.0` | dev |
| web/npm | `@types/node` | `^22.10.5` | dev |
| web/npm | `@types/qrcode` | `^1.5.6` | dev |
| web/npm | `@types/react` | `^19.0.10` | dev |
| web/npm | `@types/react-dom` | `^19.0.4` | dev |
| web/npm | `tailwindcss` | `^4.0.0` | dev |
| web/npm | `typescript` | `^5.7.3` | dev |
| web/npm | `vitest` | `^3.0.4` | dev |
| shared/npm | `zod` | `^3.24.0` | runtime |
| shared/npm | `typescript` | `^5.7.0` | dev |
| shared/npm | `vitest` | `^3.0.0` | dev |
| desktop/npm | `electron-updater` | `^6.8.11` | runtime |
| desktop/npm | `electron` | `^33.2.0` | dev |
| desktop/npm | `electron-builder` | `^25.1.8` | dev |

## Android Direct Dependencies (Gradle)
| Coordinate | Version | Upstream License / Notes |
| --- | --- | --- |
| `androidx.activity:activity-ktx:1.9.3` | `1.9.3` | Apache-2.0 |
| `androidx.appcompat:appcompat:1.7.0` | `1.7.0` | Apache-2.0 |
| `androidx.browser:browser:1.8.0` | `1.8.0` | Apache-2.0 |
| `androidx.core:core-ktx:1.15.0` | `1.15.0` | Apache-2.0 |
| `androidx.webkit:webkit:1.12.1` | `1.12.1` | Apache-2.0 |
| `com.google.android.material:material:1.12.0` | `1.12.0` | Apache-2.0 |
| `com.google.firebase:firebase-bom:33.7.0` | `33.7.0` | Apache-2.0 (Proprietary Google Play Services runtime notes apply) |
| `com.google.firebase:firebase-messaging-ktx` | `bom-managed` | Apache-2.0 (Proprietary Google Play Services runtime notes apply) |
| `junit:junit:4.13.2` | `4.13.2` | EPL-1.0 |

## Regeneration & Verification
```bash
node scripts/compliance/generate-license-inventory.mjs
node scripts/compliance/generate-license-inventory.mjs --check
```

> Note: Android transitive Maven dependency resolution inside Gradle cache requires network/Gradle license plugin tooling for exhaustive offline JAR-level notices. Direct Android artifacts above are parsed directly from `apps/android/app/build.gradle.kts`.
