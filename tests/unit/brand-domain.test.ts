/**
 * Brand custom domains: hostname normalization/validation, request-host
 * extraction, brand origin resolution, the DNS + HTTPS verification check
 * (with mocked resolver and fetcher), and the admin-side domain change rules.
 */
import { describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';

import {
  extractRequestHost,
  getBrandOrigin,
  normalizeCustomDomain,
  validateCustomDomain,
} from '@/lib/brand/domain';
import {
  PROBE_HEADER,
  verifyBrandCustomDomain,
  type DnsResolverLike,
  type FetchLike,
} from '@/lib/brand/dns-check';
import { resolveCustomDomainChange } from '@/lib/brand/custom-domain-update';

const PUBLIC_URL = 'https://book.example.com';
const ADMIN_ORIGIN = 'https://slotty.internal.example.com';
const VALIDATE_OPTS = { publicUrl: PUBLIC_URL, adminOrigin: ADMIN_ORIGIN };

// ─────────────────────────────────────────────────────────────
// normalizeCustomDomain
// ─────────────────────────────────────────────────────────────

describe('normalizeCustomDomain', () => {
  it('returns null for null, undefined, empty and whitespace', () => {
    expect(normalizeCustomDomain(null)).toBeNull();
    expect(normalizeCustomDomain(undefined)).toBeNull();
    expect(normalizeCustomDomain('')).toBeNull();
    expect(normalizeCustomDomain('   ')).toBeNull();
  });

  it('strips http(s) schemes', () => {
    expect(normalizeCustomDomain('https://book.felt.dev')).toBe('book.felt.dev');
    expect(normalizeCustomDomain('http://book.felt.dev')).toBe('book.felt.dev');
    expect(normalizeCustomDomain('HTTPS://book.felt.dev')).toBe('book.felt.dev');
  });

  it('strips trailing slashes and trailing dots', () => {
    expect(normalizeCustomDomain('book.felt.dev/')).toBe('book.felt.dev');
    expect(normalizeCustomDomain('https://book.felt.dev///')).toBe('book.felt.dev');
    expect(normalizeCustomDomain('book.felt.dev.')).toBe('book.felt.dev');
  });

  it('lowercases and trims', () => {
    expect(normalizeCustomDomain('  Book.FELT.dev  ')).toBe('book.felt.dev');
  });

  it('returns null when nothing but a scheme/slash remains', () => {
    expect(normalizeCustomDomain('https://')).toBeNull();
    expect(normalizeCustomDomain('/')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// validateCustomDomain
// ─────────────────────────────────────────────────────────────

function expectInvalid(raw: string, match?: RegExp) {
  const res = validateCustomDomain(raw, VALIDATE_OPTS);
  expect(res.ok).toBe(false);
  if (!res.ok && match) expect(res.error).toMatch(match);
}

describe('validateCustomDomain', () => {
  it('accepts subdomains and apex domains, normalized', () => {
    expect(validateCustomDomain('book.felt.dev', VALIDATE_OPTS)).toEqual({
      ok: true,
      domain: 'book.felt.dev',
    });
    expect(validateCustomDomain('felt.dev', VALIDATE_OPTS)).toEqual({ ok: true, domain: 'felt.dev' });
    expect(validateCustomDomain('a-b.c-d.co.uk', VALIDATE_OPTS)).toEqual({
      ok: true,
      domain: 'a-b.c-d.co.uk',
    });
  });

  it('accepts a pasted URL with scheme, trailing slash and uppercase', () => {
    expect(validateCustomDomain('  HTTPS://Book.Felt.dev/ ', VALIDATE_OPTS)).toEqual({
      ok: true,
      domain: 'book.felt.dev',
    });
  });

  it('rejects empty input', () => {
    expectInvalid('', /empty/i);
    expectInvalid('   ', /empty/i);
  });

  it('rejects paths, query strings, fragments and credentials', () => {
    expectInvalid('book.felt.dev/booking', /hostname only/i);
    expectInvalid('https://book.felt.dev/a/b', /hostname only/i);
    expectInvalid('book.felt.dev?x=1', /hostname only/i);
    expectInvalid('book.felt.dev#top', /hostname only/i);
    expectInvalid('user@book.felt.dev', /hostname only/i);
    expectInvalid('book felt.dev', /hostname only/i);
  });

  it('rejects ports', () => {
    expectInvalid('book.felt.dev:8443', /port/i);
    expectInvalid('https://book.felt.dev:443', /port/i);
  });

  it('rejects IP addresses', () => {
    expectInvalid('203.0.113.10', /IP address|top-level/i);
    expectInvalid('10.0.0.1', /IP address|top-level/i);
  });

  it('rejects wildcards', () => {
    expectInvalid('*.felt.dev', /wildcard/i);
  });

  it('rejects single-label hosts', () => {
    expectInvalid('localhost', /full domain/i);
    expectInvalid('intranet', /full domain/i);
  });

  it('rejects invalid labels and TLDs', () => {
    expectInvalid('-book.felt.dev', /invalid characters/i);
    expectInvalid('book..felt.dev', /invalid characters/i);
    expectInvalid('bo_ok.felt.dev', /invalid characters/i);
    expectInvalid('book.felt.d', /top-level/i);
    expectInvalid('book.felt.123', /top-level/i);
  });

  it('rejects over-long domains', () => {
    const long = `${Array.from({ length: 5 }, () => 'a'.repeat(60)).join('.')}.dev`;
    expectInvalid(long, /253/);
  });

  it('rejects the primary public host and the admin host', () => {
    expectInvalid('book.example.com', /primary Slotty domain/i);
    expectInvalid('https://BOOK.example.com/', /primary Slotty domain/i);
    expectInvalid('slotty.internal.example.com', /admin domain/i);
  });
});

// ─────────────────────────────────────────────────────────────
// extractRequestHost
// ─────────────────────────────────────────────────────────────

describe('extractRequestHost', () => {
  it('uses Host when proxy headers are not trusted', () => {
    const headers = new Headers({ host: 'book.felt.dev', 'x-forwarded-host': 'evil.example.com' });
    expect(extractRequestHost(headers, { trustProxy: false })).toBe('book.felt.dev');
  });

  it('prefers X-Forwarded-Host when the proxy is trusted', () => {
    const headers = new Headers({ host: 'slotty:3000', 'x-forwarded-host': 'Book.Felt.dev' });
    expect(extractRequestHost(headers, { trustProxy: true })).toBe('book.felt.dev');
  });

  it('falls back to Host when trusted but X-Forwarded-Host is missing', () => {
    const headers = new Headers({ host: 'book.felt.dev' });
    expect(extractRequestHost(headers, { trustProxy: true })).toBe('book.felt.dev');
  });

  it('takes the first value of a comma-separated header', () => {
    const headers = new Headers({ 'x-forwarded-host': 'book.felt.dev, proxy.internal' });
    expect(extractRequestHost(headers, { trustProxy: true })).toBe('book.felt.dev');
  });

  it('strips ports and trailing dots', () => {
    expect(extractRequestHost(new Headers({ host: 'book.felt.dev:8443' }), { trustProxy: false })).toBe(
      'book.felt.dev',
    );
    expect(extractRequestHost(new Headers({ host: 'book.felt.dev.' }), { trustProxy: false })).toBe(
      'book.felt.dev',
    );
  });

  it('unwraps bracketed IPv6 hosts', () => {
    expect(extractRequestHost(new Headers({ host: '[::1]:3000' }), { trustProxy: false })).toBe('::1');
  });

  it('returns null when no host header is present', () => {
    expect(extractRequestHost(new Headers(), { trustProxy: true })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// getBrandOrigin
// ─────────────────────────────────────────────────────────────

describe('getBrandOrigin', () => {
  it('returns https://<domain> for a verified domain', () => {
    expect(
      getBrandOrigin({ customDomain: 'book.felt.dev', customDomainVerifiedAt: new Date() }),
    ).toBe('https://book.felt.dev');
    expect(
      getBrandOrigin({ customDomain: 'book.felt.dev', customDomainVerifiedAt: '2026-12-01T00:00:00Z' }),
    ).toBe('https://book.felt.dev');
  });

  it('returns null for an unverified domain', () => {
    expect(getBrandOrigin({ customDomain: 'book.felt.dev', customDomainVerifiedAt: null })).toBeNull();
  });

  it('returns null without a domain or brand', () => {
    expect(getBrandOrigin({ customDomain: null, customDomainVerifiedAt: new Date() })).toBeNull();
    expect(getBrandOrigin(null)).toBeNull();
    expect(getBrandOrigin(undefined)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// verifyBrandCustomDomain
// ─────────────────────────────────────────────────────────────

type Records = Partial<Record<'cname' | 'a' | 'aaaa', string[]>>;

function makeResolver(table: Record<string, Records>): DnsResolverLike {
  const lookup = (host: string, kind: keyof Records) => {
    const values = table[host]?.[kind];
    if (!values || values.length === 0) {
      return Promise.reject(Object.assign(new Error(`queryX ENODATA ${host}`), { code: 'ENODATA' }));
    }
    return Promise.resolve(values);
  };
  return {
    resolveCname: (h) => lookup(h, 'cname'),
    resolve4: (h) => lookup(h, 'a'),
    resolve6: (h) => lookup(h, 'aaaa'),
  };
}

const SLOTTY_DNS: Record<string, Records> = {
  'book.example.com': { a: ['203.0.113.10'], aaaa: ['2001:db8::10'] },
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

/** A fetcher that behaves like this Slotty instance: echoes the probe nonce. */
function echoingFetcher(calls: FetchCall[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    const nonce = new URL(url).searchParams.get('probe') ?? '';
    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { [PROBE_HEADER]: nonce, 'content-type': 'application/json' },
    });
  };
}

describe('verifyBrandCustomDomain', () => {
  it('verifies a CNAME to the public host that reaches this instance', async () => {
    const calls: FetchCall[] = [];
    const result = await verifyBrandCustomDomain('Book.Felt.dev.', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({
        ...SLOTTY_DNS,
        'book.felt.dev': { cname: ['book.example.com.'], a: ['203.0.113.10'] },
      }),
      fetcher: echoingFetcher(calls),
    });

    expect(result.verified).toBe(true);
    expect(result.domain).toBe('book.felt.dev');
    expect(result.expectedTarget).toBe('book.example.com');
    expect(result.dns.ok).toBe(true);
    expect(result.dns.method).toBe('cname');
    expect(result.dns.cnameRecords).toEqual(['book.example.com']);
    expect(result.reachability.ok).toBe(true);
    expect(result.reachability.matchedInstance).toBe(true);
    expect(result.reachability.status).toBe(200);
    expect(typeof result.reachability.durationMs).toBe('number');
    expect(result.reachability.error).toBeNull();

    expect(calls).toHaveLength(1);
    const probeUrl = new URL(calls[0]!.url);
    expect(probeUrl.protocol).toBe('https:');
    expect(probeUrl.host).toBe('book.felt.dev');
    expect(probeUrl.pathname).toBe('/api/health');
    expect(probeUrl.searchParams.get('probe')).toMatch(/^[0-9a-f]{32}$/);
    expect(calls[0]!.init?.redirect).toBe('manual');
  });

  it('verifies an A/AAAA record that overlaps the public host IPs', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({
        ...SLOTTY_DNS,
        'book.felt.dev': { aaaa: ['2001:db8::10'] },
      }),
      fetcher: echoingFetcher(),
    });

    expect(result.verified).toBe(true);
    expect(result.dns.ok).toBe(true);
    expect(result.dns.method).toBe('ip_match');
    expect(result.dns.aaaaRecords).toEqual(['2001:db8::10']);
    expect(result.dns.expectedIps).toEqual(['203.0.113.10', '2001:db8::10']);
    expect(result.reachability.matchedInstance).toBe(true);
  });

  it('is unverified when DNS points somewhere else, even if HTTPS answers', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({
        ...SLOTTY_DNS,
        'book.felt.dev': { cname: ['other-host.example.net'], a: ['198.51.100.7'] },
      }),
      fetcher: echoingFetcher(),
    });

    expect(result.verified).toBe(false);
    expect(result.dns.ok).toBe(false);
    expect(result.dns.method).toBe('none');
    expect(result.dns.message).toContain('other-host.example.net');
    expect(result.dns.message).toContain('book.example.com');
    expect(result.reachability.ok).toBe(true);
  });

  it('explains missing DNS records', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver(SLOTTY_DNS),
      fetcher: async () => {
        throw new Error('getaddrinfo ENOTFOUND book.felt.dev');
      },
    });

    expect(result.verified).toBe(false);
    expect(result.dns.ok).toBe(false);
    expect(result.dns.message).toMatch(/No DNS records found/);
  });

  it('is unverified when HTTPS answers 200 without the matching probe header', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({ ...SLOTTY_DNS, 'book.felt.dev': { cname: ['book.example.com'] } }),
      fetcher: async () =>
        new Response('<html>Congratulations! NPM default site</html>', {
          status: 200,
          headers: { [PROBE_HEADER]: 'not-the-nonce' },
        }),
    });

    expect(result.dns.ok).toBe(true);
    expect(result.verified).toBe(false);
    expect(result.reachability.ok).toBe(false);
    expect(result.reachability.matchedInstance).toBe(false);
    expect(result.reachability.status).toBe(200);
    expect(result.reachability.message).toMatch(/did not reach this Slotty instance/);
  });

  it('is unverified when HTTPS returns a non-2xx status', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({ ...SLOTTY_DNS, 'book.felt.dev': { cname: ['book.example.com'] } }),
      fetcher: async (url) =>
        new Response('Bad Gateway', {
          status: 502,
          // Even echoing the nonce can't rescue a failed response.
          headers: { [PROBE_HEADER]: new URL(url).searchParams.get('probe') ?? '' },
        }),
    });

    expect(result.verified).toBe(false);
    expect(result.reachability.ok).toBe(false);
    expect(result.reachability.matchedInstance).toBe(false);
    expect(result.reachability.status).toBe(502);
    expect(result.reachability.error).toBe('HTTP 502');
  });

  it('is unverified with a clear message when HTTPS fails at the network level', async () => {
    const result = await verifyBrandCustomDomain('book.felt.dev', {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({ ...SLOTTY_DNS, 'book.felt.dev': { cname: ['book.example.com'] } }),
      fetcher: async () => {
        throw new Error('unable to verify the first certificate');
      },
    });

    expect(result.dns.ok).toBe(true);
    expect(result.verified).toBe(false);
    expect(result.reachability.ok).toBe(false);
    expect(result.reachability.status).toBeNull();
    expect(result.reachability.matchedInstance).toBe(false);
    expect(result.reachability.error).toBe('unable to verify the first certificate');
    expect(result.reachability.message).toContain('https://book.felt.dev/api/health');
    expect(result.reachability.message).toContain('unable to verify the first certificate');
  });

  it('issues a fresh single-use nonce for every check', async () => {
    const calls: FetchCall[] = [];
    const opts = {
      publicUrl: PUBLIC_URL,
      resolver: makeResolver({ ...SLOTTY_DNS, 'book.felt.dev': { cname: ['book.example.com'] } }),
      fetcher: echoingFetcher(calls),
    };
    await verifyBrandCustomDomain('book.felt.dev', opts);
    await verifyBrandCustomDomain('book.felt.dev', opts);
    const [a, b] = calls.map((c) => new URL(c.url).searchParams.get('probe'));
    expect(a).not.toBe(b);
  });
});

