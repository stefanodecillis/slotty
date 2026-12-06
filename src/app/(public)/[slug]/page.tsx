import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';

import { agentAlternates, agentLinksForSlug } from '@/lib/agent/links';
import { getBrandRedirectOrigin, resolveBrandFromHeaderFn } from '@/lib/brand/domain';
import { db } from '@/lib/db';
import { renderMarkdown } from '@/lib/markdown';

import { AgentHint } from '../_components/agent-hint';
import { BookingFlow } from './_components/booking-flow';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: { slug: string };
}

// Reserved top-level slugs handled by other routes — never treat as event types.
const RESERVED_SLUGS = new Set([
  'admin',
  'setup',
  'api',
  'b',
  'i',
  'avatars',
  '_next',
  'favicon.ico',
  'llms.txt',
]);

/**
 * Public booking page for a single event type.
 *
 * Hidden event types are still bookable here (private link). Archived types
 * 404 even with the URL.
 */
export default async function EventTypePage({ params }: PageProps) {
  if (RESERVED_SLUGS.has(params.slug)) notFound();

  const activeBrand = await resolveBrandFromHeaderFn(headers);

  const eventType = await db.eventType.findUnique({
    where: { slug: params.slug },
    include: {
      user: { select: { id: true, username: true, displayName: true, avatarPath: true, bio: true, timezone: true, weekStart: true } },
      questions: { orderBy: { position: 'asc' } },
      brand: {
        select: {
          id: true,
          name: true,
          primaryColor: true,
          accentColor: true,
          logoPath: true,
          faviconPath: true,
          customDomain: true,
          customDomainVerifiedAt: true,
        },
      },
    },
  });

  // If no event type matches but the slug equals the owner's username,
  // redirect to /. Calendly-style profile URL convenience for a single-user app.
  // Never do this on a custom brand domain — keep brand domains isolated.
  if (!eventType || eventType.archived) {
    if (!activeBrand) {
      const userByUsername = await db.user.findUnique({ where: { username: params.slug } });
      if (userByUsername) redirect('/');
    }
    notFound();
  }

  // Invite-only event types are reachable exclusively via /i/[token]. The slug
  // page returns 404 even though the row exists — this is what stops a third
  // party from polling slots after seeing the booker visit the booking URL.
  if (eventType.inviteOnly) {
    notFound();
  }

  // Host-aware brand isolation & canonical redirect:
  // - On a custom brand domain, only serve event types attached to that brand.
  // - On the primary domain, redirect visitors to the brand's verified custom domain.
  if (activeBrand) {
    if (eventType.brandId !== activeBrand.id) notFound();
  } else {
    const brandOrigin = await getBrandRedirectOrigin(eventType.brand, headers);
    if (brandOrigin) {
      redirect(`${brandOrigin}/${encodeURIComponent(eventType.slug)}`);
    }
  }

  // Sanitised by renderMarkdown via DOMPurify allowlist.
  const descriptionHtml = renderMarkdown(eventType.descriptionMd);
  const agentLinks = await agentLinksForSlug(eventType.slug, eventType.brand);

  return (
    <>
      <BookingFlow
        slug={eventType.slug}
        title={eventType.title}
        color={eventType.color}
        durationMinutes={eventType.durationMinutes}
        descriptionHtml={descriptionHtml}
        eventTypeId={eventType.id}
        ownerTimezone={eventType.user.timezone}
        ownerName={eventType.user.displayName}
        ownerAvatarPath={eventType.user.avatarPath}
        weekStart={eventType.user.weekStart}
        maxGuests={eventType.maxGuests}
        questions={eventType.questions.map((q) => ({
          id: q.id,
          label: q.label,
          helperText: q.helperText,
          kind: q.kind,
          required: q.required,
          optionsJson: q.optionsJson,
        }))}
        passwordRequired={Boolean(eventType.passwordHash)}
        brand={
          eventType.brand
            ? {
                name: eventType.brand.name,
                primaryColor: eventType.brand.primaryColor,
                accentColor: eventType.brand.accentColor,
                logoPath: eventType.brand.logoPath,
              }
            : null
        }
      />
      <AgentHint href={agentLinks.markdown} />
    </>
  );
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  if (RESERVED_SLUGS.has(params.slug)) return {};
  const activeBrand = await resolveBrandFromHeaderFn(headers);
  const eventType = await db.eventType.findUnique({
    where: { slug: params.slug },
    select: {
      title: true,
      archived: true,
      inviteOnly: true,
      brandId: true,
      brand: {
        select: {
          name: true,
          faviconPath: true,
          customDomain: true,
          customDomainVerifiedAt: true,
        },
      },
    },
  });
  if (!eventType || eventType.archived || eventType.inviteOnly) return {};
  if (activeBrand && eventType.brandId !== activeBrand.id) return {};
  const titleSuffix = eventType.brand?.name ? ` — ${eventType.brand.name}` : '';
  return {
    title: `${eventType.title}${titleSuffix}`,
    icons: eventType.brand?.faviconPath ? { icon: eventType.brand.faviconPath } : undefined,
    alternates: agentAlternates(await agentLinksForSlug(params.slug, eventType.brand)),
  };
}
