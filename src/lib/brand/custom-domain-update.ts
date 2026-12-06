import { Prisma } from '@prisma/client';

import { db } from '@/lib/db';
import { getPublicUrl } from '@/lib/site-url/store';
import { validateCustomDomain } from './domain';

export const DOMAIN_TAKEN_ERROR = 'This custom domain is already used by another brand.';

export type CustomDomainChange =
  | { ok: true; customDomain: string | null; customDomainVerifiedAt: Date | null }
  | { ok: false; status: 409 | 422; body: Record<string, unknown> };

/**
 * Work out the `customDomain` / `customDomainVerifiedAt` columns for a brand
 * whose admin submitted `raw` as its custom domain.
 *
 * - `null` / empty string clears the domain.
 * - Anything else is validated and normalized, then checked for uniqueness
 *   against other brands.
 * - Verification survives only when the domain is unchanged.
 */
export async function resolveCustomDomainChange(
  raw: string | null,
  current: { id?: string; customDomain: string | null; customDomainVerifiedAt: Date | null } | null,
): Promise<CustomDomainChange> {
  if (raw === null || raw.trim() === '') {
    return { ok: true, customDomain: null, customDomainVerifiedAt: null };
  }

  const validated = validateCustomDomain(raw, { effectivePublicUrl: await getPublicUrl() });
  if (!validated.ok) {
    return {
      ok: false,
      status: 422,
      body: { error: validated.error, issues: { fieldErrors: { customDomain: [validated.error] } } },
    };
  }

  const taken = await db.brand.findFirst({
    where: {
      customDomain: validated.domain,
      ...(current?.id ? { id: { not: current.id } } : {}),
    },
    select: { id: true },
  });
  if (taken) {
    return { ok: false, status: 409, body: { error: DOMAIN_TAKEN_ERROR } };
  }

  const unchanged = current?.customDomain === validated.domain;
  return {
    ok: true,
    customDomain: validated.domain,
    customDomainVerifiedAt: unchanged ? current.customDomainVerifiedAt : null,
  };
}

/** True when `err` is the unique-constraint violation on `Brand.customDomain`. */
export function isCustomDomainConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.includes('customDomain') || target.includes('custom_domain');
  if (typeof target === 'string') return target.includes('custom_domain') || target.includes('customDomain');
  // SQLite / driver adapters may omit the target; the only other unique on
  // Brand is the id, which we never set ourselves.
  return true;
}
