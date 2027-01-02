# AllGood v1.2.3 — Release Security & Zero-Cost Distribution Guide

This runbook documents the ₹0 cross-platform download security hardening implemented for **allgood?** (`themechanicx/allgood`). No paid code-signing certificates, Apple Developer accounts, or hosted build services are required.

> **Important status note:** All `v1.2.3` workflow hardenings live locally until committed, pushed, and tagged by the repository owner. GitHub Actions build provenance attestations (`gh attestation verify`) and keyless Sigstore Cosign bundles (`SHA256SUMS.txt.sigstore.json`) are **not live** on the existing `v1.2.2` release and will only become verifiable after a GitHub Actions run executes `.github/workflows/release.yml` for a new tag (e.g., `v1.2.3`).

---

## Track A — Cryptographic Integrity & Release Pipeline

### Unified `SHA256SUMS.txt`
- Generated deterministically by [`scripts/release/generate-checksums.mjs`](../scripts/release/generate-checksums.mjs).
- Covers all 6 canonical binaries:
  - `AllGood-Android.apk`
  - `AllGood-Windows-Setup.exe`
  - `AllGood-Windows-Portable.exe`
  - `AllGood-Linux.AppImage`
  - `AllGood-macOS.dmg`
  - `AllGood-macOS.zip`
- Refuses to write a checksum for any missing or 0-byte artifact, writes standard GNU format (`<sha256>  <filename>\n`), and immediately self-verifies before exiting 0.
- The CI release job also runs `sha256sum -c SHA256SUMS.txt` before attestation and publication.

### GitHub Build Provenance Attestations
- `.github/workflows/release.yml`, `.github/workflows/android-apk.yml`, and `.github/workflows/desktop-app.yml` use `actions/attest-build-provenance` pinned to full commit SHA with least-privilege job permissions:
  - `id-token: write`
  - `attestations: write`
  - `contents: write` only on the publish job (`contents: read` on all build/validation jobs).
- Once a release is published by `.github/workflows/release.yml`, users can verify provenance via GitHub CLI:
  ```bash
  gh attestation verify AllGood-Windows-Setup.exe -R themechanicx/allgood
  gh attestation verify AllGood-Android.apk -R themechanicx/allgood
  gh attestation verify AllGood-Linux.AppImage -R themechanicx/allgood
  ```

### Keyless Sigstore Cosign Signing
- `.github/workflows/release.yml` signs `SHA256SUMS.txt` using free GitHub OIDC keyless Sigstore Cosign (zero long-lived private keys stored in GitHub Secrets):
  ```bash
  cosign verify-blob \
    --bundle SHA256SUMS.txt.sigstore.json \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-identity-regexp '^https://github\.com/themechanicx/allgood/\.github/workflows/release\.yml@refs/(tags/v|heads/)' \
    SHA256SUMS.txt
  ```

### CI Hardening Summary
- All GitHub Actions (`uses:`) across `ci.yml`, `android-apk.yml`, `desktop-app.yml`, and `release.yml` are pinned to verified 40-character commit SHAs.
- Desktop CI aligned to Node 22.
- Top-level `permissions: {}` on release workflows with per-job least privilege.
- Silent Android debug-sign fallback removed: release builds fail closed if any of `RELAY_KEYSTORE_B64`, `RELAY_KEYSTORE_PASSWORD`, `RELAY_KEY_ALIAS`, or `RELAY_KEY_PASSWORD` is missing.
- Ordinary pushes to `main` build and verify artifacts only; release creation is restricted to authorized `vMAJOR.MINOR.PATCH` tags (or explicit `workflow_dispatch` with non-clobbering asset checks).
- Existing published releases are immutable in CI (refuses to overwrite existing tags or assets).

---

## Track B — Android Security & Alternative Distribution

### Signing & Key Continuity (Do Not Replace)
- Existing live `v1.2.2` release signing certificate SHA-256:
  `4c9f6d0667961a7ffcdce900bafa48ab6e8904e5cfd79bc37e283fa535c51ead`
