#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const INSTALLER_NAME = 'AllGood-Windows-Setup.exe';
const EXPECTED_REPO = 'themechanicx/allgood';
const LOCAL_MARKER = 'HASH_ORIGIN: LOCAL_VERIFICATION_ONLY';
const RELEASE_MARKER_RE = /^#\s*HASH_ORIGIN:\s*GITHUB_RELEASE_(v[0-9]+\.[0-9]+\.[0-9]+)\s*$/m;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function extractHashFromSha256Sums(sumsText, filename = INSTALLER_NAME) {
  for (const rawLine of String(sumsText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?([^/\r\n]+)$/.exec(line);
    if (match && match[2].trim() === filename) {
      return match[1].toUpperCase();
    }
  }
  throw new Error(`Entry '${filename}' not found in SHA256SUMS.txt`);
}

export async function computeSha256Upper(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()));
  });
}

export function updateWingetInstallerYaml(rawYaml, { sha256Upper, releaseTag }) {
  if (!SHA256_HEX_RE.test(sha256Upper)) {
    throw new Error(`Invalid SHA-256 hex digest: '${sha256Upper}'`);
  }
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(releaseTag)) {
    throw new Error(`Invalid release tag: '${releaseTag}'`);
  }
  const version = releaseTag.slice(1);
  const expectedUrl = `https://github.com/${EXPECTED_REPO}/releases/download/${releaseTag}/${INSTALLER_NAME}`;

  let next = String(rawYaml).replace(
    /^#\s*HASH_ORIGIN:.*$/m,
    `# HASH_ORIGIN: GITHUB_RELEASE_${releaseTag}`,
  );
  if (!RELEASE_MARKER_RE.test(next)) {
    next = next.replace(
      /^(# yaml-language-server:.*\r?\n)/,
      `$1# HASH_ORIGIN: GITHUB_RELEASE_${releaseTag}\n`,
    );
  }
  if (!RELEASE_MARKER_RE.test(next)) {
    next = `# HASH_ORIGIN: GITHUB_RELEASE_${releaseTag}\n${next}`;
  }

  next = next.replace(/PackageVersion:\s*.+/, `PackageVersion: ${version}`);
  next = next.replace(
    /InstallerUrl:\s*.+/,
    `InstallerUrl: ${expectedUrl}`,
  );
  if (!/InstallerSha256:\s*[A-Fa-f0-9]{64}/.test(next)) {
    throw new Error('Could not locate InstallerSha256 field in WinGet installer manifest.');
  }
  next = next.replace(/InstallerSha256:\s*[A-Fa-f0-9]{64}/, `InstallerSha256: ${sha256Upper.toUpperCase()}`);
  return next;
}

