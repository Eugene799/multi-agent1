import {
  DOMAIN_HEALTH_COMPONENT_LABELS,
  alertConfig,
  domainHealthAlert,
  sendAlert,
  type AlertConfig,
  type AlertResult,
  type DomainHealthComponent,
  type DomainHealthAlertNotice,
} from './alerts';
import { all, run } from './db';
import { isEmailSuppressed } from './email-delivery';
import { logError, logInfo } from './logger';

/** How one component of a published custom domain is doing right now. */
export type DomainHealthState = 'ok' | 'broken' | 'unknown';

/** The combined result for one published custom domain. */
export type DomainHealthStatus = 'healthy' | 'unhealthy' | 'unknown';

export const DOMAIN_HEALTH_DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

/** Most published addresses one scheduled run checks, so one run stays short. */
export const DOMAIN_HEALTH_CHECK_LIMIT = 25;

/** Time one DNS-over-HTTPS or HTTPS request may take. */
export const DOMAIN_HEALTH_TIMEOUT_MS = 6_000;

/** Requests that run at the same time during one check run. */
export const DOMAIN_HEALTH_CONCURRENCY = 4;

export interface DomainHealthTarget {
  hostname: string;
  connectionMode: 'cname' | 'nameservers';
  zoneName: string;
  nameServers: string[];
  cnameTarget: string | null;
}

export interface DomainHealthIssue {
  component: DomainHealthComponent;
  state: DomainHealthState;
  detail: string;
}

export interface DomainHealthResult {
  status: DomainHealthStatus;
  dns: DomainHealthState;
  https: DomainHealthState;
  uptime: DomainHealthState;
  detail: string | null;
  checkedAt: string;
  issues: DomainHealthIssue[];
}

export interface DomainHealthCheckOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: number;
}

class FetchTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`the request did not answer in ${timeoutMs / 1000} s`);
    this.name = 'TimeoutError';
  }
}

function cleanHost(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/\.$/, '')
    : '';
}

function truncate(value: string, max = 220): string {
  const text = value.trim().replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function errorDetails(error: unknown): { text: string; codes: string[] } {
  const messages: string[] = [];
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current === 'object' && current !== null) {
      const item = current as {
        name?: unknown;
        message?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      if (typeof item.code === 'string' && item.code.trim()) {
        codes.push(item.code.trim());
      }
      // Keep only the first line of a runtime message. Bun appends a "For more
      // information" hint that means nothing to a domain owner.
      const message =
        typeof item.message === 'string'
          ? (item.message.split(/\r?\n/)[0] ?? '')
              .replace(/\s*For more information.*$/i, '')
              .trim()
          : '';
      if (message) {
        messages.push(message);
      } else if (typeof item.name === 'string' && item.name.trim()) {
        messages.push(item.name.trim());
      }
      current = item.cause;
    } else {
      const text = String(current).trim();
      if (text) messages.push(text);
      break;
    }
  }
  const unique = [...new Set(messages)];
  return {
    text: truncate(unique.length > 0 ? unique.join(': ') : 'no error detail'),
    codes: [...new Set(codes)],
  };
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof FetchTimeoutError;
}

function isTlsFailure(error: unknown): boolean {
  const { text, codes } = errorDetails(error);
  return (
    codes.some((code) =>
      /cert|tls|ssl|unable_to_verify|self_signed|hostname_mismatch/i.test(code)
    ) ||
    /certificate|tls|ssl|self[- ]signed|unable to verify|hostname mismatch/i.test(
      text
    )
  );
}

/**
 * Runs one fetch and consumes the part we need inside the same timeout, so a
 * server that sends headers and then stalls cannot hold the cron open.
 */
async function requestWithTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new FetchTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...init, signal: controller.signal });
        return consume(response);
      })(),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface DohAnswer {
  type: number;
  data: string;
}

const DNS_TYPE_NAMES: Record<number, string> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  16: 'TXT',
  28: 'AAAA',
};

const DNS_STATUS_NAMES: Record<number, string> = {
  1: 'FORMERR',
  2: 'SERVFAIL',
  3: 'NXDOMAIN',
  4: 'NOTIMP',
  5: 'REFUSED',
};

