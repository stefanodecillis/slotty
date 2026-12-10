/**
 * Canonical model, Zod schemas, and persistence helpers for pre-invited
 * ("hidden") guests on EventTypes and BookingInvites.
 *
 * Each hidden guest has:
 *   - `email`: lowercased, trimmed email address.
 *   - `optional`: when `false` (default), the guest is invited as a required
 *     attendee AND Slotty checks their Google Calendar free/busy (when
 *     accessible via one of the owner's connected Google accounts) to hide
 *     colliding slots. When `true`, the guest is invited as an optional
 *     attendee (`optional: true` in Google Calendar / `OPT-PARTICIPANT` in ICS)
 *     and their calendar does NOT block slots.
 *
 * Backward compatibility:
 *   - Stored `hidden_guests_json` columns written before this feature contain
 *     plain `string[]` arrays (e.g. `["alice@felt.com"]`). `parseHiddenGuests`
 *     transparently upgrades them to `{ email, optional: false }`.
 *   - API inputs accept either plain email strings or `{ email, optional? }`
 *     objects, normalizing both into `HiddenGuest[]`.
 */
import { z } from 'zod';

export const MAX_HIDDEN_GUESTS = 20;

export interface HiddenGuest {
  email: string;
  optional: boolean;
}

export type HiddenGuestInput = string | { email: string; optional?: boolean };

const hiddenGuestEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Each hidden guest must be a valid email')
  .max(320);

export const hiddenGuestItemSchema = z.union([
  hiddenGuestEmailSchema.transform((email): HiddenGuest => ({ email, optional: false })),
  z.object({
    email: hiddenGuestEmailSchema,
    optional: z.boolean().default(false),
  }),
]);

export const hiddenGuestsInputSchema = z
  .array(hiddenGuestItemSchema)
  .max(MAX_HIDDEN_GUESTS, `No more than ${MAX_HIDDEN_GUESTS} hidden guests`)
  .default([]);

/**
 * Normalize, trim, lowercase, and deduplicate a list of hidden guests.
 *
 * When the same email appears more than once (e.g. once required and once
 * optional), required wins (`optional: a.optional && b.optional`). First-seen
 * order is preserved and the result is capped at `MAX_HIDDEN_GUESTS`.
 */
export function canonicalizeHiddenGuests(items: readonly HiddenGuestInput[]): HiddenGuest[] {
  const byEmail = new Map<string, HiddenGuest>();
  const order: string[] = [];

  for (const raw of items) {
    let email: string;
    let optional = false;
    if (typeof raw === 'string') {
      email = raw.trim().toLowerCase();
    } else if (raw && typeof raw === 'object' && typeof raw.email === 'string') {
      email = raw.email.trim().toLowerCase();
      optional = Boolean(raw.optional);
    } else {
      continue;
    }
    if (!email) continue;

    const existing = byEmail.get(email);
    if (existing) {
      // Required wins over optional if the same address appears twice.
      existing.optional = existing.optional && optional;
      continue;
    }
    if (order.length >= MAX_HIDDEN_GUESTS) break;
    byEmail.set(email, { email, optional });
    order.push(email);
  }

  return order.map((email) => byEmail.get(email)!);
}

/**
 * Parse a stored `hidden_guests_json` payload back into `HiddenGuest[]`.
 * Handles both legacy `string[]` and structured `{ email, optional }[]`.
 * Malformed JSON or unexpected shapes safely collapse to `[]`.
 */
export function parseHiddenGuests(json: string | null | undefined): HiddenGuest[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: HiddenGuestInput[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string') {
        items.push(entry);
      } else if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { email?: unknown }).email === 'string'
      ) {
        const rec = entry as { email: string; optional?: unknown };
        items.push({ email: rec.email, optional: Boolean(rec.optional) });
      }
    }
    return canonicalizeHiddenGuests(items);
  } catch {
    return [];
  }
}

/** Canonicalize and serialize hidden guests for storage in `hidden_guests_json`. */
export function serializeHiddenGuests(items: readonly HiddenGuestInput[]): string {
  return JSON.stringify(canonicalizeHiddenGuests(items));
}

/**
 * Merge multiple hidden-guest lists (e.g. event-type defaults + invite-specific
 * extras). Required wins when the same address appears in multiple lists.
 */
export function mergeHiddenGuests(
  ...lists: readonly (readonly HiddenGuest[])[]
): HiddenGuest[] {
  const flat: HiddenGuest[] = [];
  for (const list of lists) {
    for (const g of list) flat.push(g);
  }
  return canonicalizeHiddenGuests(flat);
}

/** Emails of required (`optional: false`) hidden guests whose calendars should be checked. */
export function requiredHiddenGuestEmails(guests: readonly HiddenGuest[]): string[] {
  return guests.filter((g) => !g.optional).map((g) => g.email);
}

/** Lowercased email set of optional (`optional: true`) hidden guests. */
export function optionalHiddenGuestEmailSet(guests: readonly HiddenGuest[]): Set<string> {
  return new Set(guests.filter((g) => g.optional).map((g) => g.email.toLowerCase()));
}
