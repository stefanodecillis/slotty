'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { brandKeys, updateBrand, verifyBrandDomain } from '@/lib/api/brands';
import { ApiError } from '@/lib/api/http';
import type { DomainVerificationResult } from '@/lib/brand/types';
import { copyToClipboard } from '@/lib/clipboard';

export interface BrandDomainPanelProps {
  brandId: string;
  brandName: string;
  brandPrimaryColor: string;
  brandAccentColor: string;
  initialDomain: string | null;
  initialVerifiedAt: string | null;
  /** Hostname of the primary public Slotty URL — the CNAME target. */
  publicHost: string;
}

const NPM_ADVANCED_SNIPPET = `location ^~ /admin { return 404; }
location ^~ /api/admin { return 404; }`;

// ─────────────────────────────────────────────────────────────
// Small presentational helpers
// ─────────────────────────────────────────────────────────────

function StatusBadge({ domain, verifiedAt }: { domain: string | null; verifiedAt: string | null }) {
  if (domain && verifiedAt) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
        <CheckCircle2 className="h-3.5 w-3.5" />
        Verified
      </span>
    );
  }
  if (domain) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-400">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500" />
        Pending verification
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
      Optional
    </span>
  );
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await copyToClipboard(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(`Could not copy. Copy manually: ${value}`);
    }
  }
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background py-0.5 pl-2 pr-0.5 font-mono text-xs text-foreground">
      <span className="truncate">{value}</span>
      <button
        type="button"
        onClick={handleCopy}
        aria-label={`Copy ${label}`}
        title={`Copy ${label}`}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </span>
  );
}

function DnsRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_1fr] items-center gap-2 py-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <div className="min-w-0">{value}</div>
    </div>
  );
}

function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {children}
      </div>
    </li>
  );
}

function CheckCard({
  ok,
  title,
  meta,
  message,
  children,
}: {
  ok: boolean;
  title: string;
  meta?: string | null;
  message: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={`rounded-md border px-4 py-3 ${
        ok ? 'border-emerald-500/25 bg-emerald-500/5' : 'border-destructive/25 bg-destructive/5'
      }`}
    >
      <div className="flex items-center gap-2">
        {ok ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
        ) : (
          <XCircle className="h-4 w-4 shrink-0 text-destructive" />
        )}
        <span className="text-sm font-medium text-foreground">{title}</span>
        {meta ? <span className="ml-auto text-xs text-muted-foreground">{meta}</span> : null}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{message}</p>
      {children}
    </div>
  );
}

function recordList(values: string[]): React.ReactNode {
  if (values.length === 0) return <span className="text-muted-foreground italic">none</span>;
  return <span className="break-all font-mono text-foreground">{values.join(', ')}</span>;
}

