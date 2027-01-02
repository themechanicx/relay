# AllGood v1.2.3 — Release Security & Zero-Cost Distribution Guide

This runbook documents the ₹0 cross-platform release security architecture implemented for **allgood?** (`themechanicx/allgood`). No paid certificates, subscriptions, or hosted services are required to run this pipeline.

> **Important status note:** All `v1.2.3` workflow upgrades, signing verifiers, license compliance artifacts, and security tests are implemented locally on `main`. Live GitHub Actions build provenance attestations (`gh attestation verify`) and keyless Sigstore Cosign bundles (`SHA256SUMS.txt.sigstore.json`) will only be produced and become verifiable after the repository owner pushes and tags `v1.2.3` to execute `.github/workflows/release.yml`.

---

## Status Matrix

| Area | Status | Notes |
| --- | --- | --- |
| Windows PE metadata & SHA-256 Authenticode config (`signtoolOptions`) | **CI-READY / OWNER-DEPENDENT** | Configured in `desktop/package.json` + `verify-windows-signature.ps1`; requires `WIN_CSC_LINK` & `WIN_CSC_KEY_PASSWORD` certificate secret (no free public-trust Authenticode cert without SignPath OSS approval). |
| Android APK release signing (v2 + v3, key continuity, R8, no debug fallback) | **CI-READY** | Existing keystore (`4c9f6d06...`) preserved in GitHub Secrets; `verify-android-apk.mjs` verifies v2+v3, cert SHA-256, version, and forbidden permissions. |
| Unified `SHA256SUMS.txt` & `verify-release-integrity.mjs` | **COMPLETE** | Implemented and tested locally (rejects missing, zero-byte, and tampered artifacts). |
| GitHub Artifact Provenance (`actions/attest-build-provenance@v4.2.2`) | **CI-READY** | Pinned to SHA `4d101475d8b20a2381f78447822ac1eab6504dd8`, least-privilege permissions, separate verification job. Actual attestation generated only during real CI tag run. |
| Keyless Cosign OIDC (`sigstore/cosign-installer@v4.1.4`) | **CI-READY** | Pinned to SHA `881c63bd87e38389154debd8331404ce7ca8a3ab`, signs `SHA256SUMS.txt` -> `SHA256SUMS.txt.sigstore.json`, verified in separate job against exact workflow & tag ref identity. |
| WinGet hash sync script & stale-hash guard | **COMPLETE** | `sync-winget-manifest.mjs` + `winget validate` pass; final `InstallerSha256` awaits published `v1.2.3` CI release. |
| Root `LICENSE` & `THIRD_PARTY_NOTICES.md` | **COMPLETE** | Proprietary root `LICENSE` confirmed (`Copyright (c) 2027 Mohidul Alom Laskar (AllGood)`, All Rights Reserved); actual dependency inventory generated (`docs/compliance/license-inventory.json`). |
| Automated release-security test suite | **COMPLETE** | `pnpm test:release-security` covers Cosign policy, Sigstore bundle schema, SHA pinning, checksums, Android verifier, Windows verifier, WinGet guard, license inventory, and version parity. |

---

## Release Pipeline Topology (`.github/workflows/release.yml`)

Six strictly separated jobs with top-level `permissions: {}`:

1. **`validate-release`** (`contents: read`): verifies `vMAJOR.MINOR.PATCH` tag, parity across `desktop/package.json`, `apps/android/app/build.gradle.kts`, `apps/web/src/lib/downloads.ts`, and `packaging/winget/.../AllGood.AllGood.yaml`, and blocks overwriting any published GitHub Release.
2. **`build-android`** (`contents: read`): fails closed if `ANDROID_KEYSTORE_*` secrets (or legacy `RELAY_KEYSTORE_*` fallback) are missing — zero debug fallback, enforced both in CI and by Gradle's `taskGraph.whenReady` guard. Preserves the existing production keystore (`C:\Users\sr815\.allgood-signing\allgood-release.jks`, alias `allgood`, RSA-2048, valid `2026-12-31` to `2051-12-25`, SHA-256 `4C:9F:6D:06:67:96:1A:7F:FC:DC:E9:00:BA:FA:48:AB:6E:89:04:E5:CF:D7:9B:C3:7E:28:3F:A5:35:C5:1E:AD`). Runs unit tests + R8 release build with v2+v3 signing, cleans keystore with `trap` + `if: always()`, and executes `scripts/release/verify-android-apk.mjs --require-release-signature --expected-cert-sha256 4c9f6d06...`.
3. **`build-desktop`** (`contents: read`): matrix across `windows-latest`, `macos-latest`, `ubuntu-latest` on Node 22. On Windows:
   - If `WIN_CSC_LINK` is set, requires `WIN_CSC_KEY_PASSWORD`, signs both `AllGood-Windows-Setup.exe` and `AllGood-Windows-Portable.exe` with SHA-256 + RFC 3161 timestamping (`http://timestamp.digicert.com`), and enforces `verify-windows-signature.ps1 -RequireValid -RequireTimestamp` (plus `-ExpectedPublisher` if `vars.WIN_EXPECTED_PUBLISHER` is set).
   - If `WIN_CSC_LINK` is unset, builds unsigned installers and runs `verify-windows-signature.ps1 -AllowUnsignedDev -WriteStatusFile desktop/release-assets/windows-signing-status.json` so unsigned outputs are explicitly labeled.
