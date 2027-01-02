import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  buildCosignVerifyBlobCommand,
  buildExpectedCosignIdentity,
  buildGhAttestationVerifyCommand,
  EXPECTED_OIDC_ISSUER,
  EXPECTED_REPO,
  EXPECTED_WORKFLOW_PATH,
  validateCosignPolicy,
  validateSigstoreBundleJson,
} from '../verify-release-integrity.mjs';
import {
  checkWinGetManifestGuard,
  extractHashFromSha256Sums,
  updateWingetInstallerYaml,
} from '../sync-winget-manifest.mjs';
import {
  CANONICAL_ANDROID_CERT_SHA256,
  parseAapt2Badging,
  parseAapt2Permissions,
  parseApksignerOutput,
} from '../verify-android-apk.mjs';
import { buildLicenseInventory, classifyLicense } from '../../compliance/generate-license-inventory.mjs';

const require = createRequire(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const yaml = require(path.join(ROOT_DIR, 'desktop', 'node_modules', 'js-yaml'));

test('Cosign keyless identity policy enforces exact repo, workflow, tag ref, and OIDC issuer', () => {
  const identity = buildExpectedCosignIdentity({
    repo: EXPECTED_REPO,
    workflowPath: EXPECTED_WORKFLOW_PATH,
    gitRef: 'refs/tags/v1.2.3',
  });
  assert.equal(
    identity,
    'https://github.com/themechanicx/allgood/.github/workflows/release.yml@refs/tags/v1.2.3',
  );

  assert.equal(
    validateCosignPolicy({
      repo: EXPECTED_REPO,
      workflowPath: EXPECTED_WORKFLOW_PATH,
      gitRef: 'refs/tags/v1.2.3',
      oidcIssuer: EXPECTED_OIDC_ISSUER,
      certificateIdentity: identity,
    }).valid,
    true,
  );

  // Wrong repo
  assert.equal(
    validateCosignPolicy({
      repo: 'themechanicx/relay',
      workflowPath: EXPECTED_WORKFLOW_PATH,
      gitRef: 'refs/tags/v1.2.3',
      oidcIssuer: EXPECTED_OIDC_ISSUER,
      certificateIdentity: identity,
    }).valid,
    false,
  );

  // Wrong workflow
  assert.equal(
    validateCosignPolicy({
      repo: EXPECTED_REPO,
      workflowPath: '.github/workflows/ci.yml',
      gitRef: 'refs/tags/v1.2.3',
      oidcIssuer: EXPECTED_OIDC_ISSUER,
      certificateIdentity: identity,
    }).valid,
    false,
  );

  // Wrong ref (branch instead of tag)
  assert.equal(
    validateCosignPolicy({
      repo: EXPECTED_REPO,
      workflowPath: EXPECTED_WORKFLOW_PATH,
      gitRef: 'refs/heads/main',
      oidcIssuer: EXPECTED_OIDC_ISSUER,
      certificateIdentity: identity,
    }).valid,
    false,
  );

  // Wrong issuer
  assert.equal(
    validateCosignPolicy({
      repo: EXPECTED_REPO,
      workflowPath: EXPECTED_WORKFLOW_PATH,
      gitRef: 'refs/tags/v1.2.3',
      oidcIssuer: 'https://evil.issuer.example',
      certificateIdentity: identity,
    }).valid,
    false,
  );

  const cosignCmd = buildCosignVerifyBlobCommand({ tag: 'v1.2.3' });
  assert.match(cosignCmd, /cosign verify-blob/);
  assert.match(cosignCmd, /--certificate-oidc-issuer "https:\/\/token\.actions\.githubusercontent\.com"/);
  assert.match(cosignCmd, /release\.yml@refs\/tags\/v1\.2\.3/);

  const ghCmd = buildGhAttestationVerifyCommand('AllGood-Android.apk');
  assert.match(ghCmd, /gh attestation verify AllGood-Android\.apk -R themechanicx\/allgood --signer-workflow/);
});

test('Sigstore bundle schema validator accepts valid bundles and rejects malformed payloads', () => {
  const validBundle = JSON.stringify({
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    verificationMaterial: { certificate: { rawBytes: 'AAAA' } },
    messageSignature: { signature: 'BBBB' },
  });
  assert.equal(validateSigstoreBundleJson(validBundle).valid, true);
  assert.equal(validateSigstoreBundleJson('not-json').valid, false);
  assert.equal(validateSigstoreBundleJson('{}').valid, false);
  assert.equal(
    validateSigstoreBundleJson({
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      verificationMaterial: {},
    }).valid,
    false,
  );
});

test('All GitHub workflows parse cleanly, pin 40-char SHAs, and enforce least-privilege release security', () => {
  const wfDir = path.join(ROOT_DIR, '.github', 'workflows');
  const wfFiles = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(wfFiles.includes('release.yml'));

  for (const file of wfFiles) {
    const raw = readFileSync(path.join(wfDir, file), 'utf8');
    yaml.load(raw);
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*uses:\s*([^\s#]+)/.exec(line);
      if (m) {
        assert.match(m[1], /@[0-9a-f]{40}$/, `Unpinned action in ${file}: ${m[1]}`);
      }
    }
  }

  const releaseRaw = readFileSync(path.join(wfDir, 'release.yml'), 'utf8');
  const releaseDoc = yaml.load(releaseRaw);
  assert.deepEqual(releaseDoc.permissions, {});
  assert.deepEqual(releaseDoc.jobs['checksums-attest-and-sign'].permissions, {
    contents: 'read',
    'id-token': 'write',
    attestations: 'write',
  });
  assert.deepEqual(releaseDoc.jobs['verify-release-bundle'].permissions, {
    contents: 'read',
    attestations: 'read',
  });
  assert.deepEqual(releaseDoc.jobs['publish-release'].permissions, {
    contents: 'write',
  });

  // Pinned upgraded v4.2.2 attest & v4.1.4 cosign
  assert.match(releaseRaw, /actions\/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8/);
  assert.match(releaseRaw, /sigstore\/cosign-installer@881c63bd87e38389154debd8331404ce7ca8a3ab/);
  // Missing-credential & issuer checks
  assert.match(releaseRaw, /WIN_EXPECTED_ISSUER/);
  assert.match(releaseRaw, /Cosign unexpectedly accepted a tampered SHA256SUMS\.txt/);
  assert.match(releaseRaw, /Cosign unexpectedly accepted an invalid workflow identity/);
  assert.match(releaseRaw, /windows-signing-status\.json/);
  assert.match(releaseRaw, /ANDROID_KEYSTORE_BASE64/);
  assert.match(releaseRaw, /ANDROID_KEYSTORE_PASSWORD/);
  assert.match(releaseRaw, /ANDROID_KEY_ALIAS/);
  assert.match(releaseRaw, /ANDROID_KEY_PASSWORD/);
  assert.match(releaseRaw, /Debug fallback is disabled/);
  assert.match(releaseRaw, /WIN_CSC_LINK is configured but WIN_CSC_KEY_PASSWORD is missing/);

  const androidWfRaw = readFileSync(path.join(wfDir, 'android-apk.yml'), 'utf8');
  assert.match(androidWfRaw, /ANDROID_KEYSTORE_BASE64/);
  assert.match(androidWfRaw, /ANDROID_KEYSTORE_PASSWORD/);
  assert.match(androidWfRaw, /ANDROID_KEY_ALIAS/);
  assert.match(androidWfRaw, /ANDROID_KEY_PASSWORD/);
});

test('Checksum generator produces deterministic hashes and rejects missing, zero-byte, and tampered files', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'allgood-sums-test-'));
  const script = path.join(ROOT_DIR, 'scripts', 'release', 'generate-checksums.mjs');
  try {
    writeFileSync(path.join(tmp, 'b.bin'), 'bravo');
    writeFileSync(path.join(tmp, 'a.bin'), 'alpha');
    writeFileSync(path.join(tmp, 'empty.bin'), '');

    execFileSync(process.execPath, [
      script,
      '--dir',
      tmp,
      '--out',
      path.join(tmp, 'SHA256SUMS.txt'),
      '--files',
      'b.bin,a.bin',
    ]);
    const lines = readFileSync(path.join(tmp, 'SHA256SUMS.txt'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(lines.length, 2);
    assert.ok(lines[0].endsWith('  a.bin'));
    assert.ok(lines[1].endsWith('  b.bin'));

    // Verify succeeds
    const okRun = spawnSync(
      process.execPath,
      [script, '--dir', tmp, '--out', path.join(tmp, 'SHA256SUMS.txt'), '--verify'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0);

    // Missing file fails
    const missingRun = spawnSync(
      process.execPath,
      [script, '--dir', tmp, '--out', path.join(tmp, 'bad.txt'), '--files', 'a.bin,missing.bin'],
      { encoding: 'utf8' },
    );
    assert.notEqual(missingRun.status, 0);

    // Zero-byte file fails
    const emptyRun = spawnSync(
      process.execPath,
      [script, '--dir', tmp, '--out', path.join(tmp, 'empty.txt'), '--files', 'empty.bin'],
      { encoding: 'utf8' },
    );
    assert.notEqual(emptyRun.status, 0);

    // Tampered file fails --verify
    writeFileSync(path.join(tmp, 'a.bin'), 'tampered');
    const tamperRun = spawnSync(
      process.execPath,
      [script, '--dir', tmp, '--out', path.join(tmp, 'SHA256SUMS.txt'), '--verify'],
      { encoding: 'utf8' },
    );
    assert.notEqual(tamperRun.status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Android APK verification parsers and live local APK checks enforce release signature and key continuity', () => {
  const sampleSig = [
    'Verifies',
    'Verified using v1 scheme (JAR signing): false',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Verified using v3 scheme (APK Signature Scheme v3): true',
    'Signer #1 certificate DN: CN=allgood, O=allgood, C=IN',
    `Signer #1 certificate SHA-256 digest: ${CANONICAL_ANDROID_CERT_SHA256}`,
  ].join('\n');
  const parsedSig = parseApksignerOutput(sampleSig);
  assert.equal(parsedSig.verifies, true);
  assert.equal(parsedSig.v2, true);
  assert.equal(parsedSig.v3, true);
  assert.equal(parsedSig.signerDn, 'CN=allgood, O=allgood, C=IN');
  assert.equal(parsedSig.certSha256, CANONICAL_ANDROID_CERT_SHA256);

  // Build-tools 37.0.0+ format ("V2 Signer: certificate ...")
  const bt37Sig = [
    'Verifies',
    'Verified using v1 scheme (JAR signing): false',
    'Verified using v2 scheme (APK Signature Scheme v2): true',
    'Verified using v3 scheme (APK Signature Scheme v3): false',
    'V2 Signer: certificate DN: C=US, O=Android, CN=Android Debug',
    'V2 Signer: certificate SHA-256 digest: e24d6087c06224fe744d3150bab17c2502550fb978cd02f38f8b7182329bf983',
  ].join('\n');
  const parsedBt37 = parseApksignerOutput(bt37Sig);
  assert.equal(parsedBt37.signerDn, 'C=US, O=Android, CN=Android Debug');
  assert.equal(
    parsedBt37.certSha256,
    'e24d6087c06224fe744d3150bab17c2502550fb978cd02f38f8b7182329bf983',
  );

  const parsedBadging = parseAapt2Badging(
    "package: name='com.relay.messenger' versionCode='6' versionName='1.2.3' platformBuildVersionName='15'",
  );
  assert.equal(parsedBadging.versionCode, 6);
  assert.equal(parsedBadging.versionName, '1.2.3');
  assert.deepEqual(parseAapt2Permissions("uses-permission: name='android.permission.INTERNET'"), [
    'android.permission.INTERNET',
  ]);

  const debugApk = path.join(
    ROOT_DIR,
    'apps',
    'android',
    'app',
    'build',
    'outputs',
    'apk',
    'direct',
    'debug',
    'app-direct-debug.apk',
  );
  const relUnsignedApk = path.join(
    ROOT_DIR,
    'apps',
    'android',
    'app',
    'build',
    'outputs',
    'apk',
    'direct',
    'release',
    'app-direct-release-unsigned.apk',
  );
  const script = path.join(ROOT_DIR, 'scripts', 'release', 'verify-android-apk.mjs');

  if (existsSync(debugApk)) {
    const dbgOk = spawnSync(
      process.execPath,
      [
        script,
        '--apk',
        debugApk,
        '--allow-debug',
        '--expected-version-code',
        '6',
        '--expected-version-name',
        '1.2.3',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(dbgOk.status, 0, dbgOk.stderr);

    // Must reject debug cert when release signature required
    const dbgReject = spawnSync(
      process.execPath,
      [script, '--apk', debugApk, '--require-release-signature'],
      { encoding: 'utf8' },
    );
    assert.notEqual(dbgReject.status, 0);

    // Must reject mismatched cert SHA-256 (key continuity guard)
    const wrongKey = spawnSync(
      process.execPath,
      [
        script,
        '--apk',
        debugApk,
        '--allow-debug',
        '--expected-cert-sha256',
        CANONICAL_ANDROID_CERT_SHA256,
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(wrongKey.status, 0);
  }

  if (existsSync(relUnsignedApk)) {
    const relMetaOk = spawnSync(
      process.execPath,
      [
        script,
        '--apk',
        relUnsignedApk,
        '--allow-unsigned-metadata-only',
        '--expected-version-code',
        '6',
        '--expected-version-name',
        '1.2.3',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(relMetaOk.status, 0, relMetaOk.stderr);

    // Must reject unsigned APK when release signature required
    const relReject = spawnSync(
      process.execPath,
      [script, '--apk', relUnsignedApk, '--require-release-signature'],
      { encoding: 'utf8' },
    );
    assert.notEqual(relReject.status, 0);
  }

  const relSignedApk = path.join(
    ROOT_DIR,
    'apps',
    'android',
    'app',
    'build',
    'outputs',
    'apk',
    'direct',
    'release',
    'app-direct-release.apk',
  );
  if (existsSync(relSignedApk)) {
    const relSignedOk = spawnSync(
      process.execPath,
      [
        script,
        '--apk',
        relSignedApk,
        '--require-release-signature',
        '--expected-cert-sha256',
        CANONICAL_ANDROID_CERT_SHA256,
        '--expected-version-code',
        '6',
        '--expected-version-name',
        '1.2.3',
        '--forbid-permissions',
        'android.permission.SYSTEM_ALERT_WINDOW',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(relSignedOk.status, 0, relSignedOk.stderr);
  }
});

test('Windows signature verification script rejects mutually exclusive flags and unsigned binaries under -RequireValid', () => {
  if (process.platform !== 'win32') return;
  const psScript = path.join(ROOT_DIR, 'scripts', 'release', 'verify-windows-signature.ps1');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'allgood-winsig-test-'));
  try {
    const fakeExe = path.join(tmp, 'unsigned.exe');
    writeFileSync(fakeExe, 'MZ_UNSIGNED_DUMMY_BYTES');

    // Mutually exclusive flags must fail
    const conflict = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psScript,
        '-Paths',
        fakeExe,
        '-RequireValid',
        '-AllowUnsignedDev',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(conflict.status, 0);

    // -RequireValid must reject unsigned binary
    const unsignedRejected = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psScript,
        '-Paths',
        fakeExe,
        '-RequireValid',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(unsignedRejected.status, 0);

    // -AllowUnsignedDev must reject binary missing AllGood PE metadata
    const badPe = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psScript,
        '-Paths',
        fakeExe,
        '-AllowUnsignedDev',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(badPe.status, 0);

    // -Json output must expose signerIssuer and isSelfSigned fields
    const jsonRun = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psScript,
        '-Paths',
        fakeExe,
        '-AllowUnsignedDev',
        '-Json',
      ],
      { encoding: 'utf8' },
    );
    assert.ok(jsonRun.stdout.includes('"signerIssuer"'));
    assert.ok(jsonRun.stdout.includes('"isSelfSigned"'));

    // -ExpectedIssuer must fail on unsigned binary
    const issuerFail = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psScript,
        '-Paths',
        fakeExe,
        '-AllowUnsignedDev',
        '-ExpectedIssuer',
        'DigiCert',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(issuerFail.status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('WinGet sync updates manifest deterministically and guard rejects local/stale hashes', () => {
  const manifestDir = path.join(
    ROOT_DIR,
    'packaging',
    'winget',
    'manifests',
    'a',
    'AllGood',
    'AllGood',
    '1.2.3',
  );
  const currentYaml = readFileSync(path.join(manifestDir, 'AllGood.AllGood.installer.yaml'), 'utf8');

  // Guard MUST block current repo manifest marked LOCAL_VERIFICATION_ONLY
  const localGuard = checkWinGetManifestGuard({ installerYaml: currentYaml });
  assert.equal(localGuard.valid, false);
  assert.ok(localGuard.errors.some((e) => e.includes('LOCAL_VERIFICATION_ONLY')));

  const fakeHash = 'A1B2C3D4'.repeat(8);
  const sums = `${fakeHash.toLowerCase()}  AllGood-Windows-Setup.exe\n`;
  assert.equal(extractHashFromSha256Sums(sums), fakeHash);

  const synced = updateWingetInstallerYaml(currentYaml, {
    sha256Upper: fakeHash,
    releaseTag: 'v1.2.3',
  });
  assert.equal(
    checkWinGetManifestGuard({ installerYaml: synced, sumsText: sums, expectedTag: 'v1.2.3' })
      .valid,
    true,
  );
  assert.equal(
    checkWinGetManifestGuard({
      installerYaml: synced,
      sumsText: `${'0'.repeat(64)}  AllGood-Windows-Setup.exe\n`,
      expectedTag: 'v1.2.3',
    }).valid,
    false,
  );
});

test('License, third-party notices, and version parity across platforms are consistent', () => {
  const licenseText = readFileSync(path.join(ROOT_DIR, 'LICENSE'), 'utf8');
  assert.match(licenseText, /Copyright \(c\) 2027 Mohidul Alom Laskar \(AllGood\)/);
  assert.doesNotMatch(licenseText, /DRAFT — OWNER APPROVAL REQUIRED/);
  assert.doesNotMatch(licenseText, /\[COPYRIGHT OWNER LEGAL NAME/);
  assert.match(licenseText, /THIRD_PARTY_NOTICES\.md/);

  assert.equal(classifyLicense('MIT'), 'permissive');
  assert.equal(classifyLicense('Apache-2.0'), 'permissive');
  assert.equal(classifyLicense('EPL-1.0'), 'weakCopyleft');
  assert.equal(classifyLicense('GPL-3.0-only'), 'strongCopyleft');
  assert.equal(classifyLicense('UNLICENSED'), 'unknownOrUnclear');

  const inv = buildLicenseInventory(ROOT_DIR);
  assert.ok(inv.summary.overall.total > 50);
  assert.ok(inv.packages.desktopNpm.length > 0);
  assert.ok(inv.packages.androidGradle.length > 0);

  // Version parity across Desktop, Android, Web, WinGet
  const desktopPkg = JSON.parse(readFileSync(path.join(ROOT_DIR, 'desktop', 'package.json'), 'utf8'));
  const gradleRaw = readFileSync(
    path.join(ROOT_DIR, 'apps', 'android', 'app', 'build.gradle.kts'),
    'utf8',
  );
  const downloadsRaw = readFileSync(path.join(ROOT_DIR, 'apps', 'web', 'src', 'lib', 'downloads.ts'), 'utf8');
  const wingetVer = yaml.load(
    readFileSync(
      path.join(ROOT_DIR, 'packaging', 'winget', 'manifests', 'a', 'AllGood', 'AllGood', '1.2.3', 'AllGood.AllGood.yaml'),
      'utf8',
    ),
  );
  assert.equal(desktopPkg.version, '1.2.3');
  assert.match(gradleRaw, /versionName\s*=\s*"1\.2\.3"/);
  assert.match(downloadsRaw, /export const RELEASE_TAG = 'v1\.2\.3'/);
  assert.equal(wingetVer.PackageVersion, '1.2.3');
});

test('Windows code signing guide exists and unified verify-release-integrity enforces all canonical assets and WinGet consistency', () => {
  const guide = readFileSync(path.join(ROOT_DIR, 'docs', 'WINDOWS_CODE_SIGNING.md'), 'utf8');
  for (const section of [
    'OV vs EV',
    'PFX/P12',
    'WIN_CSC_LINK',
    'RFC 3161',
    'Certificate Rotation',
    'SignPath Foundation',
    'Actual Remaining Costs',
  ]) {
    assert.ok(guide.includes(section), `Missing section in WINDOWS_CODE_SIGNING.md: ${section}`);
  }

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'allgood-unified-verify-'));
  const tmpWinget = mkdtempSync(path.join(os.tmpdir(), 'allgood-winget-verify-'));
  const sumsScript = path.join(ROOT_DIR, 'scripts', 'release', 'generate-checksums.mjs');
  const integrityScript = path.join(ROOT_DIR, 'scripts', 'release', 'verify-release-integrity.mjs');
  try {
    const binaries = [
      'AllGood-Android.apk',
      'AllGood-Windows-Setup.exe',
      'AllGood-Windows-Portable.exe',
      'AllGood-Linux.AppImage',
      'AllGood-macOS.dmg',
      'AllGood-macOS.zip',
    ];
    for (const b of binaries) {
      writeFileSync(path.join(tmp, b), `synthetic-${b}`);
    }
    execFileSync(process.execPath, [
      sumsScript,
      '--dir',
      tmp,
      '--out',
      path.join(tmp, 'SHA256SUMS.txt'),
      '--files',
      binaries.join(','),
    ]);
    writeFileSync(
      path.join(tmp, 'SHA256SUMS.txt.sigstore.json'),
      JSON.stringify({
        mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
        verificationMaterial: { certificate: { rawBytes: 'AAAA' } },
        messageSignature: { signature: 'BBBB' },
      }),
    );

    const sumsText = readFileSync(path.join(tmp, 'SHA256SUMS.txt'), 'utf8');
    const setupHash = extractHashFromSha256Sums(sumsText, 'AllGood-Windows-Setup.exe');
    const baseInstaller = readFileSync(
      path.join(ROOT_DIR, 'packaging', 'winget', 'manifests', 'a', 'AllGood', 'AllGood', '1.2.3', 'AllGood.AllGood.installer.yaml'),
      'utf8',
    );
    writeFileSync(
      path.join(tmpWinget, 'AllGood.AllGood.installer.yaml'),
      updateWingetInstallerYaml(baseInstaller, { sha256Upper: setupHash, releaseTag: 'v1.2.3' }),
    );

    const okRun = spawnSync(
      process.execPath,
      [
        integrityScript,
        '--verify-dir',
        tmp,
        '--tag',
        'v1.2.3',
        '--verify-winget',
        tmpWinget,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, okRun.stderr);

    // Tamper one binary and assert unified verifier fails
    writeFileSync(path.join(tmp, 'AllGood-Linux.AppImage'), 'tampered');
    const failRun = spawnSync(
      process.execPath,
      [integrityScript, '--verify-dir', tmp, '--tag', 'v1.2.3'],
      { encoding: 'utf8' },
    );
    assert.notEqual(failRun.status, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(tmpWinget, { recursive: true, force: true });
  }
});
