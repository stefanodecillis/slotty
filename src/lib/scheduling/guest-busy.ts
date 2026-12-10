/**
 * Colleague / pre-invited guest availability lookup via Google `freebusy.query`.
 *
 * Unlike the owner's own calendars (which are mirrored into `BusyEvent` via
 * push webhooks + incremental sync), pre-invited colleagues are typically not
 * subscribed calendars and often expose only Free/Busy visibility within a
 * Google Workspace domain. Google does not offer webhooks or syncTokens for
 * `freebusy.query`, so this module queries on demand with:
 *
 *   1. Smart multi-account routing: same email domain first (e.g. a
 *      `colleague@felt.com` guest is queried via the owner's `@felt.com`
 *      connected account, not a personal `@gmail.com` account), then the event
 *      type's `destinationAccountId`, then any remaining active accounts as
 *      fallback.
 *   2. Short-TTL in-memory cache (3 min fresh, 15 min stale fallback) with
 *      hour-bucketed windows so consecutive slot requests share the same
 *      Google round-trip.
 *   3. Fail-open resilience: inaccessible emails (`notFound`), missing
 *      accounts, timeouts, or transient Google errors never break slot
 *      computation — unavailable guests are silently skipped.
 */
import { db } from '@/lib/db';
import * as gcal from '@/lib/google/calendar';
import { logger } from '@/lib/logger';
import { mergeIntervals, type Interval } from './intervals';

const FRESH_TTL_MS = 3 * 60 * 1000;
const STALE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 256;
const HOUR_MS = 60 * 60 * 1000;

interface CacheEntry {
  intervals: Interval[];
  freshUntil: number;
  staleUntil: number;
}

const cache = new Map<string, CacheEntry>();

function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1).toLowerCase() : '';
}

function floorHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function ceilHour(ms: number): number {
  return Math.ceil(ms / HOUR_MS) * HOUR_MS;
}

function clipIntervals(intervals: readonly Interval[], fromMs: number, toMs: number): Interval[] {
  const out: Interval[] = [];
  for (const iv of intervals) {
    const start = Math.max(iv.start, fromMs);
    const end = Math.min(iv.end, toMs);
    if (end > start) out.push({ start, end });
  }
  return mergeIntervals(out);
}

function getCacheEntry(key: string): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.staleUntil < Date.now()) {
    cache.delete(key);
    return undefined;
  }
  // Touch for FIFO/LRU recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function setCacheEntry(key: string, intervals: Interval[]): void {
  const now = Date.now();
  cache.set(key, {
    intervals,
    freshUntil: now + FRESH_TTL_MS,
    staleUntil: now + STALE_TTL_MS,
  });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drop all cached guest free/busy entries (used by tests and manual resync). */
export function invalidateGuestBusyCache(): void {
  cache.clear();
}

interface ActiveAccountInfo {
  id: string;
  googleUserEmail: string;
  domain: string;
  busyCalendarIds: Set<string>;
}

async function loadActiveAccounts(): Promise<ActiveAccountInfo[]> {
  const rows = await db.connectedAccount.findMany({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      googleUserEmail: true,
      calendars: {
        where: { isBusySource: true },
        select: { googleCalendarId: true, isPrimary: true },
      },
    },
  });

  return rows.map((acc) => {
    const busyCalendarIds = new Set<string>();
    for (const cal of acc.calendars) {
      busyCalendarIds.add(cal.googleCalendarId.toLowerCase());
      if (cal.isPrimary) {
        busyCalendarIds.add(acc.googleUserEmail.toLowerCase());
      }
    }
    return {
      id: acc.id,
      googleUserEmail: acc.googleUserEmail,
      domain: emailDomain(acc.googleUserEmail),
      busyCalendarIds,
    };
  });
}

/**
 * Rank active connected accounts for querying `guestEmail`:
 *   1. Same domain as the guest (with `preferredAccountId` first among ties).
 *   2. `preferredAccountId` (usually the event type's destination account).
 *   3. All other active accounts as fallback.
 */
function rankAccountsForEmail(
  guestEmail: string,
  accounts: readonly ActiveAccountInfo[],
  preferredAccountId: string | undefined,
): ActiveAccountInfo[] {
  const guestDomain = emailDomain(guestEmail);
  const sameDomain: ActiveAccountInfo[] = [];
  const preferredOther: ActiveAccountInfo[] = [];
  const rest: ActiveAccountInfo[] = [];

  for (const acc of accounts) {
    if (guestDomain && acc.domain === guestDomain) {
      if (acc.id === preferredAccountId) sameDomain.unshift(acc);
      else sameDomain.push(acc);
    } else if (acc.id === preferredAccountId) {
      preferredOther.push(acc);
    } else {
      rest.push(acc);
    }
  }

  return [...sameDomain, ...preferredOther, ...rest];
}

