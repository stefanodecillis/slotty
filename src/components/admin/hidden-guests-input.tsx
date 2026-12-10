'use client';

/**
 * HiddenGuestsInput — admin input for pre-invited ("hidden") guests on event
 * types, one-time links, and per-invite links.
 *
 * Compared to `GuestChipInput`, each guest entry also lets the owner choose
 * whether the attendee is:
 *   - Required (default): invited as a required attendee in Google Calendar
 *     AND checked via `freebusy.query` (when readable) to hide colliding slots.
 *   - Optional: invited as an optional attendee in Google Calendar and
 *     excluded from slot collision checks.
 *
 * For required guests, the component automatically probes
 * `POST /api/admin/calendars/check-guests` so the owner sees immediately
 * whether Slotty can read each colleague's calendar.
 */
import { useEffect, useRef, useState } from 'react';
import { CalendarCheck2, CalendarX2, Loader2, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';

import { emailLooksValid } from '@/components/ui/guest-chip-input';
import {
  checkGuestCalendars,
  type GuestCalendarCheckResult,
} from '@/lib/api/calendars';
import type { HiddenGuest } from '@/lib/hidden-guests';

interface HiddenGuestsInputProps {
  value: HiddenGuest[];
  onChange: (next: HiddenGuest[]) => void;
  max: number;
  placeholder?: string;
  id?: string;
  /** Destination Google account ID used as the preferred calendar-lookup account. */
  destinationAccountId?: string;
}

type CheckStatus =
  | { state: 'checking' }
  | { state: 'done'; result: GuestCalendarCheckResult }
  | { state: 'error' };

export function HiddenGuestsInput({
  value,
  onChange,
  max,
  placeholder,
  id,
  destinationAccountId,
}: HiddenGuestsInputProps) {
  const [draft, setDraft] = useState('');
  const [statuses, setStatuses] = useState<Record<string, CheckStatus>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastAccountRef = useRef<string | undefined>(destinationAccountId);
  const statusesRef = useRef<Record<string, CheckStatus>>(statuses);
  statusesRef.current = statuses;

  const atCapacity = value.length >= max;

  // Reset cached availability checks when the destination account changes.
  useEffect(() => {
    if (lastAccountRef.current !== destinationAccountId) {
      lastAccountRef.current = destinationAccountId;
      setStatuses({});
      statusesRef.current = {};
    }
  }, [destinationAccountId]);

  // Probe Google free/busy accessibility for any unchecked required guests.
  const requiredEmailsKey = value
    .filter((g) => !g.optional)
    .map((g) => g.email.toLowerCase())
    .sort()
    .join(',');

  useEffect(() => {
    const required = requiredEmailsKey ? requiredEmailsKey.split(',') : [];
    const unchecked = required.filter((email) => !statusesRef.current[email]);
    if (unchecked.length === 0) return;

    let cancelled = false;

    const timer = setTimeout(() => {
      if (cancelled) return;
      setStatuses((prev) => {
        const next = { ...prev };
        for (const email of unchecked) {
          if (!next[email]) next[email] = { state: 'checking' };
        }
        return next;
      });

      void checkGuestCalendars({
        emails: unchecked,
        destinationAccountId: destinationAccountId || undefined,
      })
        .then(({ results }) => {
          if (cancelled) return;
          setStatuses((prev) => {
            const next = { ...prev };
            for (const r of results) {
              next[r.email.toLowerCase()] = { state: 'done', result: r };
            }
            return next;
          });
        })
        .catch(() => {
          if (cancelled) return;
          // Mark failed emails so the admin can retry with one click.
          setStatuses((prev) => {
            const next = { ...prev };
            for (const email of unchecked) {
              if (next[email]?.state === 'checking') next[email] = { state: 'error' };
            }
            return next;
          });
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      const nextRef = { ...statusesRef.current };
      for (const email of unchecked) {
        if (nextRef[email]?.state === 'checking') delete nextRef[email];
      }
      statusesRef.current = nextRef;
      setStatuses((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const email of unchecked) {
          if (next[email]?.state === 'checking') {
            delete next[email];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
  }, [requiredEmailsKey, destinationAccountId, retryNonce]);

  function retryCheck(email: string) {
    const key = email.toLowerCase();
    setStatuses((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const nextMap = { ...statusesRef.current };
    delete nextMap[key];
    statusesRef.current = nextMap;
    setRetryNonce((n) => n + 1);
  }

  function commitDraft(raw: string): boolean {
    const candidate = raw.trim().replace(/,+$/, '').trim().toLowerCase();
    if (!candidate) return true;
    if (!emailLooksValid(candidate)) {
      toast.error(`"${candidate}" is not a valid email address.`);
      return false;
    }
    if (value.some((g) => g.email.toLowerCase() === candidate)) {
      setDraft('');
      return true;
    }
    if (value.length >= max) {
      toast.error(`You can add at most ${max} guest${max === 1 ? '' : 's'}.`);
      return false;
    }
    onChange([...value, { email: candidate, optional: false }]);
    setDraft('');
    return true;
  }

  function handleChange(next: string) {
    if (next.includes(',')) {
      const parts = next.split(',');
      const last = parts.pop() ?? '';
      let allOk = true;
      for (const part of parts) {
        if (!commitDraft(part)) {
          allOk = false;
          setDraft(part.trim());
          return;
        }
      }
      if (allOk) setDraft(last);
      return;
    }
    setDraft(next);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      if (draft.trim()) {
        e.preventDefault();
        commitDraft(draft);
      }
      return;
    }
    if (e.key === 'Backspace' && draft === '' && value.length > 0) {
      e.preventDefault();
      const last = value[value.length - 1];
      onChange(value.slice(0, -1));
      setDraft(last?.email ?? '');
    }
  }

  function toggleOptional(index: number) {
    onChange(
      value.map((g, i) => (i === index ? { ...g, optional: !g.optional } : g)),
    );
  }

  function removeAt(index: number) {
    onChange(value.filter((_, i) => i !== index));
    inputRef.current?.focus();
  }

  return (
    <div className="flex flex-col gap-2">
      <div
        className="flex min-h-10 items-center rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-sm transition-colors focus-within:border-primary focus-within:ring-1 focus-within:ring-primary"
        onClick={() => inputRef.current?.focus()}
      >
        <input
          id={id}
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            if (draft.trim()) commitDraft(draft);
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData('text');
            if (text.includes(',') || text.includes('\n')) {
              e.preventDefault();
              const parts = text.split(/[,\n]/);
              for (const part of parts) {
                if (!commitDraft(part)) return;
              }
            }
          }}
          disabled={atCapacity}
          placeholder={
            atCapacity
              ? `Limit reached (${max})`
              : value.length === 0
                ? (placeholder ?? 'colleague@company.com')
                : 'Add another email…'
          }
          className="w-full bg-transparent py-0.5 text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none disabled:cursor-not-allowed"
        />
      </div>

      {value.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {value.map((guest, i) => {
            const status = statuses[guest.email.toLowerCase()];
            return (
              <li
                key={guest.email}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-foreground">
                    {guest.email}
                  </span>

                  {guest.optional ? (
                    <span
                      className="text-muted-foreground"
                      title="Invited as optional in Google Calendar; does not block slots"
                    >
                      Won&apos;t block slots
                    </span>
                  ) : status?.state === 'checking' ? (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                      Checking…
                    </span>
                  ) : status?.state === 'done' && status.result.accessible ? (
                    <span
                      className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
                      title={
                        status.result.viaAccountEmail
                          ? `Busy times readable via ${status.result.viaAccountEmail} — colliding slots will be hidden`
                          : 'Busy times readable — colliding slots will be hidden'
                      }
                    >
                      <CalendarCheck2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      Calendar checked
                    </span>
                  ) : status?.state === 'done' && !status.result.accessible ? (
                    <span
                      className="inline-flex items-center gap-1 text-muted-foreground"
                      title="Calendar busy times are not accessible from your connected Google accounts — guest will still be invited"
                    >
                      <CalendarX2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      Calendar unavailable
                    </span>
                  ) : status?.state === 'error' ? (
                    <button
                      type="button"
                      onClick={() => retryCheck(guest.email)}
                      className="inline-flex items-center gap-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      title="Could not check calendar availability. Click to retry."
                    >
                      <RefreshCw className="h-3 w-3 shrink-0" aria-hidden />
                      Check failed · Retry
                    </button>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => toggleOptional(i)}
                    aria-pressed={guest.optional}
                    aria-label={
                      guest.optional
                        ? `Mark ${guest.email} as required`
                        : `Mark ${guest.email} as optional`
                    }
                    title={
                      guest.optional
                        ? 'Click to make required (checks calendar when available)'
                        : 'Click to make optional (invited as optional, skips calendar check)'
                    }
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors ${
                      guest.optional
                        ? 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
                        : 'bg-primary/10 text-primary hover:bg-primary/20'
                    }`}
                  >
                    {guest.optional ? 'Optional' : 'Required'}
                  </button>
                  <button
                    type="button"
                    onClick={() => removeAt(i)}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none"
                    aria-label={`Remove ${guest.email}`}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
