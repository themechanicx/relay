#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const EXPECTED_REPO = 'themechanicx/allgood';
export const EXPECTED_WORKFLOW_PATH = '.github/workflows/release.yml';
export const EXPECTED_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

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
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--verify-dir') args.verifyDir = argv[++i] ?? '';
    else if (token === '--tag') args.tag = argv[++i] ?? '';
    else if (token === '--run-live-tools') args.runLiveTools = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.verifyDir || !args.tag) {
    throw new Error('Usage: verify-release-integrity.mjs --verify-dir <dir> --tag <vX.Y.Z> [--run-live-tools]');
  }
  if (!SEMVER_TAG_RE.test(args.tag)) {
    throw new Error(`Invalid release tag '${args.tag}'; expected vMAJOR.MINOR.PATCH.`);
  }

  const dir = path.resolve(args.verifyDir);
  for (const name of CANONICAL_RELEASE_ARTIFACTS) {
    const full = path.join(dir, name);
    if (!existsSync(full)) {
      throw new Error(`Missing canonical release artifact: ${full}`);
    }
  }

  const checksumsScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'generate-checksums.mjs');
  execFileSync(process.execPath, [checksumsScript, '--dir', dir, '--out', path.join(dir, 'SHA256SUMS.txt'), '--verify'], {
    stdio: 'inherit',
  });

  const bundleRaw = readFileSync(path.join(dir, 'SHA256SUMS.txt.sigstore.json'), 'utf8');
  const bundleCheck = validateSigstoreBundleJson(bundleRaw);
  if (!bundleCheck.valid) {
    throw new Error(`Invalid Sigstore bundle: ${bundleCheck.errors.join('; ')}`);
  }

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
