/**
 * POST /api/admin/brands/[id]/domain/verify
 *
 * Live-check the brand's custom domain: DNS must point at the primary public
 * host, and HTTPS on the domain must round-trip to this Slotty instance.
 * Persists `customDomainVerifiedAt` (set on success, cleared on failure) so
 * public routing only honours domains that currently work.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { csrf } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { verifyBrandCustomDomain } from '@/lib/brand/dns-check';
import { logger } from '@/lib/logger';
import { consume } from '@/lib/ratelimit';

export const dynamic = 'force-dynamic';

type RouteContext = { params: { id: string } };

const RATE_LIMIT = { capacity: 15, windowMs: 60_000 };

async function postHandler(_req: NextRequest, { params }: RouteContext): Promise<Response> {
  const user = await requireUser();

  const brand = await db.brand.findUnique({
    where: { id: params.id },
    select: { id: true, userId: true, customDomain: true },
  });
  if (!brand || brand.userId !== user.id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (!brand.customDomain) {
    return NextResponse.json({ error: 'Configure a custom domain first.' }, { status: 400 });
  }

  const decision = consume('admin-brand-domain-verify', user.id, RATE_LIMIT);
  if (!decision.allowed) {
    return NextResponse.json(
      { error: 'Too many verification attempts. Try again in a minute.' },
      {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))) },
      },
    );
  }

  const domain = brand.customDomain;
  const result = await verifyBrandCustomDomain(domain);
  const nextVerifiedAt = result.verified ? new Date() : null;

  // Only write if the domain is still the one we checked — the admin may have
  // changed it while the (up to ~5s) probe was in flight.
  await db.brand.updateMany({
    where: { id: brand.id, customDomain: domain },
    data: { customDomainVerifiedAt: nextVerifiedAt },
  });

  logger.info(
    {
      event: 'brand.custom_domain_verified',
      userId: user.id,
      brandId: brand.id,
      customDomain: domain,
      verified: result.verified,
      dnsOk: result.dns.ok,
      dnsMethod: result.dns.method,
      reachabilityOk: result.reachability.ok,
      reachabilityStatus: result.reachability.status,
    },
    'brand custom domain verification',
  );

  return NextResponse.json({
    result,
    customDomainVerifiedAt: nextVerifiedAt ? nextVerifiedAt.toISOString() : null,
  });
}

export const POST = csrf(postHandler);
