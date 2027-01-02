#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INVENTORY_OUT = path.join(ROOT_DIR, 'docs', 'compliance', 'license-inventory.json');
const NOTICES_OUT = path.join(ROOT_DIR, 'THIRD_PARTY_NOTICES.md');

const PERMISSIVE_TOKENS = [
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD-1-Clause',
  'ISC',
  '0BSD',
  'CC0-1.0',
  'Unlicense',
  'BlueOak-1.0.0',
  'Python-2.0',
  'PSF-2.0',
  'OFL-1.1',
  'WTFPL',
  'Zlib',
  'MIT-0',
  'BSD',
  'Apache 2.0',
  'Public Domain',
];

const WEAK_COPYLEFT_RE = /\b(MPL-2\.0|MPL-1\.1|LGPL-[0-9.]+|EPL-[0-9.]+|CDDL-[0-9.]+|CC-BY-[0-9.]+)\b/i;
const STRONG_COPYLEFT_RE = /\b(AGPL-[0-9.]+|GPL-[0-9.]+|GPLv[0-9]|SSPL)\b/i;

function normalizeLicenseField(pkg) {
  if (!pkg || typeof pkg !== 'object') return 'UNKNOWN';
  if (typeof pkg.license === 'string' && pkg.license.trim()) {
    return pkg.license.trim();
  }
  if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string') {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    return pkg.licenses
      .map((l) => (typeof l === 'string' ? l : l?.type || 'UNKNOWN'))
      .filter(Boolean)
      .join(' OR ');
  }
  return 'UNKNOWN';
}

