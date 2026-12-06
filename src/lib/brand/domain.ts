import { isIP } from 'node:net';

import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { getPublicUrl } from '@/lib/site-url/store';

export interface BrandDomainFields {
  customDomain?: string | null;
  customDomainVerifiedAt?: Date | string | null;
}

export interface ResolvedBrandHost {
  id: string;
  userId: string;
  name: string;
  primaryColor: string;
  accentColor: string;
  logoPath: string | null;
  faviconPath: string | null;
  customDomain: string;
  customDomainVerifiedAt: Date;
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Strip whitespace, optional http(s):// scheme, trailing slashes, and trailing
 * dot, then lowercase. Returns `null` when empty.
 */
export function normalizeCustomDomain(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^https?:\/\//i, '');
  value = value.replace(/\/+$/, '');
  value = value.replace(/\.+$/, '');
  return value || null;
}

function safeHostname(urlString: string | undefined): string | null {
  if (!urlString) return null;
  try {
    return new URL(urlString).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export type DomainValidationResult =
  | { ok: true; domain: string }
  | { ok: false; error: string };

/**
 * Validate a brand custom domain hostname (e.g. `book.felt.dev`).
 *
 * Rejects paths, ports, credentials, query strings, wildcards, raw IPs,
 * single-label hosts (`localhost`), and hosts already claimed by
 * `SLOTTY_PUBLIC_URL` or `SLOTTY_ADMIN_ORIGIN`.
 */
export function validateCustomDomain(
  raw: string,
  opts?: { publicUrl?: string; effectivePublicUrl?: string; adminOrigin?: string },
): DomainValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Domain cannot be empty.' };
  }

  // If the user pasted a full URL, check for unsupported components first.
  const withoutScheme = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (/[/?#@\s]/.test(withoutScheme)) {
    return {
      ok: false,
      error: 'Enter a hostname only (e.g. book.felt.dev), without paths, ports, or query strings.',
    };
  }
  if (withoutScheme.includes(':')) {
    return {
      ok: false,
      error: 'Custom domains cannot include a port number.',
    };
  }

  const domain = normalizeCustomDomain(trimmed);
  if (!domain) {
    return { ok: false, error: 'Domain cannot be empty.' };
  }
  if (domain.length > 253) {
    return { ok: false, error: 'Domain must be 253 characters or fewer.' };
  }
  if (domain.includes('*')) {
    return { ok: false, error: 'Wildcard domains are not supported.' };
  }
  if (isIP(domain) !== 0) {
    return { ok: false, error: 'Use a domain name rather than an IP address.' };
  }

  const labels = domain.split('.');
  if (labels.length < 2) {
    return { ok: false, error: 'Enter a full domain name such as book.felt.dev.' };
  }
  for (const label of labels) {
    if (!HOSTNAME_LABEL_RE.test(label)) {
      return {
        ok: false,
        error: 'Domain contains invalid characters. Use letters, numbers, hyphens, and dots.',
      };
    }
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2 || /^\d+$/.test(tld)) {
    return { ok: false, error: 'Domain must end with a valid top-level domain.' };
  }

  const publicHost = safeHostname(opts?.publicUrl ?? env.SLOTTY_PUBLIC_URL);
  if (publicHost && domain === publicHost) {
    return {
      ok: false,
      error: `${domain} is already your primary Slotty domain.`,
    };
  }

  const effectivePublicHost = safeHostname(opts?.effectivePublicUrl);
  if (effectivePublicHost && domain === effectivePublicHost) {
    return {
      ok: false,
      error: `${domain} is already your primary Slotty domain.`,
    };
  }

  const adminHost = safeHostname(opts?.adminOrigin ?? env.SLOTTY_ADMIN_ORIGIN);
  if (adminHost && domain === adminHost) {
    return {
      ok: false,
      error: `${domain} is already your private admin domain.`,
    };
  }

  return { ok: true, domain };
}

/**
 * Extract the effective request hostname (lowercased, port stripped) from
 * incoming headers, honouring `X-Forwarded-Host` when `SLOTTY_TRUST_PROXY`
 * is enabled.
 */
export function extractRequestHost(
  headers: Headers,
  opts?: { trustProxy?: boolean },
): string | null {
  const trustProxy = opts?.trustProxy ?? Boolean(env.SLOTTY_TRUST_PROXY);
  const raw =
    (trustProxy ? headers.get('x-forwarded-host') : null) ?? headers.get('host');
  if (!raw) return null;
  const first = raw.split(',')[0]?.trim().toLowerCase();
  if (!first) return null;

  // Strip IPv6 brackets or :port suffix cleanly.
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end > 1 ? first.slice(1, end) : null;
  }
  const colonIdx = first.indexOf(':');
  const hostname = (colonIdx === -1 ? first : first.slice(0, colonIdx)).replace(/\.+$/, '');
  return hostname || null;
}

/**
 * Return `true` if `hostname` matches `SLOTTY_PUBLIC_URL`, the runtime
 * `getPublicUrl()` override, or `SLOTTY_ADMIN_ORIGIN`.
 */
export async function isReservedBrandHost(
  hostname: string | null | undefined,
  opts?: { publicUrl?: string; effectivePublicUrl?: string; adminOrigin?: string },
): Promise<boolean> {
  if (!hostname) return false;
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return false;

  const publicHost = safeHostname(opts?.publicUrl ?? env.SLOTTY_PUBLIC_URL);
  if (publicHost && normalized === publicHost) return true;

  const effectivePublicHost = safeHostname(opts?.effectivePublicUrl ?? (await getPublicUrl()));
  if (effectivePublicHost && normalized === effectivePublicHost) return true;

  const adminHost = safeHostname(opts?.adminOrigin ?? env.SLOTTY_ADMIN_ORIGIN);
  if (adminHost && normalized === adminHost) return true;

  return false;
}

/**
 * Resolve a hostname to its verified Brand, or `null` if the request is for
 * the primary public host, the admin host, or an unknown/unverified host.
 */
export async function resolveBrandByHostname(
  hostname: string | null,
  opts?: { publicUrl?: string; effectivePublicUrl?: string; adminOrigin?: string },
): Promise<ResolvedBrandHost | null> {
  if (!hostname) return null;
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized || !normalized.includes('.')) return null;