export function checkWinGetManifestGuard({ installerYaml, sumsText = '', expectedTag = '' }) {
  const errors = [];
  const raw = String(installerYaml || '');

  if (raw.includes(LOCAL_MARKER)) {
    errors.push(
      'Manifest is still marked HASH_ORIGIN: LOCAL_VERIFICATION_ONLY. Sync against the published GitHub Release before submitting to winget-pkgs.',
    );
  }

  const originMatch = RELEASE_MARKER_RE.exec(raw);
  if (!originMatch) {
    errors.push('Missing HASH_ORIGIN: GITHUB_RELEASE_vX.Y.Z header in installer manifest.');
  }

  const shaMatch = /InstallerSha256:\s*([A-Fa-f0-9]{64})/.exec(raw);
  if (!shaMatch) {
    errors.push('Missing valid 64-hex InstallerSha256 in installer manifest.');
  }

  const urlMatch = /InstallerUrl:\s*(https:\/\/[^\s]+)/.exec(raw);
  if (!urlMatch) {
    errors.push('Missing HTTPS InstallerUrl in installer manifest.');
  } else if (!urlMatch[1].startsWith(`https://github.com/${EXPECTED_REPO}/releases/download/`)) {
    errors.push(`InstallerUrl does not point to ${EXPECTED_REPO} releases: ${urlMatch[1]}`);
  }

  if (expectedTag && urlMatch) {
    const expectedUrl = `https://github.com/${EXPECTED_REPO}/releases/download/${expectedTag}/${INSTALLER_NAME}`;
    if (urlMatch[1] !== expectedUrl) {
      errors.push(`InstallerUrl mismatch: expected '${expectedUrl}', got '${urlMatch[1]}'.`);
    }
    if (originMatch && originMatch[1] !== expectedTag) {
      errors.push(`HASH_ORIGIN tag mismatch: expected '${expectedTag}', got '${originMatch[1]}'.`);
    }
  }

  if (sumsText && shaMatch) {
    const sumsHash = extractHashFromSha256Sums(sumsText, INSTALLER_NAME);
    if (shaMatch[1].toUpperCase() !== sumsHash) {
      errors.push(
        `InstallerSha256 mismatch against SHA256SUMS.txt: manifest=${shaMatch[1].toUpperCase()}, sums=${sumsHash}.`,
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

function parseArgs(argv) {
  const args = {
    fromRelease: '',
    fromLocalDir: '',
    sumsFile: '',
    manifestDir: '',
    checkGuard: false,
    validate: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--from-release') args.fromRelease = argv[++i] ?? '';
    else if (token === '--from-local-dir') args.fromLocalDir = argv[++i] ?? '';
    else if (token === '--sums-file') args.sumsFile = argv[++i] ?? '';
    else if (token === '--manifest-dir') args.manifestDir = argv[++i] ?? '';
    else if (token === '--check-guard') args.checkGuard = true;
    else if (token === '--validate') args.validate = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'AllGood-WinGet-Sync/1.2.3' },
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(destPath, buf);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const releaseTag = args.fromRelease || 'v1.2.3';
  const version = releaseTag.replace(/^v/, '');
  const manifestDir = path.resolve(
    args.manifestDir || path.join('packaging', 'winget', 'manifests', 'a', 'AllGood', 'AllGood', version),
  );
  const installerYamlPath = path.join(manifestDir, 'AllGood.AllGood.installer.yaml');

  if (!existsSync(installerYamlPath)) {
    throw new Error(`WinGet installer manifest not found: ${installerYamlPath}`);
  }

  if (args.checkGuard) {
    const installerYaml = readFileSync(installerYamlPath, 'utf8');
    const sumsText = args.sumsFile ? readFileSync(path.resolve(args.sumsFile), 'utf8') : '';
    const guard = checkWinGetManifestGuard({
      installerYaml,
      sumsText,
      expectedTag: args.fromRelease || '',
    });
    if (!guard.valid) {
      for (const err of guard.errors) {
        console.error(`[sync-winget-manifest] GUARD BLOCKED: ${err}`);
      }
      process.exit(1);
    }
    console.log(`WinGet manifest guard passed: ${installerYamlPath}`);
    return;
  }

  let tmpDir = '';
  try {
    let exePath = '';
    let sumsText = '';

    if (args.fromLocalDir) {
      exePath = path.join(path.resolve(args.fromLocalDir), INSTALLER_NAME);
      const sumsPath = args.sumsFile
        ? path.resolve(args.sumsFile)
        : path.join(path.resolve(args.fromLocalDir), 'SHA256SUMS.txt');
      sumsText = readFileSync(sumsPath, 'utf8');
    } else if (args.fromRelease) {
      if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(args.fromRelease)) {
        throw new Error(`Invalid release tag: '${args.fromRelease}'`);
      }
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'allgood-winget-'));
      const sumsUrl = `https://github.com/${EXPECTED_REPO}/releases/download/${args.fromRelease}/SHA256SUMS.txt`;
      const exeUrl = `https://github.com/${EXPECTED_REPO}/releases/download/${args.fromRelease}/${INSTALLER_NAME}`;
      const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt');
      exePath = path.join(tmpDir, INSTALLER_NAME);
      await downloadFile(sumsUrl, sumsPath);
      await downloadFile(exeUrl, exePath);
      sumsText = readFileSync(sumsPath, 'utf8');
    } else {
      throw new Error('Specify one of --check-guard, --from-release <vX.Y.Z>, or --from-local-dir <dir>');
    }

    const expectedHash = extractHashFromSha256Sums(sumsText, INSTALLER_NAME);
    const actualHash = await computeSha256Upper(exePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Downloaded/local ${INSTALLER_NAME} SHA-256 mismatch: computed=${actualHash}, SHA256SUMS.txt=${expectedHash}`,
      );
    }

    const currentYaml = readFileSync(installerYamlPath, 'utf8');
    const updatedYaml = updateWingetInstallerYaml(currentYaml, {
      sha256Upper: actualHash,
      releaseTag,
    });
    writeFileSync(installerYamlPath, updatedYaml, 'utf8');

    const guard = checkWinGetManifestGuard({
      installerYaml: updatedYaml,
      sumsText,
      expectedTag: releaseTag,
    });
    if (!guard.valid) {
      throw new Error(`Post-update guard failed: ${guard.errors.join('; ')}`);
    }

    if (args.validate) {
      execFileSync('winget.exe', ['validate', '--manifest', manifestDir], { stdio: 'inherit' });
    }

    console.log(`Synced WinGet manifest (${releaseTag}) with verified SHA-256: ${actualHash}`);
  } finally {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[sync-winget-manifest] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
