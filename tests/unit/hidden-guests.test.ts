import { describe, it, expect } from 'bun:test';

import {
  canonicalizeHiddenGuests,
  hiddenGuestsInputSchema,
  mergeHiddenGuests,
  optionalHiddenGuestEmailSet,
  parseHiddenGuests,
  requiredHiddenGuestEmails,
  serializeHiddenGuests,
} from '@/lib/hidden-guests';

describe('hidden-guests helpers', () => {
  it('parses legacy string[] JSON as required guests', () => {
    expect(parseHiddenGuests(JSON.stringify(['Alice@Felt.com', 'bob@felt.com']))).toEqual([
      { email: 'alice@felt.com', optional: false },
      { email: 'bob@felt.com', optional: false },
    ]);
  });

  it('parses structured { email, optional }[] JSON and mixed arrays', () => {
    const raw = JSON.stringify([
      { email: 'Alice@Felt.com', optional: false },
      { email: 'Bob@Felt.com', optional: true },
      'carol@felt.com',
    ]);
    expect(parseHiddenGuests(raw)).toEqual([
      { email: 'alice@felt.com', optional: false },
      { email: 'bob@felt.com', optional: true },
      { email: 'carol@felt.com', optional: false },
    ]);
  });

  it('collapses malformed JSON or non-arrays safely to []', () => {
    expect(parseHiddenGuests(null)).toEqual([]);
    expect(parseHiddenGuests(undefined)).toEqual([]);
    expect(parseHiddenGuests('{not json')).toEqual([]);
    expect(parseHiddenGuests(JSON.stringify({ email: 'a@b.com' }))).toEqual([]);
  });

  it('dedupes case-insensitively and lets required win over optional', () => {
    expect(
      canonicalizeHiddenGuests([
        { email: 'a@felt.com', optional: true },
        { email: 'A@FELT.COM', optional: false },
        { email: 'b@felt.com', optional: false },
        { email: 'b@felt.com', optional: true },
        { email: 'c@felt.com', optional: true },
      ]),
    ).toEqual([
      { email: 'a@felt.com', optional: false },
      { email: 'b@felt.com', optional: false },
      { email: 'c@felt.com', optional: true },
    ]);
  });

  it('merges event-type and invite lists with required precedence', () => {
    const merged = mergeHiddenGuests(
      [
        { email: 'alice@felt.com', optional: true },
        { email: 'bob@felt.com', optional: true },
      ],
      [
        { email: 'alice@felt.com', optional: false },
        { email: 'carol@felt.com', optional: false },
      ],
    );
    expect(merged).toEqual([
      { email: 'alice@felt.com', optional: false },
      { email: 'bob@felt.com', optional: true },
      { email: 'carol@felt.com', optional: false },
    ]);
    expect(requiredHiddenGuestEmails(merged)).toEqual(['alice@felt.com', 'carol@felt.com']);
    expect(Array.from(optionalHiddenGuestEmailSet(merged))).toEqual(['bob@felt.com']);
  });

  it('validates both legacy strings and structured objects via hiddenGuestsInputSchema', () => {
    const parsed = hiddenGuestsInputSchema.parse([
      'Alice@Felt.com',
      { email: 'Bob@Felt.com', optional: true },
      { email: 'carol@felt.com' },
    ]);
    expect(parsed).toEqual([
      { email: 'alice@felt.com', optional: false },
      { email: 'bob@felt.com', optional: true },
      { email: 'carol@felt.com', optional: false },
    ]);

    const bad = hiddenGuestsInputSchema.safeParse([{ email: 'not-an-email', optional: true }]);
    expect(bad.success).toBe(false);
  });

  it('serializes and parses back losslessly', () => {
    const serialized = serializeHiddenGuests([
      { email: 'One@Felt.com', optional: false },
      { email: 'Two@Felt.com', optional: true },
    ]);
    expect(parseHiddenGuests(serialized)).toEqual([
      { email: 'one@felt.com', optional: false },
      { email: 'two@felt.com', optional: true },
    ]);
  });
});
