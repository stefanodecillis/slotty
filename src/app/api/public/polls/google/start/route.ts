/**
 * POST /api/public/polls/google/start — form POST from the poll page
 * (`inviteToken`). Sets the encrypted state cookie and 303s the
 * participant's browser to Google's consent screen. The import only
 * pre-fills their grid; nothing is saved until they press Save.
 *
 * Public on purpose: participants aren't on the owner's private network.
 * See `src/lib/group-poll/google-flow.ts`.
 *
 * Same-origin only, so another site can't start imports on a visitor's behalf.
 */
import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { isSameOriginRequest } from '@/lib/auth/csrf';
import { resolveBrandByHost } from '@/lib/brand/domain';
import { env } from '@/lib/env';
import { getClientIp } from '@/lib/http/client-ip';
import { consume } from '@/lib/ratelimit';
import { PollError } from '@/lib/group-poll/service';
import {
  POLL_OAUTH_COOKIE,
  POLL_OAUTH_COOKIE_PATH,
  POLL_OAUTH_TTL_S,
  pollCookieSecure,
  startGoogleImport,
} from '@/lib/group-poll/google-flow';

export const dynamic = 'force-dynamic';

const RATE_LIMIT = { capacity: 10, windowMs: 60_000 };

export async function POST(req: NextRequest): Promise<Response> {
  if (!isSameOriginRequest(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const form = await req.formData().catch(() => null);
  const inviteToken = form?.get('inviteToken');
  if (typeof inviteToken !== 'string' || !inviteToken || inviteToken.length > 200) {
    return NextResponse.json({ error: 'Missing invite token' }, { status: 400 });
  }
  const activeBrand = await resolveBrandByHost(req.headers);
  const backBase = activeBrand ? `https://${activeBrand.customDomain}` : env.SLOTTY_PUBLIC_URL;
  const back = new URL(`/i/${encodeURIComponent(inviteToken)}`, backBase);

  // Participant OAuth callback is registered on SLOTTY_PUBLIC_URL only, so a
  // host-only state cookie set on a custom brand domain cannot arrive there.
  if (activeBrand) {
    back.searchParams.set('google', 'failed');
    return NextResponse.redirect(back, { status: 303 });
  }

  const decision = consume('public-poll-google', getClientIp(req.headers), RATE_LIMIT);
  if (!decision.allowed) {
    back.searchParams.set('google', 'failed');
    return NextResponse.redirect(back, { status: 303 });
  }

  try {
    const { authUrl, cookieValue } = await startGoogleImport({ inviteToken });
    cookies().set(POLL_OAUTH_COOKIE, cookieValue, {
      httpOnly: true,
      secure: pollCookieSecure(),
      // Lax is still sent on Google's top-level GET redirect back to us.
      sameSite: 'lax',
      path: POLL_OAUTH_COOKIE_PATH,
      maxAge: POLL_OAUTH_TTL_S,
    });
    return NextResponse.redirect(authUrl, { status: 303 });
  } catch (err) {
    if (!(err instanceof PollError)) throw err;
    back.searchParams.set('google', 'failed');
    return NextResponse.redirect(back, { status: 303 });
  }
}
