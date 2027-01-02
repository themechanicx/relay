'use client';

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { AuditLogDTO, DeviceSessionDTO, MergeAccountResultDTO, PrivacySettingsDTO, PublicUser, StorageBreakdownDTO } from '@chat/shared';
import { AlertTriangle, Bell, BellOff, Camera, ChevronDown, Copy, FileText, HardDrive, KeyRound, Laptop, Loader2, LogOut, Merge, PhoneCall, QrCode, ShieldBan, ShieldCheck, Trash2, Volume2 } from 'lucide-react';
import QRCode from 'qrcode';
import { GoogleSignInButton } from '@/features/auth/GoogleSignInButton';
import { previewCallRingtone, previewNotificationTone } from '@/features/calls/ringtone';
import { ensureDeviceKeyRegistered, rotateDeviceKey } from '@/features/e2ee/e2eeStore';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import { useTheme } from 'next-themes';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { apiFetch } from '@/lib/api';
import { clearOfflineCache } from '@/lib/offlineDb';
import { getChatLockConfig, setupChatLockSecretCode } from '@/lib/chatLock';
import {
  getPushState,
  getServerPushStatus,
  sendTestPush,
  stopNativeBackgroundStream,
  subscribeWebPush,
  syncPushSubscriptionIfGranted,
  unsubscribeWebPush,
  type PushStatus,
} from '@/lib/push';
import { cn } from '@/lib/utils';
import { useAuth } from '@/stores/auth';
import {
  APP_THEME_OPTIONS,
  CHAT_THEME_OPTIONS,
  usePreferencesStore,
  type ChatFontSize,
} from '@/stores/preferences';
import { ChatAvatar } from './ChatAvatar';
import { uploadFile } from './upload';
import { CONVERSATIONS_QUERY_KEY } from './useConversations';
import {
  parseNativeUpdateState,
  type NativeUpdateState,
} from '@/components/NativeUpdateBanner';
import { DpdpRightsSection } from '@/components/DpdpRightsSection';

type SettingsTab = 'profile' | 'privacy' | 'devices' | 'security';

interface ProfileSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: SettingsTab;
}