function parseDohAnswers(value: unknown): DohAnswer[] {
  if (!Array.isArray(value)) return [];
  const answers: DohAnswer[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { type?: unknown; data?: unknown };
    const type = typeof raw.type === 'number' ? raw.type : Number(raw.type);
    if (
      Number.isFinite(type) &&
      typeof raw.data === 'string' &&
      raw.data.trim()
    ) {
      answers.push({ type, data: raw.data.trim() });
    }
  }
  return answers;
}

interface DnsProbeResult {
  state: DomainHealthState;
  detail: string;
}

async function probeDns(
  target: DomainHealthTarget,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<DnsProbeResult> {
  const mode = target.connectionMode === 'cname' ? 'CNAME' : 'NS';
  const queryName = mode === 'CNAME' ? target.hostname : target.zoneName;
  const expectedCname = cleanHost(target.cnameTarget ?? '');
  const expectedNameservers = target.nameServers
    .map(cleanHost)
    .filter(Boolean);

  if (mode === 'CNAME' && !expectedCname) {
    return {
      state: 'unknown',
      detail: `No CNAME target is saved for ${target.hostname}, so its DNS record cannot be checked.`,
    };
  }
  if (mode === 'NS' && expectedNameservers.length === 0) {
    return {
      state: 'unknown',
      detail: `No name servers are saved for ${target.zoneName}, so its DNS records cannot be checked.`,
    };
  }

  const url = `${DOMAIN_HEALTH_DOH_ENDPOINT}?name=${encodeURIComponent(queryName)}&type=${mode}`;
  let reply: { ok: boolean; status: number; text: string };
  try {
    reply = await requestWithTimeout(
      fetchImpl,
      url,
      { method: 'GET', headers: { Accept: 'application/dns-json' } },
      timeoutMs,
      async (response) => ({
        ok: response.ok,
        status: response.status,
        text: await response.text(),
      })
    );
  } catch (error) {
    const reason = isTimeoutError(error)
      ? `the lookup did not answer in ${timeoutMs / 1000} s`
      : errorDetails(error).text;
    return {
      state: 'unknown',
      detail: `The DNS lookup for ${queryName} could not run: ${reason}.`,
    };
  }
  if (!reply.ok) {
    return {
      state: 'unknown',
      detail: `The DNS lookup for ${queryName} answered HTTP ${reply.status}.`,
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(reply.text);
  } catch {
    return {
      state: 'unknown',
      detail: `The DNS lookup for ${queryName} gave no readable answer.`,
    };
  }
  const raw =
    payload && typeof payload === 'object'
      ? (payload as { Status?: unknown; Answer?: unknown })
      : {};
  if (typeof raw.Status !== 'number' || !Number.isFinite(raw.Status)) {
    return {
      state: 'unknown',
      detail: `The DNS lookup for ${queryName} gave no DNS status.`,
    };
  }
  if (raw.Status === 3) {
    return {
      state: 'broken',
      detail: `The DNS name ${queryName} does not exist.`,
    };
  }
  if (raw.Status !== 0) {
    const statusName = DNS_STATUS_NAMES[raw.Status];
    return {
      state: 'broken',
      detail: `The DNS lookup for ${queryName} failed with ${statusName ? `${statusName} (status ${raw.Status})` : `status ${raw.Status}`}.`,
    };
  }

  const answers = parseDohAnswers(raw.Answer);
  if (mode === 'CNAME') {
    const cnameAnswers = [
      ...new Set(
        answers
          .filter((answer) => answer.type === 5)
          .map((answer) => cleanHost(answer.data))
          .filter(Boolean)
      ),
    ];
    if (cnameAnswers.includes(expectedCname)) {
      return { state: 'ok', detail: '' };
    }
    if (cnameAnswers.length > 0) {
      return {
        state: 'broken',
        detail: `The CNAME record for ${target.hostname} points to ${cnameAnswers.join(', ')}, not ${expectedCname}.`,
      };
    }
    const foundTypes = [
      ...new Set(
        answers.map((answer) => DNS_TYPE_NAMES[answer.type] ?? `type ${answer.type}`)
      ),
    ];
    if (foundTypes.length > 0) {
      return {
        state: 'broken',
        detail: `DNS for ${target.hostname} has ${foundTypes.join(', ')} record(s) instead of a CNAME record to ${expectedCname}.`,
      };
    }
    return {
      state: 'broken',
      detail: `No CNAME record was found for ${target.hostname}; expected ${expectedCname}.`,
    };
  }

  const foundNameservers = [
    ...new Set(
      answers
        .filter((answer) => answer.type === 2)
        .map((answer) => cleanHost(answer.data))
        .filter(Boolean)
    ),
  ];
  const missing = expectedNameservers.filter(
    (nameServer) => !foundNameservers.includes(nameServer)
  );
  if (missing.length === 0) {
    return { state: 'ok', detail: '' };
  }
  if (foundNameservers.length === 0) {
    return {
      state: 'broken',
      detail: `No name server records were found for ${target.zoneName}; expected ${expectedNameservers.join(', ')}.`,
    };
  }
  return {
    state: 'broken',
    detail: `The name servers for ${target.zoneName} are ${foundNameservers.join(', ')}; expected ${expectedNameservers.join(', ')}.`,
  };
}

interface SiteProbeResult {
  https: DomainHealthState;
  httpsDetail: string;
  uptime: DomainHealthState;
  uptimeDetail: string;
}

async function probeSite(
  hostname: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<SiteProbeResult> {
  const url = `https://${hostname}/`;
  try {
    const status = await requestWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Cache-Control': 'no-cache',
          'User-Agent': 'ForgePilot-DomainHealth/1.0',
        },
      },
      timeoutMs,
      async (response) => {
        const code = response.status;
        await response.body?.cancel().catch(() => undefined);
        return code;
      }
    );
    if (status >= 500) {
      return {
        https: 'ok',
        httpsDetail: '',
        uptime: 'broken',
        uptimeDetail: `The site answered HTTP ${status} over HTTPS.`,
      };
    }
    return { https: 'ok', httpsDetail: '', uptime: 'ok', uptimeDetail: '' };
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        https: 'unknown',
        httpsDetail: `The HTTPS check did not finish in ${timeoutMs / 1000} s.`,
        uptime: 'broken',
        uptimeDetail: `The site did not answer in ${timeoutMs / 1000} s.`,
      };
    }
    const reason = errorDetails(error).text;
    if (isTlsFailure(error)) {
      return {
        https: 'broken',
        httpsDetail: `The HTTPS certificate check failed: ${reason}.`,
        uptime: 'broken',
        uptimeDetail: `The site cannot be reached over HTTPS: ${reason}.`,
      };
    }
    return {
      https: 'unknown',
      httpsDetail: `The HTTPS check could not run: ${reason}.`,
      uptime: 'broken',
      uptimeDetail: `The site did not answer: ${reason}.`,
    };
  }
}

