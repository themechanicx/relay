'use client';

import { useEffect, useState } from 'react';
import { Download, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { useCallStore } from '@/features/calls/useCallStore';

export type NativeUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up-to-date'
  | 'portable-available'
  | 'manual-available'
  | 'error';

export interface NativeUpdateState {
  supported: boolean;
  platform: 'desktop' | 'android';
  currentVersion: string;
  currentVersionCode?: number;
  status: NativeUpdateStatus;
  latestVersion: string;
  latestVersionCode?: number;
  progress: number;
  releaseNotes: string;
  error: string;
}

const VALID_STATUSES = new Set<string>([
  'idle',
  'checking',
  'available',
  'downloading',
  'downloaded',
  'up-to-date',
  'portable-available',
  'manual-available',
  'error',
]);

export function parseNativeUpdateState(raw: string | undefined | null): NativeUpdateState | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    const statusRaw = typeof obj.status === 'string' ? obj.status : 'idle';
    const status = (VALID_STATUSES.has(statusRaw) ? statusRaw : 'idle') as NativeUpdateStatus;
    const platform = obj.platform === 'android' ? 'android' : 'desktop';
    const progressRaw = typeof obj.progress === 'number' && Number.isFinite(obj.progress) ? obj.progress : 0;
    return {
      supported: Boolean(obj.supported),
      platform,
      currentVersion: typeof obj.currentVersion === 'string' ? obj.currentVersion.slice(0, 32) : '',
      currentVersionCode:
        typeof obj.currentVersionCode === 'number' && Number.isInteger(obj.currentVersionCode)
          ? obj.currentVersionCode
          : undefined,
      status,
      latestVersion: typeof obj.latestVersion === 'string' ? obj.latestVersion.slice(0, 32) : '',
      latestVersionCode:
        typeof obj.latestVersionCode === 'number' && Number.isInteger(obj.latestVersionCode)
          ? obj.latestVersionCode
          : undefined,
      progress: Math.max(0, Math.min(100, Math.round(progressRaw))),
      releaseNotes: typeof obj.releaseNotes === 'string' ? obj.releaseNotes.slice(0, 500) : '',
      error: typeof obj.error === 'string' ? obj.error.slice(0, 160) : '',
    };
  } catch {
    return null;
  }
}

export function NativeUpdateBanner() {
  const [state, setState] = useState<NativeUpdateState | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string>('');

  useEffect(() => {
    if (typeof window === 'undefined' || !window.RelayNative?.isNativeApp?.()) return;

    const readCurrent = () => {
      const parsed = parseNativeUpdateState(window.RelayNative?.getUpdateState?.());
      if (parsed) setState(parsed);
    };
    readCurrent();

    const prevHandler = window.__relayNativeUpdateState;
    window.__relayNativeUpdateState = (rawJson: string) => {
      const parsed = parseNativeUpdateState(rawJson);
      if (parsed) setState(parsed);
      if (typeof prevHandler === 'function') prevHandler(rawJson);
    };

    return () => {
      window.__relayNativeUpdateState = prevHandler;
    };
  }, []);

  if (!state) return null;
  const visibleStatus =
    state.status === 'available' ||
    state.status === 'downloading' ||
    state.status === 'downloaded' ||
    state.status === 'portable-available' ||
    state.status === 'manual-available';

  if (!visibleStatus) return null;
  if (state.latestVersion && dismissedVersion === state.latestVersion) return null;

  const isDesktop = state.platform === 'desktop';
  const versionLabel = state.latestVersion ? `v${state.latestVersion}` : 'new version';

  const handleAction = () => {
    const callState = useCallStore.getState();
    if (state.status === 'downloaded' && isDesktop && (callState.activeCall || callState.incomingCall)) {
      toast.info('End your current call first to install the update');
      return;
    }
    window.RelayNative?.installUpdate?.();
  };

  const label =
    state.status === 'downloading'
      ? `Downloading allgood? ${versionLabel} (${state.progress}%)`
      : state.status === 'downloaded'
        ? isDesktop
          ? `allgood? ${versionLabel} is ready to install`
          : `allgood? ${versionLabel} downloaded and verified`
        : state.status === 'portable-available'
          ? `allgood? ${versionLabel} available — download updated portable build`
          : state.status === 'manual-available'
            ? `allgood? ${versionLabel} available — download the updated installer`
            : `allgood? ${versionLabel} is available`;

  const actionText =
    state.status === 'downloaded'
      ? isDesktop
        ? 'Restart & update'
        : 'Install now'
      : state.status === 'portable-available' || state.status === 'manual-available'
        ? 'Download'
        : 'Update';

  return (
    <div
      role="region"
      aria-label="allgood? app update"
      className="flex shrink-0 items-center justify-center gap-2.5 border-b border-primary/25 bg-primary/10 px-3 py-1.5 text-xs text-foreground"
    >
      {state.status === 'downloading' ? (
        <RefreshCw className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
      ) : (
        <Download className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
      )}
      <span className="truncate font-medium">{label}</span>
      {state.status !== 'downloading' ? (
        <button
          type="button"
          onClick={handleAction}
          className="shrink-0 rounded-full bg-primary px-2.5 py-0.5 text-[11px] font-semibold text-primary-foreground hover:opacity-90"
        >
          {actionText}
        </button>
      ) : null}
      <button
        type="button"
        aria-label="Dismiss update notification"
        onClick={() => setDismissedVersion(state.latestVersion || 'dismissed')}
        className="rounded-full p-0.5 opacity-70 hover:opacity-100"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
