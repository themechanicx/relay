import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Laptop, Shield, Smartphone } from 'lucide-react';
import { BrandMark } from '@/components/BrandMark';
import { ThemeToggle } from '@/components/ThemeToggle';
import { DownloadSection } from '@/features/download/DownloadSection';
import { ReleaseVerificationSection } from '@/features/download/ReleaseVerificationSection';
import { RELEASE_TAG } from '@/lib/downloads';

export const metadata: Metadata = {
  title: 'Download allgood? — Web App, Desktop & Android',
  description:
    'Install the allgood? Web App (PWA) or download direct builds for Windows, Linux, macOS, and Android with checksum verification.',
};

const installSteps = [
  {
    icon: Laptop,
    title: 'Windows & Linux',
    body: 'Download the Windows installer or portable build (unsigned — verify SHA-256 first; SmartScreen warnings may appear until code-signed). On Linux, verify the AppImage against SHA256SUMS.txt and mark it executable.',
  },
  {
    icon: Smartphone,
    title: 'Android APK & macOS',
    body: 'Android APKs are self-signed with the consistent release key; allow "Install unknown apps" for your browser only after verifying the download. macOS builds are unsigned and not notarized — the AllGood Web App (PWA) is recommended on macOS.',
  },
  {
    icon: Shield,
    title: 'Sign In Once Everywhere',
    body: 'Use the exact same email address or phone number on PC, web, and mobile. Conversations, contacts, and calls stay synced automatically in real time.',
  },
] as const;

export default function DownloadPage() {
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-40 h-16 w-full border-b border-border/70 bg-background/85 backdrop-blur-md">
        <nav
          aria-label="Download page navigation"
          className="mx-auto flex h-full max-w-5xl items-center justify-between gap-4 pr-[max(1.25rem,env(safe-area-inset-right))] pl-[max(1.25rem,env(safe-area-inset-left))]"
        >
          <Link
            href="/"
            className="inline-flex items-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <BrandMark size="sm" />
          </Link>

          <div className="flex items-center gap-2">
            <Link
              href="/"
              className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>Home</span>
            </Link>
            <Link
              href="/login"
              className="inline-flex h-9 items-center rounded-full px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              Sign in
            </Link>
            <ThemeToggle />
          </div>
        </nav>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col pr-[max(1.25rem,env(safe-area-inset-right))] pl-[max(1.25rem,env(safe-area-inset-left))] py-14 sm:py-20">
        <div className="mx-auto mb-10 flex max-w-2xl flex-col items-center text-center">
          <span className="inline-flex items-center rounded-full border border-border bg-card px-3 py-1 font-mono text-[11px] font-medium text-muted-foreground">
            Direct Release Target · {RELEASE_TAG}
          </span>
          <h1 className="mt-5 text-balance text-3xl font-semibold tracking-tight text-foreground sm:text-5xl">
            Download allgood?
          </h1>
          <p className="mt-3 text-balance text-sm leading-relaxed text-muted-foreground sm:text-base">
            Install the HTTPS Web App (PWA) directly or download native binaries with transparent
            signing status and checksum verification.
          </p>
        </div>

        <DownloadSection />

        <ReleaseVerificationSection />

        <section aria-labelledby="install-guide-heading" className="mt-14 border-t border-border/70 pt-12">
          <h2
            id="install-guide-heading"
            className="text-lg font-semibold tracking-tight text-foreground"
          >
            Quick install guide
          </h2>
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
            {installSteps.map(({ icon: Icon, title, body }) => (
              <div
                key={title}
                className="flex flex-col gap-2.5 rounded-2xl border border-border/80 bg-card p-5"
              >
                <span className="inline-flex size-9 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
                  <Icon className="size-4" aria-hidden="true" />
                </span>
                <h3 className="text-sm font-semibold text-foreground">{title}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">{body}</p>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="border-t border-border/70 py-6 pr-[max(1.25rem,env(safe-area-inset-right))] pl-[max(1.25rem,env(safe-area-inset-left))]">
        <div className="mx-auto flex max-w-5xl flex-col items-center justify-between gap-3 text-xs text-muted-foreground sm:flex-row">
          <span>allgood? · Official Downloads</span>
          <div className="flex items-center gap-4">
            <Link href="/status" className="hover:text-foreground">
              Status
            </Link>
            <Link href="/privacy" className="hover:text-foreground">
              Privacy
            </Link>
            <Link href="/terms" className="hover:text-foreground">
              Terms
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