- `apps/android/app/build.gradle.kts` preserves the exact same `RELAY_KEYSTORE_*` GitHub Secrets and enables **APK Signature Scheme v2 + v3** (`enableV1Signing = false`, `enableV2Signing = true`, `enableV3Signing = true`), which is upgrade-compatible with existing `v1.2.2` installs on Android 8+ (`minSdk = 26`).
- Permissions minimized: removed unused `SYSTEM_ALERT_WINDOW`, removed automatic first-launch `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` prompt (moved to user-initiated Settings → Fix permissions).
- R8 minification & resource shrinking enabled (`isMinifyEnabled = true`, `isShrinkResources = true`) with explicit keep rules in `apps/android/app/proguard-rules.pro` for `@JavascriptInterface`, `MainActivity$RelayJsBridge`, manifest components, `androidx.webkit`, and Firebase Messaging.
- Legacy `themechanicx/relay` updater allowlist removed from `AppUpdater.kt` and `apps/web/src/app/app-version/route.ts`.

### Obtainium Configuration (Ready to Import)
Users can track GitHub Releases directly in Obtainium with the following config:
```json
{
  "id": "com.relay.messenger",
  "url": "https://github.com/themechanicx/allgood",
  "author": "themechanicx",
  "name": "allgood?",
  "preferredApkIndex": 0,
  "additionalSettings": "{\"apkFilterRegEx\":\"AllGood-Android\\\\.apk\",\"includePrereleases\":false,\"verifyLatestTag\":false}"
}
```

### IzzyOnDroid & F-Droid Eligibility Assessment
Do **not** claim acceptance in either catalog yet. Current status:
1. **Blocker — Missing root `LICENSE` file:** `themechanicx/allgood` currently has no root OSI-approved `LICENSE` file. Both IzzyOnDroid and F-Droid require an explicit open-source license chosen and committed by the repository owner.
2. **Blocker for main F-Droid — Proprietary Firebase SDK:** `apps/android/app/build.gradle.kts` depends on `com.google.firebase:firebase-messaging-ktx` (Google Play Services / Firebase). Main F-Droid prohibits non-free push SDKs; eligibility requires either a FOSS Gradle flavor without Firebase (using SSE/UnifiedPush only) or submitting only to IzzyOnDroid (which accepts GitHub-built APKs with documented Anti-Features such as `NonFreeDep` / `NonFreeNet`).
3. **Suggested Fastlane metadata layout** (add once license is chosen):
   - `fastlane/metadata/android/en-US/title.txt`
   - `fastlane/metadata/android/en-US/short_description.txt`
   - `fastlane/metadata/android/en-US/full_description.txt`
   - `fastlane/metadata/android/en-US/changelogs/6.txt`

### VirusTotal & Google Play Protect False-Positive Appeal
- **VirusTotal upload (manual):** https://www.virustotal.com/gui/home/upload
  - Upload the final CI-built `AllGood-Android.apk` after publishing `v1.2.3`.
- **Google Play Protect False-Positive Appeal (manual):** https://support.google.com/googleplay/android-developer/contact/protectappeals
  - Required details to prepare:
    - Package ID: `com.relay.messenger`
    - Release tag & download URL: `https://github.com/themechanicx/allgood/releases/tag/v1.2.3`
    - APK SHA-256 (from published `SHA256SUMS.txt`)
    - Signing certificate SHA-256: `4c9f6d0667961a7ffcdce900bafa48ab6e8904e5cfd79bc37e283fa535c51ead`
    - Public source repository URL: `https://github.com/themechanicx/allgood`
- Never encourage users to disable Play Protect globally.

---

## Track C — Windows Security & Distribution

### PE Metadata & Signing Status
- `desktop/package.json` configures `author` (`AllGood`), `copyright` (`Copyright © 2027 AllGood`), `productName` (`AllGood`), `description`, and `win.signAndEditExecutable: true` so `rcedit` embeds PE version metadata even with `CSC_IDENTITY_AUTO_DISCOVERY=false`.
- **Authenticode status remains `NotSigned`** until a valid code-signing certificate is used. Windows SmartScreen warnings may still appear until reputation or SignPath signing is established.

### Microsoft Security Intelligence (WDSI) Submission
Submit **both** published Windows binaries manually under the **"Software developer"** track at:
- https://www.microsoft.com/en-us/wdsi/filesubmission
- Files to submit after `v1.2.3` is published:
  1. `AllGood-Windows-Setup.exe`
  2. `AllGood-Windows-Portable.exe`
- Include the published GitHub Release URL, SHA-256 from `SHA256SUMS.txt`, and public repo link.

