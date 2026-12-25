import { NextResponse } from 'next/server';
import {
  APP_SETTINGS_KEY_ENV,
  APP_SETTINGS_MAX_COUNT,
  APP_SETTING_VALUE_MAX_LENGTH,
  AppSettingsError,
  appSettingNameProblem,
  deleteAppSetting,
  listAppSettings,
  resolveAppSettingsKeyAsync,
  saveAppSetting,
} from '@/lib/forgepilot/app-settings';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { getProjectById, recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

type Authorized =
  | { ok: false; response: NextResponse }
  | { ok: true; user: SessionUser };

function settingsFailure(
  status: number,
  error: string,
  code?: string
): NextResponse {
  return NextResponse.json(
    { error, ...(code ? { code } : {}) },
    { status, headers: RESPONSE_HEADERS }
  );
}

async function authorize(
  request: Request,
  options: { write: boolean }
): Promise<Authorized> {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return {
      ok: false,
      response: settingsFailure(
        401,
        options.write
          ? 'Sign in to manage app settings.'
          : 'Sign in to view app settings.',
        'unauthenticated'
      ),
    };
  }
  if (options.write && !canWrite(user.role)) {
    return {
      ok: false,
      response: settingsFailure(
        403,
        'This account has read-only access to the workspace.',
        'forbidden'
      ),
    };
  }
  return { ok: true, user };
}

/**
 * Lists the saved settings and secret key names for one app. Non-secret
 * settings include their value for workspace members; secret key values are
 * never returned to any browser.
 */
export async function GET(request: Request) {
  const auth = await authorize(request, { write: false });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const projectId = (url.searchParams.get('projectId') ?? '').trim();
  if (!projectId) {
    return settingsFailure(
      400,
      'A project id is required to list app settings.',
      'invalid_project'
    );
  }

  try {
    const project = await getProjectById(projectId, auth.user.workspaceId);
    if (!project) {
      return settingsFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }
    const resolved = await resolveAppSettingsKeyAsync();
    const settings = await listAppSettings(
      auth.user.workspaceId,
      projectId,
      resolved.key || null,
      resolved.oldKey
    );
    return NextResponse.json(
      {
        ok: true,
        projectId,
        configured: !resolved.error,
        ...(resolved.error ? { configError: resolved.error } : {}),
        ...(resolved.oldKeyError
          ? { oldKeyError: resolved.oldKeyError }
          : {}),
        keyEnvName: APP_SETTINGS_KEY_ENV,
        settings,
        limits: {
          maxCount: APP_SETTINGS_MAX_COUNT,
          maxValueLength: APP_SETTING_VALUE_MAX_LENGTH,
        },
      },
      { headers: RESPONSE_HEADERS }
    );
  } catch (error) {
    logError('deploy.app_settings_list_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return settingsFailure(
      503,
      'Could not read app settings. Retry once the database is reachable.',
      'settings_unavailable'
    );
  }
}

/**
 * Adds or updates one encrypted setting or secret key. A missing value on an
 * existing entry keeps the saved value, so an edit can change the name or the
 * visibility kind without sending a stored secret back to the browser.
 */
export async function POST(request: Request) {
  const auth = await authorize(request, { write: true });
  if (!auth.ok) return auth.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return settingsFailure(400, 'Request body must be valid JSON.', 'invalid_json');
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return settingsFailure(400, 'Request body must be a JSON object.', 'invalid_json');
  }
  const body = payload as Record<string, unknown>;
  const projectId =
    typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!projectId) {
    return settingsFailure(
      400,
      'A saved project id is required to save an app setting.',
      'invalid_project'
    );
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const hasValue = Object.prototype.hasOwnProperty.call(body, 'value');

  try {
    const project = await getProjectById(projectId, auth.user.workspaceId);
    if (!project) {
      return settingsFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }
    const resolved = await resolveAppSettingsKeyAsync();
    if (resolved.error) {
      return settingsFailure(503, resolved.error, 'settings_not_configured');
    }
    // saveAppSetting validates the name, kind and value, so this route and
    // direct callers share one set of checks and error messages.
    const saved = await saveAppSetting({
      workspaceId: auth.user.workspaceId,
      projectId,
      name,
      kind: body.kind as string,
      ...(hasValue ? { value: body.value as string } : {}),
      createdBy: auth.user.id,
      encryptionKey: resolved.key,
      fallbackEncryptionKey: resolved.oldKey,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.app_setting_saved',
        `${saved.kind === 'secret' ? 'Secret key' : 'Setting'} ${saved.name} saved for ${project.name}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.app_setting_save_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        projectId,
        name: saved.name,
      });
    }

    const label = saved.kind === 'secret' ? 'Secret key' : 'Setting';
    return NextResponse.json(
      {
        ok: true,
        setting: saved,
        message: `${label} ${saved.name} saved. Published API routes read it as process.env.${saved.name} on their next request.`,
        auditRecorded,
      },
      { headers: RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof AppSettingsError) {
      return settingsFailure(error.status, error.message, error.code);
    }
    logError('deploy.app_setting_save_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return settingsFailure(
      503,
      'Could not save the app setting. Retry once the database is reachable.',
      'settings_unavailable'
    );
  }
}

/** Removes one saved setting or secret key without needing to decrypt it. */
export async function DELETE(request: Request) {
  const auth = await authorize(request, { write: true });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const projectId = (url.searchParams.get('projectId') ?? '').trim();
  const name = (url.searchParams.get('name') ?? '').trim();
  if (!projectId) {
    return settingsFailure(
      400,
      'A project id is required to remove an app setting.',
      'invalid_project'
    );
  }
  const nameProblem = appSettingNameProblem(name);
  if (nameProblem) {
    return settingsFailure(400, nameProblem, 'invalid_name');
  }

  try {
    const project = await getProjectById(projectId, auth.user.workspaceId);
    if (!project) {
      return settingsFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }
    const deleted = await deleteAppSetting({
      workspaceId: auth.user.workspaceId,
      projectId,
      name,
    });

    let auditRecorded = true;
    if (deleted) {
      try {
        await recordAudit(
          auth.user.workspaceId,
          auth.user.id,
          'deploy.app_setting_deleted',
          `${name} removed from ${project.name}`
        );
      } catch (error) {
        auditRecorded = false;
        logError('deploy.app_setting_delete_audit_failed', error, {
          workspaceId: auth.user.workspaceId,
          projectId,
          name,
        });
      }
    }

    return NextResponse.json(
      {
        ok: true,
        name,
        deleted,
        message: deleted
          ? `${name} removed. Published apps stop receiving it on their next API request.`
          : `${name} was already removed.`,
        auditRecorded,
      },
      { headers: RESPONSE_HEADERS }
    );
  } catch (error) {
    logError('deploy.app_setting_delete_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
      name,
    });
    return settingsFailure(
      503,
      'Could not remove the app setting. Retry once the database is reachable.',
      'settings_unavailable'
    );
  }
}
