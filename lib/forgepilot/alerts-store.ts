import { all, run } from './db';
import {
  OVERDUE_ALERT_COOLDOWN_MS,
  alertConfig,
  alertIsDue,
  previewOverdueAlert,
  sendAlert,
  type AlertConfig,
  type OverdueNotice,
} from './alerts';
import { logError, logWarn } from './logger';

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
  const result = await sendAlert(previewOverdueAlert(notices, at), config);
  if (result.outcome !== 'sent') return;

  try {
    await run(UPSERT, [OVERDUE_ALERT_KEY, at]);
  } catch (error) {
    logError('alert.throttle_write_failed', error, { kind: 'preview_overdue' });
  }
}
