import { NextResponse } from 'next/server';
import {
  DEFAULT_E2E_PROJECT_NAME,
  DEFAULT_E2E_PROMPT,
  executeFullStackE2EBuild,
} from '@/lib/forgepilot/e2e-runner';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  getEffectivePlan,
  isTestStripeKey,
  loadBillingConfig,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import { consumeBuildCredit, refundBuildCredit } from '@/lib/forgepilot/credits';
import { logError, logWarn } from '@/lib/forgepilot/logger';
import { isWorkspacePlatformAdmin } from '@/lib/forgepilot/platform-admin';
import type { BuildProfileId, ProjectType } from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in to run a full-stack E2E build.' } },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: { code: 'forbidden', message: 'This account has read-only access to the workspace.' } },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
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
      logError('e2e.credit_refund_failed', error, {
        workspaceId: user.workspaceId,
        userId: user.id,
      });
    }
  };

  try {
    const { env } = await loadBillingConfig();
    const complimentaryWorkspace = await isWorkspacePlatformAdmin(user.workspaceId, env);
    if (!complimentaryWorkspace) {
      const { config, env: billingEnv } = await loadBillingConfig();
      const testModeBlocked = testBillingBlockedForRequest(config, request.url);
      const plan = await getEffectivePlan(user.workspaceId, {
        config,
        testModeBlocked,
        env: billingEnv,
      });
      if (plan === 'free') {
        return NextResponse.json(
          {
            error: {
              code: 'plan_required',
              message: testModeBlocked
                ? 'Paid plans are off while the live site uses a Stripe test key. Set a live Stripe key before running E2E builds.'
                : 'This workspace has no active plan. Choose a plan in Settings to run an E2E build.',
            },
          },
          { status: 402, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const livemode = !isTestStripeKey(config.secretKey);
      const credit = await consumeBuildCredit(user.workspaceId, livemode);
      if (!credit.allowed) {
        return NextResponse.json(
          {
            error: {
              code: 'credits_exhausted',
              message:
                'This workspace has no build credits left. Buy a credit pack in Settings to keep building.',
            },
          },
          { status: 402, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      chargedCredit = { livemode, spentFrom: credit.spentFrom ?? 'plan' };
    }
  } catch (error) {
    logError('e2e.access_check_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      {
        error: {
          code: 'e2e_unavailable',
          message: 'Could not check this workspace build access. Please retry.',
        },
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let body: {
    projectName?: string;
    prompt?: string;
    projectType?: ProjectType;
    profile?: BuildProfileId;
    concurrencyLimit?: number;
  } = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  try {
    const result = await executeFullStackE2EBuild({
      projectName: body.projectName || DEFAULT_E2E_PROJECT_NAME,
      prompt: body.prompt || DEFAULT_E2E_PROMPT,
      projectType: body.projectType || 'fullstack-web-app',
      profile: body.profile || 'quick',
      concurrencyLimit: body.concurrencyLimit,
    });

    if (result.project.generationSource !== 'model') {
      await refundChargedCredit();
      logWarn('e2e.model_unavailable', {
        workspaceId: user.workspaceId,
        generationNote: result.project.generationNote,
      });
      return NextResponse.json(
        {
          error: {
            code: 'model_unavailable',
            message:
              result.project.generationNote ||
              'The model service is unavailable, so no E2E build was produced.',
          },
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const failed = result.stages.some((stage) => stage.status === 'failed');
    if (result.project.status === 'failed' || failed) {
      await refundChargedCredit();
      return NextResponse.json(result, {
        status: 502,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    return NextResponse.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    await refundChargedCredit();
    logError('e2e.failed', error, { workspaceId: user.workspaceId, userId: user.id });
    return NextResponse.json(
      { error: { code: 'e2e_failed', message: 'Could not run the full-stack E2E build. Please retry.' } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
