# Windows Code Signing Guide (Authenticode)

This guide covers publicly trusted Authenticode signing for **AllGood Desktop** (`AllGood-Windows-Setup.exe` and `AllGood-Windows-Portable.exe`), matching the existing CI configuration in [`desktop/package.json`](../desktop/package.json), [`.github/workflows/release.yml`](../.github/workflows/release.yml), [`.github/workflows/desktop-app.yml`](../.github/workflows/desktop-app.yml), and [`scripts/release/verify-windows-signature.ps1`](../scripts/release/verify-windows-signature.ps1).

> **Current status:** No publicly trusted Windows Authenticode certificate is configured in GitHub Secrets yet. Windows builds remain **unsigned (`NotSigned`)** and are explicitly labeled as unsigned in `windows-signing-status.json` and release notes. **Never** substitute a self-signed certificate for public trust (`verify-windows-signature.ps1 -RequireValid` explicitly rejects self-signed certificates).

---

## 1. Publicly Trusted Authenticode Certificate Requirements

- Must be issued by a Certificate Authority (CA) in the **Microsoft Trusted Root Program** so Windows validates the chain without manual root-cert installation.
- Must carry the **Code Signing** Extended Key Usage (`1.3.6.1.5.5.7.3.3`).
- Must use **SHA-256** digest signing with an **RFC 3161 timestamp** counter-signature so signatures stay valid after certificate expiration.
- **CA/Browser Forum requirement (since June 1, 2023):** Private keys for newly issued publicly trusted OV and EV code-signing certificates **must** be stored on FIPS 140-2 Level 2 / Common Criteria EAL4+ hardware tokens or compliant cloud HSM / KMS services — CAs no longer issue plain exportable `.pfx`/`.p12` files for new public-trust certs. (PFX/P12 CI handling remains wired in CI only for legacy valid certs or private enterprise signing environments.)

---

## 2. OV vs EV Considerations

| Attribute | OV (Organization Validation) | EV (Extended Validation) | Azure Trusted Signing |
| --- | --- | --- | --- |
| Identity vetting | Legal entity or verified individual (IV) | Stricter legal entity vetting | Microsoft Entra / business or eligible individual identity |
| Private key storage (2023+) | Hardware token or cloud HSM | Hardware token or cloud HSM | Microsoft-managed cloud HSM |
| SmartScreen reputation | Builds reputation gradually per certificate/binary | Historically faster, now also reputation-based on modern Windows | Reputation builds per verified identity |
| CI/CD automation | Requires cloud HSM/KMS (physical USB tokens block headless runners) | Requires cloud HSM/KMS | Native GitHub Actions integration |
| Typical cost | ~$200–$400/year + HSM fees | ~$400–$650+/year + HSM fees | ~$9.99/month (Basic, region/eligibility gated) |

---

## 3. Certificate Installation & PFX/P12 Handling

- **Never commit** `.pfx`, `.p12`, `.cer`, `.key`, or password files to Git.
- If using an existing exportable `.pfx`/`.p12` certificate in CI:
  1. Encode to Base64 locally **without printing**:
     ```powershell
     $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes('C:\secure\allgood-win-codesign.pfx'))
     $b64 | & gh secret set WIN_CSC_LINK -R themechanicx/allgood
     $b64 = $null
     ```
  2. Delete any plaintext password file after moving it to a password manager and GitHub Secrets.
- If using a cloud HSM / Azure Trusted Signing / SignPath Foundation:
  - Replace the `WIN_CSC_LINK` branch in `.github/workflows/release.yml` and `.github/workflows/desktop-app.yml` with the provider's official GitHub Action or `signtool.exe` KMS plugin — keep `verify-windows-signature.ps1 -RequireValid -RequireTimestamp` unchanged as the final gate.

---

## 4. Secure GitHub Secrets & Variables Setup

Configure under **GitHub → `themechanicx/allgood` → Settings → Secrets and variables → Actions**:

| Name | Type | Required When Signing | Purpose |
| --- | --- | --- | --- |
| `WIN_CSC_LINK` | Secret | Yes | Base64-encoded PFX/P12 certificate |
| `WIN_CSC_KEY_PASSWORD` | Secret | Yes | Password protecting `WIN_CSC_LINK` (CI fails hard if `WIN_CSC_LINK` is set without it) |
| `WIN_EXPECTED_PUBLISHER` | Variable | Recommended | Substring checked against `SignerCertificate.Subject` (e.g., `CN=AllGood`) |
| `WIN_EXPECTED_ISSUER` | Variable | Recommended | Substring checked against `SignerCertificate.Issuer` (e.g., `DigiCert`, `Sectigo`, `SignPath`) |

---

## 5. Signing & RFC 3161 Timestamping Commands

