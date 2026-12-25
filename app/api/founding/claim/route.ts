import { NextResponse } from 'next/server';
import {
  appSettingValueProblem,
  deleteAppSetting,
  resolveAppSettingsKeyAsync,
  saveAppSetting,
} from '@/lib/forgepilot/app-settings';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from '@/lib/forgepilot/auth';
import { INITIAL_AGENTS, PLATFORM_CONFIG } from '@/lib/forgepilot/config';
import {
  alignFoundingTasks,
  buildFoundingProjectFiles,
} from '@/lib/forgepilot/founding-app-files';
import {
  completeFoundingClaim,
  releaseFoundingClaim,
  reserveFoundingClaim,
} from '@/lib/forgepilot/founding-claims';
import {
  FOUNDING_APP_LIMIT,
  foundingAppById,
  type FoundingAppBlueprint,
} from '@/lib/forgepilot/founding-hundred';
import { foundingSpecFor } from '@/lib/forgepilot/founding-app-specs';
import { createBuildProject } from '@/lib/forgepilot/engine';
import { logError } from '@/lib/forgepilot/logger';
import { workspaceHasActivePaidPlan } from '@/lib/forgepilot/billing';
import {
  readPlatformState,
  recordAudit,
  writePlatformState,
} from '@/lib/forgepilot/store';
import type { BuildProject } from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {}
): NextResponse {
  return NextResponse.json(
    { error, code, ...extra },
    { status, headers: RESPONSE_HEADERS }
  );
}

function readByokKeys(
  app: FoundingAppBlueprint,
  raw: unknown
): { ok: true; keys: Record<string, string> } | { ok: false; response: NextResponse } {
  if (!isRecord(raw)) {
    return {
      ok: false,
      response: failure(
        400,
        'byok_keys_required',
        'Bring your own key for each integration this app uses.',
        { requiredKeys: app.integrations.map((integration) => integration.envVar) }
      ),
    };
  }

  const keys: Record<string, string> = {};
  const missingKeys: string[] = [];
  for (const integration of app.integrations) {
    const rawValue = raw[integration.envVar];
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!value) {
      missingKeys.push(integration.envVar);
      continue;
    }
    const problem = appSettingValueProblem(value);
    if (problem) {
      return {
        ok: false,
        response: failure(
          400,
          'invalid_byok_key',
          `${integration.envVar}: ${problem}`,
          { key: integration.envVar }
        ),
      };
    }
    keys[integration.envVar] = value;
  }

  if (missingKeys.length > 0) {
    return {
      ok: false,
      response: failure(
        400,
        'byok_keys_required',
        `Bring your own key for: ${missingKeys.join(', ')}.`,
        { missingKeys }
      ),
    };
  }
  return { ok: true, keys };
}

async function releaseQuietly(userId: string, context: Record<string, unknown>): Promise<void> {
  try {
    await releaseFoundingClaim(userId);
  } catch (error) {
    logError('founding.release_failed', error, context);
  }
}

/**
 * Builds one free Founding 100 app for a subscriber with no paid plan or build
 * credit. The subscriber must provide their own keys for every integration;
 * the keys are saved as encrypted app secrets and never enter the project
 * files, response body, or audit log.
 */
