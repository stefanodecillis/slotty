/**
 * Booking creation pipeline.
 *
 * The flow:
 *   1. Validate input (caller already ran the Zod schema).
 *   2. Look up the EventType by slug (404 / archived → throw).
 *   3. Verify the password if the event type is gated.
 *   4. Idempotency: if a booking with the same (eventTypeId, clientRequestId)
 *      already exists, return it unchanged.
 *   5. Inside a Prisma transaction, re-compute slots over a tight window and
 *      insist the requested startAt is currently a valid candidate. This is
 *      our race-condition guard against two bookers racing for the same slot.
 *      Then insert the Booking row with status='confirmed' and freshly
 *      generated cancel + reschedule tokens (raw hashes only stored).
 *   6. Outside the transaction, hit Google Calendar to insert the event,
 *      requesting a Meet link if locationKind === 'google_meet'. On success
 *      stash the googleEventId and meetingUrl on the booking row. On failure,
 *      keep the booking but mark `needsSync=true` so the admin can retry.
 *   7. Invalidate the slot cache so the next slot fetch reflects the new busy.
 *   8. Write a BookingHistory row (action='created').
 *   9. Return the booking + raw tokens (so the API route can build the
 *      management URL and surface meetingUrl).
 *
 * Slot cache invalidation, idempotency, and the slot re-check are the three
 * load-bearing correctness properties here; the rest is plumbing.
 */
import type { calendar_v3 } from 'googleapis';
import type { Booking, EventType, EventTypeQuestion, Prisma, User } from '@prisma/client';

import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import { generateToken } from '@/lib/crypto';
import { verifyPassword } from '@/lib/auth/password';
import { computeSlots } from '@/lib/scheduling/compute';
import { invalidate as invalidateSlotCache } from '@/lib/scheduling/cache';
import { insertEvent, extractMeetingUrl } from '@/lib/google/calendar';
import { emit } from '@/lib/webhooks/emit';
import { type BrandDomainFields, getPublicUrlForBrand } from '@/lib/brand/domain';
import { resolveInviteByRawToken, claimInviteAtomically } from './invite';
import {
  mergeHiddenGuests,
  optionalHiddenGuestEmailSet,
  parseHiddenGuests,
  type HiddenGuest,
} from '@/lib/hidden-guests';
import { checkAnswers, type AnswerProblem } from './answers';

export type EventTypeWithQuestions = EventType & { questions: EventTypeQuestion[] };

export interface CreateBookingInput {
  /** Either eventTypeSlug or inviteToken must be provided. */
  eventTypeSlug?: string;
  /** Raw one-time invite token. When present, slug is ignored and the password gate is skipped. */
  inviteToken?: string;
  startAtIso: string;
  bookerName: string;
  bookerEmail: string;
  bookerTimezone: string;
  additionalGuests?: string[];
  notes?: string;
  answers?: Record<string, string>;
  clientRequestId?: string;
  password?: string;
  /** Self-reported client kind, recorded in the booking history. Not an authorization. */
  via?: 'agent';
  /**
   * Google event title override. Server-side callers only (group polls book
   * for a whole group, so "<title> with <booker>" would be misleading).
   */
  eventSummary?: string;
  /**
   * Set only by group-poll finalization. Group-poll invitations can't be
   * booked directly through their link — the owner picks the time.
   */
  viaGroupPoll?: boolean;
  /**
   * When a booking request arrives on a custom brand domain, restrict it to
   * event types belonging to that brand so cross-brand slugs/invites 404.
   */
  expectedBrandId?: string;
  /**
   * Runs inside the booking transaction, after the row is inserted and the
   * invite claimed. Throwing rolls the booking back. Server-side callers only
   * (group polls close the poll in the same commit as the booking).
   */
  inTransaction?: (tx: Prisma.TransactionClient, booking: Booking) => Promise<void>;
}

export interface CreatedBooking {
  booking: Booking;
  rawCancelToken: string;
  rawRescheduleToken: string;
  /** True if the row was already present (idempotent replay). */
  idempotentReplay: boolean;
  /** True if Google insert failed and the booking is awaiting retry. */
  needsSync: boolean;
  /** Brand domain info (if attached), so callers build brand-scoped manage URLs. */
  brand?: BrandDomainFields | null;
}

