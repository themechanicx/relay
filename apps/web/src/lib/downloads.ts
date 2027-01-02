export const RELEASE_TAG = 'v1.2.3';
export const GITHUB_REPO = 'themechanicx/allgood';
export const RELEASE_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
export const SHA256SUMS_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/SHA256SUMS.txt`;
export const SHA256SUMS_BUNDLE_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/SHA256SUMS.txt.sigstore.json`;

export const CANONICAL_RELEASE_FILES = [
  'AllGood-Android.apk',
  'AllGood-Windows-Setup.exe',
  'AllGood-Windows-Portable.exe',
  'AllGood-Linux.AppImage',
  'AllGood-macOS.dmg',
  'AllGood-macOS.zip',
] as const;

export const CANONICAL_MANIFEST_FILES = [
  'SHA256SUMS.txt',
  'SHA256SUMS.txt.sigstore.json',
] as const;

export type CanonicalReleaseFile = (typeof CANONICAL_RELEASE_FILES)[number];

export const DOWNLOAD_LINKS = {
  androidApk: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-Android.apk`,
  windowsSetup: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-Windows-Setup.exe`,
  windowsPortable: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-Windows-Portable.exe`,
  macDmg: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-macOS.dmg`,
  macZip: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-macOS.zip`,
  linuxAppImage: `https://github.com/${GITHUB_REPO}/releases/latest/download/AllGood-Linux.AppImage`,
} as const;

export const PLATFORM_SECURITY_STATUS = {
  android: {
    label: 'Self-signed release APK sideload',
    detail:
      'Signed with the consistent AllGood release keystore across updates. Android Play Protect may show an unknown-developer prompt for sideloaded APKs. The built-in updater verifies SHA-256 before launching the Android package installer.',
  },
  windows: {
    label: 'Unsigned installer (.exe)',
    detail:
      'No paid Authenticode certificate yet; Windows SmartScreen may display an unknown-publisher warning. Verify the SHA-256 checksum before running. Supports in-app updates via the NSIS installer.',
  },
  linux: {
    label: 'Unsigned AppImage',
    detail:
      'No GPG or commercial signature yet. Verify integrity using SHA256SUMS.txt and GitHub Actions build provenance (when published on releases built by the hardened workflow).',
  },
  mac: {
    label: 'Unsigned & not notarized',
    detail:
      'Not signed or notarized with a paid Apple Developer account. macOS Gatekeeper will warn on first open and automatic in-app updates are disabled (manual download checks only). The AllGood Web App (PWA) is recommended on macOS.',
  },
  pwa: {
    label: 'Browser-installed HTTPS Web App (PWA)',
    detail:
      'Served directly over HTTPS from allgood-chat.vercel.app with no sideloaded installer binary. Updates automatically when you reload or reopen the app.',
  },
} as const;