export function ProfileSettingsDialog({
  open,
  onOpenChange,
  initialTab = 'profile',
}: ProfileSettingsDialogProps) {
  const user = useAuth((s) => s.user);
  const accessToken = useAuth((s) => s.accessToken);
  const setSession = useAuth((s) => s.setSession);
  const clearSession = useAuth((s) => s.clear);
  const tabScopedDemo = useAuth((s) => s.tabScopedDemo);
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [tab, setTab] = useState<SettingsTab>('profile');
  const [name, setName] = useState(user?.name ?? '');
  const [username, setUsername] = useState(user?.username ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [websiteLink, setWebsiteLink] = useState(user?.websiteLink ?? '');
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeIdentifier, setMergeIdentifier] = useState('');
  const [mergePassword, setMergePassword] = useState('');
  const [merging, setMerging] = useState(false);
  const [bio, setBio] = useState(user?.bio ?? '');
  const [showLastSeen, setShowLastSeen] = useState<'everyone' | 'contacts' | 'nobody'>(
    user?.privacy?.showLastSeen ?? 'everyone',
  );
  const [sendReadReceipts, setSendReadReceipts] = useState(
    user?.privacy?.sendReadReceipts ?? true,
  );
  const [profilePhoto, setProfilePhoto] = useState<'everyone' | 'contacts' | 'nobody'>(
    user?.privacy?.profilePhoto ?? 'everyone',
  );
  const [aboutPrivacy, setAboutPrivacy] = useState<'everyone' | 'contacts' | 'nobody'>(
    user?.privacy?.about ?? 'everyone',
  );
  const [groupAdd, setGroupAdd] = useState<'everyone' | 'contacts' | 'nobody'>(
    user?.privacy?.groupAdd ?? 'everyone',
  );
  const [silenceUnknownCallers, setSilenceUnknownCallers] = useState(
    Boolean(user?.privacy?.silenceUnknownCallers),
  );
  const [relayCallsOnly, setRelayCallsOnly] = useState(Boolean(user?.privacy?.relayCallsOnly));
  const [disableLinkPreviews, setDisableLinkPreviews] = useState(
    Boolean(user?.privacy?.disableLinkPreviews),
  );
  const [hideMessagePreview, setHideMessagePreview] = useState(
    Boolean(user?.privacy?.hideMessagePreview),
  );
  const [defaultSecretChats, setDefaultSecretChats] = useState(
    Boolean(user?.privacy?.defaultSecretChats),
  );
  const [scamShieldEnabled, setScamShieldEnabled] = useState(
    user?.privacy?.scamShieldEnabled ?? true,
  );
  const [blockUnknownScreenShare, setBlockUnknownScreenShare] = useState(
    user?.privacy?.blockUnknownScreenShare ?? true,
  );
  const [guardianUserId, setGuardianUserId] = useState<string>(user?.guardianUserId ?? '');
  const [guardianSaving, setGuardianSaving] = useState(false);
  const [contactsList, setContactsList] = useState<PublicUser[]>([]);
  const [storageStats, setStorageStats] = useState<StorageBreakdownDTO | null>(null);
  const [browserQuotaMb, setBrowserQuotaMb] = useState<number | null>(null);
  const [twoStepPinInput, setTwoStepPinInput] = useState('');
  const [twoStepPassword, setTwoStepPassword] = useState('');
  const [twoStepBusy, setTwoStepBusy] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [secretCodeInput, setSecretCodeInput] = useState('');
  const [hideLockedChats, setHideLockedChats] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [clearingCache, setClearingCache] = useState(false);
  const fontSize = usePreferencesStore((s) => s.fontSize);
  const appTheme = usePreferencesStore((s) => s.appTheme);
  const hasExplicitTheme = usePreferencesStore((s) => s.hasExplicitTheme);
  const setAppTheme = usePreferencesStore((s) => s.setAppTheme);
  const chatTheme = usePreferencesStore((s) => s.chatTheme);
  const setFontSize = usePreferencesStore((s) => s.setFontSize);
  const setChatTheme = usePreferencesStore((s) => s.setChatTheme);
  const { setTheme, resolvedTheme } = useTheme();
  const activeAppThemeId = hasExplicitTheme
    ? appTheme
    : resolvedTheme === 'dark'
      ? 'executive-dark'
      : 'executive-charcoal';
  const hydratePrefs = usePreferencesStore((s) => s.hydrate);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatus>('unsupported');
  const [serverSubCount, setServerSubCount] = useState<number | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [blocks, setBlocks] = useState<PublicUser[]>([]);
  const [sessions, setSessions] = useState<DeviceSessionDTO[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogDTO[]>([]);
  const [myFingerprint, setMyFingerprint] = useState<string | null>(null);
  const [loadingTab, setLoadingTab] = useState(false);
  const [nativeDiag, setNativeDiag] = useState<{
    isNative: boolean;
    connected: boolean;
    hasToken: boolean;
    notificationsGranted: boolean;
    canFullScreen: boolean;
    canOverlay: boolean;
    ignoringBatteryOpt: boolean;
    lastError?: string;
  } | null>(null);
  const [nativeUpdate, setNativeUpdate] = useState<NativeUpdateState | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const readDiag = () => {
      try {
        const raw = window.RelayNative?.getNativeDiagnostics?.();
        if (!raw) {
          setNativeDiag(null);
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          setNativeDiag(null);
          return;
        }
        const diag = parsed as {
          isNative?: unknown;
          connected?: unknown;
          hasToken?: unknown;
          notificationsGranted?: unknown;
          canFullScreen?: unknown;
          canOverlay?: unknown;
          ignoringBatteryOpt?: unknown;
          lastError?: unknown;
        };
        setNativeDiag({
          isNative: Boolean(diag.isNative),
          connected: Boolean(diag.connected),
          hasToken: Boolean(diag.hasToken),
          notificationsGranted: Boolean(diag.notificationsGranted),
          canFullScreen: Boolean(diag.canFullScreen),
          canOverlay: Boolean(diag.canOverlay),
          ignoringBatteryOpt: Boolean(diag.ignoringBatteryOpt),
          lastError: typeof diag.lastError === 'string' ? diag.lastError : undefined,
        });
      } catch {
        setNativeDiag(null);
      }
    };
    readDiag();
    const readUpdate = () => {
      try {
        setNativeUpdate(parseNativeUpdateState(window.RelayNative?.getUpdateState?.()));
      } catch {
        setNativeUpdate(null);
      }
    };
    readUpdate();
    const prevUpdateHandler = window.__relayNativeUpdateState;
    window.__relayNativeUpdateState = (rawJson: string) => {
      const parsed = parseNativeUpdateState(rawJson);
      if (parsed) setNativeUpdate(parsed);
      if (typeof prevUpdateHandler === 'function') prevUpdateHandler(rawJson);
    };
    if (tab !== 'profile') {
      return () => {
        window.__relayNativeUpdateState = prevUpdateHandler;
      };
    }
    const timer = window.setInterval(() => {
      readDiag();
      readUpdate();
    }, 3000);
    return () => {
      window.clearInterval(timer);
      window.__relayNativeUpdateState = prevUpdateHandler;
    };
  }, [open, tab]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setName(user?.name ?? '');
    setUsername(user?.username ?? '');
    setEmail(user?.email ?? '');
    setPhone(user?.phone ?? '');
    setWebsiteLink(user?.websiteLink ?? '');
    setMergeOpen(false);
    setMergeIdentifier('');
    setMergePassword('');
    setBio(user?.bio ?? '');
    setShowLastSeen(user?.privacy?.showLastSeen ?? 'everyone');
    setSendReadReceipts(user?.privacy?.sendReadReceipts ?? true);
    setProfilePhoto(user?.privacy?.profilePhoto ?? 'everyone');
    setAboutPrivacy(user?.privacy?.about ?? 'everyone');
    setGroupAdd(user?.privacy?.groupAdd ?? 'everyone');
    setSilenceUnknownCallers(Boolean(user?.privacy?.silenceUnknownCallers));
    setRelayCallsOnly(Boolean(user?.privacy?.relayCallsOnly));
    setDisableLinkPreviews(Boolean(user?.privacy?.disableLinkPreviews));
    setHideMessagePreview(Boolean(user?.privacy?.hideMessagePreview));
    setDefaultSecretChats(Boolean(user?.privacy?.defaultSecretChats));
    setScamShieldEnabled(user?.privacy?.scamShieldEnabled ?? true);
    setBlockUnknownScreenShare(user?.privacy?.blockUnknownScreenShare ?? true);
    setGuardianUserId(user?.guardianUserId ?? '');
    if (user?.id) {
      setHideLockedChats(Boolean(getChatLockConfig(user.id)?.hideLockedChats));
    }
    setQrOpen(false);
    hydratePrefs();
    void Promise.all([getPushState(), getServerPushStatus()]).then(async ([localState, srv]) => {
      setPushStatus(localState);
      if (srv) {
        setServerSubCount(srv.subscriptionCount);
        if (localState === 'enabled' && srv.subscriptionCount === 0) {
          const synced = await syncPushSubscriptionIfGranted();
          setPushStatus(synced);
          const refreshed = await getServerPushStatus();
          if (refreshed) setServerSubCount(refreshed.subscriptionCount);
        }
      } else {
        setServerSubCount(null);
      }
    });
  }, [open, initialTab, user?.name, user?.username, user?.email, user?.phone, user?.websiteLink, user?.bio, user?.privacy?.showLastSeen, user?.privacy?.sendReadReceipts]);

  useEffect(() => {
    if (!open) return;
    if (tab === 'privacy') {
      setLoadingTab(true);
      Promise.all([
        apiFetch<PublicUser[]>('/api/users/me/blocks').catch(() => []),
        apiFetch<StorageBreakdownDTO>('/api/users/me/storage').catch(() => null),
      ])
        .then(([b, st]) => {
          setBlocks(b);
          setStorageStats(st);
        })
        .finally(() => setLoadingTab(false));
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        void navigator.storage
          .estimate()
          .then((est) => {
            if (typeof est.usage === 'number') {
              setBrowserQuotaMb(Number((est.usage / (1024 * 1024)).toFixed(1)));
            }
          })
          .catch(() => undefined);
      }
    } else if (tab === 'devices') {
      setLoadingTab(true);
      apiFetch<DeviceSessionDTO[]>('/api/auth/sessions')
        .then(setSessions)
        .catch(() => setSessions([]))
        .finally(() => setLoadingTab(false));
    } else if (tab === 'security' && user) {
      setLoadingTab(true);
      Promise.all([
        ensureDeviceKeyRegistered(user.id).catch(() => null),
        apiFetch<AuditLogDTO[]>('/api/users/me/audit-log').catch(() => []),
        !user.isDemo && !user.isGuest
          ? apiFetch<PublicUser[]>('/api/contacts').catch(() => [])
          : Promise.resolve([] as PublicUser[]),
      ])
        .then(([idInfo, logs, contacts]) => {
          setMyFingerprint(idInfo?.fingerprint ?? null);
          setAuditLogs(logs);
          setContactsList(Array.isArray(contacts) ? contacts : []);
        })
        .finally(() => setLoadingTab(false));
    }
  }, [open, tab, user]);

  useEffect(() => {
    if (!qrOpen || !user?.id || typeof window === 'undefined') return;
    const link = `${window.location.origin}/chat?addUser=${encodeURIComponent(user.id)}`;
    void QRCode.toDataURL(link, { width: 220, margin: 1 })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [qrOpen, user?.id]);

  if (!user) return null;

  const updateUser = (next: PublicUser) => {
    if (accessToken) {
      setSession({ user: next, accessToken, tabScopedDemo });
    }
  };

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setSaving(true);
    try {
      const cleanUsername = username.trim().toLowerCase().replace(/^@/, '');
      const rawLink = websiteLink.trim();
      const normalizedLink =
        rawLink && !/^https?:\/\//i.test(rawLink) ? `https://${rawLink}` : rawLink;
      const cleanEmail = email.trim().toLowerCase();
      const updated = await apiFetch<PublicUser>('/api/users/me', {
        method: 'PATCH',
        body: JSON.stringify({
          name: trimmed,
          username: cleanUsername || null,
          ...(cleanEmail && cleanEmail !== (user.email ?? '').toLowerCase() ? { email: cleanEmail } : {}),
          phone: phone.trim() || null,
          websiteLink: normalizedLink || null,
          bio: bio.trim() || null,
        }),
      });
      updateUser(updated);
      toast.success('Profile updated');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update profile');
    } finally {
      setSaving(false);
    }
  };

  const handleSavePrivacy = async (next: Partial<PrivacySettingsDTO>) => {
    const merged: PrivacySettingsDTO = {
      showLastSeen: next.showLastSeen ?? showLastSeen,
      sendReadReceipts: next.sendReadReceipts ?? sendReadReceipts,
      profilePhoto: next.profilePhoto ?? profilePhoto,
      about: next.about ?? aboutPrivacy,
      groupAdd: next.groupAdd ?? groupAdd,
      silenceUnknownCallers: next.silenceUnknownCallers ?? silenceUnknownCallers,
      relayCallsOnly: next.relayCallsOnly ?? relayCallsOnly,
      disableLinkPreviews: next.disableLinkPreviews ?? disableLinkPreviews,
      hideMessagePreview: next.hideMessagePreview ?? hideMessagePreview,
      defaultSecretChats: next.defaultSecretChats ?? defaultSecretChats,
      scamShieldEnabled: next.scamShieldEnabled ?? scamShieldEnabled,
      blockUnknownScreenShare: next.blockUnknownScreenShare ?? blockUnknownScreenShare,
    };
    const prev = {
      showLastSeen,
      sendReadReceipts,
      profilePhoto,
      about: aboutPrivacy,
      groupAdd,
      silenceUnknownCallers,
      relayCallsOnly,
      disableLinkPreviews,
      hideMessagePreview,
    };
    setShowLastSeen(merged.showLastSeen);
    setSendReadReceipts(merged.sendReadReceipts);
    setProfilePhoto(merged.profilePhoto ?? 'everyone');
    setAboutPrivacy(merged.about ?? 'everyone');
    setGroupAdd(merged.groupAdd ?? 'everyone');
    setSilenceUnknownCallers(Boolean(merged.silenceUnknownCallers));
    setRelayCallsOnly(Boolean(merged.relayCallsOnly));
    setDisableLinkPreviews(Boolean(merged.disableLinkPreviews));
    setHideMessagePreview(Boolean(merged.hideMessagePreview));
    setDefaultSecretChats(Boolean(merged.defaultSecretChats));
    setScamShieldEnabled(merged.scamShieldEnabled ?? true);
    setBlockUnknownScreenShare(merged.blockUnknownScreenShare ?? true);
    try {
      const updated = await apiFetch<PublicUser>('/api/users/me', {
        method: 'PATCH',
        body: JSON.stringify({ privacy: merged }),
      });
      updateUser(updated);
      toast.success('Privacy updated');
    } catch {
      setShowLastSeen(prev.showLastSeen);
      setSendReadReceipts(prev.sendReadReceipts);
      setProfilePhoto(prev.profilePhoto);
      setAboutPrivacy(prev.about);
      setGroupAdd(prev.groupAdd);
      setSilenceUnknownCallers(prev.silenceUnknownCallers);
      setRelayCallsOnly(prev.relayCallsOnly);
      setDisableLinkPreviews(prev.disableLinkPreviews);
      setHideMessagePreview(prev.hideMessagePreview);
      toast.error('Could not update privacy settings');
    }
  };

  const handleClearLocalCache = async () => {
    setClearingCache(true);
    try {
      await clearOfflineCache();
      toast.success('Local offline cache cleared');
    } catch {
      toast.error('Could not clear local cache');
    } finally {
      setClearingCache(false);
    }
  };

  const handleUnblock = async (targetId: string) => {
    try {
      await apiFetch(`/api/users/me/blocks/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      setBlocks((prev) => prev.filter((b) => b.id !== targetId));
      await queryClient.invalidateQueries({ queryKey: CONVERSATIONS_QUERY_KEY });
      toast.success('User unblocked');
    } catch {
      toast.error('Could not unblock user');
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    try {
      await apiFetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      toast.success('Device signed out');
    } catch {
      toast.error('Could not revoke session');
    }
  };

  const handleRevokeOthers = async () => {
    try {
      const res = await apiFetch<{ ok: boolean; revokedCount: number }>('/api/auth/sessions', {
        method: 'DELETE',
      });
      setSessions((prev) => prev.filter((s) => s.current));
      toast.success(
        res.revokedCount === 0
          ? 'No other active devices'
          : `Signed out ${res.revokedCount} other ${res.revokedCount === 1 ? 'device' : 'devices'}`,
      );
    } catch {
      toast.error('Could not sign out other devices');
    }
  };

  const handleAvatarChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    try {
      const uploaded = await uploadFile(file, 'avatar');
      const updated = await apiFetch<PublicUser>('/api/users/me', {
        method: 'PATCH',
        body: JSON.stringify({ avatarKey: uploaded.key }),
      });
      updateUser(updated);
      toast.success('Profile photo updated');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not upload avatar');
    } finally {
      setUploading(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setUploading(true);
    try {
      const updated = await apiFetch<PublicUser>('/api/users/me', {
        method: 'PATCH',
        body: JSON.stringify({ avatarKey: null }),
      });
      updateUser(updated);
      toast.success('Profile photo removed');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove avatar');
    } finally {
      setUploading(false);
    }
  };

  const handleTogglePush = async () => {
    setPushBusy(true);
    try {
      if (pushStatus === 'enabled') {
        await unsubscribeWebPush();
        setPushStatus('disabled');
        const srv = await getServerPushStatus();
        if (srv) setServerSubCount(srv.subscriptionCount);
        toast.success('Push notifications turned off');
      } else {
        const res = await subscribeWebPush();
        setPushStatus(res);
        const srv = await getServerPushStatus();
        if (srv) setServerSubCount(srv.subscriptionCount);
        if (res === 'enabled') toast.success('Push notifications enabled');
        else if (res === 'denied') toast.error('Notifications blocked in browser settings');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update notification settings');
    } finally {
      setPushBusy(false);
    }
  };

  const handleTestPush = async () => {
    setTestingPush(true);
    try {
      const res = await sendTestPush();
      setServerSubCount(res.subscriptionCount);
      const totalDelivered = res.sent + (res.fcmSent ?? 0) + (res.nativeSent ?? 0);
      if (totalDelivered > 0) {
        toast.success(`Test alert sent to ${totalDelivered} ${totalDelivered === 1 ? 'device' : 'devices'}`);
      } else if (!res.enabled && !nativeDiag?.isNative) {
        toast.error('Web Push is not configured on the server');
      } else if (res.lastError) {
        toast.error(`Push failed: ${res.lastError}`);
      } else if (nativeDiag?.isNative) {
        toast.error('Native background stream is reconnecting — try again in a few seconds.');
      } else {
        toast.error('No registered push devices found — toggle Off then Enable.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send test alert');
    } finally {
      setTestingPush(false);
    }
  };

  const runMerge = async (payload: { identifier?: string; password?: string; googleIdToken?: string }) => {
    const confirmed = window.confirm(
      'Merge that duplicate account into this account? Its chats, messages, contacts, and stories will move here and the duplicate login will be deleted.',
    );
    if (!confirmed) return;
    setMerging(true);
    try {
      const res = await apiFetch<MergeAccountResultDTO>('/api/auth/merge-account', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      updateUser(res.user);
      setMergeOpen(false);
      setMergeIdentifier('');
      setMergePassword('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CONVERSATIONS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ['stories'] }),
        queryClient.invalidateQueries({ queryKey: ['contacts'] }),
      ]);
      toast.success(
        `Accounts merged (${res.mergedConversations} ${res.mergedConversations === 1 ? 'chat' : 'chats'}, ${res.mergedMessages} messages)`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not merge accounts');
    } finally {
      setMerging(false);
    }
  };

  const dirty =
    name.trim() !== user.name ||
    username.trim().toLowerCase().replace(/^@/, '') !== (user.username ?? '') ||
    email.trim().toLowerCase() !== (user.email ?? '').toLowerCase() ||
    phone.trim() !== (user.phone ?? '') ||
    websiteLink.trim() !== (user.websiteLink ?? '') ||
    (bio.trim() || '') !== (user.bio ?? '');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Profile & settings</DialogTitle>
          <DialogDescription>Manage your profile, privacy, notifications, and devices.</DialogDescription>
        </DialogHeader>

        <div role="tablist" aria-label="Settings sections" className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-1">
          {(['profile', 'privacy', 'devices', 'security'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={cn(
                'rounded-md px-2 py-1.5 text-xs font-medium capitalize transition-colors',
                tab === t ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t}
            </button>
          ))}
        </div>

        {tab === 'profile' ? (
          <div className="space-y-4">
            <div className="flex items-center gap-4">
              <div className="relative">
                <ChatAvatar name={user.name} seed={user.id} avatarUrl={user.avatarUrl} size="lg" />
                {uploading ? (
                  <div className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white">
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  </div>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  id="profile-avatar-input"
                  name="profileAvatar"
                  aria-label="Upload profile photo"
                  ref={fileRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => void handleAvatarChange(e)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                >
                  <Camera className="size-4" aria-hidden="true" />
                  Change photo
                </Button>
                {user.avatarUrl ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={uploading}
                    onClick={() => void handleRemoveAvatar()}
                    className="text-danger hover:text-danger"
                  >
                    <Trash2 className="size-4" aria-hidden="true" />
                    Remove
                  </Button>
                ) : null}
              </div>
            </div>

            <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-3">
              <div className="space-y-1">
                <label htmlFor="profile-display-name" className="text-xs font-medium text-muted-foreground">
                  Display name
                </label>
                <Input
                  id="profile-display-name"
                  name="displayName"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={50}
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="profile-username" className="text-xs font-medium text-muted-foreground">
                  Username (@handle)
                </label>
                <Input
                  id="profile-username"
                  name="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  maxLength={24}
                  placeholder="your_handle"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="profile-bio" className="text-xs font-medium text-muted-foreground">
                  Bio / About
                </label>
                <Input
                  id="profile-bio"
                  name="bio"
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  maxLength={160}
                  placeholder="Hey there, I'm on allgood?"
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="profile-phone" className="text-xs font-medium text-muted-foreground">
                    Phone number
                  </label>
                  <Input
                    id="profile-phone"
                    name="phone"
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="+91 98765 43210"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="profile-link" className="text-xs font-medium text-muted-foreground">
                    Website / Link
                  </label>
                  <Input
                    id="profile-link"
                    name="websiteLink"
                    type="url"
                    value={websiteLink}
                    onChange={(e) => setWebsiteLink(e.target.value)}
                    placeholder="https://..."
                  />
                </div>
              </div>
              {!user.isDemo && !user.isGuest ? (
                <div className="space-y-1">
                  <label htmlFor="profile-email" className="text-xs font-medium text-muted-foreground">
                    Email address
                  </label>
                  <Input
                    id="profile-email"
                    name="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                  />
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                {!user.isDemo && !user.isGuest ? (
                  <p className="truncate text-[11px] text-muted-foreground">
                    Link both phone and email here so contacts see one chat.
                  </p>
                ) : (
                  <span />
                )}
                <Button type="submit" size="sm" disabled={saving || !name.trim() || !dirty}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </div>
            </form>

            {!user.isDemo && !user.isGuest ? (
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <button
                  type="button"
                  onClick={() => setMergeOpen((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground"
                >
                  <span className="flex items-center gap-2">
                    <Merge className="size-4 text-primary" aria-hidden="true" />
                    Merge duplicate account
                  </span>
                  <ChevronDown
                    className={cn('size-4 text-muted-foreground transition-transform', mergeOpen && 'rotate-180')}
                    aria-hidden="true"
                  />
                </button>
                {mergeOpen ? (
                  <div className="mt-3 space-y-2.5 border-t border-border/60 pt-2.5">
                    <p className="text-xs text-muted-foreground">
                      Already signed up separately with Email/Google and a phone number? Merge the other account into this one so chats, messages, and contacts combine under one person.
                    </p>
                    <Input
                      aria-label="Other account email or phone"
                      placeholder="Other account email or phone (+91…)"
                      value={mergeIdentifier}
                      onChange={(e) => setMergeIdentifier(e.target.value)}
                      disabled={merging}
                    />
                    <Input
                      aria-label="Other account password"
                      type="password"
                      placeholder="Other account password"
                      value={mergePassword}
                      onChange={(e) => setMergePassword(e.target.value)}
                      disabled={merging}
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="w-full"
                      disabled={merging || !mergeIdentifier.trim() || !mergePassword}
                      onClick={() =>
                        void runMerge({
                          identifier: mergeIdentifier.trim(),
                          password: mergePassword,
                        })
                      }
                    >
                      {merging ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                      {merging ? 'Merging…' : 'Merge into this account'}
                    </Button>
                    <div className="pt-1">
                      <GoogleSignInButton
                        buttonLabel="Merge with Google account"
                        onCredential={(idToken) => runMerge({ googleIdToken: idToken })}
                        onError={(msg) => toast.error(msg)}
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium text-foreground">Appearance</p>
                <div className="flex items-center gap-1 rounded-md border border-border bg-background p-0.5">
                  {(['sm', 'md', 'lg'] as ChatFontSize[]).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => setFontSize(sz)}
                      aria-pressed={fontSize === sz}
                      className={cn(
                        'rounded px-2 py-0.5 text-[11px] font-semibold uppercase',
                        fontSize === sz ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-2 border-t border-border/60 pt-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-foreground">
                    App Theme (Executive Styles)
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {APP_THEME_OPTIONS.find((o) => o.id === activeAppThemeId)?.label}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                  {APP_THEME_OPTIONS.map((opt) => {
                    const active = activeAppThemeId === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setAppTheme(opt.id);
                          setTheme(opt.mode);
                        }}
                        className={cn(
                          'flex flex-col gap-1 rounded-xl border p-1.5 text-left transition-all',
                          active
                            ? 'border-primary bg-accent/60 ring-1 ring-primary/30'
                            : 'border-border bg-card hover:border-primary/40',
                        )}
                      >
                        <span
                          className="flex h-5 w-full overflow-hidden rounded-md border border-black/10"
                          style={{ backgroundColor: opt.swatches[0] }}
                        >
                          <span
                            className="h-full w-2.5 shrink-0"
                            style={{ backgroundColor: opt.swatches[1] }}
                          />
                          <span
                            className="ml-auto h-full w-4"
                            style={{ backgroundColor: opt.swatches[2] }}
                          />
                        </span>
                        <span className="truncate text-[10px] font-medium text-foreground">
                          {opt.label.replace(/^Executive\s+/, 'Exec ')}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Chat bubble override</span>
                <div className="flex items-center gap-1.5">
                  {CHAT_THEME_OPTIONS.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      title={t.label}
                      aria-label={`Chat theme ${t.label}`}
                      aria-pressed={chatTheme === t.id}
                      onClick={() => setChatTheme(t.id)}
                      style={{ backgroundColor: t.swatch }}
                      className={cn(
                        'size-5 rounded-full ring-offset-2 ring-offset-background transition-transform hover:scale-110',
                        chatTheme === t.id && 'ring-2 ring-primary',
                      )}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <button
                type="button"
                onClick={() => setQrOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground"
              >
                <span className="flex items-center gap-2">
                  <QrCode className="size-4 text-primary" aria-hidden="true" />
                  My Contact QR Code
                </span>
                <ChevronDown
                  className={cn('size-4 text-muted-foreground transition-transform', qrOpen && 'rotate-180')}
                  aria-hidden="true"
                />
              </button>
              {qrOpen ? (
                <div className="mt-3 flex flex-col items-center gap-2 border-t border-border/60 pt-3">
                  {qrDataUrl ? (
                    <img src={qrDataUrl} alt="My allgood? contact QR code" className="size-40 rounded-lg border border-border bg-white p-1" />
                  ) : (
                    <Loader2 className="size-6 animate-spin text-muted-foreground" aria-hidden="true" />
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const link = `${window.location.origin}/chat?addUser=${encodeURIComponent(user.id)}`;
                      void navigator.clipboard?.writeText(link).then(
                        () => toast.success('Contact link copied'),
                        () => toast.error('Could not copy link'),
                      );
                    }}
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    Copy contact link
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {nativeDiag?.isNative ? 'Native background alerts' : 'Push notifications'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {nativeDiag?.isNative
                      ? nativeDiag.connected
                        ? 'Connected via allgood? native background service (no browser push service needed).'
                        : 'Connecting to allgood? native background service for calls and messages…'
                      : pushStatus === 'enabled'
                        ? `Alerts enabled${serverSubCount !== null ? ` · ${serverSubCount} synced ${serverSubCount === 1 ? 'device' : 'devices'}` : ''}.`
                        : pushStatus === 'unconfigured'
                          ? 'Add VAPID keys on the server to activate push.'
                          : pushStatus === 'denied'
                            ? 'Blocked in browser — tap the lock icon in your address bar → Permissions → Allow Notifications, then reload.'
                            : pushStatus === 'unsupported'
                              ? 'Not supported in this browser.'
                              : 'Get notified when allgood? is closed or in the background.'}
                  </p>
                </div>
                {nativeDiag?.isNative ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={testingPush}
                    onClick={() => void handleTestPush()}
                    className="shrink-0"
                  >
                    {testingPush ? 'Sending…' : 'Test alert'}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant={pushStatus === 'enabled' ? 'secondary' : 'outline'}
                    size="sm"
                    disabled={
                      pushBusy ||
                      pushStatus === 'unconfigured' ||
                      pushStatus === 'unsupported' ||
                      pushStatus === 'denied'
                    }
                    onClick={() => void handleTogglePush()}
                  >
                    {pushStatus === 'enabled' ? (
                      <>
                        <BellOff className="size-4" aria-hidden="true" />
                        Off
                      </>
                    ) : (
                      <>
                        <Bell className="size-4" aria-hidden="true" />
                        Enable
                      </>
                    )}
                  </Button>
                )}
              </div>
              {!nativeDiag?.isNative && pushStatus === 'enabled' ? (
                <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <p className="text-[11px] text-muted-foreground">
                    On Android, set allgood?/Chrome battery to &quot;Unrestricted&quot; for reliable closed-app rings.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={testingPush}
                    onClick={() => void handleTestPush()}
                    className="h-7 shrink-0 text-xs"
                  >
                    {testingPush ? 'Sending…' : 'Test alert'}
                  </Button>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => previewCallRingtone()}
                  className="h-7 gap-1.5 text-xs"
                >
                  <PhoneCall className="size-3.5 text-primary" aria-hidden="true" />
                  Call ringtone
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => previewNotificationTone()}
                  className="h-7 gap-1.5 text-xs"
                >
                  <Volume2 className="size-3.5 text-primary" aria-hidden="true" />
                  Message sound
                </Button>
                {typeof window !== 'undefined' && window.RelayNative?.triggerTestIncomingCall ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => window.RelayNative?.triggerTestIncomingCall?.()}
                    className="h-7 gap-1.5 text-xs"
                  >
                    Test native ring
                  </Button>
                ) : null}
                {typeof window !== 'undefined' && window.RelayNative?.triggerDelayedTestCall ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      window.RelayNative?.triggerDelayedTestCall?.(5000);
                      toast.info('Lock your phone now — allgood? will ring full-screen in 5 seconds!');
                    }}
                    className="h-7 gap-1.5 text-xs"
                  >
                    Test lock-screen ring (5s)
                  </Button>
                ) : null}
              </div>

              {nativeDiag?.isNative ? (
                <div className="space-y-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5 text-[11px] font-semibold',
                        nativeDiag.connected
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-700 dark:text-amber-400',
                      )}
                    >
                      <span
                        className={cn(
                          'size-2 rounded-full',
                          nativeDiag.connected ? 'bg-emerald-500' : 'bg-amber-500',
                        )}
                      />
                      Native Background Call Service:{' '}
                      {nativeDiag.connected ? 'Connected' : 'Connecting…'}
                    </span>
                    {(!nativeDiag.notificationsGranted ||
                      !nativeDiag.canFullScreen ||
                      !nativeDiag.ignoringBatteryOpt) &&
                    window.RelayNative?.openCallPermissionSettings ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => window.RelayNative?.openCallPermissionSettings?.()}
                        className="h-6 px-2 text-[11px]"
                      >
                        Fix permissions
                      </Button>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[10px] font-medium">
                    {(
                      [
                        ['Notifications', nativeDiag.notificationsGranted],
                        ['Full-Screen', nativeDiag.canFullScreen],
                        ['Battery Unrestricted', nativeDiag.ignoringBatteryOpt],
                      ] as const
                    ).map(([label, ok]) => (
                      <span
                        key={label}
                        className={cn(
                          'rounded-full border px-2 py-0.5',
                          ok
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
                        )}
                      >
                        {label}: {ok ? 'OK' : 'Off'}
                      </span>
                    ))}
                  </div>
                  {nativeDiag.lastError ? (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300">
                      Last stream note: {nativeDiag.lastError}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="border-t border-border/60 pt-2">
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                    You are running allgood? in a browser/old app. Install the latest allgood? Android APK
                    on this phone to receive full-screen ringing calls when the app is closed.
                  </p>
                </div>
              )}
            </div>

            {nativeDiag?.isNative ? (
              <div className="rounded-lg border border-border bg-muted/40 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">App updates</p>
                    <p className="text-xs text-muted-foreground">
                      {nativeUpdate?.currentVersion
                        ? `allgood? v${nativeUpdate.currentVersion} · `
                        : ''}
                      {nativeUpdate?.status === 'checking'
                        ? 'Checking for updates…'
                        : nativeUpdate?.status === 'downloading'
                          ? `Downloading v${nativeUpdate.latestVersion || 'update'} (${nativeUpdate.progress}%)…`
                          : nativeUpdate?.status === 'downloaded'
                            ? nativeUpdate.platform === 'desktop'
                              ? `v${nativeUpdate.latestVersion || 'new'} ready to install on restart.`
                              : `v${nativeUpdate.latestVersion || 'new'} verified and ready to install.`
                            : nativeUpdate?.status === 'available'
                              ? `v${nativeUpdate.latestVersion || 'new'} is available.`
                              : nativeUpdate?.status === 'portable-available'
                                ? `v${nativeUpdate.latestVersion || 'new'} portable build available.`
                                : nativeUpdate?.status === 'error'
                                  ? nativeUpdate.error || 'Could not check for updates.'
                                  : nativeUpdate?.status === 'up-to-date'
                                    ? 'You are on the latest version.'
                                    : nativeUpdate && !nativeUpdate.supported
                                      ? 'Managed outside this app (e.g. Play Store or dev mode).'
                                      : 'Web features update automatically; check here for native updates.'}
                    </p>
                  </div>
                  {nativeUpdate?.status === 'downloaded' ||
                  nativeUpdate?.status === 'available' ||
                  nativeUpdate?.status === 'portable-available' ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => window.RelayNative?.installUpdate?.()}
                      className="shrink-0"
                    >
                      {nativeUpdate.status === 'downloaded'
                        ? nativeUpdate.platform === 'desktop'
                          ? 'Restart & update'
                          : 'Install now'
                        : nativeUpdate.status === 'portable-available'
                          ? 'Download'
                          : 'Update'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        nativeUpdate?.status === 'checking' ||
                        nativeUpdate?.status === 'downloading' ||
                        (nativeUpdate !== null && !nativeUpdate.supported)
                      }
                      onClick={() => window.RelayNative?.checkForUpdates?.()}
                      className="shrink-0"
                    >
                      {nativeUpdate?.status === 'checking' ? 'Checking…' : 'Check for updates'}
                    </Button>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'privacy' ? (
          <div className="relay-scroll max-h-[60vh] space-y-3.5 overflow-y-auto pr-1">
            <div className="rounded-lg border border-primary/25 bg-primary/5 p-3">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                <ShieldCheck className="size-4" aria-hidden="true" />
                Privacy checkup
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {[
                  silenceUnknownCallers ? 'Unknown callers silenced' : 'Unknown callers allowed',
                  relayCallsOnly ? 'Call IP relayed' : 'Direct P2P calls',
                  hideMessagePreview ? 'Lockscreen previews hidden' : 'Previews visible',
                ].join(' · ')}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="privacy-last-seen" className="text-xs font-medium text-muted-foreground">
                  Last seen &amp; online
                </label>
                <select
                  id="privacy-last-seen"
                  value={showLastSeen}
                  onChange={(e) =>
                    void handleSavePrivacy({
                      showLastSeen: e.target.value as 'everyone' | 'contacts' | 'nobody',
                    })
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                >
                  <option value="everyone">Everyone</option>
                  <option value="contacts">My contacts</option>
                  <option value="nobody">Nobody</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="privacy-photo" className="text-xs font-medium text-muted-foreground">
                  Profile photo
                </label>
                <select
                  id="privacy-photo"
                  value={profilePhoto}
                  onChange={(e) =>
                    void handleSavePrivacy({
                      profilePhoto: e.target.value as 'everyone' | 'contacts' | 'nobody',
                    })
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                >
                  <option value="everyone">Everyone</option>
                  <option value="contacts">My contacts</option>
                  <option value="nobody">Nobody</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="privacy-about" className="text-xs font-medium text-muted-foreground">
                  About / Bio
                </label>
                <select
                  id="privacy-about"
                  value={aboutPrivacy}
                  onChange={(e) =>
                    void handleSavePrivacy({
                      about: e.target.value as 'everyone' | 'contacts' | 'nobody',
                    })
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                >
                  <option value="everyone">Everyone</option>
                  <option value="contacts">My contacts</option>
                  <option value="nobody">Nobody</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="privacy-group-add" className="text-xs font-medium text-muted-foreground">
                  Who can add me to groups
                </label>
                <select
                  id="privacy-group-add"
                  value={groupAdd}
                  onChange={(e) =>
                    void handleSavePrivacy({
                      groupAdd: e.target.value as 'everyone' | 'contacts' | 'nobody',
                    })
                  }
                  className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                >
                  <option value="everyone">Everyone</option>
                  <option value="contacts">My contacts</option>
                  <option value="nobody">Nobody</option>
                </select>
              </div>
            </div>

            <div className="space-y-2">
              {(
                [
                  {
                    label: 'Read receipts',
                    desc: 'Show blue ticks when you read messages.',
                    checked: sendReadReceipts,
                    onChange: (v: boolean) => void handleSavePrivacy({ sendReadReceipts: v }),
                  },
                  {
                    label: 'Silence unknown callers',
                    desc: 'Block calls from people not in your contacts.',
                    checked: silenceUnknownCallers,
                    onChange: (v: boolean) => void handleSavePrivacy({ silenceUnknownCallers: v }),
                  },
                  {
                    label: 'Protect IP address in calls',
                    desc: 'Force calls through TURN relay when available.',
                    checked: relayCallsOnly,
                    onChange: (v: boolean) => void handleSavePrivacy({ relayCallsOnly: v }),
                  },
                  {
                    label: 'Disable link previews',
                    desc: 'Avoid fetching website preview cards in chats.',
                    checked: disableLinkPreviews,
                    onChange: (v: boolean) => void handleSavePrivacy({ disableLinkPreviews: v }),
                  },
                  {
                    label: 'Hide message preview in push',
                    desc: 'Show "New message" instead of message text.',
                    checked: hideMessagePreview,
                    onChange: (v: boolean) => void handleSavePrivacy({ hideMessagePreview: v }),
                  },
                ] as const
              ).map((item) => (
                <label
                  key={item.label}
                  className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-2.5"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">{item.label}</p>
                    <p className="text-[11px] text-muted-foreground">{item.desc}</p>
                  </div>
                  <input
                    type="checkbox"
                    aria-label={item.label}
                    checked={item.checked}
                    onChange={(e) => item.onChange(e.target.checked)}
                    className="size-4 shrink-0 accent-primary"
                  />
                </label>
              ))}
            </div>

            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <HardDrive className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    Storage &amp; data usage
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {storageStats
                      ? `${storageStats.totalFiles} files · ${(storageStats.totalBytes / (1024 * 1024)).toFixed(2)} MB cloud`
                      : 'Loading usage…'}
                    {browserQuotaMb !== null ? ` · ${browserQuotaMb} MB browser cache` : ''}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={clearingCache}
                  onClick={() => void handleClearLocalCache()}
                >
                  {clearingCache ? 'Clearing…' : 'Clear cache'}
                </Button>
              </div>
              {storageStats && storageStats.conversations.length > 0 ? (
                <ul className="space-y-1 border-t border-border/60 pt-1.5 text-[11px]">
                  {storageStats.conversations.slice(0, 5).map((c) => {
                    const pct = Math.max(4, Math.round((c.bytes / Math.max(1, storageStats.totalBytes)) * 100));
                    return (
                      <li key={c.conversationId} className="space-y-0.5">
                        <div className="flex justify-between gap-2">
                          <span className="truncate">{c.name}</span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {(c.bytes / 1024).toFixed(0)} KB ({c.count})
                          </span>
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                          <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>

            <div className="space-y-2">
              <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <ShieldBan className="size-3.5" aria-hidden="true" />
                Blocked users
              </p>
              {loadingTab ? (
                <p className="text-xs text-muted-foreground">Loading…</p>
              ) : blocks.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                  No blocked users.
                </p>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {blocks.map((b) => (
                    <li key={b.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <span className="truncate text-sm text-foreground">{b.name}</span>
                      <Button variant="outline" size="sm" onClick={() => void handleUnblock(b.id)}>
                        Unblock
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <DpdpRightsSection />
          </div>
        ) : null}

        {tab === 'devices' ? (
          <div className="space-y-3">
            {loadingTab ? (
              <p className="text-xs text-muted-foreground">Loading active sessions…</p>
            ) : sessions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                No active device sessions found.
              </p>
            ) : (
              <ul className="relay-scroll max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {sessions.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Laptop className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {s.deviceLabel}
                          {s.current ? (
                            <span className="ml-1.5 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                              This device
                            </span>
                          ) : null}
                        </p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          Active {new Date(s.lastUsedAt).toLocaleString()}
                        </p>
                      </div>
                    </div>
                    {!s.current ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs text-danger hover:text-danger"
                        onClick={() => void handleRevokeSession(s.id)}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {sessions.some((s) => !s.current) ? (
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => void handleRevokeOthers()}
              >
                <LogOut className="size-4" aria-hidden="true" />
                Sign out other devices
              </Button>
            ) : null}
          </div>
        ) : null}
        {tab === 'security' ? (
          <div className="relay-scroll max-h-[60vh] space-y-2.5 overflow-y-auto pr-1">
            <details
              open
              className="group rounded-xl border border-border bg-muted/25 p-3"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden">
                <span className="flex items-center gap-2">
                  <KeyRound className="size-4 text-primary" aria-hidden="true" />
                  Login &amp; Authentication
                </span>
                <ChevronDown
                  className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                <div className="space-y-2 rounded-lg border border-border bg-background/60 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-xs font-semibold">
                      <KeyRound className="size-3.5 text-emerald-500" aria-hidden="true" />
                      Device E2EE key
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        void rotateDeviceKey(user.id)
                          .then((fresh) => {
                            setMyFingerprint(fresh.fingerprint);
                            toast.success('Encryption key rotated');
                            return apiFetch<AuditLogDTO[]>('/api/users/me/audit-log');
                          })
                          .then(setAuditLogs)
                          .catch(() => toast.error('Could not rotate key'));
                      }}
                    >
                      Rotate key
                    </Button>
                  </div>
                  <p className="truncate font-mono text-[11px] text-muted-foreground">
                    {myFingerprint
                      ? `${myFingerprint.slice(0, 40)}…`
                      : 'Web Crypto key active on supported browsers'}
                  </p>
                  <label className="flex items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs">
                    <span>Default new 1:1 chats to Secret Chat (E2EE)</span>
                    <input
                      type="checkbox"
                      checked={defaultSecretChats}
                      onChange={(e) =>
                        void handleSavePrivacy({ defaultSecretChats: e.target.checked })
                      }
                      className="size-4 accent-primary"
                    />
                  </label>
                </div>

                {!user.isDemo && !user.isGuest ? (
                  <div className="space-y-2 rounded-lg border border-border bg-background/60 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <p className="font-semibold text-foreground">
                        Two-step verification (6-digit PIN)
                      </p>
                      <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary">
                        {user.hasTwoStepPin ? 'Enabled' : 'Off'}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {!user.hasTwoStepPin ? (
                        <Input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          value={twoStepPinInput}
                          onChange={(e) =>
                            setTwoStepPinInput(e.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          placeholder="6-digit PIN"
                          className="h-8 text-xs"
                        />
                      ) : null}
                      <Input
                        type="password"
                        value={twoStepPassword}
                        onChange={(e) => setTwoStepPassword(e.target.value)}
                        placeholder="Current password"
                        className={cn('h-8 text-xs', user.hasTwoStepPin && 'col-span-2')}
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant={user.hasTwoStepPin ? 'destructive' : 'default'}
                      disabled={
                        twoStepBusy ||
                        !twoStepPassword ||
                        (!user.hasTwoStepPin && twoStepPinInput.length !== 6)
                      }
                      onClick={() => {
                        setTwoStepBusy(true);
                        const req = user.hasTwoStepPin
                          ? apiFetch<{ user: PublicUser }>('/api/users/me/two-step', {
                              method: 'DELETE',
                              body: JSON.stringify({ currentPassword: twoStepPassword }),
                            })
                          : apiFetch<{ user: PublicUser }>('/api/users/me/two-step', {
                              method: 'POST',
                              body: JSON.stringify({
                                pin: twoStepPinInput,
                                currentPassword: twoStepPassword,
                              }),
                            });
                        void req
                          .then((res) => {
                            updateUser(res.user);
                            setTwoStepPinInput('');
                            setTwoStepPassword('');
                            toast.success(
                              user.hasTwoStepPin ? 'Two-step PIN removed' : 'Two-step PIN enabled',
                            );
                          })
                          .catch((err) =>
                            toast.error(err instanceof Error ? err.message : 'Update failed'),
                          )
                          .finally(() => setTwoStepBusy(false));
                      }}
                    >
                      {user.hasTwoStepPin ? 'Disable PIN' : 'Enable two-step PIN'}
                    </Button>
                  </div>
                ) : null}

                {!user.isDemo && !user.isGuest ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 p-3 text-xs">
                    <div>
                      <p className="font-semibold text-foreground">Passkeys (WebAuthn)</p>
                      <p className="text-[11px] text-muted-foreground">
                        {user.passkeyCount ?? 0} passkey
                        {(user.passkeyCount ?? 0) === 1 ? '' : 's'} registered
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={passkeyBusy}
                      onClick={() => {
                        if (!navigator.credentials?.create) {
                          toast.error('Passkeys are not supported in this browser');
                          return;
                        }
                        setPasskeyBusy(true);
                        const toBuf = (b64u: string) => {
                          const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
                          const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
                          const bytes = new Uint8Array(bin.length);
                          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
                          return bytes;
                        };
                        const toB64Url = (buf: ArrayBuffer) => {
                          const bytes = new Uint8Array(buf);
                          let bin = '';
                          for (let i = 0; i < bytes.length; i += 1)
                            bin += String.fromCharCode(bytes[i]!);
                          return btoa(bin)
                            .replace(/\+/g, '-')
                            .replace(/\//g, '_')
                            .replace(/=+$/, '');
                        };
                        const toB64 = (buf: ArrayBuffer) => {
                          const bytes = new Uint8Array(buf);
                          let bin = '';
                          for (let i = 0; i < bytes.length; i += 1)
                            bin += String.fromCharCode(bytes[i]!);
                          return btoa(bin);
                        };
                        void apiFetch<{
                          challengeId: string;
                          challenge: string;
                          userId: string;
                          userName: string;
                        }>('/api/auth/passkey/register-options', { method: 'POST' })
                          .then(async (opts) => {
                            const cred = (await navigator.credentials.create({
                              publicKey: {
                                challenge: toBuf(opts.challenge),
                                rp: { name: 'allgood?' },
                                user: {
                                  id: new TextEncoder().encode(opts.userId).slice(0, 32),
                                  name: opts.userName,
                                  displayName: user.name,
                                },
                                pubKeyCredParams: [
                                  { type: 'public-key', alg: -7 },
                                  { type: 'public-key', alg: -257 },
                                ],
                                authenticatorSelection: { userVerification: 'preferred' },
                                timeout: 60_000,
                              },
                            })) as PublicKeyCredential | null;
                            if (!cred) return;
                            const resp = cred.response as AuthenticatorAttestationResponse & {
                              getPublicKey?: () => ArrayBuffer | null;
                            };
                            const spki = resp.getPublicKey?.();
                            if (!spki) {
                              throw new Error('Browser did not expose SPKI public key for passkey');
                            }
                            const saved = await apiFetch<{ user: PublicUser }>(
                              '/api/auth/passkey/register',
                              {
                                method: 'POST',
                                body: JSON.stringify({
                                  challengeId: opts.challengeId,
                                  credentialId: toB64Url(cred.rawId),
                                  publicKeySpki: toB64(spki),
                                  label: 'This device',
                                }),
                              },
                            );
                            updateUser(saved.user);
                            toast.success('Passkey registered');
                          })
                          .catch((err) =>
                            toast.error(
                              err instanceof Error ? err.message : 'Could not register passkey',
                            ),
                          )
                          .finally(() => setPasskeyBusy(false));
                      }}
                    >
                      {passkeyBusy ? 'Saving…' : 'Register passkey'}
                    </Button>
                  </div>
                ) : null}
              </div>
            </details>

            <details
              open
              className="group rounded-xl border border-border bg-muted/25 p-3"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden">
                <span className="flex items-center gap-2">
                  <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
                  Scam Shield &amp; Chat Lock
                </span>
                <ChevronDown
                  className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                <div className="space-y-2 rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 text-xs">
                  <p className="font-semibold text-foreground">Family Scam Shield</p>
                  <label className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>Detect Digital Arrest, OTP &amp; phishing scams</span>
                    <input
                      type="checkbox"
                      checked={scamShieldEnabled}
                      onChange={(e) =>
                        void handleSavePrivacy({ scamShieldEnabled: e.target.checked })
                      }
                    />
                  </label>
                  <label className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>Block screen sharing to unknown callers</span>
                    <input
                      type="checkbox"
                      checked={blockUnknownScreenShare}
                      onChange={(e) =>
                        void handleSavePrivacy({ blockUnknownScreenShare: e.target.checked })
                      }
                    />
                  </label>
                  {!user.isDemo && !user.isGuest ? (
                    <div className="space-y-1 pt-1">
                      <label
                        htmlFor="family-guardian-select"
                        className="text-[11px] font-medium text-foreground"
                      >
                        Family Guardian (auto-alerted on high-risk scams)
                      </label>
                      <div className="flex gap-1.5">
                        <select
                          id="family-guardian-select"
                          value={guardianUserId}
                          onChange={(e) => setGuardianUserId(e.target.value)}
                          className="h-8 flex-1 rounded-md border border-border bg-background px-2 text-xs"
                        >
                          <option value="">None selected</option>
                          {contactsList.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} {c.phone ? `(${c.phone})` : ''}
                            </option>
                          ))}
                        </select>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={guardianSaving}
                          onClick={() => {
                            setGuardianSaving(true);
                            void apiFetch<{
                              guardianUserId: string | null;
                              guardianName: string | null;
                            }>('/api/users/me/guardian', {
                              method: 'PATCH',
                              body: JSON.stringify({
                                guardianUserId: guardianUserId || null,
                              }),
                            })
                              .then((res) => {
                                updateUser({
                                  ...user,
                                  guardianUserId: res.guardianUserId,
                                  guardianName: res.guardianName,
                                });
                                toast.success(
                                  res.guardianName
                                    ? `Family Guardian set to ${res.guardianName}`
                                    : 'Family Guardian cleared',
                                );
                              })
                              .catch((err) =>
                                toast.error(
                                  err instanceof Error ? err.message : 'Could not update guardian',
                                ),
                              )
                              .finally(() => setGuardianSaving(false));
                          }}
                        >
                          {guardianSaving ? 'Saving…' : 'Save'}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-2 rounded-lg border border-border bg-background/60 p-3 text-xs">
                  <p className="font-semibold text-foreground">Secret code for locked chats</p>
                  <div className="flex gap-1.5">
                    <Input
                      value={secretCodeInput}
                      onChange={(e) => setSecretCodeInput(e.target.value)}
                      placeholder="Secret word (3–32 chars)"
                      className="h-8 text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!secretCodeInput.trim()}
                      onClick={() => {
                        void setupChatLockSecretCode(user.id, secretCodeInput, hideLockedChats)
                          .then(() => {
                            setSecretCodeInput('');
                            toast.success('Secret code saved');
                          })
                          .catch((err) =>
                            toast.error(
                              err instanceof Error ? err.message : 'Set a chat lock PIN first',
                            ),
                          );
                      }}
                    >
                      Save
                    </Button>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={hideLockedChats}
                      onChange={(e) => setHideLockedChats(e.target.checked)}
                    />
                    Hide locked chats from list until secret code is typed in search
                  </label>
                </div>
              </div>
            </details>

            <details className="group rounded-xl border border-border bg-muted/25 p-3">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-foreground [&::-webkit-details-marker]:hidden">
                <span className="flex items-center gap-2">
                  <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
                  Security Audit Log
                </span>
                <ChevronDown
                  className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <div className="mt-3 border-t border-border/60 pt-3">
                {loadingTab ? (
                  <p className="text-xs text-muted-foreground">Loading…</p>
                ) : auditLogs.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                    No security events recorded yet.
                  </p>
                ) : (
                  <ul className="relay-scroll max-h-44 divide-y divide-border overflow-y-auto rounded-lg border border-border text-xs">
                    {auditLogs.map((log) => (
                      <li key={log.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <span className="font-mono text-foreground">{log.action}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {new Date(log.createdAt).toLocaleString()}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </details>

            {!user.isDemo && !user.isGuest ? (
              <details className="group rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-semibold text-destructive [&::-webkit-details-marker]:hidden">
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="size-4" aria-hidden="true" />
                    Danger Zone · Delete account
                  </span>
                  <ChevronDown
                    className="size-4 transition-transform group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <div className="mt-3 space-y-2 border-t border-destructive/20 pt-3">
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Permanently deletes your account, sessions, device keys, backups, stories, and
                    owned records. Type{' '}
                    <span className="font-mono font-semibold text-foreground">DELETE</span> to
                    confirm.
                  </p>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <Input
                      type="password"
                      autoComplete="current-password"
                      value={deletePassword}
                      onChange={(e) => setDeletePassword(e.target.value)}
                      placeholder="Password (blank if Google-only)"
                      className="h-8 text-xs"
                    />
                    <Input
                      value={deleteConfirmText}
                      onChange={(e) => setDeleteConfirmText(e.target.value)}
                      placeholder="Type DELETE"
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={deletingAccount || deleteConfirmText !== 'DELETE'}
                    onClick={() => {
                      if (
                        !window.confirm(
                          'Permanently delete your allgood? account? This action cannot be undone.',
                        )
                      ) {
                        return;
                      }
                      setDeletingAccount(true);
                      const payload: { confirmText: 'DELETE'; currentPassword?: string } = {
                        confirmText: 'DELETE',
                      };
                      if (deletePassword.trim()) {
                        payload.currentPassword = deletePassword;
                      }
                      void apiFetch<{ ok: true; deleted: true }>('/api/users/me', {
                        method: 'DELETE',
                        body: JSON.stringify(payload),
                      })
                        .then(() => {
                          stopNativeBackgroundStream();
                          clearSession();
                          queryClient.clear();
                          toast.success('Account deleted');
                          onOpenChange(false);
                          window.location.href = '/';
                        })
                        .catch((err) => {
                          toast.error(
                            err instanceof Error ? err.message : 'Could not delete account',
                          );
                        })
                        .finally(() => setDeletingAccount(false));
                    }}
                  >
                    {deletingAccount ? 'Deleting…' : 'Delete account'}
                  </Button>
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
