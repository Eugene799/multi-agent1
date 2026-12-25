import { NextResponse } from 'next/server';

import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { DmarcParseError, MAX_DMARC_MESSAGE_BYTES } from '@/lib/forgepilot/dmarc';
import { ingestDmarcFile } from '@/lib/forgepilot/dmarc-store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Imports one uploaded DMARC report file (.eml, .xml, .xml.gz, or .zip). */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to import DMARC reports.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'This account has read-only access to the workspace.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: 'Send the report as a file upload.', code: 'invalid_form' },
      { status: 400 }
    );
  }
  const file = form.get('file');
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: 'Choose a DMARC report file first.', code: 'file_missing' },
      { status: 400 }
    );
  }
  if (file.size > MAX_DMARC_MESSAGE_BYTES) {
    return NextResponse.json(
      { error: 'The file is larger than the 10 MB DMARC limit.', code: 'file_too_large' },
      { status: 413 }
    );
  }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await ingestDmarcFile(file.name || 'upload', bytes, {
      source: 'upload',
      fromAddress: user.email,
      subject: file.name || null,
      receivedAt: new Date().toISOString(),
    });
    if (result.total === 0) {
      return NextResponse.json(
        { ...result, error: 'No DMARC report was found in this file.', code: 'report_not_found' },
        { status: 422 }
      );
    }
    if (result.stored === 0 && result.duplicates === 0 && result.ignored === 0) {
      return NextResponse.json(
        {
          ...result,
          error: result.errors[0] ?? 'The DMARC report could not be read.',
          code: 'report_invalid',
        },
        { status: 422 }
      );
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof DmarcParseError) {
      return NextResponse.json(
        { error: error.message, code: 'report_invalid' },
        { status: 400 }
      );
    }
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('dmarc.import_failed', error, { filename: file.name });
    return NextResponse.json(
      { error: 'Could not import the DMARC report right now.', code: 'dmarc_import_failed' },
      { status: 500 }
    );
  }
}
