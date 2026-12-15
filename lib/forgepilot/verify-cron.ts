import type { OverdueNotice } from './alerts';
import { logError, logInfo, logWarn } from './logger';
import { overduePreviews, pendingPreviews } from './preview-verify';
import type { BuildProject } from './types';
import { recordCronStatus, type VerifyCronStatus } from './verify-cron-status';
import {
  dispatchVerifyRun,
  type DispatchConfig,
  type DispatchResult,
} from './verify-dispatch';
import {
  outsideCheckConfig,
  readOutsideCheck,
  type OutsideCheckRead,
} from './verify-run-status';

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
  /** Mail sender, so a late publish can reach a person and not only a log. */
  RESEND_API_KEY?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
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

/** Reads every stored build that names a pending publish. */
export type PendingReader = () => Promise<Array<{ workspaceId: string; project: BuildProject }>>;

/**
 * Reports every publish that has waited more than two check windows.
 *
 * The queue route says the same thing, but it only speaks when a runner asks.
 * A sweep that never answers asks nothing, so the cron speaks instead: the
 * heartbeat runs every 15 minutes whatever GitHub does.
 */
export async function warnOverduePreviews(
  readPending: PendingReader,
  now: number = Date.now()
): Promise<OverdueNotice[]> {
  const rows = await readPending();
  const late: OverdueNotice[] = [];
  for (const { workspaceId, project } of rows) {
    for (const entry of overduePreviews(pendingPreviews([project]), now)) {
      const waitedMinutes = Math.round((now - Date.parse(entry.queuedAt ?? '')) / 60_000);
      logWarn('preview_check.overdue', {
        projectId: entry.projectId,
        deploymentId: entry.deploymentId,
        workspaceId,
        queuedAt: entry.queuedAt,
        waitedMinutes,
        source: 'cron',
      });
      late.push({
        projectId: entry.projectId,
        deploymentId: entry.deploymentId,
        url: entry.url,
        workspaceId,
        waitedMinutes,
      });
    }
  }
  return late;
}

export async function runScheduledVerifyDispatch(
  env: VerifyCronEnv,
  cron = '',
  recordStatus: (status: VerifyCronStatus) => Promise<void> = recordCronStatus,
  readPending?: PendingReader,
  notifyOverdue?: (notices: OverdueNotice[]) => Promise<void>,
  notifyOutsideCheck?: (read: OutsideCheckRead) => Promise<void>,
  readOutside: () => Promise<OutsideCheckRead> = () =>
    readOutsideCheck({ config: outsideCheckConfig(env) })
): Promise<DispatchResult> {
  const result = await dispatchVerifyRun(
    VERIFY_CRON_WORKSPACE,
    [],
    dispatchConfigFromBindings(env)
  );

  // A publish no runner answers has no other voice, so the heartbeat reports
  // it. A read failure is logged and never hides the dispatch result.
  let late: OverdueNotice[] = [];
  if (readPending) {
    try {
      late = await warnOverduePreviews(readPending);
    } catch (error) {
      logError('preview_check.overdue_failed', error, { cron });
    }
  }

  // The health output reports this row, so a reader sees the last try even when
  // no run started, and the late count with it. A store failure is logged and
  // never hides the dispatch.
  const status: VerifyCronStatus = {
    at: new Date().toISOString(),
    outcome: result.outcome,
    cron,
    overduePreviews: late.length,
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

  // The log line needs someone reading it. A mail reaches a person.
  if (late.length > 0 && notifyOverdue) {
    try {
      await notifyOverdue(late);
    } catch (error) {
      logError('alert.overdue_failed', error, { cron });
    }
  }

  // The check runs outside the Worker, so its failures show only on GitHub.
  // This heartbeat is the voice that reaches a person. Two failed runs in a row
  // mean the check is broken rather than one run that hit a flake, and a read
  // that never answers (no token, a GitHub error, a timeout) is mailed too: a
  // dead token would otherwise stay silent.
  if (notifyOutsideCheck) {
    let outside: OutsideCheckRead;
    try {
      outside = await readOutside();
    } catch (error) {
      logError('alert.outside_check_read_failed', error, { cron });
      const message = error instanceof Error ? error.message : String(error);
      outside = { status: null, reason: `The read failed: ${message}`, streak: 0 };
    }
    const broken = outside.status ? outside.streak >= 2 : true;
    if (broken) {
      try {
        await notifyOutsideCheck(outside);
      } catch (error) {
        logError('alert.outside_check_failed', error, { cron });
      }
    }
  }

  if (result.outcome === 'sent') {
    logInfo('verify.cron_dispatch', { cron, workspace: VERIFY_CRON_WORKSPACE });
  } else if (result.outcome === 'skipped') {
    logWarn('verify.cron_dispatch_skipped', { cron, reason: CRON_SKIPPED_REASON });
  }

  return result;
}
