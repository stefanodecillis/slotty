import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { csrf } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { brandUpsertSchema } from '@/lib/brand/types';
import {
  DOMAIN_TAKEN_ERROR,
  isCustomDomainConflict,
  resolveCustomDomainChange,
} from '@/lib/brand/custom-domain-update';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const user = await requireUser();

  const brands = await db.brand.findMany({
    where: { userId: user.id },
    orderBy: [{ createdAt: 'asc' }],
    include: { _count: { select: { eventTypes: true } } },
  });

  const owner = await db.user.findUnique({
    where: { id: user.id },
    select: { defaultBrandId: true },
  });

  return NextResponse.json(
    brands.map((b) => ({
      id: b.id,
      name: b.name,
      primaryColor: b.primaryColor,
      accentColor: b.accentColor,
      logoPath: b.logoPath,
      faviconPath: b.faviconPath,
      customDomain: b.customDomain,
      customDomainVerifiedAt: b.customDomainVerifiedAt?.toISOString() ?? null,
      createdAt: b.createdAt.toISOString(),
      updatedAt: b.updatedAt.toISOString(),
      isDefault: owner?.defaultBrandId === b.id,
      attachedEventTypes: b._count.eventTypes,
    })),
  );
}

async function postHandler(req: NextRequest): Promise<Response> {
  const user = await requireUser();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = brandUpsertSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation error', issues: parsed.error.flatten() },
      { status: 422 },
    );
  }

  const domain = await resolveCustomDomainChange(parsed.data.customDomain ?? null, null);
  if (!domain.ok) return NextResponse.json(domain.body, { status: domain.status });

  let brand;
  try {
    brand = await db.brand.create({
      data: {
        userId: user.id,
        name: parsed.data.name,
        primaryColor: parsed.data.primaryColor,
        accentColor: parsed.data.accentColor,
        customDomain: domain.customDomain,
        customDomainVerifiedAt: null,
      },
    });
  } catch (err) {
    // Lost a race with another brand claiming the same domain.
    if (domain.customDomain && isCustomDomainConflict(err)) {
      return NextResponse.json({ error: DOMAIN_TAKEN_ERROR }, { status: 409 });
    }
    throw err;
  }

  logger.info({ event: 'brand.created', userId: user.id, brandId: brand.id }, 'brand created');

  return NextResponse.json({ id: brand.id }, { status: 201 });
}

export const POST = csrf(postHandler);
