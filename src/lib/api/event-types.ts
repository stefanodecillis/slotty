import { http } from './http';
import type { HiddenGuest } from '@/lib/hidden-guests';
import type { OneTimeLinkDetail, OneTimeLinkListItem } from '@/lib/one-time/service';

// ─────────────────────────────────────────────────────────────
// Types — match the existing API contract (do not reshape)
// ─────────────────────────────────────────────────────────────

export interface EventTypeListItem {
  id: string;
  title: string;
  slug: string;
  durationMinutes: number;
  color: string;
  hidden: boolean;
  archived: boolean;
  destinationCalendar: { name: string } | null;
}

export interface EventTypeQuestionPayload {
  id?: string;
  label: string;
  helperText?: string;
  kind: string;
  required: boolean;
  optionsJson?: string;
  position: number;
}

export interface EventTypeUpsertPayload {
  title: string;
  slug: string;
  descriptionMd: string | null;
  color: string;
  hidden: boolean;
  inviteOnly: boolean;
  durationMinutes: number;
  locationKind: string;
  locationValue: string | null;
  destinationAccountId: string;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  minNoticeMin: number;
  bookingWindowDays: number;
  maxPerDay: number | null;
  maxPerWeek: number | null;
  maxGuests: number;
  slotIntervalMin: number;
  scheduleId: string | null;
  brandId: string | null;
  confirmationMd: string | null;
  redirectUrl: string | null;
  password: string | null;
  sendReminders: boolean;
  hiddenGuests: HiddenGuest[];
  questions: EventTypeQuestionPayload[];
}

// ─────────────────────────────────────────────────────────────
// Query keys
// ─────────────────────────────────────────────────────────────

export const eventTypeKeys = {
  all: ['eventTypes'] as const,
  list: () => [...eventTypeKeys.all, 'list'] as const,
  detail: (id: string) => [...eventTypeKeys.all, 'detail', id] as const,
};

// ─────────────────────────────────────────────────────────────
// Operations
// ─────────────────────────────────────────────────────────────

export function createEventType(payload: EventTypeUpsertPayload): Promise<unknown> {
  return http('/api/admin/event-types', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateEventType(id: string, payload: EventTypeUpsertPayload): Promise<unknown> {
  return http(`/api/admin/event-types/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function duplicateEventType(id: string): Promise<unknown> {
  return http(`/api/admin/event-types/${id}/duplicate`, { method: 'POST' });
}

export function archiveEventType(id: string, archived: boolean): Promise<unknown> {
  return http(`/api/admin/event-types/${id}/archive`, {
    method: 'POST',
    body: JSON.stringify({ archived }),
  });
}

export function deleteEventType(id: string): Promise<unknown> {
  return http(`/api/admin/event-types/${id}`, { method: 'DELETE' });
}

export function reorderEventTypes(ids: string[]): Promise<unknown> {
  return http('/api/admin/event-types/reorder', {
    method: 'PUT',
    body: JSON.stringify({ ids }),
  });
}

// ─────────────────────────────────────────────────────────────
// One-time invite links
// ─────────────────────────────────────────────────────────────

export interface InviteListItem {
  id: string;
  note: string | null;
  createdAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  status: 'unused' | 'used' | 'revoked' | 'expired';
  hiddenGuestsCount: number;
  usedBy: { bookingId: string; bookerEmail: string; startAt: string; status: string } | null;
}

export interface CreatedInvite {
  id: string;
  /** Raw invite token. Surfaced exactly once at creation; not retrievable later. */
  token: string;
  /** Full shareable URL. Same lifecycle as `token`. */
  url: string;
  note: string | null;
  createdAt: string;
  expiresAt: string | null;
  hiddenGuestsCount: number;
}

export const inviteKeys = {
  all: ['eventTypeInvites'] as const,
  list: (eventTypeId: string) => [...inviteKeys.all, eventTypeId] as const,
};

export function listInvites(eventTypeId: string): Promise<{ invites: InviteListItem[] }> {
  return http(`/api/admin/event-types/${eventTypeId}/invites`);
}

export function createInvite(
  eventTypeId: string,
  payload: { note?: string; expiresAt?: string; hiddenGuests?: HiddenGuest[] } = {},
): Promise<CreatedInvite> {
  return http(`/api/admin/event-types/${eventTypeId}/invites`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function revokeInvite(eventTypeId: string, inviteId: string): Promise<unknown> {
  return http(`/api/admin/event-types/${eventTypeId}/invites/${inviteId}`, {
    method: 'DELETE',
  });
}

// ─────────────────────────────────────────────────────────────
// One-time invitations — a hidden + invite-only EventType with a single
// BookingInvite. Editable (and the URL re-copyable) until someone books;
// after that the only action is cancelling the meeting.
// ─────────────────────────────────────────────────────────────

export type {
  OneTimeLinkBooking,
  OneTimeLinkDetail,
  OneTimeLinkListItem,
  OneTimeLinkStatus,
} from '@/lib/one-time/service';

/** Complete form payload — create and edit both send every field. */
export type OneTimeLinkPayload = OneTimeLinkDetail['values'];

export interface OneTimeLinkCreated {
  eventTypeId: string;
  inviteId: string;
  url: string;
  expiresAt: string | null;
}

export const oneTimeLinkKeys = {
  all: ['oneTimeLinks'] as const,
  list: () => [...oneTimeLinkKeys.all, 'list'] as const,
  detail: (id: string) => [...oneTimeLinkKeys.all, 'detail', id] as const,
};

export function listOneTimeLinks(): Promise<{ links: OneTimeLinkListItem[] }> {
  return http('/api/admin/one-time-links');
}

export function getOneTimeLink(eventTypeId: string): Promise<OneTimeLinkDetail> {
  return http(`/api/admin/one-time-links/${eventTypeId}`);
}

export function createOneTimeLink(payload: OneTimeLinkPayload): Promise<OneTimeLinkCreated> {
  return http('/api/admin/one-time-links', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOneTimeLink(
  eventTypeId: string,
  payload: OneTimeLinkPayload,
): Promise<OneTimeLinkDetail> {
  return http(`/api/admin/one-time-links/${eventTypeId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function deleteOneTimeLink(eventTypeId: string): Promise<unknown> {
  return http(`/api/admin/one-time-links/${eventTypeId}`, { method: 'DELETE' });
}