export function classifyLicense(licenseExpr) {
  const expr = String(licenseExpr || '').trim();
  if (!expr || expr === 'UNKNOWN' || expr.toUpperCase() === 'UNLICENSED' || expr.startsWith('SEE LICENSE')) {
    return 'unknownOrUnclear';
  }
  if (STRONG_COPYLEFT_RE.test(expr)) {
    return 'strongCopyleft';
  }
  if (WEAK_COPYLEFT_RE.test(expr)) {
    // Allow dual licenses containing permissive options (e.g. "(MIT OR EPL-2.0)") to classify permissive only if explicit OR MIT/Apache/BSD
    if (/\bOR\b/i.test(expr) && /\b(MIT|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|ISC)\b/i.test(expr)) {
      return 'permissive';
    }
    return 'weakCopyleft';
  }
  for (const token of PERMISSIVE_TOKENS) {
    if (expr.toLowerCase().includes(token.toLowerCase())) {
      return 'permissive';
    }
  }
  return 'unknownOrUnclear';
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function collectDirectDeps(manifestPath, ecosystem) {
  const pkg = readJsonSafe(manifestPath);
  if (!pkg) return [];
  const entries = [];
  for (const [depType, map] of [
    ['runtime', pkg.dependencies],
    ['dev', pkg.devDependencies],
  ]) {
    if (!map || typeof map !== 'object') continue;
    for (const [name, versionRange] of Object.entries(map)) {
      if (String(versionRange).startsWith('workspace:')) continue;
      entries.push({ ecosystem, name, versionRange: String(versionRange), depType });
    }
  }
  return entries;
}

function scanPnpmInstalledPackages(rootDir) {
  const pnpmDir = path.join(rootDir, 'node_modules', '.pnpm');
  const map = new Map();
  if (!existsSync(pnpmDir)) return map;

  for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nmDir = path.join(pnpmDir, entry.name, 'node_modules');
    if (!existsSync(nmDir)) continue;

    for (const modEntry of readdirSync(nmDir, { withFileTypes: true })) {
      if (!modEntry.isDirectory() && !modEntry.isSymbolicLink()) continue;
      if (modEntry.name === '.bin') continue;

      if (modEntry.name.startsWith('@')) {
        const scopeDir = path.join(nmDir, modEntry.name);
        if (!existsSync(scopeDir)) continue;
        let scopedChildren = [];
        try {
          scopedChildren = readdirSync(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of scopedChildren) {
          const pkgJsonPath = path.join(scopeDir, child.name, 'package.json');
          const pkg = readJsonSafe(pkgJsonPath);
          if (!pkg?.name || !pkg?.version) continue;
          const key = `${pkg.name}@${pkg.version}`;
          if (!map.has(key)) {
            const license = normalizeLicenseField(pkg);
            map.set(key, {
              ecosystem: 'npm/pnpm',
              name: pkg.name,
              version: pkg.version,
              license,
              category: classifyLicense(license),
            });
          }
        }
      } else {
        const pkgJsonPath = path.join(nmDir, modEntry.name, 'package.json');
        const pkg = readJsonSafe(pkgJsonPath);
        if (!pkg?.name || !pkg?.version) continue;
        const key = `${pkg.name}@${pkg.version}`;
        if (!map.has(key)) {
          const license = normalizeLicenseField(pkg);
          map.set(key, {
            ecosystem: 'npm/pnpm',
            name: pkg.name,
            version: pkg.version,
            license,
            category: classifyLicense(license),
          });
        }
      }
    }
  }

  return map;
}

function scanDesktopLockfile(rootDir) {
  const lockPath = path.join(rootDir, 'desktop', 'package-lock.json');
  const lock = readJsonSafe(lockPath);
  const packages = [];
  if (!lock?.packages || typeof lock.packages !== 'object') return packages;

  const seen = new Set();
  for (const [pkgPath, meta] of Object.entries(lock.packages)) {
    if (!pkgPath || pkgPath === '') continue;
    const parts = pkgPath.split('node_modules/');
    const name = parts[parts.length - 1];
    const version = String(meta?.version || 'unknown');
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let license = normalizeLicenseField(meta);
    if (license === 'UNKNOWN') {
      const installedPkg = readJsonSafe(path.join(rootDir, 'desktop', pkgPath, 'package.json'));
      if (installedPkg) license = normalizeLicenseField(installedPkg);
    }

    packages.push({
      ecosystem: 'desktop/npm',
      name,
      version,
      license,
      category: classifyLicense(license),
    });
  }

  return packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function parseAndroidGradleDependencies(rootDir) {
  const gradlePath = path.join(rootDir, 'apps', 'android', 'app', 'build.gradle.kts');
  if (!existsSync(gradlePath)) return [];
  const raw = readFileSync(gradlePath, 'utf8');
  const deps = [];
  const seen = new Set();

  const knownLicenses = [
    [/^androidx\./, 'Apache-2.0'],
    [/^com\.google\.android\.material:/, 'Apache-2.0'],
    [/^com\.google\.firebase:/, 'Apache-2.0 (Proprietary Google Play Services runtime notes apply)'],
    [/^junit:junit:/, 'EPL-1.0'],
  ];

  const coordRe = /(?:implementation|testImplementation|androidTestImplementation)\(\s*(?:platform\()?"([^"]+)"\)?\s*\)/g;
  let match;
  while ((match = coordRe.exec(raw)) !== null) {
    const coord = match[1].trim();
    if (seen.has(coord)) continue;
    seen.add(coord);

    let license = 'UNKNOWN';
    for (const [re, lic] of knownLicenses) {
      if (re.test(coord)) {
        license = lic;
        break;
      }
    }
    const category = coord.startsWith('com.google.firebase:')
      ? 'unknownOrUnclear'
      : classifyLicense(license);

    deps.push({
      ecosystem: 'android/gradle',
      name: coord,
      version: coord.split(':')[2] || 'bom-managed',
      license,
      category,
    });
  }

  return deps.sort((a, b) => a.name.localeCompare(b.name));
}

function buildAssetInventory(rootDir) {
  const thirdPartyAssets = [
    {
      name: 'Inter font (via next/font/google)',
      location: 'apps/web/src/app/layout.tsx',
      license: 'OFL-1.1',
      owner: 'Rasmus Andersson / Google Fonts',
    },
    {
      name: 'Lucide icons (lucide-react)',
      location: 'apps/web/package.json',
      license: 'ISC',
      owner: 'Lucide Contributors',
    },
    {
      name: 'Electron runtime binaries',
      location: 'desktop/package.json (electron ^33.2.0)',
      license: 'MIT (plus Chromium/Node bundled third-party notices)',
      owner: 'OpenJS Foundation / Electron Contributors',
    },
  ];

  const allGoodOwnedAssets = [
    'apps/web/public/allgood-logo-dark.svg',
    'apps/web/public/allgood-logo-light.svg',
    'apps/web/public/favicon.ico',
    'apps/web/public/icon-192.png',
    'apps/web/public/icon-512.png',
    'apps/web/public/icon-maskable-512.png',
    'apps/web/public/icon.svg',
    'apps/web/public/sounds/relay-notification.wav',
    'apps/web/public/sounds/relay-ringtone.wav',
    'desktop/assets/icon.png',
    'desktop/assets/relay_call_ringtone.wav',
    'desktop/assets/relay_notification.wav',
    'apps/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png',
    'apps/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png',
    'apps/android/app/src/main/res/raw/relay_call_ringtone.wav',
    'apps/android/app/src/main/res/raw/relay_notification.wav',
  ].filter((rel) => existsSync(path.join(rootDir, rel)));

  return { thirdPartyAssets, allGoodOwnedAssets };
}

function summarize(packages) {
  const counts = {
    total: packages.length,
    permissive: 0,
    weakCopyleft: 0,
    strongCopyleft: 0,
    unknownOrUnclear: 0,
  };
  for (const pkg of packages) {
    counts[pkg.category] = (counts[pkg.category] || 0) + 1;
  }
  return counts;
}

export function buildLicenseInventory(rootDir = ROOT_DIR) {
  const directDeps = [
    ...collectDirectDeps(path.join(rootDir, 'package.json'), 'root/npm'),
    ...collectDirectDeps(path.join(rootDir, 'apps', 'server', 'package.json'), 'server/npm'),
    ...collectDirectDeps(path.join(rootDir, 'apps', 'web', 'package.json'), 'web/npm'),
    ...collectDirectDeps(path.join(rootDir, 'packages', 'shared', 'package.json'), 'shared/npm'),
    ...collectDirectDeps(path.join(rootDir, 'desktop', 'package.json'), 'desktop/npm'),
  ];

  const pnpmPackages = [...scanPnpmInstalledPackages(rootDir).values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  const desktopPackages = scanDesktopLockfile(rootDir);
  const androidPackages = parseAndroidGradleDependencies(rootDir);
  const assets = buildAssetInventory(rootDir);

  const allPackages = [...pnpmPackages, ...desktopPackages, ...androidPackages];
  const flagged = allPackages.filter(
    (p) => p.category === 'strongCopyleft' || p.category === 'weakCopyleft' || p.category === 'unknownOrUnclear',
  );

  return {
    schemaVersion: 1,
    project: 'allgood?',
    repository: 'https://github.com/themechanicx/allgood',
    copyrightOwner: 'Mohidul Alom Laskar (AllGood)',
    rootLicenseStatus: 'CONFIRMED_PROPRIETARY_ALL_RIGHTS_RESERVED',
    summary: {
      overall: summarize(allPackages),
      pnpmWorkspace: summarize(pnpmPackages),
      desktopNpm: summarize(desktopPackages),
      androidGradle: summarize(androidPackages),
      directDependenciesCount: directDeps.length,
    },
    directDependencies: directDeps,
    assets,
    flaggedPackages: flagged,
    packages: {
      pnpmWorkspace: pnpmPackages,
      desktopNpm: desktopPackages,
      androidGradle: androidPackages,
    },
  };
}

function renderThirdPartyNotices(inventory) {
  const s = inventory.summary;
  const lines = [
    '# Third-Party Software Notices',
    '',
    'This file is generated automatically by [`scripts/compliance/generate-license-inventory.mjs`](scripts/compliance/generate-license-inventory.mjs) from actual installed workspace packages and manifests.',
    '',
    '## Ownership Separation',
    '- **AllGood-owned code and brand assets:** Covered by the root [`LICENSE`](LICENSE) (Proprietary, Copyright (c) 2027 Mohidul Alom Laskar (AllGood), All Rights Reserved). AllGood makes **no** claim of exclusive ownership over any third-party component listed below.',
    '- **Third-party code, SDKs, fonts, and icons:** Remain the property of their respective copyright holders and are licensed strictly under their upstream license terms.',
    '',
    '## Summary',
    '| Scope | Total | Permissive | Weak Copyleft | Strong Copyleft | Unknown / Special Review |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    `| Monorepo (pnpm workspace) | ${s.pnpmWorkspace.total} | ${s.pnpmWorkspace.permissive} | ${s.pnpmWorkspace.weakCopyleft} | ${s.pnpmWorkspace.strongCopyleft} | ${s.pnpmWorkspace.unknownOrUnclear} |`,
    `| Desktop (Electron / npm) | ${s.desktopNpm.total} | ${s.desktopNpm.permissive} | ${s.desktopNpm.weakCopyleft} | ${s.desktopNpm.strongCopyleft} | ${s.desktopNpm.unknownOrUnclear} |`,
    `| Android (Gradle direct) | ${s.androidGradle.total} | ${s.androidGradle.permissive} | ${s.androidGradle.weakCopyleft} | ${s.androidGradle.strongCopyleft} | ${s.androidGradle.unknownOrUnclear} |`,
    `| **Combined** | **${s.overall.total}** | **${s.overall.permissive}** | **${s.overall.weakCopyleft}** | **${s.overall.strongCopyleft}** | **${s.overall.unknownOrUnclear}** |`,
    '',
    '> Structured machine-readable output: [`docs/compliance/license-inventory.json`](docs/compliance/license-inventory.json).',
    '',
    '## Flagged Licenses (Copyleft, Missing, or Special Terms)',
    '| Ecosystem | Package | Version | License | Category |',
    '| --- | --- | --- | --- | --- |',
  ];

  if (inventory.flaggedPackages.length === 0) {
    lines.push('| _none_ | — | — | — | — |');
  } else {
    for (const pkg of inventory.flaggedPackages) {
      lines.push(`| ${pkg.ecosystem} | \`${pkg.name}\` | \`${pkg.version}\` | ${pkg.license} | ${pkg.category} |`);
    }
  }

  lines.push(
    '',
    '## Fonts, Icons & Bundled Third-Party Assets',
    '| Component | Location | License | Owner |',
    '| --- | --- | --- | --- |',
  );
  for (const a of inventory.assets.thirdPartyAssets) {
    lines.push(`| ${a.name} | \`${a.location}\` | ${a.license} | ${a.owner} |`);
  }

  lines.push('', '## AllGood-Owned Brand & Media Assets');
  for (const rel of inventory.assets.allGoodOwnedAssets) {
    lines.push(`- \`${rel}\``);
  }

  lines.push(
    '',
    '## Direct Dependencies Across Workspaces',
    '| Workspace | Package | Range | Type |',
    '| --- | --- | --- | --- |',
  );
  for (const dep of inventory.directDependencies) {
    lines.push(`| ${dep.ecosystem} | \`${dep.name}\` | \`${dep.versionRange}\` | ${dep.depType} |`);
  }

  lines.push(
    '',
    '## Android Direct Dependencies (Gradle)',
    '| Coordinate | Version | Upstream License / Notes |',
    '| --- | --- | --- |',
  );
  for (const dep of inventory.packages.androidGradle) {
    lines.push(`| \`${dep.name}\` | \`${dep.version}\` | ${dep.license} |`);
  }

  lines.push(
    '',
    '## Regeneration & Verification',
    '```bash',
    'node scripts/compliance/generate-license-inventory.mjs',
    'node scripts/compliance/generate-license-inventory.mjs --check',
    '```',
    '',
    '> Note: Android transitive Maven dependency resolution inside Gradle cache requires network/Gradle license plugin tooling for exhaustive offline JAR-level notices. Direct Android artifacts above are parsed directly from `apps/android/app/build.gradle.kts`.',
    '',
  );

  return lines.join('\n');
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const inventory = buildLicenseInventory(ROOT_DIR);
  const notices = renderThirdPartyNotices(inventory);

  if (checkOnly) {
    if (!existsSync(INVENTORY_OUT) || !existsSync(NOTICES_OUT)) {
      console.error('[license-inventory] Missing generated compliance files.');
      process.exit(1);
    }
    const existingNotices = readFileSync(NOTICES_OUT, 'utf8');
    const existingInv = readJsonSafe(INVENTORY_OUT);
    if (!existingInv || existingInv.summary?.overall?.total === 0) {
      console.error('[license-inventory] license-inventory.json is empty or invalid.');
      process.exit(1);
    }
    for (const dep of inventory.directDependencies) {
      if (!existingNotices.includes(`\`${dep.name}\``)) {
        console.error(`[license-inventory] Direct dependency missing from THIRD_PARTY_NOTICES.md: ${dep.name}`);
        process.exit(1);
      }
    }
    if (!existingNotices.includes('AllGood-Owned Brand & Media Assets')) {
      console.error('[license-inventory] THIRD_PARTY_NOTICES.md missing asset ownership separation.');
      process.exit(1);
    }
    console.log(
      `License compliance check passed: ${inventory.summary.overall.total} packages inventoried (${inventory.flaggedPackages.length} flagged for review).`,
    );
    return;
  }

  mkdirSync(path.dirname(INVENTORY_OUT), { recursive: true });
  writeFileSync(INVENTORY_OUT, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');
  writeFileSync(NOTICES_OUT, notices, 'utf8');

  console.log(
    `Generated ${INVENTORY_OUT} and ${NOTICES_OUT}: ${inventory.summary.overall.total} packages (${inventory.summary.overall.permissive} permissive, ${inventory.summary.overall.weakCopyleft} weakCopyleft, ${inventory.summary.overall.strongCopyleft} strongCopyleft, ${inventory.summary.overall.unknownOrUnclear} unknownOrUnclear).`,
  );
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
