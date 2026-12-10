/**
 * POST /api/admin/calendars/check-guests
 *
 * Probes Google Calendar `freebusy.query` for a list of pre-invited guest
 * emails so the admin UI can show whether each guest's calendar is readable
 * (and therefore will hide colliding slots when marked required).
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { csrf } from '@/lib/auth/csrf';
import { requireUser } from '@/lib/auth/session';
import { MAX_HIDDEN_GUESTS } from '@/lib/hidden-guests';
import { checkGuestCalendarAccess } from '@/lib/scheduling/guest-busy';

export const dynamic = 'force-dynamic';

const checkGuestsSchema = z.object({
  emails: z
    .array(z.string().trim().toLowerCase().email().max(320))
    .max(MAX_HIDDEN_GUESTS)
    .default([]),
  destinationAccountId: z.string().min(1).optional(),
});

async function postHandler(req: NextRequest): Promise<Response> {
  await requireUser();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = checkGuestsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation error', issues: parsed.error.flatten() },
      { status: 422 },
    );
  }

  const results = await checkGuestCalendarAccess({
    emails: parsed.data.emails,
    preferredAccountId: parsed.data.destinationAccountId,
  });

  return NextResponse.json({ results });
}

export const POST = csrf(postHandler);