function VerificationResult({ result }: { result: DomainVerificationResult }) {
  const { dns, reachability } = result;
  const dnsMeta =
    dns.method === 'cname' ? 'CNAME match' : dns.method === 'ip_match' ? 'IP match' : null;
  const httpsMeta =
    reachability.status != null
      ? `HTTP ${reachability.status}${reachability.durationMs != null ? ` · ${reachability.durationMs} ms` : ''}`
      : reachability.durationMs != null
        ? `${reachability.durationMs} ms`
        : null;

  return (
    <div className="flex flex-col gap-3">
      <CheckCard ok={dns.ok} title="1 · DNS" meta={dnsMeta} message={dns.message}>
        <div className="mt-2 border-t border-border/60 pt-2">
          <DnsRow label="Expected" value={<span className="font-mono text-foreground">{result.expectedTarget}</span>} />
          <DnsRow label="CNAME" value={recordList(dns.cnameRecords)} />
          <DnsRow label="A" value={recordList(dns.aRecords)} />
          <DnsRow label="AAAA" value={recordList(dns.aaaaRecords)} />
          {dns.method !== 'cname' && dns.expectedIps.length > 0 ? (
            <DnsRow label="Slotty IPs" value={recordList(dns.expectedIps)} />
          ) : null}
        </div>
      </CheckCard>
      <CheckCard
        ok={reachability.ok}
        title="2 · HTTPS → Slotty"
        meta={httpsMeta}
        message={reachability.message}
      />
      <p className="text-xs text-muted-foreground">
        Checked {new Date(result.checkedAt).toLocaleString()}
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// Panel
// ─────────────────────────────────────────────────────────────

export function BrandDomainPanel({
  brandId,
  brandName,
  brandPrimaryColor,
  brandAccentColor,
  initialDomain,
  initialVerifiedAt,
  publicHost,
}: BrandDomainPanelProps) {
  const router = useRouter();
  const queryClient = useQueryClient();

  const [domain, setDomain] = useState<string | null>(initialDomain);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(initialVerifiedAt);
  const [draft, setDraft] = useState(initialDomain ?? '');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [result, setResult] = useState<DomainVerificationResult | null>(null);

  const saveMutation = useMutation({
    mutationFn: (next: string | null) => updateBrand(brandId, { customDomain: next }),
    onSuccess: (res, next) => {
      const changed = res.customDomain !== domain;
      setDomain(res.customDomain);
      setVerifiedAt(res.customDomainVerifiedAt);
      setDraft(res.customDomain ?? '');
      setFieldError(null);
      if (changed) setResult(null);
      void queryClient.invalidateQueries({ queryKey: brandKeys.all });
      router.refresh();
      toast.success(
        next === null
          ? 'Custom domain removed.'
          : changed
            ? 'Custom domain saved. Finish the setup below, then verify.'
            : 'Custom domain unchanged.',
      );
    },
    onError: (err) => {
      if (err instanceof ApiError) {
        const msg = err.body.issues?.fieldErrors?.customDomain?.[0] ?? err.message;
        setFieldError(msg);
        toast.error(msg);
        return;
      }
      toast.error(err instanceof Error ? err.message : 'Save failed.');
    },
  });

  const verifyMutation = useMutation({
    mutationFn: () => verifyBrandDomain(brandId),
    onSuccess: (res) => {
      setResult(res.result);
      setVerifiedAt(res.customDomainVerifiedAt);
      void queryClient.invalidateQueries({ queryKey: brandKeys.all });
      router.refresh();
      if (res.result.verified) {
        toast.success(`${res.result.domain} is live for ${brandName}.`);
      } else {
        toast.error('Verification failed — see the checks below.');
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : 'Verification failed.');
    },
  });

  const busy = saveMutation.isPending || verifyMutation.isPending;
  const trimmedDraft = draft.trim();
  const dirty = trimmedDraft.toLowerCase() !== (domain ?? '');
  const verified = Boolean(domain && verifiedAt);

  function handleSave() {
    setFieldError(null);
    saveMutation.mutate(trimmedDraft === '' ? null : trimmedDraft);
  }

  return (
    <section
      aria-labelledby="brand-domain-heading"
      className="mt-10 flex flex-col gap-5 rounded-lg border border-border bg-card p-5"
    >
      <header className="flex items-start gap-3">
        <div
          aria-hidden
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-white"
          style={{
            background: `linear-gradient(135deg, ${brandPrimaryColor}, ${brandAccentColor})`,
          }}
        >
          <Globe className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="brand-domain-heading" className="text-lg font-semibold text-foreground">
              Custom domain
            </h2>
            <StatusBadge domain={domain} verifiedAt={verifiedAt} />
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Serve {brandName}&apos;s booking pages from your own hostname. Once verified, public
            links for event types using this brand point there, and the domain only shows this
            brand&apos;s pages.
          </p>
        </div>
      </header>

      {/* Hostname input — no <form>: this panel sits outside BrandForm, and
          Enter is handled explicitly. */}
      <div className="flex flex-col gap-2">
        <Label htmlFor="brand-custom-domain">Hostname</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="brand-custom-domain"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="book.felt.dev"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (fieldError) setFieldError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (dirty && !busy) handleSave();
              }
            }}
            aria-invalid={Boolean(fieldError)}
            aria-describedby="brand-custom-domain-help"
            className="font-mono text-sm"
            disabled={busy}
          />
          <div className="flex gap-2">
            <Button type="button" onClick={handleSave} disabled={!dirty || busy}>
              {saveMutation.isPending && saveMutation.variables !== null ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              Save
            </Button>
            {domain ? (
              <Button
                type="button"
                variant="ghost"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => {
                  setFieldError(null);
                  saveMutation.mutate(null);
                }}
                disabled={busy}
              >
                {saveMutation.isPending && saveMutation.variables === null ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                Remove
              </Button>
            ) : null}
          </div>
        </div>
        {fieldError ? (
          <p id="brand-custom-domain-help" className="text-xs text-destructive">
            {fieldError}
          </p>
        ) : (
          <p id="brand-custom-domain-help" className="text-xs text-muted-foreground">
            A subdomain you control, without <code className="font-mono">https://</code> or a path.
            Until it&apos;s verified, links keep using{' '}
            <span className="font-mono">{publicHost}</span>.
          </p>
        )}
      </div>

      {domain ? (
        <>
          {verified ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-emerald-500/25 bg-emerald-500/5 px-4 py-3 text-sm">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
              <span className="text-foreground">
                Live at{' '}
                <a
                  href={`https://${domain}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono font-medium underline-offset-2 hover:underline"
                >
                  {domain}
                  <ExternalLink className="h-3 w-3" />
                </a>
              </span>
              {verifiedAt ? (
                <span className="text-xs text-muted-foreground sm:ml-auto">
                  Verified {new Date(verifiedAt).toLocaleString()}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="rounded-md border border-border bg-muted/40 p-4">
            <p className="mb-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Setup
            </p>
            <ol className="flex flex-col gap-5">
              <Step n={1} title="Point DNS at Slotty">
                <p className="text-xs text-muted-foreground">
                  At your DNS provider, add a <span className="font-medium text-foreground">CNAME</span>{' '}
                  record. If your provider proxies traffic (e.g. Cloudflare), DNS-only is simplest;
                  an A record to the same IP also works.
                </p>
                <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-md border border-border bg-background p-3 text-xs">
                  <dt className="text-muted-foreground">Type</dt>
                  <dd className="font-mono text-foreground">CNAME</dd>
                  <dt className="text-muted-foreground">Name</dt>
                  <dd className="min-w-0">
                    <CopyValue value={domain} label="record name" />
                  </dd>
                  <dt className="text-muted-foreground">Target</dt>
                  <dd className="min-w-0">
                    <CopyValue value={publicHost} label="CNAME target" />
                  </dd>
                </dl>
              </Step>

              <Step n={2} title="Add a Proxy Host in Nginx Proxy Manager">
                <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-muted-foreground">
                  <li>
                    <span className="text-foreground">Details:</span> domain name{' '}
                    <span className="font-mono text-foreground">{domain}</span>, and the same scheme,
                    forward host and port as your <span className="font-mono">{publicHost}</span>{' '}
                    proxy host. Enable <em>Websockets support</em> and <em>Block common exploits</em>.
                  </li>
                  <li>
                    <span className="text-foreground">SSL:</span> request a new Let&apos;s Encrypt
                    certificate, and turn on <em>Force SSL</em> and <em>HTTP/2</em>.
                  </li>
                  <li>
                    <span className="text-foreground">Advanced:</span> keep the admin private, just
                    like your primary public host:
                  </li>
                </ul>
                <div className="relative">
                  <pre className="overflow-x-auto rounded-md border border-border bg-background px-3 py-2 pr-10 font-mono text-xs text-foreground">
                    {NPM_ADVANCED_SNIPPET}
                  </pre>
                  <div className="absolute right-1 top-1">
                    <CopyIconButton value={NPM_ADVANCED_SNIPPET} label="Nginx snippet" />
                  </div>
                </div>
              </Step>

              <Step n={3} title="Verify">
                <p className="text-xs text-muted-foreground">
                  Slotty looks up DNS, then calls{' '}
                  <span className="font-mono">https://{domain}/api/health</span> with a one-time
                  token to confirm it reaches this server. DNS changes can take a few minutes.
                </p>
                <div>
                  <Button
                    type="button"
                    variant={verified ? 'outline' : 'default'}
                    onClick={() => verifyMutation.mutate()}
                    disabled={busy || dirty}
                    title={dirty ? 'Save the hostname first' : undefined}
                  >
                    {verifyMutation.isPending ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    {verifyMutation.isPending
                      ? 'Checking…'
                      : verified
                        ? 'Re-verify'
                        : 'Verify DNS & connection'}
                  </Button>
                </div>
              </Step>
            </ol>
          </div>

          {result ? <VerificationResult result={result} /> : null}
        </>
      ) : null}
    </section>
  );
}

function CopyIconButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await copyToClipboard(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Could not copy to clipboard.');
    }
  }
  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={`Copy ${label}`}
      title={`Copy ${label}`}
      className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}