/**
 * Checks one published custom domain from outside: DNS through DNS-over-HTTPS
 * (the CNAME target for CNAME rows, or the saved name servers for name-server
 * rows), the HTTPS certificate through a normal TLS request, and uptime through
 * the HTTP status of that request. A failed component never hides a healthy
 * one, and an unreadable probe is reported as unknown instead of broken.
 */
export async function checkDomainHealth(
  target: DomainHealthTarget,
  options: DomainHealthCheckOptions = {}
): Promise<DomainHealthResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DOMAIN_HEALTH_TIMEOUT_MS;
  const checkedAt = new Date(options.now ?? Date.now()).toISOString();
  const [dns, site] = await Promise.all([
    probeDns(target, fetchImpl, timeoutMs),
    probeSite(target.hostname, fetchImpl, timeoutMs),
  ]);

  const issues: DomainHealthIssue[] = [];
  if (dns.state !== 'ok') {
    issues.push({ component: 'dns', state: dns.state, detail: dns.detail });
  }
  if (site.https !== 'ok') {
    issues.push({
      component: 'https',
      state: site.https,
      detail: site.httpsDetail,
    });
  }
  if (site.uptime !== 'ok') {
    issues.push({
      component: 'uptime',
      state: site.uptime,
      detail: site.uptimeDetail,
    });
  }
  const status: DomainHealthStatus = issues.some(
    (issue) => issue.state === 'broken'
  )
    ? 'unhealthy'
    : issues.length === 0
      ? 'healthy'
      : 'unknown';
  const detail =
    issues.length === 0
      ? null
      : issues
          .map(
            (issue) =>
              `${DOMAIN_HEALTH_COMPONENT_LABELS[issue.component]}: ${issue.detail}`
          )
          .join(' ');

  return {
    status,
    dns: dns.state,
    https: site.https,
    uptime: site.uptime,
    detail,
    checkedAt,
    issues,
  };
}

