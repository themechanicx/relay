#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const SHA256_LINE_RE = /^([a-f0-9]{64})  ([^/\r\n]+)$/;

function parseArgs(argv) {
  const args = {
    dir: '',
    out: '',
    files: [],
    verify: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dir') {
      args.dir = argv[++i] ?? '';
    } else if (token === '--out') {
      args.out = argv[++i] ?? '';
    } else if (token === '--files') {
      const raw = argv[++i] ?? '';
      args.files = raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    } else if (token === '--verify') {
      args.verify = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  if (!args.dir) {
    throw new Error('Missing required argument: --dir <path>');
  }

  args.dir = path.resolve(args.dir);
  args.out = args.out ? path.resolve(args.out) : path.join(args.dir, 'SHA256SUMS.txt');
  return args;
}

function assertSafeFilename(filename) {
  if (
    !filename ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename === '.' ||
    filename === '..' ||
    path.basename(filename) !== filename
  ) {
    throw new Error(`Invalid release filename: "${filename}"`);
  }
}

async function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function verifyChecksums(dir, sumsPath) {
  if (!existsSync(sumsPath)) {
    throw new Error(`Checksum file not found: ${sumsPath}`);
  }
  const raw = readFileSync(sumsPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error(`Checksum file is empty: ${sumsPath}`);
  }

  const seen = new Set();
  for (const line of lines) {
    const match = SHA256_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`Malformed SHA256SUMS line: "${line}"`);
    }
    const [, expectedHash, filename] = match;
    assertSafeFilename(filename);
    if (seen.has(filename)) {
      throw new Error(`Duplicate entry in SHA256SUMS: "${filename}"`);
    }
    seen.add(filename);

    const filePath = path.join(dir, filename);
    if (!existsSync(filePath)) {
      throw new Error(`Referenced artifact is missing: ${filePath}`);
    }
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) {
      throw new Error(`Referenced artifact is empty or not a file: ${filePath}`);
    }
    const actualHash = await computeSha256(filePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${filename}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
  }

  return lines.length;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.verify) {
    const count = await verifyChecksums(args.dir, args.out);
    console.log(`Verified ${count} SHA-256 checksum(s) in ${args.out}`);
    return;
  }

  if (args.files.length === 0) {
    throw new Error('Missing required argument: --files <comma-separated-filenames>');
  }

  const uniqueSorted = [...new Set(args.files)].sort((a, b) => a.localeCompare(b, 'en'));
  const entries = [];

  for (const filename of uniqueSorted) {
    assertSafeFilename(filename);
    const filePath = path.join(args.dir, filename);
    if (!existsSync(filePath)) {
      throw new Error(`Cannot generate checksum — missing built artifact: ${filePath}`);
    }
    const stats = statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) {
      throw new Error(`Cannot generate checksum — artifact is empty or invalid: ${filePath}`);
    }
    const digest = await computeSha256(filePath);
    entries.push(`${digest}  ${filename}`);
  }

  const content = `${entries.join('\n')}\n`;
  writeFileSync(args.out, content, { encoding: 'utf8' });

  const verifiedCount = await verifyChecksums(args.dir, args.out);
  console.log(`Generated and verified ${verifiedCount} SHA-256 checksum(s) in ${args.out}`);
}

main().catch((err) => {
  console.error(`[generate-checksums] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