export class BookingError extends Error {
  constructor(
    message: string,
    public readonly code: BookingErrorCode,
    public readonly httpStatus = 400,
    /** Per-question problems for `INVALID_ANSWERS`. */
    public readonly problems?: AnswerProblem[],
  ) {
    super(message);
    this.name = 'BookingError';
  }
}

export type BookingErrorCode =
  | 'EVENT_TYPE_NOT_FOUND'
  | 'PASSWORD_REQUIRED'
  | 'PASSWORD_INVALID'
  | 'SLOT_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'INVALID_ANSWERS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'TOO_MANY_GUESTS'
  | 'OWNER_MISSING'
  | 'INVITE_NOT_FOUND'
  | 'INVITE_UNAVAILABLE'
  | 'INVITE_ONLY'
  | 'GROUP_POLL';

const RECHECK_WINDOW_DAYS = 2;

async function makeManageUrl(
  bookingId: string,
  rescheduleToken: string,
  brand?: BrandDomainFields | null,
): Promise<string> {
  const base = await getPublicUrlForBrand(brand);
  return `${base}/b/${bookingId}?t=${rescheduleToken}`;
}

/**
 * Build the Google `Schema$Event` payload for an insert. The location field
 * depends on `locationKind`; conferenceData (for Google Meet) is requested
 * only when explicitly chosen — Google generates the link server-side.
 */
function buildGoogleEventPayload(args: {
  eventType: EventType;
  ownerEmail: string;
  bookingId: string;
  bookerName: string;
  bookerEmail: string;
  bookerTimezone: string;
  startAt: Date;
  endAt: Date;
  additionalGuests: string[];
  /** Lowercased emails that should be invited as optional attendees on Google Calendar. */
  optionalGuestEmails: ReadonlySet<string>;
  notes: string | undefined;
  answers: Record<string, string>;
  questions: EventTypeQuestion[];
  manageUrl: string;
  summary?: string;
}): calendar_v3.Schema$Event {
  const {
    eventType,
    ownerEmail,
    bookingId,
    bookerName,
    bookerEmail,
    bookerTimezone,
    startAt,
    endAt,
    additionalGuests,
    optionalGuestEmails,
    notes,
    answers,
    questions,
    manageUrl,
    summary,
  } = args;

  const descriptionParts: string[] = [];
  if (notes && notes.trim()) {
    descriptionParts.push('Notes from booker:');
    descriptionParts.push(notes.trim());
    descriptionParts.push('');
  }
  if (questions.length > 0) {
    const lines: string[] = [];
    for (const q of questions) {
      const a = answers[q.id];
      if (a !== undefined && a !== '') {
        lines.push(`${q.label}: ${a}`);
      }
    }
    if (lines.length > 0) {
      descriptionParts.push('Booker responses:');
      descriptionParts.push(...lines);
      descriptionParts.push('');
    }
  }
  descriptionParts.push(`Manage this booking: ${manageUrl}`);

  // Owner is always organizer & first attendee. Booker + additional guests
  // come after. We ask Google to respond with sendUpdates: 'all' which mails
  // every attendee an invite — that's our "no SMTP" trick for transactional
  // notification.
  const attendees: calendar_v3.Schema$EventAttendee[] = [
    { email: ownerEmail, organizer: true, responseStatus: 'accepted' },
    { email: bookerEmail, displayName: bookerName, responseStatus: 'needsAction' },
  ];
  for (const g of additionalGuests) {
    const isOptional = optionalGuestEmails.has(g.trim().toLowerCase());
    attendees.push({
      email: g,
      responseStatus: 'needsAction',
      ...(isOptional ? { optional: true } : {}),
    });
  }

  const payload: calendar_v3.Schema$Event = {
    summary: summary ?? `${eventType.title} with ${bookerName}`,
    description: descriptionParts.join('\n'),
    start: {
      dateTime: startAt.toISOString(),
      timeZone: bookerTimezone,
    },
    end: {
      dateTime: endAt.toISOString(),
      timeZone: bookerTimezone,
    },
    attendees,
    reminders: { useDefault: true },
    extendedProperties: {
      private: {
        slottyBookingId: bookingId,
      },
    },
  };

  switch (eventType.locationKind) {
    case 'google_meet':
      payload.conferenceData = {
        createRequest: {
          requestId: bookingId,
          conferenceSolutionKey: { type: 'hangoutsMeet' },
        },
      };
      break;
    case 'in_person':
      if (eventType.locationValue) payload.location = eventType.locationValue;
      break;
    case 'phone':
      payload.location = 'Phone (booker provides)';
      break;
    case 'custom_link':
      if (eventType.locationValue) payload.location = eventType.locationValue;
      break;
    default:
      break;
  }

  return payload;
}