export async function POST(request: Request) {
  const user: SessionUser | null = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return failure(401, 'unauthenticated', 'Sign in to claim a free Founding 100 app.');
  }
  if (!canWrite(user.role)) {
    return failure(
      403,
      'forbidden',
      'This account has read-only access to the workspace.'
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, 'invalid_json', 'Request body must be valid JSON.');
  }
  if (!isRecord(body)) {
    return failure(400, 'invalid_body', 'Request body must be a JSON object.');
  }

  const appId = typeof body.appId === 'string' ? body.appId.trim() : '';
  const app = foundingAppById(appId);
  if (!app) {
    return failure(
      404,
      'unknown_app',
      'Choose one of the 100 apps in the Founding 100 catalog.'
    );
  }

  const keyResult = readByokKeys(app, body.keys);
  if (!keyResult.ok) return keyResult.response;

  try {
    if (!(await workspaceHasActivePaidPlan(user.workspaceId))) {
      return failure(
        402,
        'paid_subscription_required',
        'Subscribe to any paid plan before claiming your one free Founding 100 app.'
      );
    }
  } catch (error) {
    logError('founding.billing_check_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return failure(
      503,
      'billing_status_unavailable',
      'Could not verify your subscription. Please retry.'
    );
  }

  let encryptionKey = '';
  try {
    const resolved = await resolveAppSettingsKeyAsync();
    if (resolved.error) {
      return failure(
        503,
        'byok_storage_not_configured',
        'Bring-your-own-key storage is not ready on this server. Ask the operator to set FORGEPILOT_APP_SECRETS_KEY.'
      );
    }
    encryptionKey = resolved.key;
  } catch (error) {
    logError('founding.byok_key_check_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return failure(
      503,
      'byok_storage_unavailable',
      'Could not check bring-your-own-key storage. Please retry.'
    );
  }

  let reservation;
  try {
    reservation = await reserveFoundingClaim({
      userId: user.id,
      workspaceId: user.workspaceId,
      appId: app.id,
      limit: FOUNDING_APP_LIMIT,
    });
  } catch (error) {
    logError('founding.reserve_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
      appId: app.id,
    });
    return failure(
      503,
      'founding_unavailable',
      'Could not reserve a free app slot. Please retry.'
    );
  }

  if (!reservation.ok) {
    if (reservation.reason === 'already_claimed') {
      return failure(
        409,
        'already_claimed',
        'This account already claimed its one free Founding 100 app.',
        reservation.claim
          ? {
              claim: {
                slot: reservation.claim.slot,
                appId: reservation.claim.appId,
                status: reservation.claim.status,
                projectId: reservation.claim.projectId,
              },
            }
          : {}
      );
    }
    if (reservation.reason === 'app_claimed') {
      return failure(
        409,
        'app_claimed',
        'Another subscriber already claimed this app. Choose a different app.'
      );
    }
    return failure(
      409,
      'limit_reached',
      'All 100 free Founding 100 apps are claimed.'
    );
  }

  const claim = reservation.claim;
  const context = {
    workspaceId: user.workspaceId,
    userId: user.id,
    appId: app.id,
    slot: claim.slot,
  };
  const projectId = `proj-founder-${claim.slot}-${Date.now().toString(36)}`;
  const spec = foundingSpecFor(app.id);
  if (!spec) {
    await releaseQuietly(user.id, context);
    logError('founding.spec_missing', new Error(`No spec for ${app.id}`), context);
    return failure(
      503,
      'build_failed',
      'Could not build your free app. The free slot was released; please try again.'
    );
  }
  let project: BuildProject;
  try {
    // Founding 100 apps use the deterministic domain generator, not a model.
    // Each claim gets a verified app with its own fields, records, standalone
    // styles and server-side BYOK action and status routes, so no two
    // delivered apps are the same.
    const foundingFiles = buildFoundingProjectFiles(app);
    project = createBuildProject({
      id: projectId,
      name: app.name,
      prompt: app.prompt,
      projectType: app.projectType,
      profile: 'quick',
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      agentsCatalog: INITIAL_AGENTS,
      generatedFiles: foundingFiles,
    });
    alignFoundingTasks(project, app, spec);
    project.generationSource = 'deterministic-fallback';
    project.generationNote = `Built by the ForgePilot Founding 100 generator as a ${spec.archetype} workspace for ${spec.plural}, with ${app.integrations.length} server-side BYOK provider action${
      app.integrations.length === 1 ? '' : 's'
    }.`;
    project.logs.unshift({
      id: `log-founding-build-${projectId}`,
      timestamp: project.createdAt,
      level: 'success',
      agentId: 'frontend-engineer',
      message: `Built the ${app.name} ${spec.archetype} workspace with its own fields, sample ${spec.plural}, server action route and server-side BYOK provider actions.`,
      durationMs: 0,
    });
  } catch (error) {
    await releaseQuietly(user.id, context);
    logError('founding.build_failed', error, context);
    return failure(
      503,
      'build_failed',
      'Could not build your free app. The free slot was released; please try again.'
    );
  }

  const savedSettingNames: string[] = [];
  let projectSaved = false;
  try {
    for (const integration of app.integrations) {
      await saveAppSetting({
        workspaceId: user.workspaceId,
        projectId: project.id,
        name: integration.envVar,
        kind: 'secret',
        value: keyResult.keys[integration.envVar],
        createdBy: user.id,
        encryptionKey,
      });
      savedSettingNames.push(integration.envVar);
    }

    const state = await readPlatformState(user.workspaceId);
    await writePlatformState(user.workspaceId, {
      ...state,
      projects: [project, ...state.projects.filter((item) => item.id !== project.id)],
    });
    projectSaved = true;

    const completed = await completeFoundingClaim(user.id, project.id);
    if (!completed) {
      throw new Error('The reserved Founding 100 claim could not be completed.');
    }
  } catch (error) {
    if (projectSaved) {
      // Do not leave a saved app behind with no claim and no keys when the
      // final claim update fails.
      try {
        const latest = await readPlatformState(user.workspaceId);
        await writePlatformState(user.workspaceId, {
          ...latest,
          projects: latest.projects.filter((item) => item.id !== project.id),
          removedProjectIds: [project.id],
        });
      } catch (rollbackError) {
        logError('founding.rollback_failed', rollbackError, context);
      }
    }
    for (const name of savedSettingNames) {
      try {
        await deleteAppSetting({
          workspaceId: user.workspaceId,
          projectId: project.id,
          name,
        });
      } catch (cleanupError) {
        logError('founding.cleanup_failed', cleanupError, { ...context, name });
      }
    }
    await releaseQuietly(user.id, context);
    logError('founding.save_failed', error, context);
    return failure(
      503,
      'save_failed',
      'Could not save your free app and keys. The free slot was released; please try again.'
    );
  }

  try {
    await recordAudit(
      user.workspaceId,
      user.id,
      'founding.app_claimed',
      `Founding 100 slot ${claim.slot}: ${app.name} built with BYOK keys ${app.integrations
        .map((integration) => integration.envVar)
        .join(', ')}`
    );
  } catch (error) {
    // The app is already saved and the claim is complete; a failed audit line
    // must not turn a delivered app into an error.
    logError('founding.audit_failed', error, context);
  }

  const providerList = app.integrations.map((integration) => integration.label).join(' and ');
  const keyWord = app.integrations.length === 1 ? 'key' : 'keys';
  return NextResponse.json(
    {
      ok: true,
      claim: {
        slot: claim.slot,
        appId: app.id,
        appName: app.name,
        status: 'ready',
        projectId: project.id,
        claimedAt: claim.claimedAt,
      },
      app: {
        id: app.id,
        name: app.name,
        category: app.category,
        tagline: app.tagline,
        integrations: app.integrations,
      },
      project,
      message: `${app.name} is ready. ForgePilot built your ${spec.archetype} workspace, and your ${providerList} ${keyWord} ${
        app.integrations.length === 1 ? 'is' : 'are'
      } saved as encrypted app secret${app.integrations.length === 1 ? '' : 's'}.`,
    },
    { status: 201, headers: RESPONSE_HEADERS }
  );
}
