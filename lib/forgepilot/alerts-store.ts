import { all, run } from './db';
import {
  OVERDUE_ALERT_COOLDOWN_MS,
  alertConfig,
  alertIsDue,
  outsideCheckFailedAlert,
  outsideCheckUnreadableAlert,
  previewOverdueAlert,
  sendAlert,
  type AlertConfig,
  type AlertKind,
  type AlertMessage,
  type OverdueNotice,
} from './alerts';
import { isEmailSuppressed } from './email-delivery';
import { logError, logWarn } from './logger';
import type { OutsideCheckStatus } from './verify-run-status';

/** The one `meta` row that remembers when the last overdue mail left. */
export const OVERDUE_ALERT_KEY = 'alert.preview_overdue.at';

const UPSERT = `INSERT INTO meta (key, value) VALUES (?, ?)
   ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

/** Whether the last overdue mail is older than the cooldown. */
export async function overdueAlertDue(
  now: number = Date.now(),
  cooldownMs: number = OVERDUE_ALERT_COOLDOWN_MS
): Promise<boolean> {
  const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
    OVERDUE_ALERT_KEY,
  ]);
  return alertIsDue(rows[0]?.value, now, cooldownMs);
}

/**
 * Sends one mail about late publishes, unless one went out inside the cooldown.
 * The send time is saved only after a mail really left, so a failed send is
 * retried on the next run.
 */
export async function notifyOverduePreviews(
  notices: OverdueNotice[],
  now: number = Date.now(),
  config: AlertConfig = alertConfig()
): Promise<void> {
  if (notices.length === 0) return;

  let due = true;
  try {
    due = await overdueAlertDue(now);
  } catch (error) {
    // A store that cannot say is no reason to stay silent about a late publish.
    logError('alert.throttle_read_failed', error, { kind: 'preview_overdue' });
  }
  if (!due) {
    logWarn('alert.suppressed', { kind: 'preview_overdue', waited: notices.length });
    return;
  }

  const at = new Date(now).toISOString();
  const result = await sendAlert(
    previewOverdueAlert(notices, at),
    config,
    fetch,
    undefined,
    isEmailSuppressed
  );
  if (result.outcome !== 'sent') return;

  try {
    await run(UPSERT, [OVERDUE_ALERT_KEY, at]);
  } catch (error) {
    logError('alert.throttle_write_failed', error, { kind: 'preview_overdue' });
  }
}

/** The one `meta` row that remembers when the last outside-check mail left. */
export const OUTSIDE_CHECK_ALERT_KEY = 'alert.outside_check_failed.at';

/** The one `meta` row that remembers when the last unreadable-check mail left. */
export const OUTSIDE_CHECK_UNREADABLE_ALERT_KEY = 'alert.outside_check_unreadable.at';

/** Whether the mail stored under one key is older than the cooldown. */
function alertDueByKey(key: string) {
  return async (
    now: number = Date.now(),
    cooldownMs: number = OVERDUE_ALERT_COOLDOWN_MS
  ): Promise<boolean> => {
    const rows = await all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key]);
    return alertIsDue(rows[0]?.value, now, cooldownMs);
  };
}

/** Whether the last outside-check mail is older than the cooldown. */
export const outsideCheckAlertDue = alertDueByKey(OUTSIDE_CHECK_ALERT_KEY);

/** Whether the last unreadable-check mail is older than the cooldown. */
export const outsideCheckUnreadableAlertDue = alertDueByKey(OUTSIDE_CHECK_UNREADABLE_ALERT_KEY);

/**
 * Where the six-hour limit lives. A test supplies its own, so the rule is
 * tested without a database and the same rule runs in the app.
 */
export interface ThrottleStore {
  due: (now: number) => Promise<boolean>;
  markSent: (at: string) => Promise<void>;
}

function throttleStore(key: string): ThrottleStore {
  return {
    due: alertDueByKey(key),
    markSent: async (at) => {
      await run(UPSERT, [key, at]);
    },
  };
}

const outsideCheckThrottle = throttleStore(OUTSIDE_CHECK_ALERT_KEY);
const outsideCheckUnreadableThrottle = throttleStore(OUTSIDE_CHECK_UNREADABLE_ALERT_KEY);

/** Sends one mail for a kind, unless one went out inside the cooldown. */
async function sendThrottled(
  kind: AlertKind,
  build: (at: string) => AlertMessage,
  extra: Record<string, unknown>,
  now: number,
  config: AlertConfig,
  send: typeof fetch,
  store: ThrottleStore
): Promise<void> {
  let due = true;
  try {
    due = await store.due(now);
  } catch (error) {
    // A store that cannot say is no reason to stay silent about a broken check.
    logError('alert.throttle_read_failed', error, { kind });
  }
  if (!due) {
    logWarn('alert.suppressed', { kind, ...extra });
    return;
  }

  const at = new Date(now).toISOString();
  const result = await sendAlert(build(at), config, send, undefined, isEmailSuppressed);
  if (result.outcome !== 'sent') return;

  try {
    await store.markSent(at);
  } catch (error) {
    logError('alert.throttle_write_failed', error, { kind });
  }
}

/**
 * Sends one mail about a broken outside check, unless one went out inside the
 * cooldown. One failed run is a flake and says nothing; two in a row mean the
 * check itself is broken, and that reaches a person without opening GitHub.
 */
export async function notifyOutsideCheckFailed(
  read: { status: OutsideCheckStatus | null; streak: number },
  now: number = Date.now(),
  config: AlertConfig = alertConfig(),
  send: typeof fetch = fetch,
  store: ThrottleStore = outsideCheckThrottle
): Promise<void> {
  if (!read.status || read.streak < 2) return;
  const status = read.status;
  await sendThrottled(
    'outside_check_failed',
    (at) =>
      outsideCheckFailedAlert(
        {
          workflow: status.workflow,
          conclusion: status.conclusion,
          createdAt: status.createdAt,
          url: status.url,
          failedRuns: read.streak,
        },
        at
      ),
    { failedRuns: read.streak },
    now,
    config,
    send,
    store
  );
}

/**
 * Sends one mail when the outside check could not be read at all: no token, a
 * GitHub error or a timeout. No failed run would ever show for those, so this
 * mail is the only voice a dead token or an outage has.
 */
export async function notifyOutsideCheckUnreadable(
  read: { status: OutsideCheckStatus | null; reason: string | null },
  now: number = Date.now(),
  config: AlertConfig = alertConfig(),
  send: typeof fetch = fetch,
  store: ThrottleStore = outsideCheckUnreadableThrottle
): Promise<void> {
  if (read.status) return;
  const reason = read.reason ?? 'GitHub gave no reason.';
  await sendThrottled(
    'outside_check_unreadable',
    (at) => outsideCheckUnreadableAlert({ reason }, at),
    { reason },
    now,
    config,
    send,
    store
  );
}
