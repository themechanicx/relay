#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const EXPECTED_REPO = 'themechanicx/allgood';
export const EXPECTED_WORKFLOW_PATH = '.github/workflows/release.yml';
export const EXPECTED_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const EXPECTED_ANDROID_CERT_SHA256 =
  '4c9f6d0667961a7ffcdce900bafa48ab6e8904e5cfd79bc37e283fa535c51ead';

export const CANONICAL_BINARY_ARTIFACTS = [
  'AllGood-Android.apk',
  'AllGood-Windows-Setup.exe',
  'AllGood-Windows-Portable.exe',
  'AllGood-Linux.AppImage',
  'AllGood-macOS.dmg',
  'AllGood-macOS.zip',
];

export const CANONICAL_RELEASE_ARTIFACTS = [
  ...CANONICAL_BINARY_ARTIFACTS,
  'SHA256SUMS.txt',
  'SHA256SUMS.txt.sigstore.json',
];

const SEMVER_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

export function buildExpectedCosignIdentity({ repo = EXPECTED_REPO, workflowPath = EXPECTED_WORKFLOW_PATH, gitRef }) {
  if (repo !== EXPECTED_REPO) {
    throw new Error(`Unexpected repository '${repo}'; expected '${EXPECTED_REPO}'.`);
  }
  if (workflowPath !== EXPECTED_WORKFLOW_PATH) {
    throw new Error(`Unexpected workflow path '${workflowPath}'; expected '${EXPECTED_WORKFLOW_PATH}'.`);
  }
  if (typeof gitRef !== 'string' || !/^refs\/tags\/v[0-9]+\.[0-9]+\.[0-9]+$/.test(gitRef)) {
    throw new Error(`Unexpected git ref '${gitRef}'; expected 'refs/tags/vMAJOR.MINOR.PATCH'.`);
  }
  return `https://github.com/${repo}/${workflowPath}@${gitRef}`;
}

export function validateCosignPolicy({ repo, workflowPath, gitRef, oidcIssuer, certificateIdentity }) {
  const errors = [];
  if (repo !== EXPECTED_REPO) {
    errors.push(`Invalid repository '${repo}' (expected '${EXPECTED_REPO}').`);
  }
  if (workflowPath !== EXPECTED_WORKFLOW_PATH) {
    errors.push(`Invalid workflow path '${workflowPath}' (expected '${EXPECTED_WORKFLOW_PATH}').`);
  }
  if (oidcIssuer !== EXPECTED_OIDC_ISSUER) {
    errors.push(`Invalid OIDC issuer '${oidcIssuer}' (expected '${EXPECTED_OIDC_ISSUER}').`);
  }
  if (typeof gitRef !== 'string' || !/^refs\/tags\/v[0-9]+\.[0-9]+\.[0-9]+$/.test(gitRef)) {
    errors.push(`Invalid release ref '${gitRef}' (expected 'refs/tags/vMAJOR.MINOR.PATCH').`);
  }

  let expectedIdentity = '';
  if (errors.length === 0) {
    expectedIdentity = buildExpectedCosignIdentity({ repo, workflowPath, gitRef });
    if (certificateIdentity !== expectedIdentity) {
      errors.push(
        `Certificate identity mismatch: expected '${expectedIdentity}', got '${certificateIdentity}'.`,
      );
    }
  }

  return { valid: errors.length === 0, expectedIdentity, errors };
}

export function validateSigstoreBundleJson(rawJson) {
  let parsed;
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return { valid: false, errors: ['Sigstore bundle is not valid JSON.'] };
  }

  const errors = [];
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: ['Sigstore bundle must be a JSON object.'] };
  }
  if (typeof parsed.mediaType !== 'string' || !parsed.mediaType.startsWith('application/vnd.dev.sigstore.bundle')) {
    errors.push(`Invalid or missing Sigstore bundle mediaType: '${parsed.mediaType}'.`);
  }
  if (!parsed.verificationMaterial || typeof parsed.verificationMaterial !== 'object') {
    errors.push('Missing verificationMaterial object in Sigstore bundle.');
  }
  const hasSig = Boolean(parsed.messageSignature || parsed.dsseEnvelope);
  if (!hasSig) {
    errors.push('Sigstore bundle must contain messageSignature or dsseEnvelope.');
  }

  return { valid: errors.length === 0, errors };
}

export function buildGhAttestationVerifyCommand(filePath) {
  return `gh attestation verify ${filePath} -R ${EXPECTED_REPO} --signer-workflow ${EXPECTED_REPO}/${EXPECTED_WORKFLOW_PATH}`;
}

export function buildCosignVerifyBlobCommand({ sumsPath = 'SHA256SUMS.txt', bundlePath = 'SHA256SUMS.txt.sigstore.json', tag }) {
  if (!SEMVER_TAG_RE.test(String(tag || ''))) {
    throw new Error(`Invalid release tag '${tag}'; expected vMAJOR.MINOR.PATCH.`);
  }
  const identity = buildExpectedCosignIdentity({
    repo: EXPECTED_REPO,
    workflowPath: EXPECTED_WORKFLOW_PATH,
    gitRef: `refs/tags/${tag}`,
  });
  return `cosign verify-blob ${sumsPath} --bundle ${bundlePath} --certificate-oidc-issuer "${EXPECTED_OIDC_ISSUER}" --certificate-identity "${identity}"`;
}

