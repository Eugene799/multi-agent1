import { NextResponse } from 'next/server';

import {
  BUILD_FEEDBACK_MAX_CHARS,
  BUILD_PROFILES,
  BUILD_PROMPT_MAX_CHARS,
  INITIAL_AGENTS,
  PLATFORM_CONFIG,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
import { buildFailedAlert, sendAlert } from '@/lib/forgepilot/alerts';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  getEffectivePlan,
  isTestStripeKey,
  loadBillingConfig,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  consumeBuildCredit,
  recordBuildCreditCharge,
  refundBuildCredit,
} from '@/lib/forgepilot/credits';
import { isEmailSuppressed } from '@/lib/forgepilot/email-delivery';
import { resolveAgentSettings } from '@/lib/forgepilot/agent-settings';
import { logError, logWarn } from '@/lib/forgepilot/logger';
import { isWorkspacePlatformAdmin } from '@/lib/forgepilot/platform-admin';
import {
  createBuildProjectWithModel,
  improveBuildProjectWithModel,
} from '@/lib/forgepilot/model-build';
import { getProjectById } from '@/lib/forgepilot/store';
import type {
  AgentDefinition,
  BuildProfileId,
  BuildProject,
  ProjectType,
} from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ACCEPTED_FIELDS = [
  'id',
  'name',
  'prompt',
  'feedback',
  'projectType',
  'profile',
  'concurrencyLimit',
  'agentModels',
  'agentPrompts',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function invalid(code: string, message: string, details?: unknown) {
  return NextResponse.json(
    { error: { code, message, ...(details === undefined ? {} : { details }) } },
    { status: 400 }
  );
}

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in to start a build.' } },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: { code: 'forbidden', message: 'This account has read-only access to the workspace.' } },
      { status: 403 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return invalid('invalid_json', 'Request body must be valid JSON.');
  }

  if (!isRecord(rawBody)) {
    return invalid('invalid_body', 'Request body must be a JSON object.');
  }

  const unknownFields = Object.keys(rawBody).filter((key) => !ACCEPTED_FIELDS.includes(key));
  if (unknownFields.length > 0) {
    return invalid('unknown_field', 'Request body contains fields this endpoint does not accept.', {
      unknownFields,
      acceptedFields: ACCEPTED_FIELDS,
    });
  }

  const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : '';
  if (name.length < 3 || name.length > 120) {
    return invalid('invalid_name', '"name" must be 3-120 characters.');
  }

  const prompt = typeof rawBody.prompt === 'string' ? rawBody.prompt.trim() : '';
  if (prompt.length < 12 || prompt.length > BUILD_PROMPT_MAX_CHARS) {
    return invalid(
      'invalid_prompt',
      `"prompt" must be 12-${BUILD_PROMPT_MAX_CHARS} characters.`
    );
  }

  const feedbackRaw = rawBody.feedback;
  if (feedbackRaw !== undefined && typeof feedbackRaw !== 'string') {
    return invalid('invalid_feedback', '"feedback" must be a string.');
  }
  const feedback = typeof feedbackRaw === 'string' ? feedbackRaw.trim() : '';
  if (feedback.length > BUILD_FEEDBACK_MAX_CHARS) {
    return invalid(
      'invalid_feedback',
      `"feedback" must be at most ${BUILD_FEEDBACK_MAX_CHARS} characters.`
    );
  }

  const projectType = rawBody.projectType;
  if (typeof projectType !== 'string' || !hasOwn(PROJECT_TYPE_CATALOG, projectType)) {
    return invalid('invalid_project_type', '"projectType" must be a known project type.');
  }

  const profile = rawBody.profile;
  if (typeof profile !== 'string' || !hasOwn(BUILD_PROFILES, profile)) {
    return invalid('invalid_profile', '"profile" must be quick, standard or advanced.');
  }

  const concurrencyLimit = rawBody.concurrencyLimit;
  if (
    typeof concurrencyLimit !== 'number' ||
    !Number.isInteger(concurrencyLimit) ||
    concurrencyLimit < 1 ||
    concurrencyLimit > PLATFORM_CONFIG.maxConcurrency
  ) {
    return invalid(
      'invalid_concurrency',
      `"concurrencyLimit" must be an integer between 1 and ${PLATFORM_CONFIG.maxConcurrency}.`
    );
  }

  const requestedId = typeof rawBody.id === 'string' ? rawBody.id.trim() : '';
  const id =
    requestedId.length > 0 && requestedId.length <= 100
      ? requestedId
      : `proj-${Date.now().toString(36)}`;

  const agentsCatalog = resolveAgentSettings(
    INITIAL_AGENTS,
    rawBody.agentModels,
    rawBody.agentPrompts
  );
  if (!agentsCatalog) {
    return invalid(
      'invalid_agent_models',
      '"agentModels" must map known agent ids to model names of at most 200 characters, and "agentPrompts" to prompts of at most 12000 characters.'
    );
  }

  // A saved project with this id is improved in place: the model patches only
  // the files it changes and the rest of the imported or existing project is
  // kept. A new build uses a fresh id that is not saved yet.
  let existingProject = null;
  if (requestedId.length > 0) {
    try {
      existingProject = await getProjectById(id, user.workspaceId);
    } catch (error) {
      logError('build.project_lookup_failed', error, {
        workspaceId: user.workspaceId,
        userId: user.id,
      });
      return NextResponse.json(
        {
          error: {
            code: 'build_unavailable',
            message: 'Could not load the project to improve. Please retry.',
          },
        },
        { status: 503 }
      );
    }
  }

  // Platform owner workspaces have complimentary access: no plan or credit
  // check and no credit is spent. Every other workspace needs an active plan
  // and one credit for each model-backed build.
  let complimentaryWorkspace: boolean;
  try {
    const { env } = await loadBillingConfig();
    complimentaryWorkspace = await isWorkspacePlatformAdmin(user.workspaceId, env);
  } catch (error) {
    logError('build.admin_access_check_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      {
        error: {
          code: 'build_unavailable',
          message: 'Could not check this workspace access. Please retry.',
        },
      },
      { status: 503 }
    );
  }

  let chargedCredit: { livemode: boolean; spentFrom: 'plan' | 'pack' } | null = null;
  const refundChargedCredit = async () => {
    if (!chargedCredit) return;
    const charge = chargedCredit;
    chargedCredit = null;
    try {
      await refundBuildCredit(user.workspaceId, charge.livemode, charge.spentFrom);
    } catch (error) {
      logError('build.credit_refund_failed', error, {
        workspaceId: user.workspaceId,
        userId: user.id,
      });
    }
  };
  // A successful model build keeps the credit charge so a later failed save
  // or sandbox verification can refund it once. A model build that is already
  // failed records its charge and refund together in one transaction.
  const recordChargedModelBuild = async (project: BuildProject) => {
    if (!chargedCredit) return;
    const charge = chargedCredit;
    await recordBuildCreditCharge(
      user.workspaceId,
      project.id,
      charge.livemode,
      charge.spentFrom,
      { refundImmediately: project.status === 'failed' }
    );
    chargedCredit = null;
  };

  if (!complimentaryWorkspace) {
    let testModeBlocked = false;
    try {
      const { config, env } = await loadBillingConfig();
      testModeBlocked = testBillingBlockedForRequest(config, request.url);
      const plan = await getEffectivePlan(user.workspaceId, { config, testModeBlocked, env });
      if (plan === 'free') {
        logWarn('build.plan_required', {
          workspaceId: user.workspaceId,
          userId: user.id,
          testModeBlocked,
        });
        return NextResponse.json(
          {
            error: {
              code: 'plan_required',
              message: testModeBlocked
                ? 'Paid plans are off while the live site uses a Stripe test key. Set a live Stripe key before starting builds.'
                : 'This workspace has no active plan. Choose a plan in Settings to start builds.',
              details: { credits: 0 },
            },
          },
          { status: 402, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const livemode = !isTestStripeKey(config.secretKey);
      const credit = await consumeBuildCredit(user.workspaceId, livemode);
      if (credit.allowed) {
        chargedCredit = { livemode, spentFrom: credit.spentFrom ?? 'plan' };
      }
      if (!credit.allowed) {
        logWarn('build.credits_exhausted', {
          workspaceId: user.workspaceId,
          userId: user.id,
          plan,
        });
        return NextResponse.json(
          {
            error: {
              code: 'credits_exhausted',
              message:
                'This workspace has no build credits left. Buy a credit pack in Settings to keep building.',
              details: { credits: 0, plan },
            },
          },
          { status: 402, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    } catch (error) {
      logError('build.credits_failed', error, {
        workspaceId: user.workspaceId,
        userId: user.id,
      });
      return NextResponse.json(
        {
          error: {
            code: 'build_unavailable',
            message: 'Could not check this workspace build credits. Please retry.',
          },
        },
        { status: 503 }
      );
    }
  }

  try {
    if (existingProject) {
      const { project, improvedFilePaths } = await improveBuildProjectWithModel({
        existingProject,
        id,
        name,
        prompt,
        feedback: feedback || undefined,
        projectType: projectType as ProjectType,
        profile: profile as BuildProfileId,
        concurrencyLimit,
        agentsCatalog,
      });

      // Without a model the improvement is a no-op, so give the credit back.
      if (project.generationSource !== 'model') {
        await refundChargedCredit();
      } else {
        await recordChargedModelBuild(project);
      }

      return NextResponse.json(
        {
          project,
          improved: improvedFilePaths.length > 0,
          improvedFilePaths,
          generationSource: project.generationSource ?? 'deterministic-fallback',
          generationModel: project.generationModel ?? null,
          generationNote: project.generationNote ?? null,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const project = await createBuildProjectWithModel({
      id,
      name,
      prompt,
      feedback: feedback || undefined,
      projectType: projectType as ProjectType,
      profile: profile as BuildProfileId,
      concurrencyLimit,
      agentsCatalog,
    });

    // Only a model-backed build costs one credit. Any non-model fallback
    // gives the charged credit back, including project types other than
    // full-stack; full-stack still refuses the template fallback below.
    if (project.generationSource !== 'model') {
      await refundChargedCredit();
      if (projectType === 'fullstack-web-app') {
        return NextResponse.json(
          {
            error: {
              code: 'fullstack_generation_unavailable',
              message: project.generationNote ?? 'AI generation did not return a runnable full-stack app.',
            },
          },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    } else {
      await recordChargedModelBuild(project);
    }

    return NextResponse.json(
      {
        project,
        improved: true,
        generationSource: project.generationSource ?? 'deterministic-fallback',
        generationModel: project.generationModel ?? null,
        generationNote: project.generationNote ?? null,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    await refundChargedCredit();
    logError('build.failed', error, { workspaceId: user.workspaceId, userId: user.id });
    // A failed build is rare and the person waits for it, so it is worth a
    // mail. With no mail key set this line does nothing but log.
    await sendAlert(
      buildFailedAlert({
        projectId: id,
        projectName: name,
        workspaceId: user.workspaceId,
        reason: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      }),
      undefined,
      fetch,
      undefined,
      isEmailSuppressed
    );
    return NextResponse.json(
      { error: { code: 'build_failed', message: 'Could not build the project. Please retry.' } },
      { status: 503 }
    );
  }
}
