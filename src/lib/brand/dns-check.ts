import 'server-only';

import { randomBytes } from 'node:crypto';
import * as dnsPromises from 'node:dns/promises';

import { getPublicUrl } from '@/lib/site-url/store';
import type { DomainVerificationResult } from './types';

export const PROBE_HEADER = 'x-slotty-probe';
const PROBE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 5_000;

// Ephemeral in-memory registry of active verification probes. Only this
// running Slotty instance holds these tokens, so echoing one back from
// `https://<customDomain>/api/health?probe=<nonce>` proves the custom domain
// actually routes to *this* Slotty server.
const activeProbes = new Map<string, number>();

function pruneExpiredProbes(now = Date.now()): void {
  for (const [token, expiresAt] of activeProbes.entries()) {
    if (expiresAt <= now) activeProbes.delete(token);
  }
}

export function registerProbeNonce(): string {
  pruneExpiredProbes();
  const nonce = randomBytes(16).toString('hex');
  activeProbes.set(nonce, Date.now() + PROBE_TTL_MS);
  return nonce;
}

export function consumeProbeNonce(nonce: string | null | undefined): boolean {
  if (!nonce || nonce.length > 128) return false;
  pruneExpiredProbes();
  const expiresAt = activeProbes.get(nonce);
  if (!expiresAt) return false;
  activeProbes.delete(nonce);
  return expiresAt > Date.now();
}

export interface DnsResolverLike {
  resolveCname(hostname: string): Promise<string[]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface VerifyDomainOptions {
  resolver?: DnsResolverLike;
  fetcher?: FetchLike;
  publicUrl?: string;
}

async function safeLookup(fn: () => Promise<string[]>): Promise<string[]> {
  try {
    return await fn();
  } catch {
    return [];
  }
}

function cleanHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Verify that `domain` is properly wired up in DNS and reachable over HTTPS
 * through the reverse proxy back to this Slotty instance.
 *
 * DNS check passes if:
 *   - `domain` has a CNAME matching `expectedTarget` (`SLOTTY_PUBLIC_URL`'s host), OR
 *   - `domain` resolves to at least one A/AAAA IP that matches `expectedTarget`'s
 *     A/AAAA IPs (covers A records, CNAME flattening, and proxied setups).
 *
 * Reachability check passes if:
 *   - `GET https://<domain>/api/health?probe=<nonce>` returns 2xx AND echoes
 *     the single-use `x-slotty-probe` header issued by this process.
 */
export async function verifyBrandCustomDomain(
  domain: string,
  opts?: VerifyDomainOptions,
): Promise<DomainVerificationResult> {
  const normalizedDomain = cleanHostname(domain);
  const resolver: DnsResolverLike = opts?.resolver ?? dnsPromises;
  const fetcher: FetchLike = opts?.fetcher ?? fetch;
  const publicUrl = opts?.publicUrl ?? (await getPublicUrl());
  const expectedTarget = new URL(publicUrl).hostname.toLowerCase();

  const [rawCnames, aRecords, aaaaRecords, expectedA, expectedAaaa] = await Promise.all([
    safeLookup(() => resolver.resolveCname(normalizedDomain)),
    safeLookup(() => resolver.resolve4(normalizedDomain)),
    safeLookup(() => resolver.resolve6(normalizedDomain)),
    safeLookup(() => resolver.resolve4(expectedTarget)),
    safeLookup(() => resolver.resolve6(expectedTarget)),
  ]);

  const cnameRecords = rawCnames.map(cleanHostname);
  const expectedIps = [...expectedA, ...expectedAaaa];
  const domainIps = [...aRecords, ...aaaaRecords];

  const cnameMatches = cnameRecords.includes(expectedTarget);
  const expectedIpSet = new Set(expectedIps);
  const ipMatches = domainIps.some((ip) => expectedIpSet.has(ip));

  let dnsOk = false;
  let dnsMethod: 'cname' | 'ip_match' | 'none' = 'none';
  let dnsMessage: string;

  if (cnameMatches) {
    dnsOk = true;
    dnsMethod = 'cname';
    dnsMessage = `CNAME points to ${expectedTarget}.`;
  } else if (ipMatches) {
    dnsOk = true;
    dnsMethod = 'ip_match';
    dnsMessage = `Resolves to the same IP as ${expectedTarget}.`;
  } else if (cnameRecords.length === 0 && domainIps.length === 0) {
    dnsMessage = `No DNS records found for ${normalizedDomain}. Create a CNAME pointing to ${expectedTarget}.`;
  } else {
    const found =
      cnameRecords.length > 0
        ? `CNAME ${cnameRecords.join(', ')}`
        : `IP ${domainIps.join(', ')}`;
    dnsMessage = `Found ${found}, which does not match ${expectedTarget}. Update DNS to CNAME ${expectedTarget}.`;
  }

  // Always run the HTTPS reachability probe (unless DNS returned nothing at all
  // — still try in case split-horizon / /etc/hosts routes it, with a fast 5s timeout).
  const nonce = registerProbeNonce();
  const probeUrl = `https://${normalizedDomain}/api/health?probe=${encodeURIComponent(nonce)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const startedAt = Date.now();

  let reachability: DomainVerificationResult['reachability'];
  try {
    const res = await fetcher(probeUrl, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    const durationMs = Date.now() - startedAt;
    const echoed = res.headers.get(PROBE_HEADER);
    const matchedInstance = res.ok && echoed === nonce;

    if (matchedInstance) {
      reachability = {
        ok: true,
        status: res.status,
        matchedInstance: true,
        durationMs,
        error: null,
        message: `HTTPS reached this Slotty instance (${res.status} in ${durationMs} ms).`,
      };
    } else if (res.ok) {
      reachability = {
        ok: false,
        status: res.status,
        matchedInstance: false,
        durationMs,
        error: 'Probe header mismatch',
        message: `HTTPS responded ${res.status}, but did not reach this Slotty instance. Check your Nginx Proxy Manager forward host/port.`,
      };
    } else {
      reachability = {
        ok: false,
        status: res.status,
        matchedInstance: false,
        durationMs,
        error: `HTTP ${res.status}`,
        message: `HTTPS returned HTTP ${res.status}. Verify the Nginx Proxy Manager host and SSL certificate for ${normalizedDomain}.`,
      };
    }
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errMsg = err instanceof Error ? err.message : 'Connection failed';
    reachability = {
      ok: false,
      status: null,
      matchedInstance: false,
      durationMs,
      error: errMsg,
      message: `Could not reach https://${normalizedDomain}/api/health (${errMsg}). Check your Nginx Proxy Manager host and TLS certificate.`,
    };
  } finally {
    clearTimeout(timer);
    // Clean up unused nonce if the request never hit us.
    consumeProbeNonce(nonce);
  }

  return {
    domain: normalizedDomain,
    verified: dnsOk && reachability.ok,
    expectedTarget,
    dns: {
      ok: dnsOk,
      method: dnsMethod,
      cnameRecords,
      aRecords,
      aaaaRecords,
      expectedIps,
      message: dnsMessage,
    },
    reachability,
    checkedAt: new Date().toISOString(),
  };
}
