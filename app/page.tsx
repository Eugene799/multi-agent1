import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { loadAccountEnvironment } from '@/lib/forgepilot/account-email';
import { sessionCookieName } from '@/lib/forgepilot/auth';
import { turnstileSiteKey } from '@/lib/forgepilot/turnstile';
import ForgePilotPlatformPage from './platform-client';

// The panel reads live workspace, build and deployment state, so serving it from
// the year-long prerender cache kept showing stale result after a deploy. A
// dynamic route renders per request and sends no-store.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  alternates: { canonical: '/' },
};

type PageProps = {
  searchParams?: Promise<{
    reset_token?: string | string[];
    reset?: string | string[];
    verify_email_token?: string | string[];
    verified?: string | string[];
    invite_token?: string | string[];
    account_deleted?: string | string[];
    mode?: string | string[];
  }>;
};

export default async function Page({ searchParams }: PageProps) {
  const params = searchParams ? await searchParams : {};
  const resetToken =
    typeof params.reset_token === 'string' ? params.reset_token : '';
  const verifyToken =
    typeof params.verify_email_token === 'string' ? params.verify_email_token : '';
  const resetDone = params.reset === 'done';
  const verifiedDone = params.verified === 'done';
  const inviteToken =
    typeof params.invite_token === 'string' ? params.invite_token : '';
  const accountDeleted = params.account_deleted === '1';
  const signInRequested = params.mode === 'signin';
  const env = await loadAccountEnvironment();
  const siteKey = turnstileSiteKey(env);
  // A visitor without a session cookie is signed out. Render the landing page on
  // the server for them so crawlers get the heading and copy without JavaScript.
  const hasSession = Boolean((await cookies()).get(sessionCookieName())?.value.trim());
  return (
    <ForgePilotPlatformPage
      resetToken={resetToken}
      resetDone={resetDone}
      verifyToken={verifyToken}
      verifiedDone={verifiedDone}
      inviteToken={inviteToken}
      accountDeleted={accountDeleted}
      signInRequested={signInRequested}
      turnstileSiteKey={siteKey}
      initialSignedOut={!hasSession}
    />
  );
}
