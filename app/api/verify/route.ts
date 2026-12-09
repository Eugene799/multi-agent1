import { NextResponse } from 'next/server';

import { logError } from '@/lib/forgepilot/logger';
import { sandboxMatchesFiles } from '@/lib/forgepilot/sandbox-verify';
import { readPlatformState } from '@/lib/forgepilot/store';
import { verifyAuth, verifyWorkspace } from '@/lib/forgepilot/verify-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Builds whose saved sandbox result is missing or no longer fits their files. */
export async function GET(request: Request) {
  const auth = verifyAuth(request);
  if (auth === 'missing') {
    return NextResponse.json(
      {
        error:
          'Set FORGEPILOT_VERIFY_TOKEN as a Worker secret so the CI runner can read the queue.',
        code: 'verify_token_missing',
      },
      { status: 503 }
    );
  }
  if (auth === 'denied') {
    return NextResponse.json({ error: 'Not authorized.', code: 'unauthorized' }, { status: 401 });
  }

  try {
    const state = await readPlatformState(verifyWorkspace(request));
    const pending = state.projects
      .filter(
        (project) =>
          !project.sandboxVerification ||
          !sandboxMatchesFiles(project.files, project.sandboxVerification)
      )
      .map((project) => ({
        id: project.id,
        name: project.name,
        files: project.files.length,
      }));

    return NextResponse.json({ pending }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logError('verify.queue_failed', error, {});
    return NextResponse.json({ error: 'Could not read the queue.' }, { status: 503 });
  }
}
