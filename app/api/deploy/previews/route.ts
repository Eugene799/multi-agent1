import { NextResponse } from 'next/server';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { resolveCloudflareCredentials } from '@/lib/forgepilot/deploy-credentials';
import { deleteBuildPreview, listBuildPreviews } from '@/lib/forgepilot/deploy-publish';
import { recordAudit } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

type Authorized =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      user: { id: string; workspaceId: string };
      credentials: { token: string; accountId: string };
    };

/** Publishing reaches Cloudflare with the server's token, so both verbs need a
 * signed-in member of the workspace that may write. */
async function authorize(request: Request): Promise<Authorized> {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Sign in to manage published previews.', code: 'unauthenticated' },
        { status: 401 }
      ),
    };
  }
  if (!canWrite(user.role)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'This account has read-only access to the workspace.',
          code: 'forbidden',
        },
        { status: 403 }
      ),
    };
  }
  const credentials = resolveCloudflareCredentials();
  if (!credentials.configured || !credentials.accountId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: credentials.configured
            ? 'CLOUDFLARE_ACCOUNT_ID is not configured in the project settings.'
            : 'CLOUDFLARE_API_TOKEN is not configured in the project settings.',
          code: 'missing_credentials',
        },
        { status: 503 }
      ),
    };
  }
  return {
    ok: true,
    user: { id: user.id, workspaceId: user.workspaceId },
    credentials: { token: credentials.token, accountId: credentials.accountId },
  };
}

export async function GET(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return auth.response;

  const listed = await listBuildPreviews(auth.credentials);
  if (!listed.ok) {
    return NextResponse.json(
      { error: listed.detail, code: 'cloudflare_list_failed' },
      { status: 502 }
    );
  }
  return NextResponse.json({ workers: listed.workers, detail: listed.detail });
}

export async function DELETE(request: Request) {
  const auth = await authorize(request);
  if (!auth.ok) return auth.response;

  let name = '';
  try {
    const body = (await request.json()) as { workerName?: string };
    name = typeof body.workerName === 'string' ? body.workerName.trim() : '';
  } catch {
    // A body is required; an empty one fails the name check below.
  }
  if (!name) {
    return NextResponse.json(
      { error: 'A workerName is required to delete a preview.', code: 'invalid_request' },
      { status: 400 }
    );
  }

  const result = await deleteBuildPreview(name, auth.credentials);
  if (!result.deleted) {
    // A name this platform never published is a caller error, not an outage.
    const refused = /not a preview Worker/.test(result.detail);
    return NextResponse.json(
      { error: result.detail, code: refused ? 'not_a_preview_worker' : 'cloudflare_delete_failed' },
      { status: refused ? 400 : 502 }
    );
  }

  try {
    await recordAudit(
      auth.user.workspaceId,
      auth.user.id,
      'deploy.preview_deleted',
      result.detail
    );
  } catch (error) {
    logError('deploy.preview_delete_audit_failed', error, {
      workspaceId: auth.user.workspaceId,
    });
  }

  return NextResponse.json({ deleted: true, workerName: name, message: result.detail });
}
