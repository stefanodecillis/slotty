import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { NextRequest } from 'next/server';

import { GET as getAgentLink } from '@/app/api/agent/links/[slug]/route';
import { GET as getHealth } from '@/app/api/health/route';
import { GET as getPublicEventTypes } from '@/app/api/public/event-types/route';
import { GET as getPublicEventType } from '@/app/api/public/event-types/[slug]/route';
import { GET as getPublicPoll } from '@/app/api/public/polls/[token]/route';
import { GET as getLlmsTxt } from '@/app/llms.txt/route';
import { makeManageUrl } from '@/lib/booking/create';
import { generateToken } from '@/lib/crypto';
import { resolveCustomDomainChange } from '@/lib/brand/custom-domain-update';
import { PROBE_HEADER, registerProbeNonce } from '@/lib/brand/dns-check';
import { getBrandRedirectOrigin, resolveBrandByHostname } from '@/lib/brand/domain';
import { db } from '@/lib/db';
import { _resetForTests as resetRateLimits } from '@/lib/ratelimit';
import { _resetCacheForTests as resetSiteUrlCache, setPublicUrl } from '@/lib/site-url/store';

async function clearDb() {
  await db.user.deleteMany({});
  await db.connectedAccount.deleteMany({});
  await db.siteSetting.deleteMany({});
  resetSiteUrlCache();
}

async function seedFixture() {
  const user = await db.user.create({
    data: {
      username: 'brand-domain-owner',
      passwordHash: 'placeholder',
      email: 'owner@example.com',
      displayName: 'Stefano',
      timezone: 'Europe/Rome',
    },
  });

  const account = await db.connectedAccount.create({
    data: {
      provider: 'google',
      googleUserEmail: 'owner@example.com',
      accessTokenEnc: 'placeholder',
      refreshTokenEnc: 'placeholder',
      scopes: 'calendar',
      expiresAt: new Date(Date.now() + 3_600_000),
      calendars: {
        create: {
          googleCalendarId: 'primary',
          name: 'Primary',
          isDestinationEligible: true,
        },
      },
    },
    include: { calendars: true },
  });
  const calendar = account.calendars[0]!;

  const feltBrand = await db.brand.create({
    data: {
      userId: user.id,
      name: 'Felt',
      primaryColor: '#111827',
      accentColor: '#2563EB',
      customDomain: 'book.felt.dev',
      customDomainVerifiedAt: new Date(),
    },
  });

  const pendingBrand = await db.brand.create({
    data: {
      userId: user.id,
      name: 'Pending Co',
      primaryColor: '#0F766E',
      accentColor: '#0F766E',
      customDomain: 'book.pending.dev',
      customDomainVerifiedAt: null,
    },
  });

  const baseEt = {
    userId: user.id,
    destinationAccountId: account.id,
    destinationCalendarId: calendar.id,
    locationKind: 'google_meet',
    durationMinutes: 30,
  };

  const personalEt = await db.eventType.create({
    data: { ...baseEt, title: 'Personal Coffee', slug: 'coffee', position: 1 },
  });
  const feltEt = await db.eventType.create({
    data: {
      ...baseEt,
      title: 'Felt Intro',
      slug: 'felt-intro',
      brandId: feltBrand.id,
      position: 2,
    },
  });
  const pendingEt = await db.eventType.create({
    data: {
      ...baseEt,
      title: 'Pending Chat',
      slug: 'pending-chat',
      brandId: pendingBrand.id,
      position: 3,
    },
  });

  return { user, feltBrand, pendingBrand, personalEt, feltEt, pendingEt };
}

beforeEach(async () => {
  await clearDb();
  resetRateLimits();
});

afterEach(clearDb);

