export type PwaTargetOs = 'windows' | 'android' | 'mac' | 'linux' | 'ios' | 'unknown';

export interface StandaloneCheckWindow {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: Navigator | { standalone?: boolean };
}

export const PWA_TRUST_COPY =
  'Served directly over HTTPS from allgood-chat.vercel.app — no sideloaded installer binary required, and updates apply automatically when you reload or reopen. Browser install steps vary by device and OS.';

export function detectStandaloneMode(win?: StandaloneCheckWindow | null): boolean {
  if (!win) return false;
  try {
    if ((win.navigator as { standalone?: boolean } | undefined)?.standalone === true) {
      return true;
    }
    if (typeof win.matchMedia === 'function') {
      return Boolean(win.matchMedia('(display-mode: standalone)').matches);
    }
  } catch {
    return false;
  }
  return false;
}

export function getPwaFallbackInstructions(os: PwaTargetOs): {
  title: string;
  steps: readonly string[];
} {
  switch (os) {
    case 'ios':
      return {
        title: 'Install on iPhone or iPad (Safari)',
        steps: [
          'Open allgood-chat.vercel.app in Safari.',
          'Tap the Share button in the browser toolbar.',
          'Select "Add to Home Screen", then tap "Add".',
        ],
      };
    case 'android':
      return {
        title: 'Install on Android (Chrome, Edge, or Firefox)',
        steps: [
          'Open allgood-chat.vercel.app in Chrome, Edge, or Firefox.',
          'Tap the browser menu (three dots) in the top-right corner.',
          'Select "Install app" or "Add to Home screen", then confirm.',
        ],
      };
    case 'mac':
      return {
        title: 'Install on macOS (Safari, Chrome, or Edge)',
        steps: [
          'Open allgood-chat.vercel.app in Chrome, Edge, or Safari 17+.',
          'In Chrome/Edge: click the Install icon in the address bar or menu → "Install allgood?".',
          'In Safari: open File → "Add to Dock…".',
        ],
      };
    case 'windows':
    case 'linux':
      return {
        title: 'Install on Desktop (Chrome or Edge)',
        steps: [
          'Open allgood-chat.vercel.app in Chrome, Edge, or another Chromium browser.',
          'Click the Install app icon in the right side of the address bar.',
          'Confirm "Install" to add allgood? to your app launcher or desktop.',
        ],
      };
    default:
      return {
        title: 'Install from your browser menu',
        steps: [
          'Open allgood-chat.vercel.app in a supported browser (Chrome, Edge, Safari, or Firefox).',
          'Open the browser menu or Share sheet.',
          'Choose "Install app", "Add to Home Screen", or "Add to Dock".',
        ],
      };
  }
}