/**
 * Slot re-check. Recomputes slots in a small window centred on `startAt`
 * (with `noCache: true`) and asserts the requested instant matches one of the
 * candidates exactly. The window is wide enough to cover the slice but tight
 * enough that the recomputation cost is minimal.
 */
async function assertSlotStillAvailable(
  eventType: EventType,
  user: User,
  startAt: Date,
  bookerTz: string,
  extraHiddenGuests: readonly HiddenGuest[] = [],
): Promise<void> {
  const from = new Date(startAt.getTime() - 24 * 60 * 60 * 1000);
  const to = new Date(startAt.getTime() + RECHECK_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const slots = await computeSlots({
    eventType,
    user,
    from,
    to,
    bookerTz,
    extraHiddenGuests,
    noCache: true,
  });
  const targetIso = startAt.toISOString();
  for (const day of slots.days) {
    for (const s of day.slots) {
      if (s.startUtc === targetIso) return;
    }
  }
  throw new BookingError(
    'The requested time slot is no longer available. Please pick another time.',
    'SLOT_UNAVAILABLE',
    409,
  );
}

/**
 * Public entry-point. The Zod-validated input is assumed; this function does
 * not re-shape the input.
 */
export async function createBooking(input: CreateBookingInput): Promise<CreatedBooking> {
  // Resolve via invite token first (if provided) — the token replaces both
  // slug-based lookup and the password gate. Slug presence on an invite-mode
  // request is ignored.
  let eventType: (EventType & { questions: EventTypeQuestion[] }) | null = null;
  let inviteId: string | null = null;
  let inviteHiddenGuestsJson: string | null = null;

  if (input.inviteToken) {
    const resolved = await resolveInviteByRawToken(input.inviteToken);
    // Distinguish "this token never existed" (NOT_FOUND, 404) from
    // "this token exists but is no longer usable" (UNAVAILABLE, 410).
    if (resolved.status === 'not_found' || !resolved.invite || !resolved.eventType) {
      throw new BookingError('Invite link not found', 'INVITE_NOT_FOUND', 404);
    }
    eventType = resolved.eventType;
    inviteId = resolved.invite.id;
    inviteHiddenGuestsJson = resolved.invite.hiddenGuestsJson;
    // Group-poll invitations can't be booked directly through their link —
    // the owner picks the time. Checked lazily: most invites aren't polls.
    const eventTypeId = resolved.eventType.id;
    const blockedAsPoll = async (): Promise<boolean> =>
      !input.viaGroupPoll &&
      (await db.groupPoll.findUnique({ where: { eventTypeId }, select: { id: true } })) !== null;
    if (resolved.status !== 'ok') {
      // The booking that consumed the invite may be this very request, retried
      // after a lost response — replay it instead of reporting the link gone.
      if (!(await blockedAsPoll())) {
        if (input.expectedBrandId && resolved.eventType.brandId !== input.expectedBrandId) {
          throw new BookingError('Event type not found', 'EVENT_TYPE_NOT_FOUND', 404);
        }
        const inviteBrand = resolved.eventType.brandId
          ? await db.brand.findUnique({
              where: { id: resolved.eventType.brandId },
              select: { customDomain: true, customDomainVerifiedAt: true },
            })
          : null;
        const replay = await findIdempotentReplay(eventTypeId, input, inviteBrand);
        if (replay) return replay;
      }
      throw new BookingError('This invite link is no longer available.', 'INVITE_UNAVAILABLE', 410);
    }
    if (await blockedAsPoll()) {
      throw new BookingError(
        'This invitation is a group poll — mark your availability instead of booking.',
        'GROUP_POLL',
        409,
      );
    }
  } else {
    if (!input.eventTypeSlug) {
      throw new BookingError('Missing eventTypeSlug or inviteToken', 'INVALID_INPUT', 400);
    }
    eventType = await db.eventType.findUnique({
      where: { slug: input.eventTypeSlug },
      include: { questions: { orderBy: { position: 'asc' } } },
    });
    if (!eventType || eventType.archived) {
      throw new BookingError('Event type not found', 'EVENT_TYPE_NOT_FOUND', 404);
    }
    // Slug-based access is rejected when the event type is invite-only —
    // the only legitimate path is /i/<token> with a valid invite.
    if (eventType.inviteOnly) {
      throw new BookingError('This event type is invite-only.', 'INVITE_ONLY', 404);
    }
    // Password gate (skipped on invite-mode requests; the token is the credential).
    if (eventType.passwordHash) {
      if (!input.password) {
        throw new BookingError('Password required', 'PASSWORD_REQUIRED', 401);
      }
      const ok = await verifyPassword(eventType.passwordHash, input.password);
      if (!ok) {
        throw new BookingError('Invalid password', 'PASSWORD_INVALID', 401);
      }
    }
  }
  if (!eventType || eventType.archived) {
    throw new BookingError('Event type not found', 'EVENT_TYPE_NOT_FOUND', 404);
  }
  if (input.expectedBrandId && eventType.brandId !== input.expectedBrandId) {
    throw new BookingError('Event type not found', 'EVENT_TYPE_NOT_FOUND', 404);
  }

  const brand = eventType.brandId
    ? await db.brand.findUnique({
        where: { id: eventType.brandId },
        select: { customDomain: true, customDomainVerifiedAt: true },
      })
    : null;

  // Owner — needed both for slot computation and to set organizer on Google.
  const owner = await db.user.findUnique({ where: { id: eventType.userId } });
  if (!owner) {
    throw new BookingError('Owner missing', 'OWNER_MISSING', 500);
  }

  const startAt = new Date(input.startAtIso);
  if (Number.isNaN(startAt.getTime())) {
    throw new BookingError('Invalid startAt', 'INVALID_INPUT', 400);
  }
  const endAt = new Date(startAt.getTime() + eventType.durationMinutes * 60 * 1000);

  // Enforce the per-event-type guest cap. The endpoint already bounds the array
  // at 20; this further narrows it to whatever the owner configured (default 3).
  const guestCount = (input.additionalGuests ?? []).filter((s) => typeof s === 'string' && s).length;
  if (guestCount > eventType.maxGuests) {
    throw new BookingError(
      `This event type allows at most ${eventType.maxGuests} additional guest${eventType.maxGuests === 1 ? '' : 's'}.`,
      'TOO_MANY_GUESTS',
      400,
    );
  }

  // Idempotency: if (eventTypeId, clientRequestId) already exists, return it.
  const replay = await findIdempotentReplay(eventType.id, input, brand);
  if (replay) return replay;

  // Group-poll finalization books on behalf of everyone and has no answers.
  const checked = input.viaGroupPoll
    ? { answers: input.answers ?? {}, problems: [] }
    : checkAnswers(eventType.questions, input.answers ?? {});
  if (checked.problems.length > 0) {
    throw new BookingError(
      'Some answers are missing or invalid.',
      'INVALID_ANSWERS',
      422,
      checked.problems,
    );
  }

  // Generate tokens before the transaction — both halves of the create are
  // idempotent if anything fails before commit.
  const cancelTok = generateToken(32);
  const rescheduleTok = generateToken(32);

  // Slot re-check + insert in one transaction.
  // Merge guest sources: booker-typed (visible) + event-type defaults + invite-specific
  // override. The latter two are silent — the booker never sees them on the form —
  // but they all end up as Google Calendar attendees and on the booking row's
  // additional_guests_json. Order: booker-typed first (preserves their input),
  // then owner-configured. Case-insensitive dedupe; booker's own email filtered out.
  const eventHiddenGuests = parseHiddenGuests(eventType.hiddenGuestsJson);
  const inviteHiddenGuests = parseHiddenGuests(inviteHiddenGuestsJson);
  const mergedHiddenGuests = mergeHiddenGuests(eventHiddenGuests, inviteHiddenGuests);
  const bookerEmailKey = input.bookerEmail.trim().toLowerCase();
  const seen = new Set<string>([bookerEmailKey]);
  const bookerTypedKeys = new Set<string>();
  const additionalGuests: string[] = [];
  const HIDDEN_MERGE_HARD_CAP = 20;
  const pushIfNew = (raw: string, fromBooker: boolean): void => {
    if (additionalGuests.length >= HIDDEN_MERGE_HARD_CAP) return;
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (fromBooker) bookerTypedKeys.add(key);
    if (seen.has(key)) return;
    seen.add(key);
    additionalGuests.push(trimmed);
  };
  for (const g of input.additionalGuests ?? []) pushIfNew(g, true);
  for (const g of eventHiddenGuests) pushIfNew(g.email, false);
  for (const g of inviteHiddenGuests) pushIfNew(g.email, false);

  // An attendee is marked optional on Google Calendar iff they were added only
  // as an optional hidden guest (required wins if the booker typed them or if
  // either the event type or invite marked them required).
  const optionalGuestEmails = new Set<string>();
  for (const email of optionalHiddenGuestEmailSet(mergedHiddenGuests)) {
    if (!bookerTypedKeys.has(email)) optionalGuestEmails.add(email);
  }

  const answers = checked.answers;

  const eventTypeForTx = eventType;
  let booking: Booking;
  try {
    booking = await db.$transaction(async (tx) => {
      // We use the live `db` client for the slot re-check because computeSlots
      // pulls from many tables — the read-after-write race is closed by the
      // unique index on (eventTypeId, clientRequestId) and by the cache
      // invalidation that happens at the end of this function.
      await assertSlotStillAvailable(
        eventTypeForTx,
        owner,
        startAt,
        input.bookerTimezone,
        inviteHiddenGuests,
      );

      const created = await tx.booking.create({
        data: {
          eventTypeId: eventTypeForTx.id,
          googleAccountId: eventTypeForTx.destinationAccountId,
          googleCalendarId: eventTypeForTx.destinationCalendarId,
          startAt,
          endAt,
          status: 'confirmed',
          bookerName: input.bookerName,
          bookerEmail: input.bookerEmail,
          bookerTimezone: input.bookerTimezone,
          additionalGuestsJson: JSON.stringify(additionalGuests),
          notes: input.notes ?? null,
          answersJson: JSON.stringify(answers),
          cancelTokenHash: cancelTok.hash,
          rescheduleTokenHash: rescheduleTok.hash,
          clientRequestId: input.clientRequestId ?? null,
          needsSync: false,
        },
      });

      // Atomic single-use claim. If a concurrent booking already claimed this
      // invite, updateMany returns count=0 and the helper throws — rolling back
      // the booking insert above so we don't leave an orphan row.
      if (inviteId) {
        await claimInviteAtomically(tx, inviteId, created.id);
      }
      if (input.inTransaction) {
        await input.inTransaction(tx, created);
      }

      return created;
    });
  } catch (err) {
    // A concurrent copy of this request may have committed first. Depending
    // on timing we see that as the unique index (P2002), the slot it just
    // took (SLOT_UNAVAILABLE) or the invite it just used (INVITE_UNAVAILABLE).
    // Either way the booking exists: hand it back instead of an error that
    // would send the client off to book another time.
    if (input.clientRequestId) {
      const raced = await findIdempotentReplay(eventType.id, input, brand);
      if (raced) return raced;
    }
    throw err;
  }

  // Best-effort Google insert. We resolve the actual googleCalendarId from
  // the destination Calendar row (the FK references our internal id, but the
  // Google API expects Google's id — typically an email-shaped string).
  const destinationCalendar = await db.calendar.findUnique({
    where: { id: eventType.destinationCalendarId },
  });
  const googleCalendarRemoteId = destinationCalendar?.googleCalendarId ?? '';

  const ownerEmailForOrganizer =
    (await db.connectedAccount.findUnique({ where: { id: eventType.destinationAccountId } }))
      ?.googleUserEmail ?? owner.email;

  const manageUrl = await makeManageUrl(booking.id, rescheduleTok.token, brand);
  const googlePayload = buildGoogleEventPayload({
    eventType,
    ownerEmail: ownerEmailForOrganizer,
    bookingId: booking.id,
    bookerName: input.bookerName,
    bookerEmail: input.bookerEmail,
    bookerTimezone: input.bookerTimezone,
    startAt,
    endAt,
    additionalGuests,
    optionalGuestEmails,
    notes: input.notes,
    answers,
    questions: eventType.questions,
    manageUrl,
    summary: input.eventSummary,
  });

  let needsSync = false;
  let updated = booking;
  let resolvedMeetingUrl: string | null = null;

  try {
    const googleEvent = await insertEvent(
      eventType.destinationAccountId,
      googleCalendarRemoteId,
      googlePayload,
      { sendUpdates: 'all' },
    );
    resolvedMeetingUrl = computeMeetingUrl(eventType, googleEvent);
    updated = await db.booking.update({
      where: { id: booking.id },
      data: {
        googleEventId: googleEvent.id ?? null,
        meetingUrl: resolvedMeetingUrl,
      },
    });
  } catch (err) {
    needsSync = true;
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(
      { event: 'booking.google_insert_failed', bookingId: booking.id, err: msg },
      'Google insertEvent failed; booking marked needs_sync',
    );
    updated = await db.booking.update({
      where: { id: booking.id },
      data: {
        needsSync: true,
        syncError: msg.slice(0, 500),
        // Even without a Google event, surface the static location for kinds
        // that don't depend on Google for the URL.
        meetingUrl: staticLocationUrl(eventType),
      },
    });
    // Schedule a retry job. The job kind is `booking_sync_retry`; the worker
    // implementation can be added in a follow-up. The row is still functional
    // for the booker in the meantime.
    try {
      await db.job.create({
        data: {
          kind: 'booking_sync_retry',
          runAt: new Date(Date.now() + 60_000),
          payloadJson: JSON.stringify({ bookingId: booking.id }),
          status: 'pending',
        },
      });
    } catch (jobErr) {
      logger.warn(
        {
          event: 'booking.retry_enqueue_failed',
          bookingId: booking.id,
          err: jobErr instanceof Error ? jobErr.message : String(jobErr),
        },
        'failed to enqueue booking_sync_retry job',
      );
    }
  }

  // Invalidate slot cache so the next slot read reflects the new booking.
  invalidateSlotCache(eventType.id);

  // History.
  await db.bookingHistory.create({
    data: {
      bookingId: booking.id,
      action: 'created',
      payloadJson: JSON.stringify({
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        bookerEmail: input.bookerEmail,
        needsSync,
        optionalGuestEmails: Array.from(optionalGuestEmails),
        ...(input.via ? { via: input.via } : {}),
      }),
      actor: 'booker',
    },
  });

  // Emit webhook event.
  void emit(owner.id, 'booking.created', {
    bookingId: updated.id,
    eventTypeSlug: eventType.slug,
    bookerName: input.bookerName,
    bookerEmail: input.bookerEmail,
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
  });

  return {
    booking: updated,
    rawCancelToken: cancelTok.token,
    rawRescheduleToken: rescheduleTok.token,
    idempotentReplay: false,
    needsSync,
    brand,
  };
}

/**
 * The booking a previous request with the same clientRequestId created, if
 * any. A key reused for a different time or booker is a client bug, not a
 * retry, and is refused rather than silently answered with the old booking.
 */
async function findIdempotentReplay(
  eventTypeId: string,
  input: Pick<CreateBookingInput, 'clientRequestId' | 'startAtIso' | 'bookerEmail'>,
  brand?: BrandDomainFields | null,
): Promise<CreatedBooking | null> {
  const { clientRequestId } = input;
  if (!clientRequestId) return null;
  const existing = await db.booking.findUnique({
    where: { eventTypeId_clientRequestId: { eventTypeId, clientRequestId } },
  });
  if (!existing) return null;
  const requestedStart = new Date(input.startAtIso).getTime();
  if (
    existing.startAt.getTime() !== requestedStart ||
    existing.bookerEmail.trim().toLowerCase() !== input.bookerEmail.trim().toLowerCase()
  ) {
    throw new BookingError(
      'This clientRequestId was already used for a different booking. Use a new one.',
      'IDEMPOTENCY_CONFLICT',
      409,
    );
  }
  return {
    booking: existing,
    // Tokens are unrecoverable from hash; on idempotent replay we only
    // expose the row. Original client already received the raw tokens
    // in the first response — replays don't get them again.
    rawCancelToken: '',
    rawRescheduleToken: '',
    idempotentReplay: true,
    needsSync: existing.needsSync,
    brand,
  };
}

function computeMeetingUrl(
  eventType: EventType,
  googleEvent: calendar_v3.Schema$Event,
): string | null {
  if (eventType.locationKind === 'google_meet') {
    return extractMeetingUrl(googleEvent);
  }
  if (eventType.locationKind === 'custom_link') {
    return eventType.locationValue ?? null;
  }
  return null;
}

function staticLocationUrl(eventType: EventType): string | null {
  if (eventType.locationKind === 'custom_link') return eventType.locationValue ?? null;
  return null;
}

export { makeManageUrl };
