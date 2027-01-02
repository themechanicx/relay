'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight, Check, Copy, ShieldCheck } from 'lucide-react';
import {
  CANONICAL_RELEASE_FILES,
  GITHUB_REPO,
  RELEASE_PAGE_URL,
  SHA256SUMS_URL,
} from '@/lib/downloads';

interface ReleaseMetadataState {
  ok: boolean;
  tagName: string;
  publishedAt: string | null;
  releaseUrl: string;
  checksumsAvailable: boolean;
  checksumsUrl: string | null;
  cosignBundleAvailable: boolean;
  cosignBundleUrl: string | null;
  checksums: Record<string, string>;
}

const VERIFICATION_COMMANDS = [
  {
    id: 'win',
    label: 'Windows (PowerShell)',
    command: 'Get-FileHash .\\AllGood-Windows-Setup.exe -Algorithm SHA256',
  },
  {
    id: 'linux',
    label: 'Linux (SHA256SUMS.txt)',
    command: 'sha256sum -c SHA256SUMS.txt --ignore-missing',
  },
  {
    id: 'mac',
    label: 'macOS',
    command: 'shasum -a 256 AllGood-macOS.dmg',
  },
  {
    id: 'gh',
    label: 'GitHub Build Provenance (GitHub CLI)',
    command: `gh attestation verify AllGood-Windows-Setup.exe -R ${GITHUB_REPO} --signer-workflow ${GITHUB_REPO}/.github/workflows/release.yml`,
  },
  {
    id: 'cosign',
    label: 'Cosign Keyless Signature (SHA256SUMS.txt)',
    command: `cosign verify-blob SHA256SUMS.txt --bundle SHA256SUMS.txt.sigstore.json --certificate-oidc-issuer "https://token.actions.githubusercontent.com" --certificate-identity "https://github.com/${GITHUB_REPO}/.github/workflows/release.yml@refs/tags/v1.2.3"`,
  },
] as const;

export function ReleaseVerificationSection() {
  const [metadata, setMetadata] = useState<ReleaseMetadataState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [copiedId, setCopiedId] = useState<string>('');

  useEffect(() => {
    let active = true;
    fetch('/release-metadata', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('metadata_fetch_failed');
        return (await res.json()) as ReleaseMetadataState;
      })
      .then((json) => {
        if (!active) return;
        setMetadata(json);
      })
      .catch(() => {
        if (!active) return;
        setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleCopy = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((prev) => (prev === id ? '' : prev));
      }, 2000);
    } catch {
      // Clipboard API unavailable; user can select manually.
    }
  };

  const activeSumsUrl = metadata?.checksumsUrl || SHA256SUMS_URL;
  const activeReleaseUrl = metadata?.releaseUrl || RELEASE_PAGE_URL;

  return (
    <section
      aria-labelledby="verify-downloads-heading"
      className="mt-14 rounded-2xl border border-border bg-card p-6 sm:p-7"
    >
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div className="flex items-start gap-3">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2
              id="verify-downloads-heading"
              className="text-lg font-semibold tracking-tight text-foreground"
            >
              Verify downloads &amp; checksums
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground sm:text-sm">
              Check SHA-256 digests against the release manifest before installing. GitHub build
              provenance and keyless Cosign bundles apply to releases built by the hardened release
              workflow.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          {metadata?.checksumsAvailable ? (
            <a
              href={activeSumsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
            >
              <span>SHA256SUMS.txt</span>
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
          ) : null}
          {metadata?.cosignBundleAvailable && metadata.cosignBundleUrl ? (
            <a
              href={metadata.cosignBundleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground transition-colors hover:bg-accent"
            >
              <span>Cosign bundle</span>
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
          ) : null}
          <a
            href={activeReleaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <span>{metadata?.tagName ? `Release ${metadata.tagName}` : 'Latest release'}</span>
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </div>
      </div>

      {/* Dynamic checksums table */}
      <div className="mt-5 rounded-xl border border-border bg-background/60 p-4">
        {metadata?.checksumsAvailable ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-xs">
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">Artifact</th>
                  <th className="pb-2 font-medium">SHA-256 ({metadata.tagName || 'latest'})</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {CANONICAL_RELEASE_FILES.map((file) => {
                  const hash = metadata.checksums[file];
                  if (!hash) return null;
                  return (
                    <tr key={file}>
                      <td className="py-2 pr-4 font-mono text-foreground">{file}</td>
                      <td className="py-2 font-mono text-[11px] break-all text-muted-foreground">
                        {hash}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : loadFailed ? (
          <p className="text-xs text-muted-foreground">
            Could not load live release checksums right now. Check the{' '}
            <a
              href={RELEASE_PAGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-foreground"
            >
              GitHub Releases page
            </a>{' '}
            directly for the published manifest.
          </p>
        ) : metadata ? (
          <p className="text-xs text-muted-foreground">
            The current live GitHub Release{metadata.tagName ? ` (${metadata.tagName})` : ''} does
            not yet include a unified <code className="font-mono">SHA256SUMS.txt</code> manifest.
            Checksums and build provenance will populate automatically here once the next release
            is published by the hardened workflow.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">Loading live release checksums…</p>
        )}
      </div>

      {/* Verification commands */}
      <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-2">
        {VERIFICATION_COMMANDS.map((item) => (
          <div
            key={item.id}
            className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/40 p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-foreground">{item.label}</span>
              <button
                type="button"
                onClick={() => handleCopy(item.id, item.command)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium text-muted-foreground hover:text-foreground"
                aria-label={`Copy ${item.label} command`}
              >
                {copiedId === item.id ? (
                  <>
                    <Check className="size-3" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
            <code className="overflow-x-auto font-mono text-[11px] text-muted-foreground">
              {item.command}
            </code>
          </div>
        ))}
      </div>
    </section>
  );
}
