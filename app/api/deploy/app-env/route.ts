import { NextResponse } from 'next/server';
import {
  AppSettingsError,
  PUBLISHED_APP_ENV_TOKEN_HEADER,
  isPublishedAppEnvAllowedRequest,
  readAppSettingsForRuntime,
  resolveAppSettingsKeyAsync,
  verifyPublishedAppEnvToken,
} from '@/lib/forgepilot/app-settings';
import { loadAccountEnvironment } from '@/lib/forgepilot/account-email';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

/**
 * Returns the decrypted settings and secret keys for one published app's
 * server-side API runtime. A published Worker calls this route over its
 * PLATFORM service binding with a token signed from the app settings key and
 * the project id, so no browser or other app can read the values. The
 * internal service-binding host is accepted, and so is the configured public
 * APP_URL origin for Workers deployed to a user's own Cloudflare account
 * through Composio (which have no PLATFORM binding). Other public hosts are
 * refused before the token is checked. The values are fetched for each API
 * request and are never written into the uploaded Worker script or release
 * metadata.
 */
export async function POST(request: Request) {
  const env = await loadAccountEnvironment();
  if (!isPublishedAppEnvAllowedRequest(request, env)) {
    return NextResponse.json(
      { error: 'This route is available only to published apps.' },
      { status: 403, headers: RESPONSE_HEADERS }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.' },
      { status: 400, headers: RESPONSE_HEADERS }
    );
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body)
  ) {
    return NextResponse.json(
      { error: 'Request body must be a JSON object.' },
      { status: 400, headers: RESPONSE_HEADERS }
    );
  }
  const projectId =
    typeof (body as { projectId?: unknown }).projectId === 'string'
      ? (body as { projectId: string }).projectId.trim()
      : '';
  if (
    !projectId ||
    projectId.length > 100 ||
    /[\u0000-\u001f\u007f]/.test(projectId)
  ) {
    return NextResponse.json(
      { error: 'A valid projectId is required.' },
      { status: 400, headers: RESPONSE_HEADERS }
    );
  }

  const resolved = await resolveAppSettingsKeyAsync();
  if (resolved.error) {
    return NextResponse.json(
      { error: resolved.error },
      { status: 503, headers: RESPONSE_HEADERS }
    );
  }
  const token = request.headers.get(PUBLISHED_APP_ENV_TOKEN_HEADER) ?? '';
  if (
    !verifyPublishedAppEnvToken(
      projectId,
      token,
      resolved.key,
      resolved.oldKey
    )
  ) {
    return NextResponse.json(
      { error: 'The app environment token is not valid.' },
      { status: 401, headers: RESPONSE_HEADERS }
    );
  }

  try {
    const env = await readAppSettingsForRuntime(
      projectId,
      resolved.key,
      resolved.oldKey
    );
    return NextResponse.json(
      { ok: true, env },
      { headers: RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof AppSettingsError) {
      logError('deploy.app_env_unreadable', error, {
        projectId,
        code: error.code,
      });
      return NextResponse.json(
        { error: error.message },
        { status: error.status, headers: RESPONSE_HEADERS }
      );
    }
    logError('deploy.app_env_read_failed', error, { projectId });
    return NextResponse.json(
      { error: 'Could not read the app settings.' },
      { status: 503, headers: RESPONSE_HEADERS }
    );
  }
}