// ─────────────────────────────────────────────────────────────
// resolveCustomDomainChange (admin PUT/POST rules, DB-backed)
// ─────────────────────────────────────────────────────────────

describe('resolveCustomDomainChange', () => {
  async function makeBrand(customDomain: string | null, verifiedAt: Date | null) {
    const { db } = await import('@/lib/db');
    const user = await db.user.create({
      data: {
        username: `bd-${randomBytes(4).toString('hex')}`,
        passwordHash: 'placeholder',
        email: 'owner@example.com',
        displayName: 'Owner',
      },
    });
    return db.brand.create({
      data: { userId: user.id, name: 'Felt', customDomain, customDomainVerifiedAt: verifiedAt },
    });
  }

  const unique = () => `b${randomBytes(4).toString('hex')}.felt.dev`;

  it('clears the domain for null and empty strings', async () => {
    const current = { customDomain: 'x.felt.dev', customDomainVerifiedAt: new Date() };
    for (const raw of [null, '', '   ']) {
      expect(await resolveCustomDomainChange(raw, current)).toEqual({
        ok: true,
        customDomain: null,
        customDomainVerifiedAt: null,
      });
    }
  });

  it('returns 422 with a customDomain field error for invalid input', async () => {
    const res = await resolveCustomDomainChange('localhost', null);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        issues: { fieldErrors: { customDomain: [expect.any(String)] } },
      });
    }
  });

  it('returns 409 when another brand already uses the domain', async () => {
    const domain = unique();
    await makeBrand(domain, null);
    const mine = await makeBrand(null, null);
    const res = await resolveCustomDomainChange(`https://${domain.toUpperCase()}/`, mine);
    expect(res).toMatchObject({ ok: false, status: 409 });
  });

  it('keeps verification when the domain is unchanged and resets it when changed', async () => {
    const domain = unique();
    const verifiedAt = new Date('2026-12-01T10:00:00Z');
    const brand = await makeBrand(domain, verifiedAt);

    expect(await resolveCustomDomainChange(domain.toUpperCase(), brand)).toEqual({
      ok: true,
      customDomain: domain,
      customDomainVerifiedAt: verifiedAt,
    });

    const next = unique();
    expect(await resolveCustomDomainChange(next, brand)).toEqual({
      ok: true,
      customDomain: next,
      customDomainVerifiedAt: null,
    });
  });
});
