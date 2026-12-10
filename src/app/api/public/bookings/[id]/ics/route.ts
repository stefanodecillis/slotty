/**
 * GET /api/public/bookings/[id]/ics?t=<token>
 *
 * Returns the booking as an RFC 5545 calendar attachment. The token
 * (cancel or reschedule) is required so the URL isn't enumerable — booking
 * IDs are cuids but we still want defense-in-depth on attendee names / email.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { db } from '@/lib/db';
import { generateIcs } from '@/lib/ics';
import { verifyBookingToken } from '@/lib/booking/tokens';
import { getClientIp } from '@/lib/http/client-ip';
import { consume } from '@/lib/ratelimit';
import {
  mergeHiddenGuests,
  optionalHiddenGuestEmailSet,
  parseHiddenGuests,
} from '@/lib/hidden-guests';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: { id: string };
}

/** Default rate limit for public GETs (120 req/min/IP). */
const RATE_LIMIT = { capacity: 120, windowMs: 60_000 };

function safeFilename(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'booking';
}

export async function GET(req: NextRequest, { params }: RouteParams): Promise<Response> {
  const ip = getClientIp(req.headers);
  const decision = consume('public-booking-ics', ip, RATE_LIMIT);
  if (!decision.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      {
        status: 429,
        headers: {
          'Retry-After': String(Math.ceil(decision.retryAfterMs / 1000)),
          'X-RateLimit-Limit': String(decision.limit),
          'X-RateLimit-Remaining': '0',
        },
      },
    );
  }

  const url = new URL(req.url);
  const token = url.searchParams.get('t') ?? '';

  const booking = await db.booking.findUnique({
    where: { id: params.id },
    include: {
      eventType: { select: { title: true, hiddenGuestsJson: true } },
      googleAccount: { select: { googleUserEmail: true } },
      invite: { select: { hiddenGuestsJson: true } },
      history: {
        where: { action: 'created' },
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: { payloadJson: true },
      },
    },
  });
  if (!booking) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (!verifyBookingToken(booking, token)) {
    return NextResponse.json({ error: 'Invalid or missing token' }, { status: 401 });
  }

  let additionalGuests: string[] = [];
  try {
    additionalGuests = JSON.parse(booking.additionalGuestsJson) as string[];
    if (!Array.isArray(additionalGuests)) additionalGuests = [];
  } catch {
    additionalGuests = [];
  }

  // Prefer the exact optional-guest snapshot recorded at booking creation so
  // ICS matches Google Calendar even when the booker typed an optional hidden
  // guest (promoting them to required) or the admin later edited the event type.
  let snapshotOptionalEmails: Set<string> | null = null;
  const createdPayloadRaw = booking.history[0]?.payloadJson;
  if (createdPayloadRaw) {
    try {
      const parsed = JSON.parse(createdPayloadRaw) as { optionalGuestEmails?: unknown };
      if (Array.isArray(parsed.optionalGuestEmails)) {
        snapshotOptionalEmails = new Set(
          parsed.optionalGuestEmails
            .filter((e): e is string => typeof e === 'string')
            .map((e) => e.trim().toLowerCase()),
        );
      }
    } catch {
      snapshotOptionalEmails = null;
    }
  }

  const optionalGuestEmails =
    snapshotOptionalEmails ??
    optionalHiddenGuestEmailSet(
      mergeHiddenGuests(
        parseHiddenGuests(booking.eventType.hiddenGuestsJson),
        parseHiddenGuests(booking.invite?.hiddenGuestsJson),
      ),
    );

  const ics = generateIcs({
    uid: booking.id,
    summary: booking.eventType.title,
    description: booking.notes ?? undefined,
    start: booking.startAt,
    end: booking.endAt,
    location: booking.meetingUrl ?? undefined,
    organizer: { email: booking.googleAccount.googleUserEmail },
    attendees: [
      { email: booking.bookerEmail, name: booking.bookerName, partstat: 'ACCEPTED' },
      ...additionalGuests.map((email) => ({
        email,
        ...(optionalGuestEmails.has(email.trim().toLowerCase())
          ? { role: 'OPT-PARTICIPANT' as const }
          : {}),
      })),
    ],
    sequence: 0,
    status: booking.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED',
    method: booking.status === 'cancelled' ? 'CANCEL' : 'REQUEST',
  });

  const filenameBase = safeFilename(`${booking.eventType.title}-${booking.startAt.toISOString().slice(0, 10)}`);
  return new NextResponse(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filenameBase}.ics"`,
      'Cache-Control': 'no-store',
    },
  });
}
