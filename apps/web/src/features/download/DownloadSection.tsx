import { Check, Download, Monitor, Smartphone } from 'lucide-react';
import {
  DOWNLOAD_LINKS,
  PLATFORM_SECURITY_STATUS,
} from '@/lib/downloads';
import {
  DesktopDownloadActions,
  DeviceRecommendedBadge,
} from './DownloadDeviceEnhancer';
import { PwaInstallCard } from './PwaInstallCard';

export function DownloadSection() {
  return (
    <div className="flex w-full flex-col gap-6">
      <PwaInstallCard />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Desktop Card */}
        <article className="flex flex-col justify-between rounded-2xl border border-border bg-card p-6 sm:p-7">
          <div>
            <div className="flex items-start justify-between gap-3">
              <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
                <Monitor className="size-5" aria-hidden="true" />
              </span>
              <DeviceRecommendedBadge target="desktop" />
            </div>

            <h3 className="mt-5 text-xl font-semibold tracking-tight text-foreground">
              allgood? for Desktop
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              Windows 10/11 · Linux · macOS — background calls, system tray, and 1-tap Google
              Sign-In.
            </p>

            <DesktopDownloadActions />

            <div className="mt-4 rounded-xl border border-border/80 bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
              <p>
                <strong className="font-medium text-foreground">Windows:</strong>{' '}
                {PLATFORM_SECURITY_STATUS.windows.label} — SmartScreen warning may appear until
                code-signed.
              </p>
              <p className="mt-1">
                <strong className="font-medium text-foreground">Linux:</strong>{' '}
                {PLATFORM_SECURITY_STATUS.linux.label} — verify via SHA256SUMS.txt.
              </p>
              <p className="mt-1">
                <strong className="font-medium text-foreground">macOS:</strong>{' '}
                {PLATFORM_SECURITY_STATUS.mac.label} — manual updates only; Web App (PWA)
                recommended.
              </p>
            </div>
          </div>

          <ul className="mt-6 flex flex-col gap-2.5 border-t border-border/70 pt-5 text-sm text-muted-foreground">
            {[
              'Runs silently in system tray with incoming call popup & ringtone',
              'Same account syncs live with your mobile app',
              'Windows NSIS & Linux AppImage support in-app update checks; macOS & portable use manual downloads',
            ].map((point) => (
              <li key={point} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden="true" />
                <span>{point}</span>
              </li>
            ))}
          </ul>
        </article>

        {/* Android Card */}
        <article className="flex flex-col justify-between rounded-2xl border border-border bg-card p-6 sm:p-7">
          <div>
            <div className="flex items-start justify-between gap-3">
              <span className="inline-flex size-11 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
                <Smartphone className="size-5" aria-hidden="true" />
              </span>
              <DeviceRecommendedBadge target="android" />
            </div>

            <h3 className="mt-5 text-xl font-semibold tracking-tight text-foreground">
              allgood? for Android
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              Android 8+ — native lock-screen calling, background alerts, and full mobile workspace.
            </p>

            <a
              href={DOWNLOAD_LINKS.androidApk}
              download="AllGood-Android.apk"
              className="mt-6 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Download className="size-4 shrink-0" aria-hidden="true" />
              <span>Download Android APK</span>
            </a>

            <div className="mt-4 rounded-xl border border-border/80 bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
              <strong className="font-medium text-foreground">
                {PLATFORM_SECURITY_STATUS.android.label}:
              </strong>{' '}
              {PLATFORM_SECURITY_STATUS.android.detail}
            </div>
          </div>

          <ul className="mt-6 flex flex-col gap-2.5 border-t border-border/70 pt-5 text-sm text-muted-foreground">
            {[
              'Full-screen incoming calls over lock screen',
              'Call & chat seamlessly with PC and mobile contacts',
              'In-app updater verifies SHA-256 checksum before opening the Android installer',
            ].map((point) => (
              <li key={point} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden="true" />
                <span>{point}</span>
              </li>
            ))}
          </ul>
        </article>
      </div>
    </div>
  );
}
