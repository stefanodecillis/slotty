import { requireUserOrRedirect } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { getPublicUrl } from '@/lib/site-url/store';
import { getBrandOrigin } from '@/lib/brand/domain';
import {
  participantGoogleAvailability,
  participantRedirectUri,
} from '@/lib/google/participant-oauth';
import { Button } from '@/components/ui/button';
import { CalendarPlus, Plus } from 'lucide-react';
import { EventTypesList } from './_components/event-types-list';
import type { EventTypeRow } from './_components/event-types-list';
import type { OneTimeLinkOptions } from './_components/one-time-link-dialog';
import { OneTimeLinksSection } from './_components/one-time-links-section';
import type {
  BrandOption,
  ConnectedAccountOption,
  ScheduleOption,
} from './_components/event-type-form';
import Link from 'next/link';

export const dynamic = 'force-dynamic';

export default async function EventTypesPage() {
  const user = await requireUserOrRedirect('/admin/login?next=%2Fadmin%2Fevent-types');

  // Only "normal" bookable event types here. One-time-link EventTypes
  // (isOneTime=true) are surfaced in their own section below.
  const [all, accountRows, scheduleRows, brandRows, owner] = await Promise.all([
    db.eventType.findMany({
      where: { userId: user.id, isOneTime: false },
      orderBy: [{ archived: 'asc' }, { position: 'asc' }, { createdAt: 'asc' }],
      include: {
        destinationCalendar: { select: { name: true } },
        brand: { select: { name: true, customDomain: true, customDomainVerifiedAt: true } },
      },
    }),
    db.connectedAccount.findMany({
      where: { status: 'active' },
      select: { id: true, googleUserEmail: true },
    }),
    db.schedule.findMany({
      where: { userId: user.id, isOneTime: false },
      select: {
        id: true,
        name: true,
        isDefault: true,
        timezone: true,
        rules: {
          select: { weekday: true, startMinute: true, endMinute: true },
          orderBy: [{ weekday: 'asc' }, { startMinute: 'asc' }],
        },
      },
    }),
    db.brand.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, primaryColor: true },
    }),
    db.user.findUnique({
      where: { id: user.id },
      select: { defaultBrandId: true, timezone: true },
    }),
  ]);

  const accountOptions: ConnectedAccountOption[] = accountRows.map((a) => ({
    id: a.id,
    googleUserEmail: a.googleUserEmail,
  }));
  const scheduleOptions: ScheduleOption[] = scheduleRows.map((s) => ({
    id: s.id,
    name: s.name,
    isDefault: s.isDefault,
  }));
  const brandOptions: BrandOption[] = brandRows.map((b) => ({
    id: b.id,
    name: b.name,
    primaryColor: b.primaryColor,
  }));
  const defaultBrandId =
    owner?.defaultBrandId && brandRows.some((b) => b.id === owner.defaultBrandId)
      ? owner.defaultBrandId
      : null;

  // "Custom hours" on an invitation starts from the default schedule's hours.
  const defaultSchedule = scheduleRows.find((s) => s.isDefault);
  const oneTimeOptions: OneTimeLinkOptions = {
    accounts: accountOptions,
    schedules: scheduleOptions,
    brands: brandOptions,
    defaultBrandId,
    defaultHours: {
      timezone: defaultSchedule?.timezone ?? owner?.timezone ?? 'UTC',
      rules: defaultSchedule?.rules ?? [],
    },
    participantGoogle: {
      available: participantGoogleAvailability().available,
      redirectUri: participantRedirectUri(),
    },
  };

  const siteUrl = await getPublicUrl();

  // Event types on a brand with a verified custom domain are shared from that
  // domain; everything else uses the primary public URL.
  const toRow = (e: (typeof all)[number]): EventTypeRow => {
    const brandOrigin = getBrandOrigin(e.brand);
    return {
      id: e.id,
      title: e.title,
      slug: e.slug,
      durationMinutes: e.durationMinutes,
      color: e.color,
      hidden: e.hidden,
      archived: e.archived,
      destinationCalendar: e.destinationCalendar,
      publicUrl: `${brandOrigin ?? siteUrl}/${e.slug}`,
      customDomain: brandOrigin ? (e.brand?.customDomain ?? null) : null,
    };
  };

  const active: EventTypeRow[] = all.filter((e) => !e.archived).map(toRow);
  const archived: EventTypeRow[] = all.filter((e) => e.archived).map(toRow);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-12">
      <section className="flex flex-col">
        <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight text-foreground">Event types</h1>
            <p className="mt-1 text-base text-muted-foreground">
              Bookable offerings on your public profile.
            </p>
          </div>
          <Link href="/admin/event-types/new">
            <Button>
              <Plus className="h-4 w-4" />
              New event type
            </Button>
          </Link>
        </header>

        {active.length === 0 && archived.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-lg bg-muted/50 px-6 py-16 text-center">
            <CalendarPlus className="h-12 w-12 text-muted-foreground" />
            <h2 className="text-lg font-semibold text-foreground">No event types yet</h2>
            <p className="max-w-sm text-sm text-muted-foreground">
              Create your first bookable offering — a 30-minute intro call, a coaching session,
              whatever you offer.
            </p>
            <Link href="/admin/event-types/new" className="mt-2">
              <Button>Create event type</Button>
            </Link>
          </div>
        ) : (
          <EventTypesList active={active} archived={archived} siteUrl={siteUrl} />
        )}
      </section>

      <OneTimeLinksSection options={oneTimeOptions} />
    </div>
  );
}