interface ResolvedGuestState {
  email: string;
  accessible: boolean;
  viaAccountEmail?: string;
  reason?: string;
  intervals: Interval[];
  hadTransportError: boolean;
  hadPartialError: boolean;
}

/**
 * Core multi-account batched resolution for a list of guest emails over
 * `[timeMin, timeMax)`.
 */
async function resolveGuestsAcrossAccounts(
  emails: readonly string[],
  accounts: readonly ActiveAccountInfo[],
  preferredAccountId: string | undefined,
  timeMin: Date,
  timeMax: Date,
  timeoutMs?: number,
): Promise<Map<string, ResolvedGuestState>> {
  const states = new Map<string, ResolvedGuestState>();
  const plans = new Map<string, ActiveAccountInfo[]>();

  for (const email of emails) {
    states.set(email, {
      email,
      accessible: false,
      intervals: [],
      hadTransportError: false,
      hadPartialError: false,
    });
    plans.set(email, rankAccountsForEmail(email, accounts, preferredAccountId));
  }

  // Round-robin over ranked candidate accounts so each account gets at most
  // one batched freebusy.query call per round, and fallback accounts are only
  // hit for emails that the higher-priority account could not read.
  let round = 0;
  for (;;) {
    const byAccount = new Map<string, { account: ActiveAccountInfo; emails: string[] }>();

    for (const email of emails) {
      const state = states.get(email)!;
      // Only stop trying fallback accounts once we have a complete (non-partial)
      // result for this guest.
      if (state.accessible && !state.hadPartialError) continue;
      const candidate = plans.get(email)![round];
      if (!candidate) continue;
      const bucket = byAccount.get(candidate.id);
      if (bucket) bucket.emails.push(email);
      else byAccount.set(candidate.id, { account: candidate, emails: [email] });
    }

    if (byAccount.size === 0) break;

    await Promise.all(
      Array.from(byAccount.values()).map(async ({ account, emails: batch }) => {
        try {
          const result = await gcal.queryFreeBusy(account.id, batch, timeMin, timeMax, {
            timeoutMs,
          });
          for (const email of batch) {
            const state = states.get(email)!;
            const entry = result[email];
            if (entry?.accessible) {
              const nextIntervals = entry.busy.map((b) => ({
                start: b.start.getTime(),
                end: b.end.getTime(),
              }));
              if (!entry.partialError) {
                // Full response supersedes any earlier partial result.
                state.accessible = true;
                state.viaAccountEmail = account.googleUserEmail;
                state.reason = undefined;
                state.hadTransportError = false;
                state.hadPartialError = false;
                state.intervals = nextIntervals;
              } else {
                // Keep the union of busy times across partial responses while
                // continuing to try any remaining fallback accounts.
                state.accessible = true;
                state.viaAccountEmail ??= account.googleUserEmail;
                state.reason = entry.errorReason ?? state.reason;
                state.hadTransportError = false;
                state.hadPartialError = true;
                state.intervals = mergeIntervals([...state.intervals, ...nextIntervals]);
              }
            } else if (!state.accessible) {
              state.reason = entry?.errorReason ?? 'notFound';
            }
          }
        } catch (err) {
          logger.warn(
            {
              event: 'scheduling.guest_freebusy_failed',
              accountId: account.id,
              guestCount: batch.length,
              err: err instanceof Error ? err.message : String(err),
            },
            'Google freebusy.query failed for guest availability; falling back',
          );
          for (const email of batch) {
            const state = states.get(email)!;
            state.hadTransportError = true;
            state.reason ??= 'error';
          }
        }
      }),
    );

    round += 1;
  }

  return states;
}

export interface GetGuestBusyArgs {
  emails: readonly string[];
  preferredAccountId?: string;
  from: Date;
  to: Date;
  noCache?: boolean;
}

/**
 * Fetch merged busy intervals across all readable calendars of the given
 * required guest emails in `[from, to)`.
 *
 * Fails open on any Google/network error so booking pages remain usable even
 * if Google is slow or unreachable.
 */