interface HealthDomainRow {
  id: string;
  workspace_id: string;
  project_id: string;
  hostname: string;
  connection_mode: string | null;
  zone_name: string;
  name_servers: string;
  cname_target: string | null;
  health_alerted: string | null;
}

export interface DomainHealthEnv {
  RESEND_API_KEY?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
}

export interface RunDomainHealthOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  send?: typeof fetch;
  now?: number;
  limit?: number;
  timeoutMs?: number;
  concurrency?: number;
}

export interface DomainHealthRunResult {
  checked: number;
  healthy: number;
  unhealthy: number;
  unknown: number;
  alertsSent: number;
}

function parseNameServers(raw: string | null): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]')) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseAlertedComponents(raw: string | null): DomainHealthComponent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DomainHealthComponent =>
        item === 'dns' || item === 'https' || item === 'uptime'
    );
  } catch {
    return [];
  }
}

function brokenComponents(result: DomainHealthResult): DomainHealthComponent[] {
  const broken: DomainHealthComponent[] = [];
  if (result.dns === 'broken') broken.push('dns');
  if (result.https === 'broken') broken.push('https');
  if (result.uptime === 'broken') broken.push('uptime');
  return broken;
}

function componentState(
  result: DomainHealthResult,
  component: DomainHealthComponent
): DomainHealthState {
  if (component === 'dns') return result.dns;
  if (component === 'https') return result.https;
  return result.uptime;
}

function targetFromRow(row: HealthDomainRow): DomainHealthTarget {
  return {
    hostname: String(row.hostname),
    connectionMode: row.connection_mode === 'cname' ? 'cname' : 'nameservers',
    zoneName: String(row.zone_name),
    nameServers: parseNameServers(row.name_servers),
    cnameTarget: row.cname_target ? String(row.cname_target) : null,
  };
}

/**
 * Checks every published (live) custom web address that is due, saves the
 * result on the address, and sends one email when a new DNS, HTTPS or uptime
 * check breaks. A component already mailed for this outage is not mailed
 * again until it recovers and breaks again. A failed send leaves the address
 * eligible for the next run, so a mail outage does not swallow an alert.
 */
