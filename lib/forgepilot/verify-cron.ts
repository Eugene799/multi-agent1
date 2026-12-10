import { logError, logInfo, logWarn } from './logger';
import { recordCronStatus, type VerifyCronStatus } from './verify-cron-status';
import {
  dispatchVerifyRun,
  type DispatchConfig,
  type DispatchResult,
} from './verify-dispatch';

/**
 * The seeded workspace the periodic run reads. It is the same value as
 * `LEGACY_WORKSPACE_ID` in `db.ts`; the test asserts that they match, so the
 * cron can stay a small module that does not load the database layer.
 */
export const VERIFY_CRON_WORKSPACE = 'ws-default';

/** The Worker bindings the cron reads. Each is a secret or a variable. */
export interface VerifyCronEnv {
  GITHUB_ACTIONS_TOKEN?: string;
  FORGEPILOT_GITHUB_REPO?: string;
  FORGEPILOT_GITHUB_REF?: string;
  FORGEPILOT_VERIFY_WORKFLOW?: string;
}

function binding(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * A Cron Trigger invocation has no request, so the app's usual `process.env`
 * read does not see the bindings. Turn them into the same config the save path
 * builds, and let the dispatch fall back to its defaults for anything unset.
 */
export function dispatchConfigFromBindings(env: VerifyCronEnv): DispatchConfig {
  return {
    token: binding(env.GITHUB_ACTIONS_TOKEN),
    repo: binding(env.FORGEPILOT_GITHUB_REPO),
    ref: binding(env.FORGEPILOT_GITHUB_REF),
    workflow: binding(env.FORGEPILOT_VERIFY_WORKFLOW),
  };
}

/**
 * The Worker's Cron Trigger asks GitHub to run the verify workflow. This is
 * the periodic refresh: it does not depend on GitHub's scheduler, which drops
 * runs under load. One dispatch is enough because the workflow takes the
 * newest builds from the seeded workspace's queue. A refused or unanswered
 * request is already logged with GitHub's own words by `dispatchVerifyRun`.
 */
export const CRON_SKIPPED_REASON =
  'GITHUB_ACTIONS_TOKEN is not set, so the cron cannot start a run';

export async function runScheduledVerifyDispatch(
  env: VerifyCronEnv,
  cron = '',
  recordStatus: (status: VerifyCronStatus) => Promise<void> = recordCronStatus
): Promise<DispatchResult> {
  const result = await dispatchVerifyRun(
    VERIFY_CRON_WORKSPACE,
    [],
    dispatchConfigFromBindings(env)
  );

  // The health output reports this row, so a reader sees the last try even when
  // no run started. A store failure is logged and never hides the dispatch.
  const status: VerifyCronStatus = {
    at: new Date().toISOString(),
    outcome: result.outcome,
    cron,
    ...(result.outcome === 'skipped'
      ? { reason: CRON_SKIPPED_REASON }
      : result.reason
        ? { reason: result.reason }
        : {}),
  };
  try {
    await recordStatus(status);
  } catch (error) {
    logError('verify.cron_status_failed', error, { cron });
  }

  if (result.outcome === 'sent') {
    logInfo('verify.cron_dispatch', { cron, workspace: VERIFY_CRON_WORKSPACE });
  } else if (result.outcome === 'skipped') {
    logWarn('verify.cron_dispatch_skipped', { cron, reason: CRON_SKIPPED_REASON });
  }

  return result;
}
