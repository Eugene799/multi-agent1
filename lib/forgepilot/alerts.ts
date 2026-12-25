import { logError, logInfo, logWarn } from './logger';

/**
 * One alert email. Five things are worth an email: a build that failed, a
 * publish that no outside check answered, an outside check that failed twice in
 * a row, an outside check that could not be read at all, and a published
 * custom domain whose DNS, HTTPS or uptime check broke. All are rare, so one
 * mail each is enough and nothing here sends on a normal build.
 */
export type AlertKind =
  | 'build_failed'
  | 'preview_overdue'
  | 'outside_check_failed'
  | 'outside_check_unreadable'
  | 'domain_unhealthy';

export interface AlertMessage {
  kind: AlertKind;
  subject: string;
  text: string;
}

/** What the mail sender needs. Every value comes from a secret or a variable. */
export interface AlertConfig {
  apiKey?: string;
  to?: string;
  from?: string;
}

/** Resend's shared sender works before a domain is verified. */
export const ALERT_FROM_DEFAULT = 'onboarding@resend.dev';
export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

/**
 * A mail is a courtesy, never a gate. Two seconds covers a normal send and is
 * short enough that a hung sender cannot hold the queue sweep or the build
 * error reply, which both await this call.
 */
export const ALERT_TIMEOUT_MS = 2_000;

function value(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Reads the three settings, and leaves any unset one undefined. */
export function alertConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): AlertConfig {
  return {
    apiKey: value(env.RESEND_API_KEY),
    to: value(env.ALERT_EMAIL_TO),
    from: value(env.ALERT_EMAIL_FROM),
  };
}

/** A build that ended with no project. */
export interface FailedBuildNotice {
  projectId: string;
  projectName: string;
  workspaceId: string;
  reason: string;
  at: string;
}

export function buildFailedAlert(notice: FailedBuildNotice): AlertMessage {
  return {
    kind: 'build_failed',
    subject: `Build failed: ${notice.projectName}`,
    text: [
      `The build "${notice.projectName}" failed at ${notice.at}.`,
      `Workspace: ${notice.workspaceId}`,
      `Build: ${notice.projectId}`,
      `Reason: ${notice.reason}`,
      '',
      'Open the app to start the build again.',
    ].join('\n'),
  };
}

/** One publish that waited longer than the check window. */
export interface OverdueNotice {
  projectId: string;
  deploymentId: string;
  url: string;
  workspaceId: string;
  waitedMinutes: number;
}

export function previewOverdueAlert(notices: OverdueNotice[], at: string): AlertMessage {
  const count = notices.length;
  const lines = [
    `${count} publish${count === 1 ? '' : 'es'} waited too long for a check from outside the Worker at ${at}.`,
    'No runner answered, so the preview sweep may be broken.',
    '',
    ...notices.map(
      (notice) =>
        `- ${notice.projectId} (${notice.deploymentId}) in ${notice.workspaceId}: ${notice.url}, waited ${notice.waitedMinutes} min`
    ),
  ];
  return {
    kind: 'preview_overdue',
    subject: `${count} publish${count === 1 ? '' : 'es'} waited too long for an outside check`,
    text: lines.join('\n'),
  };
}

/** The check that settles a publish failed more than one run in a row. */
export interface OutsideCheckFailure {
  workflow: string;
  conclusion: string | null;
  createdAt: string;
  url: string;
  failedRuns: number;
}

export function outsideCheckFailedAlert(
  notice: OutsideCheckFailure,
  at: string
): AlertMessage {
  const count = notice.failedRuns;
  const wording = count === 2 ? 'twice in a row' : `${count} runs in a row`;
  return {
    kind: 'outside_check_failed',
    subject: `Outside check failed ${wording}`,
    text: [
      `The check that settles a publish failed ${count} runs in a row, as of ${at}.`,
      `Workflow: ${notice.workflow}`,
      `Last run: ${notice.conclusion ?? 'no verdict'}${notice.createdAt ? `, created at ${notice.createdAt}` : ''}`,
      ...(notice.url ? [notice.url] : []),
      '',
      'A publish it should have checked may have no result. Open the run to see why it stopped.',
    ].join('\n'),
  };
}

/** The check that settles a publish gave no answer at all. */
export interface OutsideCheckUnreadable {
  reason: string;
}

export function outsideCheckUnreadableAlert(
  notice: OutsideCheckUnreadable,
  at: string
): AlertMessage {
  return {
    kind: 'outside_check_unreadable',
    subject: 'Outside check could not be read',
    text: [
      `The check that settles a publish could not be read at ${at}.`,
      `Reason: ${notice.reason}`,
      '',
      'A dead token or a GitHub outage stays silent until this is fixed. A publish may have no result.',
    ].join('\n'),
  };
}

export type DomainHealthComponent = 'dns' | 'https' | 'uptime';

export const DOMAIN_HEALTH_COMPONENT_LABELS: Record<DomainHealthComponent, string> = {
  dns: 'DNS',
  https: 'HTTPS',
  uptime: 'Uptime',
};

export interface DomainHealthAlertIssue {
  component: DomainHealthComponent;
  detail: string;
}