  if (await isReservedBrandHost(normalized, opts)) return null;

  const brand = await db.brand.findFirst({
    where: {
      customDomain: normalized,
      customDomainVerifiedAt: { not: null },
    },
    select: {
      id: true,
      userId: true,
      name: true,
      primaryColor: true,
      accentColor: true,
      logoPath: true,
      faviconPath: true,
      customDomain: true,
      customDomainVerifiedAt: true,
    },
  });

  if (!brand || !brand.customDomain || !brand.customDomainVerifiedAt) {
    return null;
  }

  return {
    ...brand,
    customDomain: brand.customDomain,
    customDomainVerifiedAt: brand.customDomainVerifiedAt,
  };
}

/**
 * Resolve the incoming request's headers to its verified Brand, if any.
 */
export async function resolveBrandByHost(headers: Headers): Promise<ResolvedBrandHost | null> {
  return resolveBrandByHostname(extractRequestHost(headers));
}

/**
 * Same as `resolveBrandByHost`, but safely returns `null` if `getHeaders()`
 * throws because a Server Component was invoked outside a Next.js request
 * scope (e.g., direct SSR unit tests).
 */
export async function resolveBrandFromHeaderFn(
  getHeaders: () => Headers,
): Promise<ResolvedBrandHost | null> {
  let h: Headers;
  try {
    h = getHeaders();
  } catch {
    return null;
  }
  return resolveBrandByHost(h);
}

/**
 * Return `https://<customDomain>` when the brand has a verified custom domain,
 * otherwise `null`.
 */
export function getBrandOrigin(brand: BrandDomainFields | null | undefined): string | null {
  if (!brand?.customDomain || !brand.customDomainVerifiedAt) return null;
  return `https://${brand.customDomain}`;
}

/**
 * Return the canonical `https://<customDomain>` origin to redirect a primary-host
 * visitor to, or `null` when no redirect should happen.
 *
 * Refuses to redirect when the brand's custom domain collides with any reserved
 * primary/admin host (including a runtime `SiteSetting.publicUrl` override) or
 * with the incoming request host — preventing infinite self-redirect loops.
 */
export async function getBrandRedirectOrigin(
  brand: BrandDomainFields | null | undefined,
  getHeaders: () => Headers,
): Promise<string | null> {
  const origin = getBrandOrigin(brand);
  if (!origin || !brand?.customDomain) return null;

  const targetHost = brand.customDomain.trim().toLowerCase().replace(/\.+$/, '');
  if (await isReservedBrandHost(targetHost)) return null;

  let reqHost: string | null = null;
  try {
    reqHost = extractRequestHost(getHeaders());
  } catch {
    reqHost = null;
  }
  if (reqHost && reqHost === targetHost) return null;

  return origin;
}

/**
 * Return the public base URL to use for links belonging to a brand:
 * `https://<customDomain>` if verified, else the configured global public URL.
 */
export async function getPublicUrlForBrand(
  brand: BrandDomainFields | null | undefined,
): Promise<string> {
  const origin = getBrandOrigin(brand);
  if (origin) return origin;
  return getPublicUrl();
}

/**
 * Resolve the best public base URL for a request: if it arrived on a verified
 * brand host, prefer that host; otherwise use the brand's verified domain or
 * the global public URL.
 */
export async function getRequestPublicBase(
  headers: Headers,
  brand?: BrandDomainFields | null,
): Promise<string> {
  const activeBrand = await resolveBrandByHost(headers);
  if (activeBrand) return `https://${activeBrand.customDomain}`;
  return getPublicUrlForBrand(brand);
}