### Automatic via `electron-builder` (`desktop/package.json`)
```json
"win": {
  "signAndEditExecutable": true,
  "signtoolOptions": {
    "signingHashAlgorithms": ["sha256"],
    "rfc3161TimeStampServer": "http://timestamp.digicert.com"
  }
}
```
Both NSIS (`AllGood-Windows-Setup.exe`) and Portable (`AllGood-Windows-Portable.exe`) targets are signed automatically during `npm run dist:win` when `CSC_LINK` and `CSC_KEY_PASSWORD` are present.

### Direct `signtool.exe` Signing (Reference)
```powershell
signtool.exe sign /f "C:\secure\allgood-win-codesign.pfx" /p "$env:CSC_KEY_PASSWORD" `
  /fd sha256 /tr "http://timestamp.digicert.com" /td sha256 `
  "desktop\dist\AllGood-Windows-Setup.exe" "desktop\dist\AllGood-Windows-Portable.exe"
```

---

## 6. Signature Verification

### Automated Verification Script
```powershell
# Signed release gate (enforces Valid status, trusted chain, non-self-signed, RFC 3161 timestamp, publisher & issuer):
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/verify-windows-signature.ps1 `
  -Paths desktop/dist/AllGood-Windows-Setup.exe,desktop/dist/AllGood-Windows-Portable.exe `
  -RequireValid -RequireTimestamp -ExpectedPublisher "AllGood" -ExpectedIssuer "DigiCert"

# Unsigned development / local verification:
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/verify-windows-signature.ps1 `
  -Paths desktop/dist/AllGood-Windows-Setup.exe,desktop/dist/AllGood-Windows-Portable.exe `
  -AllowUnsignedDev -WriteStatusFile desktop/release-assets/windows-signing-status.json
```

### Direct PowerShell Inspection
```powershell
Get-AuthenticodeSignature desktop\dist\AllGood-Windows-Setup.exe, desktop\dist\AllGood-Windows-Portable.exe |
  Select-Object Path, Status, StatusMessage,
    @{N='Subject';E={$_.SignerCertificate.Subject}},
    @{N='Issuer';E={$_.SignerCertificate.Issuer}},
    @{N='NotAfter';E={$_.SignerCertificate.NotAfter}},
    @{N='Timestamp';E={$_.TimeStamperCertificate.Subject}}
```

---

## 7. Renewal & Certificate Expiration

- **Timestamp durability:** Binaries signed with an RFC 3161 timestamp remain `Valid` even after the signing certificate expires, provided the signing certificate was valid when timestamped and has not been revoked.
- **Renewal window:** Start renewal **30–60 days before `NotAfter`**.
- Check expiration before each release (`signerNotAfterUtc` in `windows-signing-status.json`).

---

## 8. Certificate Rotation Considerations

- Update `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, and (if the CA or Subject DN changes) `WIN_EXPECTED_PUBLISHER` / `WIN_EXPECTED_ISSUER` together before tagging the next release.
- When `electron-updater` enforces `win.publisherName` signature checks on auto-update, keep the exact legal publisher `Subject` string across renewals — or ship a transitional release that trusts both the old and new publisher names before cutting over.
- Note in release notes whenever the Authenticode certificate thumbprint changes so security-conscious users can verify continuity.

---

## 9. Legitimate Free Options

- **SignPath Foundation (₹0 / $0):** Provides free publicly trusted Authenticode signing for qualifying open-source projects (<https://signpath.org/about/>).
  - **Current blockers for AllGood:**
    1. Replace the proprietary [`LICENSE`](../LICENSE) (`Copyright (c) 2027 Mohidul Alom Laskar (AllGood)`) with an **OSI-approved open-source license** (owner decision required).
    2. Publish a clear code-signing policy naming repository owners/approvers and committing to transparent, malicious-free builds.
    3. Keep `themechanicx/allgood` public and built strictly via reproducible GitHub Actions workflows.
- **Proprietary software:** There is **no** legitimate free publicly trusted Authenticode certificate program for closed-source/proprietary Windows apps. Do **not** use self-signed certificates as a substitute for public trust.

---

## 10. Actual Remaining Costs & Prerequisites

| Option | Cost | Prerequisites |
| --- | --- | --- |
| **SignPath Foundation (OSS)** | **₹0 / $0** | OSI-approved root `LICENSE`, public repo, code-signing policy, SignPath approval |
| **Azure Trusted Signing (Basic)** | **~$9.99/month** | Paid Azure account + identity verification + regional availability |
| **Commercial OV / EV Certificate** | **~$200–$650+/year** | Identity/business vetting + FIPS 140-2 hardware token or cloud HSM |
| **Status quo (unsigned EXEs)** | **₹0** | Clearly labeled `NotSigned`; verify via `SHA256SUMS.txt`, Cosign, and GitHub provenance |