4. **`checksums-attest-and-sign`** (`contents: read`, `id-token: write`, `attestations: write`): generates `SHA256SUMS.txt` **after** all signing steps, creates GitHub provenance attestations via `actions/attest-build-provenance@v4.2.2`, and signs `SHA256SUMS.txt` with keyless Cosign OIDC (`cosign sign-blob --bundle SHA256SUMS.txt.sigstore.json --yes`).
5. **`verify-release-bundle`** (`contents: read`, `attestations: read`): independent job that re-verifies `SHA256SUMS.txt`, runs `cosign verify-blob` pinned to `https://token.actions.githubusercontent.com` and `https://github.com/themechanicx/allgood/.github/workflows/release.yml@<ref>`, and runs `gh attestation verify` against every canonical binary + `SHA256SUMS.txt`.
6. **`publish-release`** (`contents: write`): refuses to overwrite an existing tag and publishes all 8 canonical artifacts (`AllGood-Android.apk`, `AllGood-Windows-Setup.exe`, `AllGood-Windows-Portable.exe`, `AllGood-Linux.AppImage`, `AllGood-macOS.dmg`, `AllGood-macOS.zip`, `SHA256SUMS.txt`, `SHA256SUMS.txt.sigstore.json`) plus updater manifests.

---

## Independent Verification Commands

### Windows Authenticode & PE Metadata
```powershell
# For a signed release binary:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/verify-windows-signature.ps1 `
  -Paths desktop/dist/AllGood-Windows-Setup.exe,desktop/dist/AllGood-Windows-Portable.exe `
  -RequireValid -RequireTimestamp

# For an unsigned local development build:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/verify-windows-signature.ps1 `
  -Paths desktop/dist/AllGood-Windows-Setup.exe,desktop/dist/AllGood-Windows-Portable.exe `
  -AllowUnsignedDev
```

### Android APK (v2 + v3, Key Continuity, Permissions)
```bash
node scripts/release/verify-android-apk.mjs \
  --apk AllGood-Android.apk \
  --require-release-signature \
  --expected-cert-sha256 4c9f6d0667961a7ffcdce900bafa48ab6e8904e5cfd79bc37e283fa535c51ead \
  --expected-version-code 6 \
  --expected-version-name 1.2.3 \
  --forbid-permissions android.permission.SYSTEM_ALERT_WINDOW
```

### GitHub Build Provenance (After CI Publishes `v1.2.3`)
```bash
gh attestation verify AllGood-Windows-Setup.exe -R themechanicx/allgood --signer-workflow themechanicx/allgood/.github/workflows/release.yml
gh attestation verify AllGood-Android.apk -R themechanicx/allgood --signer-workflow themechanicx/allgood/.github/workflows/release.yml
gh attestation verify AllGood-Linux.AppImage -R themechanicx/allgood --signer-workflow themechanicx/allgood/.github/workflows/release.yml
```

### Keyless Cosign Bundle Verification (After CI Publishes `v1.2.3`)
```bash
cosign verify-blob SHA256SUMS.txt \
  --bundle SHA256SUMS.txt.sigstore.json \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  --certificate-identity "https://github.com/themechanicx/allgood/.github/workflows/release.yml@refs/tags/v1.2.3"
```

### WinGet Sync & Guard (After CI Publishes `v1.2.3`)
```bash
node scripts/release/sync-winget-manifest.mjs --from-release v1.2.3 --validate
node scripts/release/sync-winget-manifest.mjs --check-guard --manifest-dir packaging/winget/manifests/a/AllGood/AllGood/1.2.3
```

### License Inventory & Third-Party Notices
```bash
node scripts/compliance/generate-license-inventory.mjs
node scripts/compliance/generate-license-inventory.mjs --check
```

---

## Distribution & False-Positive Submission References (Manual Only)

- **Obtainium** (`com.relay.messenger`): Track `https://github.com/themechanicx/allgood` with regex `AllGood-Android\.apk`.
- **VirusTotal** (manual upload after `v1.2.3` publish): https://www.virustotal.com/gui/home/upload
- **Google Play Protect false-positive appeal:** https://support.google.com/googleplay/android-developer/contact/protectappeals
- **Microsoft Security Intelligence (WDSI) — submit both Windows EXEs:** https://www.microsoft.com/en-us/wdsi/filesubmission
- **SignPath Foundation (free OSS code signing):** https://signpath.org/about/ *(requires owner to replace draft `LICENSE` with an OSI-approved license and publish a code-signing policy)*
- **IzzyOnDroid / F-Droid / Flathub:** Blocked until owner chooses an OSI-approved license; main F-Droid also excludes proprietary Firebase Messaging (`firebase-messaging-ktx`).
- **macOS (unsigned / not notarized):** Automatic in-app updates are disabled (`desktop/src/updater-policy.cjs`). Recommend installing the **AllGood Web App (PWA)** on macOS.

---

## Remaining Owner Decisions / External Dependencies

1. **Root `LICENSE` (Complete — Proprietary):** Confirmed `Copyright (c) 2027 Mohidul Alom Laskar (AllGood)` in [`LICENSE`](../LICENSE). Replace with an OSI-approved license only if you later decide to pursue SignPath Foundation, IzzyOnDroid, or Flathub.
2. **Windows Authenticode certificate:** Supply `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, and optionally `vars.WIN_EXPECTED_PUBLISHER` in GitHub Secrets/Variables (or apply to SignPath Foundation after adopting an OSI license).
3. **Publish `v1.2.3` when ready:** Push `main` and annotated tag `v1.2.3` to execute `.github/workflows/release.yml`, generate real provenance attestations + Cosign bundle, and run `sync-winget-manifest.mjs --from-release v1.2.3 --validate`.