export interface DomainHealthAlertNotice {
  hostname: string;
  projectId: string;
  workspaceId: string;
  checkedAt: string;
  issues: DomainHealthAlertIssue[];
}

/** A published custom domain whose DNS, HTTPS or uptime check broke. */
export function domainHealthAlert(
  notices: DomainHealthAlertNotice[],
  at: string
): AlertMessage {
  const count = notices.length;
  const first = notices[0];
  const firstParts = first
    ? first.issues.map((issue) => DOMAIN_HEALTH_COMPONENT_LABELS[issue.component]).join(', ')
    : '';
  const subject =
    count === 1
      ? `Custom domain problem: ${first?.hostname ?? 'published address'}${firstParts ? ` (${firstParts})` : ''}`
      : `${count} custom domains have problems`;
  const lines = [
    count === 1
      ? `1 published custom domain has a DNS, HTTPS or uptime problem at ${at}.`
      : `${count} published custom domains have DNS, HTTPS or uptime problems at ${at}.`,
    '',
  ];
  for (const notice of notices) {
    lines.push(
      `${notice.hostname} (project ${notice.projectId}, workspace ${notice.workspaceId}) checked at ${notice.checkedAt}:`
    );
    for (const issue of notice.issues) {
      lines.push(`- ${DOMAIN_HEALTH_COMPONENT_LABELS[issue.component]}: ${issue.detail}`);
    }
    lines.push('');
  }
  lines.push(
    'Open the Deployment page for the app to see its custom web addresses.',
    'The check runs every 15 minutes. This alert repeats only when another check breaks or a fixed check breaks again.'
  );
  return { kind: 'domain_unhealthy', subject, text: lines.join('\n') };
}

/**
 * The cron runs every 15 minutes, so a broken sweep would send four mails an
 * hour for the same wait. One mail per six hours is enough to wake someone.
 */
export const OVERDUE_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** Whether a stored send time is old enough to allow another mail. */
export function alertIsDue(
  last: string | undefined,
  now: number,
  cooldownMs: number = OVERDUE_ALERT_COOLDOWN_MS
): boolean {
  const lastMs = last ? Date.parse(String(last)) : Number.NaN;
  if (!Number.isFinite(lastMs)) return true;
  return now - lastMs >= cooldownMs;
}

export type AlertOutcome = 'sent' | 'skipped' | 'failed';
export interface AlertResult {
  outcome: AlertOutcome;
  id?: string;
  reason?: string;
}

export type AlertSuppressionCheck = (email: string) => Promise<boolean>;

function sentId(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { id?: unknown };
    return typeof parsed.id === 'string' ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Posts one message to the mail sender. A missing key or recipient is not an
 * error: the app keeps working and only says so in the log. This function never
 * throws, so an alert can never break the build or the cron that raised it.
 */
export async function sendAlert(
  message: AlertMessage,
  config: AlertConfig = alertConfig(),
  send: typeof fetch = fetch,
  timeoutMs: number = ALERT_TIMEOUT_MS,
  isSuppressed?: AlertSuppressionCheck
): Promise<AlertResult> {
  if (!config.apiKey || !config.to) {
    const reason = 'RESEND_API_KEY or ALERT_EMAIL_TO is not set';
    logWarn('alert.skipped', { kind: message.kind, reason });
    return { outcome: 'skipped', reason };
  }

  if (isSuppressed) {
    let blocked = false;
    try {
      blocked = await isSuppressed(config.to);
    } catch (error) {
      logWarn('alert.suppression_check_failed', {
        kind: message.kind,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    if (blocked) {
      const reason = 'the alert recipient is blocked after a bounce or complaint';
      logWarn('alert.skipped', { kind: message.kind, reason });
      return { outcome: 'skipped', reason };
    }
  }

  // The signal stops a real fetch. The race stops a sender that ignores the
  // signal, so the caller waits at most the timeout whatever the sender does.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`the mail sender did not answer in ${timeoutMs / 1000} s`));
    }, timeoutMs);
    // A pending timer must not keep a short-lived process alive.
    (timer as unknown as { unref?: () => void }).unref?.();
  });

  try {
    const response = await Promise.race([
      send(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: config.from ?? ALERT_FROM_DEFAULT,
          to: [config.to],
          subject: message.subject,
          text: message.text,
        }),
        signal: controller.signal,
      }),
      timedOut,
    ]);

    const body = await response.text();
    if (!response.ok) {
      const reason = `the mail sender answered ${response.status}`;
      logError('alert.failed', new Error(reason), {
        kind: message.kind,
        status: response.status,
        body: body.slice(0, 300),
      });
      return { outcome: 'failed', reason };
    }

    const id = sentId(body);
    logInfo('alert.sent', { kind: message.kind, id });
    return { outcome: 'sent', id };
  } catch (error) {
    if (controller.signal.aborted) {
      const reason = `the mail sender did not answer in ${timeoutMs / 1000} s`;
      // A timeout is logged like any other failed send, with its own flag.
      logError('alert.failed', new Error(reason), { kind: message.kind, timeout: true });
      return { outcome: 'failed', reason };
    }
    logError('alert.failed', error, { kind: message.kind });
    return { outcome: 'failed', reason: 'the request did not finish' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