export async function getGuestBusyIntervals(args: GetGuestBusyArgs): Promise<Interval[]> {
  const fromMs = args.from.getTime();
  const toMs = args.to.getTime();
  if (toMs <= fromMs || args.emails.length === 0) return [];

  const uniqueEmails = Array.from(
    new Set(args.emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  ).sort();
  if (uniqueEmails.length === 0) return [];

  const accounts = await loadActiveAccounts();
  if (accounts.length === 0) return [];

  // Skip emails already covered by the owner's local synced `isBusySource` calendars.
  const syncedBusyIds = new Set<string>();
  for (const acc of accounts) {
    for (const id of acc.busyCalendarIds) syncedBusyIds.add(id);
  }
  const toQuery = uniqueEmails.filter((e) => !syncedBusyIds.has(e));
  if (toQuery.length === 0) return [];

  const fetchFromMs = args.noCache ? fromMs : floorHour(fromMs);
  const fetchToMs = args.noCache ? toMs : ceilHour(toMs);
  const cacheKey = `${args.preferredAccountId ?? ''}|${toQuery.join(',')}|${fetchFromMs}|${fetchToMs}`;

  const cached = args.noCache ? undefined : getCacheEntry(cacheKey);
  if (cached && cached.freshUntil >= Date.now()) {
    return clipIntervals(cached.intervals, fromMs, toMs);
  }

  const resolved = await resolveGuestsAcrossAccounts(
    toQuery,
    accounts,
    args.preferredAccountId,
    new Date(fetchFromMs),
    new Date(fetchToMs),
  );

  const allIntervals: Interval[] = [];
  let anySucceeded = false;
  let anyTransportError = false;
  let anyPartialError = false;
  for (const state of resolved.values()) {
    if (state.hadTransportError) anyTransportError = true;
    else anySucceeded = true;
    if (state.hadPartialError) anyPartialError = true;
    if (state.accessible) {
      for (const iv of state.intervals) allIntervals.push(iv);
    }
  }

  // If every account query failed with a transport error and we have a stale
  // cache entry, serve stale rather than dropping known conflicts. Similarly,
  // if any guest only had a partial-chunk result, union with stale cached
  // intervals so conflicts in the failed chunk window remain protected.
  if (cached && ((!anySucceeded && anyTransportError) || anyPartialError)) {
    for (const iv of cached.intervals) allIntervals.push(iv);
  }

  const merged = mergeIntervals(allIntervals);
  if (!args.noCache && !anyTransportError && !anyPartialError) {
    setCacheEntry(cacheKey, merged);
  }

  return clipIntervals(merged, fromMs, toMs);
}

export interface GuestCalendarCheckResult {
  email: string;
  accessible: boolean;
  /** Connected Google account email that can read this guest's busy times. */
  viaAccountEmail?: string;
  /** Error/unavailability reason when `accessible` is false. */
  reason?: string;
}

/**
 * Live availability probe for the admin UI when adding pre-invited guests.
 * Checks whether at least one active connected Google account can read
 * free/busy information for each email.
 */
export async function checkGuestCalendarAccess(args: {
  emails: readonly string[];
  preferredAccountId?: string;
  now?: Date;
}): Promise<GuestCalendarCheckResult[]> {
  const ordered = Array.from(
    new Set(args.emails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  );
  if (ordered.length === 0) return [];

  const accounts = await loadActiveAccounts();
  if (accounts.length === 0) {
    return ordered.map((email) => ({
      email,
      accessible: false,
      reason: 'no_connected_account',
    }));
  }

  // Map already-synced busy calendar IDs to the owning account email.
  const syncedById = new Map<string, string>();
  for (const acc of accounts) {
    for (const id of acc.busyCalendarIds) {
      if (!syncedById.has(id)) syncedById.set(id, acc.googleUserEmail);
    }
  }

  const toQuery = ordered.filter((e) => !syncedById.has(e));
  const now = args.now ?? new Date();
  const probeEnd = new Date(now.getTime() + 24 * HOUR_MS);

  const resolved =
    toQuery.length > 0
      ? await resolveGuestsAcrossAccounts(
          toQuery,
          accounts,
          args.preferredAccountId,
          now,
          probeEnd,
          5_000,
        )
      : new Map<string, ResolvedGuestState>();

  return ordered.map((email) => {
    const syncedAccount = syncedById.get(email);
    if (syncedAccount) {
      return { email, accessible: true, viaAccountEmail: syncedAccount };
    }
    const state = resolved.get(email);
    if (state?.accessible) {
      return { email, accessible: true, viaAccountEmail: state.viaAccountEmail };
    }
    return {
      email,
      accessible: false,
      reason: state?.reason ?? 'notFound',
    };
  });
}