function parseCliArgs(argv) {
  const args = {
    verifyDir: '',
    tag: '',
    runLiveTools: false,
    verifyAndroid: false,
    verifyWindows: false,
    allowUnsignedWindows: false,
    verifyWingetDir: '',
    expectedVersionCode: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--verify-dir') args.verifyDir = argv[++i] ?? '';
    else if (token === '--tag') args.tag = argv[++i] ?? '';
    else if (token === '--run-live-tools') args.runLiveTools = true;
    else if (token === '--verify-android') args.verifyAndroid = true;
    else if (token === '--verify-windows') args.verifyWindows = true;
    else if (token === '--allow-unsigned-windows') args.allowUnsignedWindows = true;
    else if (token === '--verify-winget') args.verifyWingetDir = argv[++i] ?? '';
    else if (token === '--expected-version-code') args.expectedVersionCode = argv[++i] ?? '';
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.verifyDir || !args.tag) {
    throw new Error(
      'Usage: verify-release-integrity.mjs --verify-dir <dir> --tag <vX.Y.Z> [--verify-android] [--verify-windows [--allow-unsigned-windows]] [--verify-winget <dir>] [--run-live-tools]',
    );
  }
  if (!SEMVER_TAG_RE.test(args.tag)) {
    throw new Error(`Invalid release tag '${args.tag}'; expected vMAJOR.MINOR.PATCH.`);
  }

  const version = args.tag.slice(1);
  const dir = path.resolve(args.verifyDir);
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));

  // 1. Canonical 8-asset completeness
  for (const name of CANONICAL_RELEASE_ARTIFACTS) {
    const full = path.join(dir, name);
    if (!existsSync(full)) {
      throw new Error(`Missing canonical release artifact: ${full}`);
    }
  }

  // 2. SHA-256 checksum integrity
  const checksumsScript = path.resolve(scriptDir, 'generate-checksums.mjs');
  execFileSync(
    process.execPath,
    [checksumsScript, '--dir', dir, '--out', path.join(dir, 'SHA256SUMS.txt'), '--verify'],
    { stdio: 'inherit' },
  );

  // 3. Sigstore bundle JSON schema validation
  const bundleRaw = readFileSync(path.join(dir, 'SHA256SUMS.txt.sigstore.json'), 'utf8');
  const bundleCheck = validateSigstoreBundleJson(bundleRaw);
  if (!bundleCheck.valid) {
    throw new Error(`Invalid Sigstore bundle: ${bundleCheck.errors.join('; ')}`);
  }

  // 4. Optional Android APK signature & fingerprint verification
  if (args.verifyAndroid) {
    const androidScript = path.resolve(scriptDir, 'verify-android-apk.mjs');
    const androidArgs = [
      androidScript,
      '--apk',
      path.join(dir, 'AllGood-Android.apk'),
      '--require-release-signature',
      '--expected-cert-sha256',
      EXPECTED_ANDROID_CERT_SHA256,
      '--expected-version-name',
      version,
      '--forbid-permissions',
      'android.permission.SYSTEM_ALERT_WINDOW',
    ];
    if (args.expectedVersionCode) {
      androidArgs.push('--expected-version-code', args.expectedVersionCode);
    }
    execFileSync(process.execPath, androidArgs, { stdio: 'inherit' });
  }

  // 5. Optional Windows Authenticode signature verification
  if (args.verifyWindows && process.platform === 'win32') {
    const psScript = path.resolve(scriptDir, 'verify-windows-signature.ps1');
    const exes = `${path.join(dir, 'AllGood-Windows-Setup.exe')},${path.join(dir, 'AllGood-Windows-Portable.exe')}`;
    const psArgs = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      psScript,
      '-Paths',
      exes,
    ];
    if (args.allowUnsignedWindows) {
      psArgs.push('-AllowUnsignedDev');
    } else {
      psArgs.push('-RequireValid', '-RequireTimestamp');
    }
    execFileSync('powershell.exe', psArgs, { stdio: 'inherit' });
  }

  // 6. Optional WinGet manifest hash consistency check
  if (args.verifyWingetDir) {
    const wingetScript = path.resolve(scriptDir, 'sync-winget-manifest.mjs');
    execFileSync(
      process.execPath,
      [
        wingetScript,
        '--check-guard',
        '--manifest-dir',
        path.resolve(args.verifyWingetDir),
        '--sums-file',
        path.join(dir, 'SHA256SUMS.txt'),
        '--from-release',
        args.tag,
      ],
      { stdio: 'inherit' },
    );
  }

  // 7. Optional live Cosign + GitHub provenance verification
  if (args.runLiveTools) {
    const identity = buildExpectedCosignIdentity({
      repo: EXPECTED_REPO,
      workflowPath: EXPECTED_WORKFLOW_PATH,
      gitRef: `refs/tags/${args.tag}`,
    });
    execFileSync(
      'cosign',
      [
        'verify-blob',
        path.join(dir, 'SHA256SUMS.txt'),
        '--bundle',
        path.join(dir, 'SHA256SUMS.txt.sigstore.json'),
        '--certificate-oidc-issuer',
        EXPECTED_OIDC_ISSUER,
        '--certificate-identity',
        identity,
      ],
      { stdio: 'inherit' },
    );

    for (const file of [...CANONICAL_BINARY_ARTIFACTS, 'SHA256SUMS.txt']) {
      execFileSync(
        'gh',
        [
          'attestation',
          'verify',
          path.join(dir, file),
          '-R',
          EXPECTED_REPO,
          '--signer-workflow',
          `${EXPECTED_REPO}/${EXPECTED_WORKFLOW_PATH}`,
        ],
        { stdio: 'inherit' },
      );
    }
  }

  console.log(`Release integrity checks passed for ${args.tag} in ${dir}`);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`[verify-release-integrity] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
