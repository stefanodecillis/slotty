/**
 * Thin wrappers around the Google Calendar v3 API.
 *
 * `listCalendars` and `listEventsIncremental` are the read-side; the latter
 * is the heart of the sync engine. `insertEvent` / `patchEvent` /
 * `deleteEvent` are the write-side used by the Phase 7 booking flow.
 * `watchCalendar` / `stopWatch` drive push notifications.
 *
 * All write helpers retry exactly once on a 401 by re-fetching the authed
 * client (`getAuthedClient` will trigger a token refresh automatically). They
 * return Google's response payload unchanged so callers can inspect htmlLink,
 * hangoutLink, and conferenceData entry points.
 */
import { google, calendar_v3 } from 'googleapis';

import { getAuthedClient } from './client';
import { logger } from '@/lib/logger';

export interface GCalendar {
  id: string;
  summary: string;
  description?: string;
  primary: boolean;
  timeZone?: string;
  backgroundColor?: string;
}

export type GEvent = calendar_v3.Schema$Event;

export interface IncrementalListResult {
  events: GEvent[];
  nextSyncToken: string | null;
  fullResyncRequired: boolean;
}

function calendarApi(client: Awaited<ReturnType<typeof getAuthedClient>>) {
  return google.calendar({ version: 'v3', auth: client });
}

/**
 * Run the supplied API call. On a 401 we re-fetch the authed client (which
 * triggers a token refresh) and retry once before propagating.
 */
async function withAuthRetry<T>(
  accountId: string,
  fn: (cal: ReturnType<typeof calendarApi>) => Promise<T>,
): Promise<T> {
  const client = await getAuthedClient(accountId);
  try {
    return await fn(calendarApi(client));
  } catch (err) {
    const status =
      (err as { code?: number; response?: { status?: number } })?.response?.status ??
      (err as { code?: number }).code;
    if (status === 401) {
      logger.warn(
        { event: 'google.write.retry_after_401', accountId },
        'got 401 on Google write call, refreshing token and retrying once',
      );
      const fresh = await getAuthedClient(accountId);
      return await fn(calendarApi(fresh));
    }
    throw err;
  }
}

export async function listCalendars(accountId: string): Promise<GCalendar[]> {
  const auth = await getAuthedClient(accountId);
  const cal = calendarApi(auth);

  const out: GCalendar[] = [];
  let pageToken: string | undefined;
  do {
    const params: calendar_v3.Params$Resource$Calendarlist$List = {
      maxResults: 250,
    };
    if (pageToken) params.pageToken = pageToken;
    const { data } = await cal.calendarList.list(params);
    for (const item of data.items ?? []) {
      if (!item.id || !item.summary) continue;
      out.push({
        id: item.id,
        summary: item.summary,
        description: item.description ?? undefined,
        primary: Boolean(item.primary),
        timeZone: item.timeZone ?? undefined,
        backgroundColor: item.backgroundColor ?? undefined,
      });
    }
    pageToken = data.nextPageToken ?? undefined;
  } while (pageToken);

  return out;
}

/**
 * Fetch events incrementally. On first call, omit `syncToken` to get a full
 * snapshot. On subsequent calls, pass the previous `nextSyncToken` and Google
 * returns only events that changed since the last call.
 *
 * If Google returns 410 Gone, the syncToken expired (typically after ~7
 * days of inactivity); the caller must wipe local state and start over.
 */