export async function runDomainHealthChecks(
  options: RunDomainHealthOptions = {}
): Promise<DomainHealthRunResult> {
  const now = options.now ?? Date.now();
  const at = new Date(now).toISOString();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DOMAIN_HEALTH_TIMEOUT_MS;
  const limit = Math.max(1, Math.trunc(options.limit ?? DOMAIN_HEALTH_CHECK_LIMIT));
  const concurrency = Math.max(
    1,
    Math.trunc(options.concurrency ?? DOMAIN_HEALTH_CONCURRENCY)
  );
  const result: DomainHealthRunResult = {
    checked: 0,
    healthy: 0,
    unhealthy: 0,
    unknown: 0,
    alertsSent: 0,
  };

  const rows = await all<HealthDomainRow>(
    `SELECT id, workspace_id, project_id, hostname, connection_mode,
            zone_name, name_servers, cname_target, health_alerted
       FROM project_domains
      WHERE status = 'active'
      ORDER BY CASE WHEN health_checked_at IS NULL THEN 0 ELSE 1 END,
               health_checked_at ASC, id ASC
      LIMIT ?`,
    [limit]
  );
  if (rows.length === 0) return result;

  const outcomes: Array<{
    row: HealthDomainRow;
    health: DomainHealthResult;
    alertedAfter: DomainHealthComponent[];
    newlyBroken: DomainHealthComponent[];
  } | null> = new Array(rows.length).fill(null);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const row = rows[index];
      if (!row) return;

      let health: DomainHealthResult;
      try {
        health = await checkDomainHealth(targetFromRow(row), {
          fetchImpl,
          timeoutMs,
          now,
        });
      } catch (error) {
        logError('domain_health.check_failed', error, {
          domainId: row.id,
          hostname: row.hostname,
        });
        const detail = `Health check failed: ${errorDetails(error).text}.`;
        health = {
          status: 'unknown',
          dns: 'unknown',
          https: 'unknown',
          uptime: 'unknown',
          detail,
          checkedAt: at,
          issues: [],
        };
      }

      const previousAlerted = parseAlertedComponents(row.health_alerted);
      const broken = brokenComponents(health);
      // A component stays marked as alerted through an unknown check, because
      // an unreadable probe is not proof that the domain recovered. Clear it
      // only after a check passes, so a later break sends a fresh alert.
      const stillAlerted = previousAlerted.filter(
        (component) => componentState(health, component) !== 'ok'
      );
      const newlyBroken = broken.filter(
        (component) => !previousAlerted.includes(component)
      );
      const alertedAfter = [
        ...new Set([...stillAlerted, ...newlyBroken]),
      ];

      try {
        await run(
          `UPDATE project_domains
              SET health_status = ?, health_dns = ?, health_https = ?,
                  health_uptime = ?, health_detail = ?, health_checked_at = ?,
                  health_alerted = ?
            WHERE id = ?`,
          [
            health.status,
            health.dns,
            health.https,
            health.uptime,
            health.detail,
            health.checkedAt,
            JSON.stringify(stillAlerted),
            row.id,
          ]
        );
      } catch (error) {
        logError('domain_health.save_failed', error, {
          domainId: row.id,
          hostname: row.hostname,
        });
        continue;
      }

      outcomes[index] = { row, health, alertedAfter, newlyBroken };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, rows.length) }, () => worker())
  );

  const alerts: Array<{
    row: HealthDomainRow;
    health: DomainHealthResult;
    alertedAfter: DomainHealthComponent[];
  }> = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    result.checked += 1;
    result[outcome.health.status] += 1;
    if (outcome.newlyBroken.length > 0) {
      alerts.push({
        row: outcome.row,
        health: outcome.health,
        alertedAfter: outcome.alertedAfter,
      });
    }
  }

  if (alerts.length > 0) {
    const notices: DomainHealthAlertNotice[] = alerts.map((alert) => ({
      hostname: String(alert.row.hostname),
      projectId: String(alert.row.project_id),
      workspaceId: String(alert.row.workspace_id),
      checkedAt: alert.health.checkedAt,
      issues: alert.health.issues
        .filter((issue) => issue.state === 'broken')
        .map((issue) => ({
          component: issue.component,
          detail: issue.detail,
        })),
    }));
    const config: AlertConfig = alertConfig(
      options.env ?? (process.env as Record<string, string | undefined>)
    );
    const send = options.send ?? fetch;
    const mail: AlertResult = await sendAlert(
      domainHealthAlert(notices, at),
      config,
      send,
      undefined,
      isEmailSuppressed
    );
    if (mail.outcome === 'sent') {
      result.alertsSent = 1;
      for (const alert of alerts) {
        try {
          await run('UPDATE project_domains SET health_alerted = ? WHERE id = ?', [
            JSON.stringify(alert.alertedAfter),
            alert.row.id,
          ]);
        } catch (error) {
          logError('domain_health.alert_state_failed', error, {
            domainId: alert.row.id,
            hostname: alert.row.hostname,
          });
        }
      }
    }
  }

  if (result.checked > 0) {
    logInfo('domain_health.checked', {
      checked: result.checked,
      healthy: result.healthy,
      unhealthy: result.unhealthy,
      unknown: result.unknown,
      alertsSent: result.alertsSent,
    });
  }
  return result;
}