describe('brand custom domain public isolation and URL generation', () => {
  it('scopes GET /api/public/event-types to the active verified brand host and excludes verified brand events from the primary host', async () => {
    await seedFixture();

    // Primary host: sees personal + unverified brand, excludes verified Felt brand.
    const primaryRes = await getPublicEventTypes(
      new NextRequest('http://localhost:3000/api/public/event-types', {
        headers: { host: 'localhost:3000' },
      }),
    );
    expect(primaryRes.status).toBe(200);
    expect(primaryRes.headers.get('vary')).toContain('Host');
    const primaryBody = (await primaryRes.json()) as { eventTypes: Array<{ slug: string }> };
    expect(primaryBody.eventTypes.map((e) => e.slug)).toEqual(['coffee', 'pending-chat']);

    // Verified brand host: sees ONLY Felt's event types.
    const feltRes = await getPublicEventTypes(
      new NextRequest('https://book.felt.dev/api/public/event-types', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
    );
    expect(feltRes.status).toBe(200);
    const feltBody = (await feltRes.json()) as { eventTypes: Array<{ slug: string }> };
    expect(feltBody.eventTypes.map((e) => e.slug)).toEqual(['felt-intro']);

    // Unverified custom domain: not treated as an active brand host.
    const pendingRes = await getPublicEventTypes(
      new NextRequest('https://book.pending.dev/api/public/event-types', {
        headers: { 'x-forwarded-host': 'book.pending.dev' },
      }),
    );
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as { eventTypes: Array<{ slug: string }> };
    expect(pendingBody.eventTypes.map((e) => e.slug)).toEqual(['coffee', 'pending-chat']);
  });

  it('isolates GET /api/public/event-types/[slug] on custom brand hosts', async () => {
    await seedFixture();

    const okRes = await getPublicEventType(
      new NextRequest('https://book.felt.dev/api/public/event-types/felt-intro', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { slug: 'felt-intro' } },
    );
    expect(okRes.status).toBe(200);

    const personalOnFelt = await getPublicEventType(
      new NextRequest('https://book.felt.dev/api/public/event-types/coffee', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { slug: 'coffee' } },
    );
    expect(personalOnFelt.status).toBe(404);

    const otherBrandOnFelt = await getPublicEventType(
      new NextRequest('https://book.felt.dev/api/public/event-types/pending-chat', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { slug: 'pending-chat' } },
    );
    expect(otherBrandOnFelt.status).toBe(404);
  });

  it('uses the brand custom domain in /llms.txt, agent descriptors, and booking manage URLs', async () => {
    const { feltBrand, pendingBrand } = await seedFixture();

    const llmsRes = await getLlmsTxt(
      new NextRequest('https://book.felt.dev/llms.txt', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
    );
    expect(llmsRes.status).toBe(200);
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain('https://book.felt.dev/<slug>');
    expect(llmsText).toContain('https://book.felt.dev/api/public/event-types');
    expect(llmsRes.headers.get('vary')).toContain('Host');

    const agentRes = await getAgentLink(
      new NextRequest('https://book.felt.dev/api/agent/links/felt-intro?tz=UTC', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { slug: 'felt-intro' } },
    );
    expect(agentRes.status).toBe(200);
    const descriptor = (await agentRes.json()) as {
      link: { humanUrl: string; descriptorUrl: string };
      actions: { book: { url: string } };
    };
    expect(descriptor.link.humanUrl).toBe('https://book.felt.dev/felt-intro');
    expect(descriptor.link.descriptorUrl).toBe('https://book.felt.dev/api/agent/links/felt-intro');
    expect(descriptor.actions.book.url).toBe('https://book.felt.dev/api/public/bookings');

    // Cross-brand agent link on Felt host returns 404.
    const crossBrandAgent = await getAgentLink(
      new NextRequest('https://book.felt.dev/api/agent/links/coffee?tz=UTC', {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { slug: 'coffee' } },
    );
    expect(crossBrandAgent.status).toBe(404);

    // Booking manage URLs use verified custom domain, fallback otherwise.
    expect(await makeManageUrl('bk_1', 'tok_abc', feltBrand)).toBe(
      'https://book.felt.dev/b/bk_1?t=tok_abc',
    );
    expect(await makeManageUrl('bk_2', 'tok_def', pendingBrand)).toBe(
      'http://localhost:3000/b/bk_2?t=tok_def',
    );
    expect(await makeManageUrl('bk_3', 'tok_ghi', null)).toBe(
      'http://localhost:3000/b/bk_3?t=tok_ghi',
    );
  });

  it('echoes a single-use verification probe token from GET /api/health', async () => {
    const nonce = registerProbeNonce();

    const first = await getHealth(
      new NextRequest(`http://localhost:3000/api/health?probe=${nonce}`),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get(PROBE_HEADER)).toBe(nonce);

    // Second use of the same nonce must not echo (single-use).
    const replay = await getHealth(
      new NextRequest(`http://localhost:3000/api/health?probe=${nonce}`),
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get(PROBE_HEADER)).toBeNull();

    // Unknown nonce must not echo.
    const unknown = await getHealth(
      new NextRequest('http://localhost:3000/api/health?probe=not-registered'),
    );
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get(PROBE_HEADER)).toBeNull();
  });

  it('prevents a SiteSetting publicUrl override from being saved or resolved as a brand host', async () => {
    const { feltBrand } = await seedFixture();
    await setPublicUrl('https://book.override.dev');

    const rejected = await resolveCustomDomainChange('book.override.dev', null);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.status).toBe(422);

    // Even if a brand already held that domain before the site URL override changed,
    // routing must never scope the primary public site to that brand or loop-redirect to it.
    await db.brand.update({
      where: { id: feltBrand.id },
      data: { customDomain: 'book.override.dev', customDomainVerifiedAt: new Date() },
    });
    const collidedBrand = {
      customDomain: 'book.override.dev',
      customDomainVerifiedAt: new Date(),
    };
    expect(await resolveBrandByHostname('book.override.dev')).toBeNull();
    expect(
      await getBrandRedirectOrigin(
        collidedBrand,
        () => new Headers({ 'x-forwarded-host': 'book.override.dev' }),
      ),
    ).toBeNull();
    expect(
      await getBrandRedirectOrigin(
        collidedBrand,
        () => new Headers({ host: 'localhost:3000' }),
      ),
    ).toBeNull();

    // And a normal non-colliding verified brand still redirects when hit from the primary host,
    // but never self-redirects when already on that host.
    const normalBrand = { customDomain: 'book.acme.dev', customDomainVerifiedAt: new Date() };
    expect(
      await getBrandRedirectOrigin(normalBrand, () => new Headers({ host: 'localhost:3000' })),
    ).toBe('https://book.acme.dev');
    expect(
      await getBrandRedirectOrigin(
        normalBrand,
        () => new Headers({ 'x-forwarded-host': 'book.acme.dev' }),
      ),
    ).toBeNull();
  });

  it('scopes GET /api/public/polls/[token] to the brand host and disables Google import on custom brand domains', async () => {
    const { personalEt, feltEt } = await seedFixture();

    await db.groupPoll.create({ data: { eventTypeId: feltEt.id, allowGoogle: true } });
    await db.groupPoll.create({ data: { eventTypeId: personalEt.id, allowGoogle: true } });

    const feltTok = generateToken(24);
    const personalTok = generateToken(24);
    await db.bookingInvite.create({
      data: { eventTypeId: feltEt.id, tokenHash: feltTok.hash },
    });
    await db.bookingInvite.create({
      data: { eventTypeId: personalEt.id, tokenHash: personalTok.hash },
    });

    const feltPollRes = await getPublicPoll(
      new NextRequest(`https://book.felt.dev/api/public/polls/${feltTok.token}?tz=UTC`, {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { token: feltTok.token } },
    );
    expect(feltPollRes.status).toBe(200);
    const feltPollBody = (await feltPollRes.json()) as { google: { enabled: boolean } };
    expect(feltPollBody.google.enabled).toBe(false);

    const personalPollOnFelt = await getPublicPoll(
      new NextRequest(`https://book.felt.dev/api/public/polls/${personalTok.token}?tz=UTC`, {
        headers: { 'x-forwarded-host': 'book.felt.dev' },
      }),
      { params: { token: personalTok.token } },
    );
    expect(personalPollOnFelt.status).toBe(404);
  });
});