### WinGet Manifests
- Prepared locally in [`packaging/winget/manifests/a/AllGood/AllGood/1.2.3/`](../packaging/winget/manifests/a/AllGood/AllGood/1.2.3/):
  - `AllGood.AllGood.yaml`
  - `AllGood.AllGood.installer.yaml`
  - `AllGood.AllGood.locale.en-US.yaml`
- **Before submitting a PR to `microsoft/winget-pkgs`:**
  1. Publish `v1.2.3` via `.github/workflows/release.yml`.
  2. Replace `InstallerSha256` in `AllGood.AllGood.installer.yaml` with the **final CI-built** uppercase SHA-256 for `AllGood-Windows-Setup.exe` from `SHA256SUMS.txt`.
  3. Run `winget validate --manifest packaging\winget\manifests\a\AllGood\AllGood\1.2.3`.
  4. Update `License` and `LicenseUrl` once a root OSI `LICENSE` file is added.

### SignPath Foundation Free OSS Signing Assessment
- **Eligibility checklist** (https://signpath.org/about/):
  1. Add an OSI-approved root `LICENSE` file to `themechanicx/allgood` (currently missing — owner decision required).
  2. Keep the repository public and builds reproducible/transparent in GitHub Actions.
  3. Publish a code-signing policy section in `README.md` or the website naming the team/approvers and confirming no malicious behavior.
  4. Submit the SignPath Foundation application with repo URL and `.github/workflows/release.yml`.
- **Do not claim Windows binaries are Authenticode-signed** until `Get-AuthenticodeSignature` returns `Status: Valid`.

---

## Track D — Linux & macOS

### Linux (AppImage)
- Distribution remains `AllGood-Linux.AppImage`.
- Verify integrity via `sha256sum -c SHA256SUMS.txt --ignore-missing` and GitHub build provenance (`gh attestation verify`).
- **Cosign vs GPG:** Keyless Sigstore Cosign via GitHub OIDC is used because it eliminates long-lived private GPG keys in repository secrets. Add offline GPG signing only if a downstream Linux packager specifically requires PGP detached signatures.
- **Flathub Packaging Assessment:** Requires (1) root OSI `LICENSE`, (2) AppStream metainfo XML (e.g., `com.relay.messenger.metainfo.xml`), (3) Flatpak manifest built on `org.freedesktop.Platform` + `org.electronjs.Electron2.BaseApp` + `zypak`, and (4) offline/vendored npm sources for Flathub's sandboxed builder. Not yet submitted.

### macOS (Unsigned & Not Notarized)
- Without a paid Apple Developer account ($99/year), `AllGood-macOS.dmg` and `AllGood-macOS.zip` are **unsigned and not notarized**. macOS Gatekeeper will warn on first launch.
- Squirrel.Mac cannot apply in-place updates on unsigned macOS builds. `desktop/src/updater-policy.cjs` switches unsigned `darwin` builds to `'manual'` mode (read-only GitHub Releases version check opening `/download` with status `manual-available`).
- Verify macOS downloads with:
  ```bash
  shasum -a 256 AllGood-macOS.dmg
  ```
- **Recommended macOS option:** Install the **AllGood Web App (PWA)** from `https://allgood-chat.vercel.app/download` via Chrome, Edge, or Safari (`File → Add to Dock…`).

---

## Manual Owner Checklist (Before / After Publishing `v1.2.3`)

1. Choose and commit a root OSI-approved `LICENSE` file (unlocks SignPath Foundation, F-Droid/IzzyOnDroid, Flathub, and WinGet SPDX license ID).
2. Review local commits on `main`, push to `origin/main`, and push annotated tag `v1.2.3` to trigger `.github/workflows/release.yml`.
3. Confirm the CI run completes, produces `SHA256SUMS.txt` + `SHA256SUMS.txt.sigstore.json`, and verify `gh attestation verify` against the published artifacts.
4. Update `packaging/winget/manifests/a/AllGood/AllGood/1.2.3/AllGood.AllGood.installer.yaml` with the final CI-built `AllGood-Windows-Setup.exe` SHA-256, re-run `winget validate`, and submit a PR to `microsoft/winget-pkgs` if desired.
5. Submit final CI-built Windows EXEs to Microsoft WDSI and final Android APK to VirusTotal / Play Protect false-positive appeal if flagged.
6. Optionally submit the SignPath Foundation application after adding the root `LICENSE` and code-signing policy.
