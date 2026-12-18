import { NextResponse } from 'next/server';
import { verifyEmailWithToken } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const INVALID_VERIFICATION_MESSAGE =
  'This verification link is invalid or has expired. Request a new link.';

export async function POST(request: Request) {
  let body: { token?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const verified = await verifyEmailWithToken(String(body.token ?? ''));
    if (!verified) {
      return NextResponse.json(
        { error: INVALID_VERIFICATION_MESSAGE, code: 'invalid_verification_token' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      { ok: true, message: 'Email verified. You can sign in now.' },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('auth.email_verification_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        {
          error:
            'Email verification is unavailable until DATABASE_URL is configured for this Cloudflare Worker.',
          code: 'database_not_configured',
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: 'Could not verify the email address. Please retry.' },
      { status: 503 }
    );
  }
}