export async function listEventsIncremental(
  accountId: string,
  calendarId: string,
  syncToken: string | undefined,
): Promise<IncrementalListResult> {
  const auth = await getAuthedClient(accountId);
  const cal = calendarApi(auth);

  const events: GEvent[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  try {
    do {
      const params: calendar_v3.Params$Resource$Events$List = {
        calendarId,
        // singleEvents=true so recurring events are expanded into instances.
        singleEvents: true,
        showDeleted: true,
        maxResults: 250,
      };
      if (syncToken) {
        params.syncToken = syncToken;
      } else {
        // Initial sync: cap how far back we look. Slot computation only cares
        // about future events, but we want a small buffer for in-progress
        // events so they keep blocking.
        params.timeMin = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      }
      if (pageToken) params.pageToken = pageToken;

      const { data } = await cal.events.list(params);
      for (const ev of data.items ?? []) {
        events.push(ev);
      }
      pageToken = data.nextPageToken ?? undefined;
      nextSyncToken = data.nextSyncToken ?? nextSyncToken;
    } while (pageToken);

    return { events, nextSyncToken, fullResyncRequired: false };
  } catch (err) {
    const status = (err as { code?: number; response?: { status?: number } })?.response?.status
      ?? (err as { code?: number }).code;
    if (status === 410) {
      logger.info(
        { event: 'google.sync.full_resync_required', accountId, calendarId },
        'Google returned 410 Gone, full resync required',
      );
      return { events: [], nextSyncToken: null, fullResyncRequired: true };
    }
    throw err;
  }
}

export interface InsertEventOpts {
  /** Google's `sendUpdates` param. Defaults to 'all' for booking flows. */
  sendUpdates?: 'all' | 'externalOnly' | 'none';
}

/**
 * Insert a new event on the destination calendar. Returns Google's response
 * including any conferenceData (e.g. Meet link) Google created server-side.
 *
 * Pass `event.conferenceData.createRequest` to request a Meet link; we
 * automatically set `conferenceDataVersion: 1` in that case so Google honours
 * the request.
 */
export async function insertEvent(
  accountId: string,
  calendarId: string,
  event: calendar_v3.Schema$Event,
  opts: InsertEventOpts = {},
): Promise<calendar_v3.Schema$Event> {
  return withAuthRetry(accountId, async (cal) => {
    const params: calendar_v3.Params$Resource$Events$Insert = {
      calendarId,
      requestBody: event,
      sendUpdates: opts.sendUpdates ?? 'all',
    };
    if (event.conferenceData?.createRequest) {
      params.conferenceDataVersion = 1;
    }
    const { data } = await cal.events.insert(params);
    return data;
  });
}

export interface PatchEventOpts {
  sendUpdates?: 'all' | 'externalOnly' | 'none';
}

/**
 * Patch an existing event. We deliberately accept only the partial payload
 * the caller provides; Phase 7 reschedule omits `conferenceData` so the
 * existing Meet link is preserved.
 */
export async function patchEvent(
  accountId: string,
  calendarId: string,
  eventId: string,
  patch: calendar_v3.Schema$Event,
  opts: PatchEventOpts = {},
): Promise<calendar_v3.Schema$Event> {
  return withAuthRetry(accountId, async (cal) => {
    const { data } = await cal.events.patch({
      calendarId,
      eventId,
      requestBody: patch,
      sendUpdates: opts.sendUpdates ?? 'all',
    });
    return data;
  });
}

export interface DeleteEventOpts {
  sendUpdates?: 'all' | 'externalOnly' | 'none';
}

/**
 * Delete a Google event. With `sendUpdates: 'all'` (the default) Google emails
 * cancellation notices to every attendee — this is how Slotty avoids running
 * its own SMTP for cancellations.
 *
 * 404 / 410 are swallowed: if the event is already gone, the booking-side
 * cancel still succeeds.
 */
export async function deleteEvent(
  accountId: string,
  calendarId: string,
  eventId: string,
  opts: DeleteEventOpts = {},
): Promise<void> {
  try {
    await withAuthRetry(accountId, async (cal) => {
      await cal.events.delete({
        calendarId,
        eventId,
        sendUpdates: opts.sendUpdates ?? 'all',
      });
    });
  } catch (err) {
    const status =
      (err as { code?: number; response?: { status?: number } })?.response?.status ??
      (err as { code?: number }).code;
    if (status === 404 || status === 410) {
      logger.info(
        { event: 'google.delete.already_gone', accountId, calendarId, eventId, status },
        'Google event already deleted, treating as success',
      );
      return;
    }
    throw err;
  }
}

/**
 * Extract a video conference URL from a Google insertEvent / patchEvent
 * response. We look at `hangoutLink` first (the convenient top-level field
 * Google sets for Meet), then fall back to scanning `conferenceData.entryPoints`
 * for an entry of type `video`. Returns null if no conference link is present.
 */
export function extractMeetingUrl(
  event: calendar_v3.Schema$Event | null | undefined,
): string | null {
  if (!event) return null;
  if (event.hangoutLink) return event.hangoutLink;
  const entryPoints = event.conferenceData?.entryPoints ?? [];
  for (const ep of entryPoints) {
    if (ep.entryPointType === 'video' && ep.uri) return ep.uri;
  }
  return null;
}

export interface WatchResult {
  channelId: string;
  resourceId: string;
  expiration: number;
}

/**
 * Subscribe to push notifications for a calendar. Google posts to `address`
 * whenever an event in this calendar changes. We pass `token` so the receiver
 * can verify the request is genuinely from Google (HMAC of calendarId).
 */
export async function watchCalendar(
  accountId: string,
  calendarId: string,
  channelId: string,
  address: string,
  token: string,
  expirationMs: number,
): Promise<WatchResult> {
  const auth = await getAuthedClient(accountId);
  const cal = calendarApi(auth);

  const { data } = await cal.events.watch({
    calendarId,
    requestBody: {
      id: channelId,
      type: 'web_hook',
      address,
      token,
      expiration: String(expirationMs),
    },
  });
  if (!data.id || !data.resourceId) {
    throw new Error('events.watch did not return id/resourceId');
  }
  return {
    channelId: data.id,
    resourceId: data.resourceId,
    expiration: Number(data.expiration ?? expirationMs),
  };
}

export async function stopWatch(
  accountId: string,
  channelId: string,
  resourceId: string,
): Promise<void> {
  const auth = await getAuthedClient(accountId);
  const cal = calendarApi(auth);
  await cal.channels.stop({
    requestBody: {
      id: channelId,
      resourceId,
    },
  });
}

export interface FreeBusyCalendarResult {
  /** True when at least one chunk returned busy intervals without an access/lookup error. */
  accessible: boolean;
  busy: Array<{ start: Date; end: Date }>;
  /** First error reason reported by Google (e.g. "notFound", "groupTooBig"), if any. */
  errorReason?: string;
  /** True when some chunks succeeded and at least one chunk returned a per-calendar error. */
  partialError?: boolean;
}

export interface QueryFreeBusyOpts {
  /** Per-request HTTP timeout in milliseconds. Defaults to 4000ms. */
  timeoutMs?: number;
}

/**
 * Google's `freebusy.query` caps a single time range at ~2 months. Slotty's
 * slot window can reach 90 days, so larger ranges are sliced into 45-day
 * chunks and queried in parallel.
 */
const FREEBUSY_CHUNK_MS = 45 * 24 * 60 * 60 * 1000;
const DEFAULT_FREEBUSY_TIMEOUT_MS = 4_000;

/**
 * Query Google Calendar `freebusy.query` for one or more calendar IDs (email
 * addresses) using a connected owner account.
 *
 * Works for any calendar the connected account can see — including same-domain
 * Google Workspace colleagues whose calendars share Free/Busy visibility and
 * explicitly shared external calendars. Inaccessible calendars do not fail the
 * batch: they are returned with `accessible: false` and `errorReason`.
 */
export async function queryFreeBusy(
  accountId: string,
  calendarIds: readonly string[],
  timeMin: Date,
  timeMax: Date,
  opts: QueryFreeBusyOpts = {},
): Promise<Record<string, FreeBusyCalendarResult>> {
  const uniqueIds = Array.from(
    new Set(calendarIds.map((id) => id.trim().toLowerCase()).filter(Boolean)),
  ).slice(0, 50);
  if (uniqueIds.length === 0 || timeMax.getTime() <= timeMin.getTime()) {
    return {};
  }

  const chunks: Array<{ start: Date; end: Date }> = [];
  let cursor = timeMin.getTime();
  const endMs = timeMax.getTime();
  while (cursor < endMs) {
    const chunkEnd = Math.min(cursor + FREEBUSY_CHUNK_MS, endMs);
    chunks.push({ start: new Date(cursor), end: new Date(chunkEnd) });
    cursor = chunkEnd;
  }

  const timeout = opts.timeoutMs ?? DEFAULT_FREEBUSY_TIMEOUT_MS;

  const chunkResults = await Promise.all(
    chunks.map((chunk) =>
      withAuthRetry(accountId, async (cal) => {
        const { data } = await cal.freebusy.query(
          {
            requestBody: {
              timeMin: chunk.start.toISOString(),
              timeMax: chunk.end.toISOString(),
              items: uniqueIds.map((id) => ({ id })),
              calendarExpansionMax: 50,
              groupExpansionMax: 1,
            },
          },
          { timeout },
        );
        return data.calendars ?? {};
      }),
    ),
  );

  const out: Record<string, FreeBusyCalendarResult> = {};
  const anySucceeded = new Set<string>();
  const anyErrored = new Set<string>();
  for (const id of uniqueIds) {
    out[id] = { accessible: false, busy: [] };
  }

  for (const calendarsMap of chunkResults) {
    // Normalize Google's response keys to lowercase for safe lookup.
    const lowered = new Map<string, calendar_v3.Schema$FreeBusyCalendar>();
    for (const [key, val] of Object.entries(calendarsMap)) {
      lowered.set(key.toLowerCase(), val);
    }

    for (const id of uniqueIds) {
      const target = out[id]!;
      const entry = lowered.get(id);
      if (!entry) {
        anyErrored.add(id);
        target.errorReason ??= 'notFound';
        continue;
      }
      if (entry.errors && entry.errors.length > 0) {
        anyErrored.add(id);
        target.errorReason ??= entry.errors[0]?.reason ?? 'unknown';
        continue;
      }
      anySucceeded.add(id);
      for (const b of entry.busy ?? []) {
        if (!b.start || !b.end) continue;
        const start = new Date(b.start);
        const end = new Date(b.end);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
          continue;
        }
        target.busy.push({ start, end });
      }
    }
  }

  for (const id of uniqueIds) {
    const target = out[id]!;
    if (anySucceeded.has(id)) {
      target.accessible = true;
      if (anyErrored.has(id)) {
        target.partialError = true;
      } else {
        target.errorReason = undefined;
      }
    }
  }

  return out;
}
