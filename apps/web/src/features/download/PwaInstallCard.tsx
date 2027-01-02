'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Check, Download, Globe, Smartphone } from 'lucide-react';
import {
  detectStandaloneMode,
  getPwaFallbackInstructions,
  PWA_TRUST_COPY,
  type PwaTargetOs,
} from './pwaInstall';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function detectVisitorOs(): PwaTargetOs {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = (navigator.userAgent || '').toLowerCase();
  const platform = (navigator.platform || '').toLowerCase();
  if (/android/.test(ua)) return 'android';
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/win/.test(platform) || /windows/.test(ua)) return 'windows';
  if (/mac/.test(platform) || /mac os x/.test(ua)) return 'mac';
  if (/linux/.test(platform) || /linux/.test(ua)) return 'linux';
  return 'unknown';
}

export function PwaInstallCard() {
  const [os, setOs] = useState<PwaTargetOs>('unknown');
  const [installed, setInstalled] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [showFallback, setShowFallback] = useState(false);
  const [installFeedback, setInstallFeedback] = useState<string>('');

  useEffect(() => {
    setOs(detectVisitorOs());
    setInstalled(detectStandaloneMode(window));

    const handleBeforeInstall = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
      setInstallFeedback('');
    };

    const handleInstalled = () => {
      setInstalled(true);
      setDeferredPrompt(null);
      setShowFallback(false);
      setInstallFeedback('allgood? Web App was installed on your device.');
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  const fallback = getPwaFallbackInstructions(os);

  const handleInstallClick = async () => {
    if (installed) return;
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          setInstallFeedback('Install prompt accepted — follow your browser confirmation.');
          setShowFallback(false);
        } else {
          setInstallFeedback('Install dismissed. You can install anytime from this button or your browser menu.');
          setShowFallback(true);
        }
      } catch {
        setShowFallback(true);
      } finally {
        setDeferredPrompt(null);
      }
      return;
    }

    setShowFallback((prev) => !prev);
  };

  return (
    <section
      aria-labelledby="pwa-install-heading"
      className="flex flex-col gap-4 rounded-2xl border border-primary/30 bg-card p-6 sm:p-7"
    >
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div className="flex items-start gap-3.5">
          <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary">
            <Globe className="size-5" aria-hidden="true" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="pwa-install-heading"
                className="text-lg font-semibold tracking-tight text-foreground sm:text-xl"
              >
                Install AllGood Web App
              </h2>
              <span className="rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[11px] font-medium text-primary">
                Fastest · Recommended on macOS &amp; iOS
              </span>
            </div>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted-foreground">
              {PWA_TRUST_COPY}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 sm:shrink-0">
          {installed ? (
            <span className="inline-flex h-11 items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
              <Check className="size-4 shrink-0" aria-hidden="true" />
              <span>Already installed as Web App</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={handleInstallClick}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Download className="size-4 shrink-0" aria-hidden="true" />
              <span>Install AllGood Web App</span>
            </button>
          )}
          <Link
            href="/chat"
            prefetch={false}
            className="inline-flex h-11 items-center rounded-xl border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Open in browser
          </Link>
        </div>
      </div>

      {installFeedback ? (
        <p className="text-xs font-medium text-foreground" role="status">
          {installFeedback}
        </p>
      ) : null}

      {!installed && showFallback ? (
        <div className="rounded-xl border border-border bg-muted/50 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
            <Smartphone className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{fallback.title}</span>
          </div>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs leading-relaxed text-muted-foreground">
            {fallback.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}
