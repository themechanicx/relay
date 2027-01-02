#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const CANONICAL_ANDROID_CERT_SHA256 =
  '4c9f6d0667961a7ffcdce900bafa48ab6e8904e5cfd79bc37e283fa535c51ead';

function parseArgs(argv) {
  const args = {
    apk: '',
    buildToolsDir: '',
    requireReleaseSignature: false,
    allowDebug: false,
    allowUnsignedMetadataOnly: false,
    expectedCertSha256: '',
    expectedVersionCode: null,
    expectedVersionName: '',
    forbidPermissions: ['android.permission.SYSTEM_ALERT_WINDOW'],
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--apk') {
      args.apk = argv[++i] ?? '';
    } else if (token === '--build-tools-dir') {
      args.buildToolsDir = argv[++i] ?? '';
    } else if (token === '--require-release-signature') {
      args.requireReleaseSignature = true;
    } else if (token === '--allow-debug') {
      args.allowDebug = true;
    } else if (token === '--allow-unsigned-metadata-only') {
      args.allowUnsignedMetadataOnly = true;
    } else if (token === '--expected-cert-sha256') {
      args.expectedCertSha256 = (argv[++i] ?? '').trim().toLowerCase().replace(/:/g, '');
    } else if (token === '--expected-version-code') {
      const n = Number.parseInt(argv[++i] ?? '', 10);
      args.expectedVersionCode = Number.isInteger(n) ? n : null;
    } else if (token === '--expected-version-name') {
      args.expectedVersionName = (argv[++i] ?? '').trim();
    } else if (token === '--forbid-permissions') {
      args.forbidPermissions = (argv[++i] ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
    } else if (token === '--json') {
      args.json = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

function compareVersionsDesc(a, b) {
  const pa = a.split(/[^0-9]+/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(/[^0-9]+/).map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function resolveBuildToolsDir(explicitDir) {
  if (explicitDir) {
    if (!existsSync(explicitDir)) {
      throw new Error(`Specified build-tools directory does not exist: ${explicitDir}`);
    }
    return path.resolve(explicitDir);
  }

  const sdkCandidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '',
  ].filter(Boolean);

  for (const sdkRoot of sdkCandidates) {
    const btRoot = path.join(sdkRoot, 'build-tools');
    if (!existsSync(btRoot)) continue;
    const versions = readdirSync(btRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort(compareVersionsDesc);
    if (versions.length > 0) {
      return path.join(btRoot, versions[0]);
    }
  }

  throw new Error('Could not locate Android SDK build-tools directory. Pass --build-tools-dir.');
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function runTool(exePath, toolArgs) {
  const isBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(exePath);
  if (isBatch) {
    return execFileSync('cmd.exe', ['/c', exePath, ...toolArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return execFileSync(exePath, toolArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function parseApksignerOutput(output) {
  const verifies = /^Verifies\s*$/m.test(output);
  const v1 = /Verified using v1 scheme \(JAR signing\):\s*true/i.test(output);
  const v2 = /Verified using v2 scheme \(APK Signature Scheme v2\):\s*true/i.test(output);
  const v3 = /Verified using v3 scheme \(APK Signature Scheme v3\):\s*true/i.test(output);

  // Supports both build-tools <=36 ("Signer #1 certificate ...") and build-tools >=37 ("V2 Signer: certificate ...").
  const dnMatch =
    /V3(?:\.\d+)?\s+Signer:\s*certificate DN:\s*(.+)/i.exec(output) ||
    /V2\s+Signer:\s*certificate DN:\s*(.+)/i.exec(output) ||
    /Signer #1 certificate DN:\s*(.+)/i.exec(output) ||
    /certificate DN:\s*(.+)/i.exec(output);
  const shaMatch =
    /V3(?:\.\d+)?\s+Signer:\s*certificate SHA-256 digest:\s*([a-f0-9]+)/i.exec(output) ||
    /V2\s+Signer:\s*certificate SHA-256 digest:\s*([a-f0-9]+)/i.exec(output) ||
    /Signer #1 certificate SHA-256 digest:\s*([a-f0-9]+)/i.exec(output) ||
    /certificate SHA-256 digest:\s*([a-f0-9]+)/i.exec(output);

  return {
    verifies,
    v1,
    v2,
    v3,
    signerDn: dnMatch ? dnMatch[1].trim() : '',
    certSha256: shaMatch ? shaMatch[1].trim().toLowerCase() : '',
  };
}

export function parseAapt2Badging(output) {
  const pkgLine = /^package:\s+name='([^']+)'\s+versionCode='([0-9]+)'\s+versionName='([^']*)'/m.exec(
    output,
  );
  return {
    packageName: pkgLine ? pkgLine[1] : '',
    versionCode: pkgLine ? Number.parseInt(pkgLine[2], 10) : null,
    versionName: pkgLine ? pkgLine[3] : '',
  };
}

export function parseAapt2Permissions(output) {
  const perms = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /uses-permission:\s*name='([^']+)'/.exec(line);
    if (match) perms.push(match[1]);
  }
  return perms;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.apk) {
    throw new Error('Missing required argument: --apk <path>');
  }
  if (args.requireReleaseSignature && (args.allowDebug || args.allowUnsignedMetadataOnly)) {
    throw new Error(
      'Cannot combine --require-release-signature with --allow-debug or --allow-unsigned-metadata-only.',
    );
  }
  if (args.expectedCertSha256 && !/^[a-f0-9]{64}$/.test(args.expectedCertSha256)) {
    throw new Error('--expected-cert-sha256 must be a 64-character hex SHA-256 digest.');
  }

  const apkPath = path.resolve(args.apk);
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const stats = statSync(apkPath);
  if (!stats.isFile() || stats.size <= 0) {
    throw new Error(`APK is empty or invalid: ${apkPath}`);
  }

  const btDir = resolveBuildToolsDir(args.buildToolsDir);
  const apksignerBin = path.join(btDir, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
  const aapt2Bin = path.join(btDir, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
  if (!existsSync(apksignerBin) || !existsSync(aapt2Bin)) {
    throw new Error(`Missing apksigner or aapt2 in ${btDir}`);
  }

  const apkSha256 = await computeFileSha256(apkPath);
  const badgingOut = runTool(aapt2Bin, ['dump', 'badging', apkPath]);
  const permissionsOut = runTool(aapt2Bin, ['dump', 'permissions', apkPath]);
  const badging = parseAapt2Badging(badgingOut);
  const permissions = parseAapt2Permissions(permissionsOut);

  let sigInfo = {
    signed: false,
    verifies: false,
    v1: false,
    v2: false,
    v3: false,
    signerDn: '',
    certSha256: '',
    isDebugCert: false,
    verifyError: '',
  };

  try {
    const apksignerOut = runTool(apksignerBin, ['verify', '--verbose', '--print-certs', apkPath]);
    const parsed = parseApksignerOutput(apksignerOut);
    sigInfo = {
      signed: parsed.verifies,
      ...parsed,
      isDebugCert: /CN\s*=\s*Android Debug/i.test(parsed.signerDn),
      verifyError: '',
    };
  } catch (err) {
    const combined = `${err?.stdout || ''}${err?.stderr || ''}`.trim();
    sigInfo.verifyError = combined || (err instanceof Error ? err.message : String(err));
  }

  const failures = [];

  if (args.expectedVersionCode !== null && badging.versionCode !== args.expectedVersionCode) {
    failures.push(
      `versionCode mismatch: expected ${args.expectedVersionCode}, got ${badging.versionCode}`,
    );
  }
  if (args.expectedVersionName && badging.versionName !== args.expectedVersionName) {
    failures.push(
      `versionName mismatch: expected '${args.expectedVersionName}', got '${badging.versionName}'`,
    );
  }
  for (const forbidden of args.forbidPermissions) {
    if (permissions.includes(forbidden)) {
      failures.push(`Forbidden permission present in APK: ${forbidden}`);
    }
  }

  if (args.requireReleaseSignature) {
    if (!sigInfo.verifies) {
      failures.push(`APK signature verification failed: ${sigInfo.verifyError || 'not verified'}`);
    }
    if (sigInfo.isDebugCert) {
      failures.push(`APK is signed with Android Debug certificate (${sigInfo.signerDn}).`);
    }
    if (!sigInfo.v2) {
      failures.push('APK is missing required APK Signature Scheme v2.');
    }
    if (!sigInfo.v3) {
      failures.push('APK is missing required APK Signature Scheme v3.');
    }
  } else if (!args.allowUnsignedMetadataOnly && !sigInfo.verifies) {
    failures.push(
      `APK is not validly signed: ${sigInfo.verifyError || 'missing signature'}`,
    );
  }

  if (args.allowDebug && sigInfo.verifies && !sigInfo.v2) {
    failures.push('Debug APK is missing APK Signature Scheme v2.');
  }

  if (args.expectedCertSha256) {
    if (sigInfo.certSha256 !== args.expectedCertSha256) {
      failures.push(
        `Signing certificate SHA-256 mismatch: expected ${args.expectedCertSha256}, got ${sigInfo.certSha256 || '(none)'}`,
      );
    }
  }

  const report = {
    apkPath,
    fileName: path.basename(apkPath),
    sizeBytes: stats.size,
    apkSha256,
    packageName: badging.packageName,
    versionCode: badging.versionCode,
    versionName: badging.versionName,
    permissionsCount: permissions.length,
    permissions,
    signature: sigInfo,
    passed: failures.length === 0,
    failures,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== ${report.fileName} ===`);
    console.log(`  Package      : ${report.packageName}`);
    console.log(`  Version      : ${report.versionName} (code ${report.versionCode})`);
    console.log(`  SizeBytes    : ${report.sizeBytes}`);
    console.log(`  APK SHA-256  : ${report.apkSha256}`);
    console.log(`  Signed       : ${sigInfo.signed} (v1=${sigInfo.v1}, v2=${sigInfo.v2}, v3=${sigInfo.v3})`);
    console.log(`  Signer DN    : ${sigInfo.signerDn || '(none)'}`);
    console.log(`  Cert SHA-256 : ${sigInfo.certSha256 || '(none)'}`);
    console.log(`  Permissions  : ${permissions.length} (forbidden check: ${args.forbidPermissions.join(', ')})`);
  }

  if (failures.length > 0) {
    for (const msg of failures) {
      console.error(`[verify-android-apk] ERROR: ${msg}`);
    }
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('verify-android-apk.mjs')) {
  main().catch((err) => {
    console.error(`[verify-android-apk] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
