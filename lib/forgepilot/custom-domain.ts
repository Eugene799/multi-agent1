import { randomBytes } from 'node:crypto';
import { all, run } from './db';
import { describeCloudflareError } from './cloudflare-errors';
import { CLOUDFLARE_API_BASE } from './deploy-credentials';
import { previewWorkerName } from './preview-names';
import type { BuildProject } from './types';
import type { DomainHealthState, DomainHealthStatus } from './domain-health';

export const CUSTOM_DOMAIN_LIMIT = 5;
const CLOUDFLARE_TIMEOUT_MS = 20_000;
const DEFAULT_PLATFORM_HOSTS = ['network-x-ai.win'];

/**
 * Second-level public suffixes common enough to meet in customer domains.
 * They stop `app.example.co.uk` from being added to Cloudflare as `co.uk`.
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'ac.uk',
  'ac.jp',
  'ac.nz',
  'co.ae',
  'co.ao',
  'co.bw',
  'co.ck',
  'co.id',
  'co.il',
  'co.in',
  'co.jp',
  'co.ke',
  'co.kr',
  'co.mz',
  'co.nz',
  'co.th',
  'co.tz',
  'co.ug',
  'co.uk',
  'co.za',
  'co.zm',
  'co.zw',
  'com.af',
  'com.ar',
  'com.au',
  'com.bd',
  'com.bh',
  'com.bn',
  'com.bo',
  'com.br',
  'com.bz',
  'com.cn',
  'com.co',
  'com.cr',
  'com.do',
  'com.dz',
  'com.ec',
  'com.eg',
  'com.et',
  'com.fj',
  'com.gh',
  'com.gt',
  'com.gu',
  'com.gy',
  'com.hk',
  'com.hn',
  'com.iq',
  'com.jm',
  'com.jo',
  'com.kh',
  'com.kw',
  'com.la',
  'com.lb',
  'com.lk',
  'com.ly',
  'com.ma',
  'com.mm',
  'com.mo',
  'com.mx',
  'com.my',
  'com.ng',
  'com.ni',
  'com.np',
  'com.om',
  'com.pa',
  'com.pe',
  'com.pg',
  'com.ph',
  'com.pk',
  'com.pr',
  'com.py',
  'com.qa',
  'com.sa',
  'com.sb',
  'com.sd',
  'com.sg',
  'com.sr',
  'com.sv',
  'com.tn',
  'com.tr',
  'com.tt',
  'com.tw',
  'com.ua',
  'com.uy',
  'com.ve',
  'com.vn',
  'com.vu',
  'edu.au',
  'go.jp',
  'gov.uk',
  'me.uk',
  'ne.jp',
  'net.au',
  'net.br',
  'net.cn',
  'net.in',
  'net.nz',
  'net.za',
  'or.jp',
  'org.au',
  'org.br',
  'org.cn',
  'org.in',
  'org.nz',
  'org.uk',
]);

export type CustomDomainStatus =
  | 'pending_dns'
  | 'pending_certificate'
  | 'active'
  | 'error';

export type CustomDomainHttpsStatus = 'pending' | 'active';

export type CustomDomainConnection = 'nameservers' | 'cname';

export type CustomDomainErrorCode =
  | 'invalid_hostname'
  | 'invalid_connection'
  | 'cname_not_configured'
  | 'saas_failed'
  | 'project_not_found'
  | 'project_not_published'
  | 'hostname_in_use'
  | 'domain_limit'
  | 'missing_credentials'
  | 'zone_failed'
  | 'zone_in_other_account'
  | 'zone_in_other_workspace'
  | 'attach_failed'
  | 'cloudflare_failed'
  | 'domain_not_found'
  | 'detach_failed'
  | 'domain_unavailable';

export class CustomDomainError extends Error {
  constructor(
    message: string,
    readonly code: CustomDomainErrorCode,
    readonly status: number
  ) {
    super(message);
    this.name = 'CustomDomainError';
  }
}

export interface CustomDomainRecord {
  id: string;
  projectId: string;
  hostname: string;
  zoneId: string;
  zoneName: string;
  zoneStatus: string;
  nameServers: string[];
  workerName: string;
  connectionMode: CustomDomainConnection;
  cnameTarget: string | null;
  saasZoneId: string | null;
  customHostnameId: string | null;
  saasRouteId: string | null;
  cloudflareDomainId: string | null;
  certificateId: string | null;
  status: CustomDomainStatus;
  httpsStatus: CustomDomainHttpsStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  lastCheckedAt: string | null;
  verifiedAt: string | null;
  healthStatus: DomainHealthStatus | null;
  healthDns: DomainHealthState | null;
  healthHttps: DomainHealthState | null;
  healthUptime: DomainHealthState | null;
  healthDetail: string | null;
  healthCheckedAt: string | null;
}

export interface CloudflareCredentialsInput {
  token: string;
  accountId: string;
}

export interface CustomDomainZone {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
  accountId: string | null;
}

interface DomainRow {
  id: string;
  workspace_id: string;
  project_id: string;
  hostname: string;
  zone_id: string;
  zone_name: string;
  zone_status: string;
  name_servers: string;
  worker_name: string;
  connection_mode: string | null;
  cname_target: string | null;
  saas_zone_id: string | null;
  custom_hostname_id: string | null;
  saas_route_id: string | null;
  cloudflare_domain_id: string | null;
  certificate_id: string | null;
  status: string;
  https_status: string;
  last_error: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  last_checked_at: string | null;
  verified_at: string | null;
  health_status: string | null;
  health_dns: string | null;
  health_https: string | null;
  health_uptime: string | null;
  health_detail: string | null;
  health_checked_at: string | null;
  health_alerted: string | null;
}

interface DomainZoneRow {
  zone_id: string;
  zone_name: string;
  workspace_id: string;
  zone_status: string;
  name_servers: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface CloudflareReply {
  ok: boolean;
  status: number;
  result: unknown;
  detail: string;
  errorCode?: number;
}

interface CertificatePack {
  status?: unknown;
  hosts?: unknown;
  certificates?: unknown;
}

interface NormalizeDomainOptions {
  zoneName?: string;
  reservedHostnames?: string[];
}

function invalidHostname(message: string): CustomDomainError {
  return new CustomDomainError(message, 'invalid_hostname', 400);
}

function isValidHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  const last = labels[labels.length - 1];
  // An all-number top-level label is an IP address fragment, not a domain.
  if (!/[a-z]/.test(last)) return false;
  return true;
}

function parseHostInput(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw invalidHostname('Enter the web address you own, for example app.example.com.');
  }
  if (trimmed.length > 2048) {
    throw invalidHostname('That web address is too long. Enter a domain or subdomain, for example app.example.com.');
  }
  if (trimmed.includes('*')) {
    throw invalidHostname('Enter one web address without a wildcard, for example app.example.com.');
  }

  let parsed: URL;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    parsed = new URL(withScheme);
  } catch {
    throw invalidHostname('Enter a valid web address, for example app.example.com.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidHostname('Enter a web address that starts with http:// or https://, or just the domain name.');
  }
  if (parsed.username || parsed.password) {
    throw invalidHostname('Enter only the web address, without a user name or password.');
  }
  if (parsed.port) {
    throw invalidHostname('Enter a web address without a port number. HTTPS uses port 443 on its own.');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!isValidHostname(hostname)) {
    throw invalidHostname('Enter a valid public domain or subdomain, for example app.example.com. IP addresses and local names are not supported.');
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw invalidHostname('Local names cannot be connected. Enter a public domain or subdomain you own.');
  }
  if (hostname === 'workers.dev' || hostname.endsWith('.workers.dev')) {
    throw invalidHostname('Use a web address you own. workers.dev addresses belong to Cloudflare.');
  }
  return hostname;
}

function registrableDomainFor(hostname: string): string {
  const labels = hostname.split('.');
  if (labels.length <= 2) return hostname;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Normalises what a user types (a bare host, a URL with a path, uppercase or a
 * trailing dot) and finds the root domain Cloudflare needs for the zone.
 */
export function normalizeCustomHostname(
  raw: string,
  options: NormalizeDomainOptions = {}
): { hostname: string; zoneName: string } {
  const hostname = parseHostInput(raw);
  const reserved = (options.reservedHostnames ?? [])
    .map((item) => item.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
  if (
    reserved.some(
      (item) => hostname === item || hostname.endsWith(`.${item}`)
    )
  ) {
    throw invalidHostname('This web address belongs to ForgePilot. Enter a domain or subdomain you own.');
  }

  let zoneName: string;
  if (typeof options.zoneName === 'string' && options.zoneName.trim()) {
    zoneName = parseHostInput(options.zoneName);
    if (hostname !== zoneName && !hostname.endsWith(`.${zoneName}`)) {
      throw invalidHostname(
        `The web address ${hostname} does not belong to the domain ${zoneName}.`
      );
    }
  } else {
    zoneName = registrableDomainFor(hostname);
  }

  if (zoneName.split('.').length < 2) {
    throw invalidHostname('Enter a web address with a top-level domain, for example example.com.');
  }
  return { hostname, zoneName };
}

export function platformReservedHostnames(
  env: Record<string, string | undefined> = process.env
): string[] {
  const hosts = new Set(DEFAULT_PLATFORM_HOSTS);
  for (const key of ['APP_URL', 'NEXT_PUBLIC_APP_URL']) {
    const value = (env[key] ?? '').trim();
    if (!value) continue;
    try {
      const host = new URL(value).hostname.toLowerCase();
      if (host) hosts.add(host);
    } catch {
      // An invalid APP_URL cannot reserve a hostname.
    }
  }
  return [...hosts];
}

export interface CnameSaasConfig {
  zoneName: string;
  cnameTarget: string;
  fallbackOrigin: string;
}

/**
 * Resolves the platform Cloudflare zone that hosts CNAME custom hostnames.
 * CLOUDFLARE_SAAS_ZONE names it explicitly; otherwise the zone of APP_URL is
 * used. Cloudflare for SaaS must already be enabled on that zone in the
 * Cloudflare dashboard.
 */
export function resolveCnameSaasConfig(
  env: Record<string, string | undefined> = process.env
): CnameSaasConfig | null {
  let zoneName = '';
  const configuredZone = (env.CLOUDFLARE_SAAS_ZONE ?? '').trim();
  if (configuredZone) {
    try {
      zoneName = parseHostInput(configuredZone);
    } catch {
      return null;
    }
  } else {
    for (const key of ['APP_URL', 'NEXT_PUBLIC_APP_URL']) {
      const value = (env[key] ?? '').trim();
      if (!value) continue;
      try {
        const host = new URL(value).hostname.toLowerCase().replace(/\.$/, '');
        const candidate = registrableDomainFor(host);
        if (isValidHostname(candidate)) {
          zoneName = candidate;
          break;
        }
      } catch {
        // An invalid APP_URL cannot identify a SaaS zone.
      }
    }
  }
  if (!zoneName) return null;

  let cnameTarget = `customers.${zoneName}`;
  const configuredTarget = (env.CLOUDFLARE_CNAME_TARGET ?? '').trim();
  if (configuredTarget) {
    try {
      cnameTarget = parseHostInput(configuredTarget);
    } catch {
      return null;
    }
  }
  const fallbackOrigin = `proxy-fallback.${zoneName}`;
  if (
    cnameTarget === zoneName ||
    !cnameTarget.endsWith(`.${zoneName}`) ||
    cnameTarget === fallbackOrigin
  ) {
    return null;
  }
  return { zoneName, cnameTarget, fallbackOrigin };
}

export function certificateCoversHostname(
  pattern: string,
  hostname: string
): boolean {
  const cleanPattern = pattern.trim().toLowerCase().replace(/\.$/, '');
  const cleanHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!cleanPattern || !cleanHost) return false;
  if (cleanPattern === cleanHost) return true;
  if (!cleanPattern.startsWith('*.')) return false;
  const suffix = cleanPattern.slice(2);
  if (!suffix || !cleanHost.endsWith(`.${suffix}`)) return false;
  const prefix = cleanHost.slice(0, -(suffix.length + 1));
  return prefix.length > 0 && !prefix.includes('.');
}

export type CertificateHostState =
  | { state: 'active' }
  | { state: 'pending' }
  | { state: 'failed'; status: string };

const FAILED_CERTIFICATE_STATUSES = new Set([
  'expired',
  'deleted',
  'validation_timed_out',
  'validation_failed',
  'failed',
  'canceled',
  'cancelled',
  'revoked',
]);

function certificatePackHosts(raw: CertificatePack): string[] {
  const patterns: string[] = [];
  if (Array.isArray(raw.hosts)) {
    for (const host of raw.hosts) {
      if (typeof host === 'string') patterns.push(host);
    }
  }
  return patterns;
}

function activeCertificateHosts(raw: CertificatePack): string[] {
  const patterns = certificatePackHosts(raw);
  if (Array.isArray(raw.certificates)) {
    for (const rawCert of raw.certificates) {
      if (!rawCert || typeof rawCert !== 'object') continue;
      const cert = rawCert as { status?: unknown; hosts?: unknown };
      if (typeof cert.status !== 'string' || cert.status.toLowerCase() !== 'active') {
        continue;
      }
      if (Array.isArray(cert.hosts)) {
        for (const host of cert.hosts) {
          if (typeof host === 'string') patterns.push(host);
        }
      }
    }
  }
  return patterns;
}

/** Reads active, pending or failed certificate state for one hostname. */
export function certificateStateForHost(
  packs: unknown,
  hostname: string
): CertificateHostState {
  if (!Array.isArray(packs)) return { state: 'pending' };
  let failedStatus = '';
  for (const raw of packs as CertificatePack[]) {
    if (!raw || typeof raw !== 'object') continue;
    const packStatus =
      typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
    if (!packStatus) continue;
    if (packStatus === 'active') {
      const hosts = activeCertificateHosts(raw);
      if (hosts.some((pattern) => certificateCoversHostname(pattern, hostname))) {
        return { state: 'active' };
      }
      continue;
    }
    if (FAILED_CERTIFICATE_STATUSES.has(packStatus)) {
      const hosts = certificatePackHosts(raw);
      if (hosts.some((pattern) => certificateCoversHostname(pattern, hostname))) {
        failedStatus = packStatus;
      }
    }
  }
  return failedStatus
    ? { state: 'failed', status: failedStatus }
    : { state: 'pending' };
}

/** True when Cloudflare lists an active certificate that covers the host. */
export function hostHasActiveCertificate(
  packs: unknown,
  hostname: string
): boolean {
  return certificateStateForHost(packs, hostname).state === 'active';
}

export function hasPublishedPreview(project: BuildProject): boolean {
  return (project.deployments ?? []).some((deployment) => {
    if (!deployment.url) return false;
    if (deployment.environment === 'preview') {
      return deployment.status === 'deployed' || deployment.status === 'pending';
    }
    return deployment.environment === 'production' && deployment.status === 'deployed';
  });
}

/** The Worker that serves the active production release, when one exists. */
async function activeProductionWorkerName(projectId: string): Promise<string | null> {
  const rows = await all<{ worker_name: string }>(
    `SELECT worker_name FROM project_releases
      WHERE project_id = ? AND is_active = 1
      ORDER BY created_at DESC LIMIT 1`,
    [projectId]
  );
  return rows[0]?.worker_name ? String(rows[0].worker_name) : null;
}

async function callCloudflare(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Promise<CloudflareReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUDFLARE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: unknown;
      errors?: Array<{ code?: number; message?: string }>;
    } | null;
    const ok = res.ok && Boolean(data?.success);
    const reason = describeCloudflareError(data?.errors, res.status);
    return {
      ok,
      status: res.status,
      result: data?.result,
      detail: ok
        ? `Cloudflare accepted the request (HTTP ${res.status}).`
        : `Cloudflare rejected the request: ${reason}`,
      errorCode:
        typeof data?.errors?.[0]?.code === 'number'
          ? data.errors[0].code
          : undefined,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return {
      ok: false,
      status: 0,
      result: undefined,
      detail: `Cloudflare request failed: ${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseZone(value: unknown): CustomDomainZone | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as {
    id?: unknown;
    name?: unknown;
    status?: unknown;
    name_servers?: unknown;
    account?: { id?: unknown } | null;
  };
  const id = typeof raw.id === 'string' ? raw.id : '';
  const name = typeof raw.name === 'string' ? raw.name.toLowerCase() : '';
  if (!id || !name) return null;
  return {
    id,
    name,
    status: typeof raw.status === 'string' ? raw.status.toLowerCase() : 'pending',
    nameServers: Array.isArray(raw.name_servers)
      ? raw.name_servers.filter((item): item is string => typeof item === 'string')
      : [],
    accountId:
      raw.account && typeof raw.account.id === 'string' ? raw.account.id : null,
  };
}

type ZoneLookup =
  | { ok: true; zone: CustomDomainZone | null; inOtherAccount?: false }
  | { ok: false; detail: string; inOtherAccount: boolean };

async function findZoneByName(
  credentials: CloudflareCredentialsInput,
  zoneName: string,
  fetchImpl: typeof fetch
): Promise<ZoneLookup> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones?name=${encodeURIComponent(zoneName)}&per_page=50`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return { ok: false, detail: reply.detail, inOtherAccount: false };
  }
  const list = Array.isArray(reply.result) ? reply.result : [];
  const matching = list
    .map(parseZone)
    .filter((zone): zone is CustomDomainZone => zone !== null && zone.name === zoneName);
  const ours = matching.find(
    (zone) => !zone.accountId || zone.accountId === credentials.accountId
  );
  if (ours) return { ok: true, zone: ours };
  if (matching.length > 0) {
    return {
      ok: false,
      detail: `${zoneName} is already in another Cloudflare account. Move it to the Cloudflare account that publishes this app, or use another domain.`,
      inOtherAccount: true,
    };
  }
  return { ok: true, zone: null };
}

async function readDomainZone(
  zoneId: string,
  zoneName: string
): Promise<DomainZoneRow | null> {
  const rows = await all<DomainZoneRow>(
    'SELECT * FROM domain_zones WHERE zone_id = ? OR zone_name = ?',
    [zoneId, zoneName]
  );
  return rows[0] ?? null;
}

async function ownedZoneOrThrow(
  zone: CustomDomainZone,
  workspaceId: string
): Promise<CustomDomainZone> {
  const owner = await readDomainZone(zone.id, zone.name);
  if (!owner) {
    throw new CustomDomainError(
      `${zone.name} is already in the ForgePilot Cloudflare account and is not owned by this workspace. Use a different domain.`,
      'zone_in_other_workspace',
      409
    );
  }
  if (String(owner.workspace_id) !== workspaceId) {
    throw new CustomDomainError(
      `${zone.name} is already connected to another workspace. Disconnect it there first.`,
      'zone_in_other_workspace',
      409
    );
  }
  return zone;
}

export async function deleteCloudflareZone(
  zoneId: string,
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (reply.ok) {
    return { ok: true, status: reply.status, detail: 'Cloudflare deleted the zone.' };
  }
  if (reply.status === 404) {
    return { ok: true, status: 404, detail: 'Cloudflare no longer has this zone.' };
  }
  return { ok: false, status: reply.status, detail: reply.detail };
}

async function ensureZone(
  credentials: CloudflareCredentialsInput,
  input: {
    workspaceId: string;
    zoneName: string;
    hostname: string;
    createdBy: string;
    nowIso: string;
  },
  fetchImpl: typeof fetch
): Promise<{ zone: CustomDomainZone; created: boolean }> {
  const { workspaceId, zoneName, hostname, createdBy, nowIso } = input;
  const hostLabels = hostname.split('.');
  let candidate = zoneName;
  let conflictRetries = 0;
  // A root guess for an uncommon country suffix can be a public suffix itself.
  // When Cloudflare says it is not a registered domain, add the next label to
  // the left and try again until the hostname itself.
  for (let attempt = 0; attempt < hostLabels.length + 1; attempt += 1) {
    const existing = await findZoneByName(credentials, candidate, fetchImpl);
    if (!existing.ok) {
      throw new CustomDomainError(
        existing.inOtherAccount
          ? existing.detail
          : `Cloudflare could not look up ${candidate}: ${existing.detail}`,
        existing.inOtherAccount ? 'zone_in_other_account' : 'zone_failed',
        existing.inOtherAccount ? 409 : 502
      );
    }
    if (existing.zone) {
      return {
        zone: await ownedZoneOrThrow(existing.zone, workspaceId),
        created: false,
      };
    }

    const reply = await callCloudflare(fetchImpl, `${CLOUDFLARE_API_BASE}/zones`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: candidate,
        account: { id: credentials.accountId },
        type: 'full',
      }),
    });
    if (reply.ok) {
      const zone = parseZone(reply.result);
      if (!zone) {
        throw new CustomDomainError(
          `Cloudflare added ${candidate} but did not return its zone id. Retry in a moment.`,
          'zone_failed',
          502
        );
      }
      try {
        await run(
          `INSERT INTO domain_zones
             (zone_id, zone_name, workspace_id, zone_status, name_servers,
              created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            zone.id,
            zone.name,
            workspaceId,
            zone.status,
            JSON.stringify(zone.nameServers),
            createdBy,
            nowIso,
            nowIso,
          ]
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          const raced = await readDomainZone(zone.id, zone.name);
          if (raced && String(raced.workspace_id) !== workspaceId) {
            throw new CustomDomainError(
              `${zone.name} is already connected to another workspace. Disconnect it there first.`,
              'zone_in_other_workspace',
              409
            );
          }
          if (!raced) {
            throw new CustomDomainError(
              `${zone.name} is already in the ForgePilot Cloudflare account and is not owned by this workspace. Use a different domain.`,
              'zone_in_other_workspace',
              409
            );
          }
        } else {
          // Do not leave a zone the platform cannot attribute to a workspace.
          await deleteCloudflareZone(zone.id, credentials, fetchImpl);
          throw error;
        }
      }
      return { zone, created: true };
    }

    if (reply.errorCode === 1061 && conflictRetries === 0) {
      // Another request may have added the same zone. Look it up and check its owner.
      conflictRetries += 1;
      continue;
    }
    const candidateLabels = candidate.split('.').length;
    const canGrow =
      hostLabels.length > candidateLabels &&
      (reply.errorCode === 1049 || reply.errorCode === 1099);
    if (canGrow) {
      candidate = hostLabels.slice(-(candidateLabels + 1)).join('.');
      continue;
    }
    throw new CustomDomainError(
      `Could not add ${candidate} to Cloudflare: ${reply.detail}`,
      'zone_failed',
      502
    );
  }
  throw new CustomDomainError(
    `Could not find a registered domain in ${hostname}.`,
    'zone_failed',
    502
  );
}

async function readZoneById(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; zone: CustomDomainZone }
  | { ok: false; status: number; detail: string }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return { ok: false, status: reply.status, detail: reply.detail };
  }
  const zone = parseZone(reply.result);
  if (!zone) {
    return {
      ok: false,
      status: 502,
      detail: 'Cloudflare returned an incomplete zone record.',
    };
  }
  return { ok: true, zone };
}

async function attachWorkerDomain(
  credentials: CloudflareCredentialsInput,
  input: {
    hostname: string;
    service: string;
    zoneId: string;
    zoneName: string;
  },
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; id: string; certId: string | null }
  | { ok: false; detail: string; errorCode?: number }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}/workers/domains`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname: input.hostname,
        service: input.service,
        enabled: true,
        zone_id: input.zoneId,
        zone_name: input.zoneName,
      }),
    }
  );
  if (!reply.ok) {
    const hint =
      reply.status === 409 && reply.errorCode !== 100116
        ? ' If the domain already has a DNS record for this address, remove that record in Cloudflare and click Check status.'
        : '';
    const reason = reply.detail.replace(/^Cloudflare rejected the request:\s*/, '');
    return {
      ok: false,
      detail: `Could not connect ${input.hostname} to the published app: ${reason}${hint}`,
      errorCode: reply.errorCode,
    };
  }
  const result = (reply.result ?? {}) as { id?: unknown; cert_id?: unknown };
  const id = typeof result.id === 'string' ? result.id : '';
  if (!id) {
    return {
      ok: false,
      detail: `Cloudflare did not return an id for the connected domain ${input.hostname}.`,
    };
  }
  return {
    ok: true,
    id,
    certId: typeof result.cert_id === 'string' && result.cert_id ? result.cert_id : null,
  };
}

async function readWorkerDomain(
  credentials: CloudflareCredentialsInput,
  domainId: string,
  fetchImpl: typeof fetch
): Promise<
  | {
      ok: true;
      service: string;
      enabled: boolean;
      certId: string | null;
    }
  | { ok: false; status: number; detail: string }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}/workers/domains/${encodeURIComponent(domainId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return { ok: false, status: reply.status, detail: reply.detail };
  }
  const result = (reply.result ?? {}) as {
    service?: unknown;
    enabled?: unknown;
    cert_id?: unknown;
  };
  return {
    ok: true,
    service: typeof result.service === 'string' ? result.service : '',
    enabled: result.enabled !== false,
    certId: typeof result.cert_id === 'string' && result.cert_id ? result.cert_id : null,
  };
}

export async function detachWorkerDomainRecord(
  domainId: string,
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; status: number; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}/workers/domains/${encodeURIComponent(domainId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (reply.ok) {
    return {
      ok: true,
      status: reply.status,
      detail: 'Cloudflare removed the custom domain route.',
    };
  }
  if (reply.status === 404) {
    return {
      ok: true,
      status: 404,
      detail: 'Cloudflare no longer has a custom domain route with that id.',
    };
  }
  return { ok: false, status: reply.status, detail: reply.detail };
}

interface CloudflareDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
}

interface CloudflareWorkerRoute {
  id: string;
  pattern: string;
  script: string | null;
}

interface CustomHostnameState {
  id: string;
  hostname: string;
  status: string;
  sslStatus: string;
  verificationErrors: string[];
  sslValidationErrors: string[];
}

interface CnameSaasTarget {
  saasZoneId: string;
  cnameTarget: string;
}

const CNAME_VALIDATION_PATHS = [
  '/.well-known/pki-validation/*',
  '/.well-known/acme-challenge/*',
  '/.well-known/cf-custom-hostname-challenge/*',
];

const CNAME_SETUP_HINT =
  'In Cloudflare, enable Cloudflare for SaaS for the SaaS zone and make sure the API token has Zone: Read, DNS: Edit, Workers Routes: Edit and SSL and Certificates: Edit.';

const ACTIVE_CUSTOM_HOSTNAME_STATUSES = new Set(['active', 'active_redeploying']);
const FAILED_CUSTOM_HOSTNAME_STATUSES = new Set([
  'blocked',
  'deleted',
  'failed',
  'inactive',
  'moved',
  'pending_blocked',
  'pending_deletion',
  'test_blocked',
  'test_failed',
]);
const FAILED_CUSTOM_HOSTNAME_SSL_STATUSES = new Set([
  'canceled',
  'cancelled',
  'deactivated',
  'deleted',
  'deployment_timed_out',
  'expired',
  'failed',
  'holding_deployment',
  'inactive',
  'initializing_timed_out',
  'issuance_timed_out',
  'pending_cleanup',
  'pending_deletion',
  'pending_expiration',
  'revoked',
  'validation_failed',
  'validation_timed_out',
]);

function cloudflareReason(detail: string): string {
  return detail
    .replace(/^Cloudflare rejected the request:\s*/, '')
    .replace(/^Cloudflare request failed:\s*/, '');
}

function parseCloudflareErrorMessages(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const messages: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) {
      messages.push(item.trim());
    } else if (item && typeof item === 'object') {
      const message = (item as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) {
        messages.push(message.trim());
      }
    }
  }
  return messages;
}

function cleanHost(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/\.$/, '')
    : '';
}

function parseDnsRecord(value: unknown): CloudflareDnsRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as {
    id?: unknown;
    type?: unknown;
    name?: unknown;
    content?: unknown;
    proxied?: unknown;
  };
  if (
    typeof raw.id !== 'string' ||
    typeof raw.type !== 'string' ||
    typeof raw.name !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    type: raw.type.toUpperCase(),
    name: cleanHost(raw.name),
    content: typeof raw.content === 'string' ? raw.content.trim() : '',
    proxied: raw.proxied === true,
  };
}

function parseWorkerRoute(value: unknown): CloudflareWorkerRoute | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { id?: unknown; pattern?: unknown; script?: unknown };
  if (typeof raw.id !== 'string' || typeof raw.pattern !== 'string') return null;
  return {
    id: raw.id,
    pattern: raw.pattern,
    script:
      typeof raw.script === 'string' && raw.script.trim() ? raw.script : null,
  };
}

function parseCustomHostname(value: unknown): CustomHostnameState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as {
    id?: unknown;
    hostname?: unknown;
    status?: unknown;
    verification_errors?: unknown;
    ssl?: unknown;
  };
  if (typeof raw.id !== 'string' || typeof raw.hostname !== 'string') return null;
  const ssl =
    raw.ssl && typeof raw.ssl === 'object'
      ? (raw.ssl as {
          status?: unknown;
          validation_errors?: unknown;
        })
      : null;
  const sslValidationErrors: string[] = [];
  if (ssl && Array.isArray(ssl.validation_errors)) {
    for (const item of ssl.validation_errors) {
      if (typeof item === 'string' && item.trim()) {
        sslValidationErrors.push(item.trim());
      } else if (item && typeof item === 'object') {
        const message = (item as { message?: unknown }).message;
        if (typeof message === 'string' && message.trim()) {
          sslValidationErrors.push(message.trim());
        }
      }
    }
  }
  return {
    id: raw.id,
    hostname: cleanHost(raw.hostname),
    status:
      typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'pending',
    sslStatus:
      ssl && typeof ssl.status === 'string'
        ? ssl.status.trim().toLowerCase()
        : 'pending',
    verificationErrors: Array.isArray(raw.verification_errors)
      ? raw.verification_errors.filter(
          (item): item is string => typeof item === 'string' && item.trim() !== ''
        )
      : [],
    sslValidationErrors,
  };
}

async function listDnsRecords(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  name: string,
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; records: CloudflareDnsRecord[] }
  | { ok: false; detail: string }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}&per_page=100`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return {
      ok: false,
      detail: `Cloudflare could not read DNS records for ${name}: ${cloudflareReason(reply.detail)}`,
    };
  }
  const list = Array.isArray(reply.result) ? reply.result : [];
  const wanted = cleanHost(name);
  return {
    ok: true,
    records: list
      .map(parseDnsRecord)
      .filter(
        (record): record is CloudflareDnsRecord =>
          record !== null && record.name === wanted
      ),
  };
}

async function createDnsRecord(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );
  return reply.ok
    ? { ok: true }
    : { ok: false, detail: cloudflareReason(reply.detail) };
}

async function ensureCnameFallbackOrigin(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  zoneName: string,
  fallbackHost: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true; origin: string } | { ok: false; detail: string }> {
  const read = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (read.ok) {
    const raw = (read.result ?? {}) as {
      origin?: unknown;
      status?: unknown;
      errors?: unknown;
    };
    const origin = cleanHost(raw.origin);
    const status =
      typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
    const errors = parseCloudflareErrorMessages(raw.errors);
    if (origin && status !== 'pending_deletion' && status !== 'deleted') {
      const statusNote = status ? ` (status: ${status})` : '';
      if (
        errors.length > 0 ||
        ['deployment_timed_out', 'failed', 'inactive'].includes(status)
      ) {
        return {
          ok: false,
          detail: `Cloudflare reports that the current fallback origin ${origin} for ${zoneName} is not ready${statusNote}${errors.length > 0 ? `: ${errors.join(' ')}` : ''}. ${CNAME_SETUP_HINT}`,
        };
      }
      if (
        ['initializing', 'pending', 'pending_deployment'].includes(status)
      ) {
        return {
          ok: false,
          detail: `Cloudflare is still preparing the fallback origin ${origin} for ${zoneName} (status: ${status}). Retry in a few minutes.`,
        };
      }
      return { ok: true, origin };
    }
    if (origin && status === 'pending_deletion') {
      return {
        ok: false,
        detail: `Cloudflare is still deleting the previous fallback origin for ${zoneName}. Retry in a few minutes.`,
      };
    }
  } else if (read.status !== 404) {
    return {
      ok: false,
      detail: `Cloudflare could not read the CNAME fallback origin for ${zoneName}: ${cloudflareReason(read.detail)}. ${CNAME_SETUP_HINT}`,
    };
  }

  const existing = await listDnsRecords(
    credentials,
    zoneId,
    fallbackHost,
    fetchImpl
  );
  if (!existing.ok) {
    return { ok: false, detail: `${existing.detail}. ${CNAME_SETUP_HINT}` };
  }
  const proxied = existing.records.find(
    (record) =>
      record.proxied && ['A', 'AAAA', 'CNAME'].includes(record.type)
  );
  if (!proxied) {
    if (existing.records.length > 0) {
      return {
        ok: false,
        detail: `Cloudflare DNS for ${zoneName} already has an unproxied record at ${fallbackHost}. Make it a proxied A, AAAA or CNAME record so Cloudflare for SaaS can use it as the fallback origin.`,
      };
    }
    const created = await createDnsRecord(
      credentials,
      zoneId,
      {
        type: 'AAAA',
        name: fallbackHost,
        content: '100::',
        proxied: true,
        ttl: 1,
      },
      fetchImpl
    );
    if (!created.ok) {
      return {
        ok: false,
        detail: `Cloudflare could not add the fallback origin DNS record ${fallbackHost}: ${created.detail}. ${CNAME_SETUP_HINT}`,
      };
    }
  }

  const update = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/custom_hostnames/fallback_origin`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ origin: fallbackHost }),
    }
  );
  if (!update.ok) {
    return {
      ok: false,
      detail: `Cloudflare could not set ${fallbackHost} as the fallback origin for ${zoneName}: ${cloudflareReason(update.detail)}. ${CNAME_SETUP_HINT}`,
    };
  }
  const updated = (update.result ?? {}) as { status?: unknown; errors?: unknown };
  const updatedStatus =
    typeof updated.status === 'string'
      ? updated.status.trim().toLowerCase()
      : '';
  const updatedErrors = parseCloudflareErrorMessages(updated.errors);
  if (
    updatedErrors.length > 0 ||
    ['deleted', 'deployment_timed_out', 'failed', 'inactive', 'pending_deletion'].includes(
      updatedStatus
    )
  ) {
    return {
      ok: false,
      detail: `Cloudflare could not activate ${fallbackHost} as the fallback origin for ${zoneName}${updatedStatus ? ` (status: ${updatedStatus})` : ''}${updatedErrors.length > 0 ? `: ${updatedErrors.join(' ')}` : ''}. ${CNAME_SETUP_HINT}`,
    };
  }
  return { ok: true, origin: fallbackHost };
}

async function ensureCnameTargetRecord(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  zoneName: string,
  target: string,
  originHost: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const existing = await listDnsRecords(credentials, zoneId, target, fetchImpl);
  if (!existing.ok) {
    return { ok: false, detail: `${existing.detail}. ${CNAME_SETUP_HINT}` };
  }
  if (existing.records.length > 0) {
    const match = existing.records.find(
      (record) =>
        record.type === 'CNAME' &&
        record.proxied &&
        cleanHost(record.content) === cleanHost(originHost)
    );
    if (match) return { ok: true };
    return {
      ok: false,
      detail: `Cloudflare DNS for ${zoneName} already has a record at ${target} that cannot be used as the CNAME target. Remove or change that record, or set CLOUDFLARE_CNAME_TARGET to another subdomain of ${zoneName}.`,
    };
  }
  const created = await createDnsRecord(
    credentials,
    zoneId,
    {
      type: 'CNAME',
      name: target,
      content: originHost,
      proxied: true,
      ttl: 1,
    },
    fetchImpl
  );
  if (!created.ok) {
    return {
      ok: false,
      detail: `Cloudflare could not add the CNAME target record ${target}: ${created.detail}. ${CNAME_SETUP_HINT}`,
    };
  }
  return { ok: true };
}

async function prepareCnameSaas(
  credentials: CloudflareCredentialsInput,
  config: CnameSaasConfig,
  fetchImpl: typeof fetch
): Promise<CnameSaasTarget> {
  const lookup = await findZoneByName(credentials, config.zoneName, fetchImpl);
  if (!lookup.ok) {
    throw new CustomDomainError(
      lookup.inOtherAccount
        ? `CNAME connections use ${config.zoneName}, which is in another Cloudflare account. Add a zone to the platform Cloudflare account or set CLOUDFLARE_SAAS_ZONE to a zone in this account.`
        : `Cloudflare could not check the CNAME zone ${config.zoneName}: ${cloudflareReason(lookup.detail)}. ${CNAME_SETUP_HINT}`,
      lookup.inOtherAccount ? 'cname_not_configured' : 'saas_failed',
      lookup.inOtherAccount ? 503 : 502
    );
  }
  if (!lookup.zone) {
    throw new CustomDomainError(
      `CNAME connections need an active Cloudflare zone in the platform account for Cloudflare for SaaS. Add ${config.zoneName} to the account, enable Cloudflare for SaaS for it, and set CLOUDFLARE_SAAS_ZONE if this is not the APP_URL zone.`,
      'cname_not_configured',
      503
    );
  }
  if (lookup.zone.status !== 'active') {
    throw new CustomDomainError(
      `CNAME connections need ${config.zoneName} to be active in Cloudflare. Cloudflare reports the zone as ${lookup.zone.status}; activate it first.`,
      'cname_not_configured',
      503
    );
  }
  const fallback = await ensureCnameFallbackOrigin(
    credentials,
    lookup.zone.id,
    lookup.zone.name,
    config.fallbackOrigin,
    fetchImpl
  );
  if (!fallback.ok) {
    throw new CustomDomainError(fallback.detail, 'saas_failed', 502);
  }
  const target = await ensureCnameTargetRecord(
    credentials,
    lookup.zone.id,
    lookup.zone.name,
    config.cnameTarget,
    fallback.origin,
    fetchImpl
  );
  if (!target.ok) {
    throw new CustomDomainError(target.detail, 'saas_failed', 502);
  }
  return {
    saasZoneId: lookup.zone.id,
    cnameTarget: config.cnameTarget,
  };
}

async function findCustomHostname(
  credentials: CloudflareCredentialsInput,
  saasZoneId: string,
  hostname: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true; id: string | null } | { ok: false; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/custom_hostnames?hostname=${encodeURIComponent(hostname)}&per_page=50`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return {
      ok: false,
      detail: `${cloudflareReason(reply.detail)}. ${CNAME_SETUP_HINT}`,
    };
  }
  const list = Array.isArray(reply.result) ? reply.result : [];
  const matching = list
    .map(parseCustomHostname)
    .find((item) => item !== null && item.hostname === cleanHost(hostname));
  return { ok: true, id: matching?.id ?? null };
}

async function createCustomHostname(
  credentials: CloudflareCredentialsInput,
  saasZoneId: string,
  hostname: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true; id: string } | { ok: false; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/custom_hostnames`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname,
        ssl: { method: 'http', type: 'dv' },
      }),
    }
  );
  if (!reply.ok) {
    return {
      ok: false,
      detail: `Cloudflare rejected the CNAME connection for ${hostname}: ${cloudflareReason(reply.detail)}. ${CNAME_SETUP_HINT}`,
    };
  }
  const state = parseCustomHostname(reply.result);
  if (!state?.id) {
    return {
      ok: false,
      detail: `Cloudflare created the CNAME connection for ${hostname} but did not return its id. Click Check status to read it again.`,
    };
  }
  return { ok: true, id: state.id };
}

async function readCustomHostname(
  credentials: CloudflareCredentialsInput,
  saasZoneId: string,
  customHostnameId: string,
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; state: CustomHostnameState }
  | { ok: false; status: number; detail: string }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/custom_hostnames/${encodeURIComponent(customHostnameId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    return {
      ok: false,
      status: reply.status,
      detail: `${cloudflareReason(reply.detail)}. ${CNAME_SETUP_HINT}`,
    };
  }
  const state = parseCustomHostname(reply.result);
  if (!state) {
    return {
      ok: false,
      status: 502,
      detail: 'Cloudflare returned an incomplete CNAME record.',
    };
  }
  return { ok: true, state };
}

async function ensureCnameRoutes(
  credentials: CloudflareCredentialsInput,
  input: {
    saasZoneId: string;
    hostname: string;
    workerName: string;
    fetchImpl: typeof fetch;
  }
): Promise<{ ok: true; routeId: string } | { ok: false; detail: string }> {
  const { saasZoneId, hostname, workerName, fetchImpl } = input;
  const routesUrl = `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/workers/routes`;
  const headers = {
    Authorization: `Bearer ${credentials.token}`,
    'Content-Type': 'application/json',
  };
  const listed = await callCloudflare(fetchImpl, routesUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${credentials.token}` },
  });
  if (!listed.ok) {
    return {
      ok: false,
      detail: `Cloudflare could not read Worker routes for ${hostname}: ${cloudflareReason(listed.detail)}`,
    };
  }
  const routes = (Array.isArray(listed.result) ? listed.result : [])
    .map(parseWorkerRoute)
    .filter((route): route is CloudflareWorkerRoute => route !== null);

  // Cloudflare edge serves HTTP DCV and ownership tokens for SaaS hostnames.
  // More specific routes without a Worker keep our app from intercepting them.
  for (const suffix of CNAME_VALIDATION_PATHS) {
    const pattern = `${hostname}${suffix}`;
    const existing = routes.find(
      (route) => route.pattern.toLowerCase() === pattern.toLowerCase()
    );
    if (existing && !existing.script) continue;
    if (existing) {
      const removed = await callCloudflare(
        fetchImpl,
        `${routesUrl}/${encodeURIComponent(existing.id)}`,
        { method: 'DELETE', headers }
      );
      if (!removed.ok && removed.status !== 404) {
        return {
          ok: false,
          detail: `Cloudflare could not replace the Worker route ${pattern}: ${cloudflareReason(removed.detail)}`,
        };
      }
    }
    const created = await callCloudflare(fetchImpl, routesUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pattern }),
    });
    if (!created.ok) {
      return {
        ok: false,
        detail: `Cloudflare could not add the validation bypass route ${pattern}: ${cloudflareReason(created.detail)}. Check that the API token has Workers Routes: Edit for the SaaS zone.`,
      };
    }
  }

  const workerPattern = `${hostname}/*`;
  const existingWorker = routes.find(
    (route) => route.pattern.toLowerCase() === workerPattern.toLowerCase()
  );
  if (existingWorker) {
    if (existingWorker.script === workerName) {
      return { ok: true, routeId: existingWorker.id };
    }
    const updated = await callCloudflare(
      fetchImpl,
      `${routesUrl}/${encodeURIComponent(existingWorker.id)}`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({ pattern: workerPattern, script: workerName }),
      }
    );
    if (!updated.ok) {
      return {
        ok: false,
        detail: `Cloudflare could not route ${hostname} to ${workerName}: ${cloudflareReason(updated.detail)}. Check that the API token has Workers Routes: Edit for the SaaS zone.`,
      };
    }
    const raw = (updated.result ?? {}) as { id?: unknown };
    return {
      ok: true,
      routeId:
        typeof raw.id === 'string' && raw.id ? raw.id : existingWorker.id,
    };
  }
  const created = await callCloudflare(fetchImpl, routesUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ pattern: workerPattern, script: workerName }),
  });
  if (!created.ok) {
    return {
      ok: false,
      detail: `Cloudflare could not route ${hostname} to ${workerName}: ${cloudflareReason(created.detail)}. Check that the API token has Workers Routes: Edit for the SaaS zone.`,
    };
  }
  const raw = (created.result ?? {}) as { id?: unknown };
  const routeId = typeof raw.id === 'string' ? raw.id : '';
  if (!routeId) {
    return {
      ok: false,
      detail: `Cloudflare routed ${hostname} but did not return the route id. Click Check status to refresh it.`,
    };
  }
  return { ok: true, routeId };
}

async function removeCnameRoutes(
  credentials: CloudflareCredentialsInput,
  saasZoneId: string,
  hostname: string,
  fetchImpl: typeof fetch,
  knownRouteId?: string | null
): Promise<
  | { ok: true; removed: number }
  | { ok: false; removed: number; detail: string }
> {
  const routesUrl = `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/workers/routes`;
  const listed = await callCloudflare(fetchImpl, routesUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${credentials.token}` },
  });
  if (!listed.ok) {
    if (listed.status === 404) return { ok: true, removed: 0 };
    const listDetail = `Cloudflare could not read Worker routes for ${hostname}: ${cloudflareReason(listed.detail)}`;
    if (knownRouteId) {
      const fallback = await callCloudflare(
        fetchImpl,
        `${routesUrl}/${encodeURIComponent(knownRouteId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${credentials.token}` },
        }
      );
      if (fallback.ok) {
        return {
          ok: false,
          removed: 1,
          detail: `${listDetail}. Removed the saved Worker route; try again to finish cleanup.`,
        };
      }
      if (fallback.status !== 404) {
        return {
          ok: false,
          removed: 0,
          detail: `${listDetail}. The saved Worker route could not be removed either: ${cloudflareReason(fallback.detail)}`,
        };
      }
    }
    return { ok: false, removed: 0, detail: listDetail };
  }
  const patterns = new Set(
    [`${hostname}/*`, ...CNAME_VALIDATION_PATHS.map((suffix) => `${hostname}${suffix}`)].map(
      (pattern) => pattern.toLowerCase()
    )
  );
  const routes = (Array.isArray(listed.result) ? listed.result : [])
    .map(parseWorkerRoute)
    .filter(
      (route): route is CloudflareWorkerRoute =>
        route !== null && patterns.has(route.pattern.toLowerCase())
    );
  let removed = 0;
  for (const route of routes) {
    const reply = await callCloudflare(
      fetchImpl,
      `${routesUrl}/${encodeURIComponent(route.id)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${credentials.token}` },
      }
    );
    if (!reply.ok && reply.status !== 404) {
      return {
        ok: false,
        removed,
        detail: `Cloudflare could not remove the Worker route ${route.pattern}: ${cloudflareReason(reply.detail)}`,
      };
    }
    if (reply.ok) removed += 1;
  }
  return { ok: true, removed };
}

async function deleteCustomHostname(
  credentials: CloudflareCredentialsInput,
  saasZoneId: string,
  customHostnameId: string,
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; removed: boolean }
  | { ok: false; detail: string }
> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(saasZoneId)}/custom_hostnames/${encodeURIComponent(customHostnameId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (reply.ok) return { ok: true, removed: true };
  if (reply.status === 404) return { ok: true, removed: false };
  return {
    ok: false,
    detail: `Cloudflare could not remove the CNAME connection: ${cloudflareReason(reply.detail)}`,
  };
}

export interface CleanupCnameResourcesInput {
  hostname: string;
  saasZoneId?: string | null;
  customHostnameId?: string | null;
  saasRouteId?: string | null;
  credentials: CloudflareCredentialsInput;
  fetchImpl?: typeof fetch;
}

/** Removes the Worker routes and SaaS custom hostname; user DNS stays untouched. */
export async function cleanupCnameResources(
  input: CleanupCnameResourcesInput
): Promise<{ ok: boolean; removed: boolean; detail: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const saasZoneId = input.saasZoneId ? String(input.saasZoneId) : '';
  if (!saasZoneId) {
    if (!input.customHostnameId && !input.saasRouteId) {
      return { ok: true, removed: false, detail: '' };
    }
    return {
      ok: false,
      removed: false,
      detail: `The Cloudflare SaaS zone for ${input.hostname} was not saved, so its CNAME connection could not be removed.`,
    };
  }
  const routes = await removeCnameRoutes(
    input.credentials,
    saasZoneId,
    input.hostname,
    fetchImpl,
    input.saasRouteId
  );
  if (!routes.ok) {
    return { ok: false, removed: routes.removed > 0, detail: routes.detail };
  }
  let removed = routes.removed > 0;
  let customHostnameId = input.customHostnameId
    ? String(input.customHostnameId)
    : '';
  if (!customHostnameId) {
    // A saved row can exist without the hostname id when an earlier request was
    // interrupted after Cloudflare created the hostname. Look it up by name so
    // cleanup does not leave an orphan behind.
    const found = await findCustomHostname(
      input.credentials,
      saasZoneId,
      input.hostname,
      fetchImpl
    );
    if (!found.ok) {
      return {
        ok: false,
        removed,
        detail: `Cloudflare could not look up the CNAME connection for ${input.hostname}: ${found.detail}`,
      };
    }
    customHostnameId = found.id ?? '';
  }
  if (customHostnameId) {
    const deleted = await deleteCustomHostname(
      input.credentials,
      saasZoneId,
      customHostnameId,
      fetchImpl
    );
    if (!deleted.ok) {
      return { ok: false, removed, detail: deleted.detail };
    }
    if (deleted.removed) removed = true;
  }
  return { ok: true, removed, detail: '' };
}

async function readHttpsCertificate(
  credentials: CloudflareCredentialsInput,
  zoneId: string,
  hostname: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true; state: CertificateHostState } | { ok: false; detail: string }> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/ssl/certificate_packs?per_page=50`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${credentials.token}` },
    }
  );
  if (!reply.ok) {
    const reason = reply.detail.replace(/^Cloudflare rejected the request:\s*/, '');
    return {
      ok: false,
      detail: `Cloudflare's certificate status could not be read: ${reason}`,
    };
  }
  return { ok: true, state: certificateStateForHost(reply.result, hostname) };
}

function parseNameServers(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function domainStatus(value: string): CustomDomainStatus {
  return value === 'pending_dns' ||
    value === 'pending_certificate' ||
    value === 'active' ||
    value === 'error'
    ? value
    : 'error';
}

function httpsStatus(value: string): CustomDomainHttpsStatus {
  return value === 'active' ? 'active' : 'pending';
}

function healthStatusValue(value: string | null | undefined): DomainHealthStatus | null {
  return value === 'healthy' || value === 'unhealthy' || value === 'unknown'
    ? value
    : null;
}

function healthStateValue(value: string | null | undefined): DomainHealthState | null {
  return value === 'ok' || value === 'broken' || value === 'unknown' ? value : null;
}

function recordFromRow(row: DomainRow): CustomDomainRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    hostname: String(row.hostname),
    zoneId: String(row.zone_id),
    zoneName: String(row.zone_name),
    zoneStatus: String(row.zone_status),
    nameServers: parseNameServers(String(row.name_servers ?? '[]')),
    workerName: String(row.worker_name),
    connectionMode: row.connection_mode === 'cname' ? 'cname' : 'nameservers',
    cnameTarget: row.cname_target ? String(row.cname_target) : null,
    saasZoneId: row.saas_zone_id ? String(row.saas_zone_id) : null,
    customHostnameId: row.custom_hostname_id
      ? String(row.custom_hostname_id)
      : null,
    saasRouteId: row.saas_route_id ? String(row.saas_route_id) : null,
    cloudflareDomainId: row.cloudflare_domain_id ? String(row.cloudflare_domain_id) : null,
    certificateId: row.certificate_id ? String(row.certificate_id) : null,
    status: domainStatus(String(row.status)),
    httpsStatus: httpsStatus(String(row.https_status)),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
    healthStatus: healthStatusValue(row.health_status),
    healthDns: healthStateValue(row.health_dns),
    healthHttps: healthStateValue(row.health_https),
    healthUptime: healthStateValue(row.health_uptime),
    healthDetail: row.health_detail ? String(row.health_detail) : null,
    healthCheckedAt: row.health_checked_at ? String(row.health_checked_at) : null,
  };
}

async function readDomainRow(workspaceId: string, id: string): Promise<DomainRow | null> {
  const rows = await all<DomainRow>(
    'SELECT * FROM project_domains WHERE workspace_id = ? AND id = ?',
    [workspaceId, id]
  );
  return rows[0] ?? null;
}

async function readDomainRowById(id: string): Promise<DomainRow | null> {
  const rows = await all<DomainRow>('SELECT * FROM project_domains WHERE id = ?', [id]);
  return rows[0] ?? null;
}

async function updateDomainRow(
  id: string,
  patch: Record<string, string | null>
): Promise<void> {
  const keys = Object.keys(patch);
  if (keys.length === 0) return;
  const assignments = keys.map((key) => `${key} = ?`).join(', ');
  await run(
    `UPDATE project_domains SET ${assignments} WHERE id = ?`,
    [...keys.map((key) => patch[key]), id]
  );
}

export function customDomainMessage(
  domain: CustomDomainRecord,
  projectName: string
): string {
  switch (domain.status) {
    case 'active':
      return `${domain.hostname} is connected to ${projectName}, and HTTPS is on.`;
    case 'pending_dns':
      if (domain.connectionMode === 'cname') {
        return domain.cnameTarget
          ? `${domain.hostname} is saved. At your DNS provider, add a CNAME record for ${domain.hostname} with the target ${domain.cnameTarget}. Keep your name servers, email and other DNS records unchanged. Then click Check status.`
          : `${domain.hostname} is saved. Add the CNAME record shown by ForgePilot at your DNS provider, then click Check status.`;
      }
      return domain.nameServers.length > 0
        ? `${domain.hostname} is saved. At your domain registrar, change the name servers to ${domain.nameServers.join(' and ')}. Then click Check status.`
        : `${domain.hostname} is saved. Cloudflare did not return name servers yet; click Check status to read them again.`;
    case 'pending_certificate':
      if (domain.connectionMode === 'cname') {
        return domain.lastError
          ? `${domain.hostname} is saved, but HTTPS is not confirmed yet.`
          : `${domain.hostname} is connected to ${projectName}. Cloudflare is still validating the CNAME record and issuing the HTTPS certificate. Click Check status in a few minutes.`;
      }
      return domain.lastError
        ? `${domain.hostname} is connected to ${projectName}, but HTTPS is not confirmed yet.`
        : `${domain.hostname} is connected to ${projectName}. Cloudflare is still issuing the HTTPS certificate. Click Check status in a few minutes.`;
    case 'error':
      if (domain.lastError) return domain.lastError;
      return domain.connectionMode === 'cname' && domain.cnameTarget
        ? `Cloudflare could not finish connecting ${domain.hostname}. Make sure the CNAME record points to ${domain.cnameTarget}, then click Check status to try again.`
        : `Cloudflare could not finish connecting ${domain.hostname}. Click Check status to try again.`;
  }
}

async function syncCnameDomain(
  row: DomainRow,
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch,
  nowMs: number
): Promise<DomainRow> {
  const checkedAt = new Date(nowMs).toISOString();
  const hostname = String(row.hostname);
  const workerName = String(row.worker_name);
  const saasZoneId = row.saas_zone_id ? String(row.saas_zone_id) : '';
  const target = row.cname_target ? String(row.cname_target) : null;
  const finish = async (
    patch: Record<string, string | null>
  ): Promise<DomainRow> => {
    await updateDomainRow(row.id, {
      last_checked_at: checkedAt,
      updated_at: checkedAt,
      ...patch,
    });
    return (await readDomainRowById(row.id)) as DomainRow;
  };
  if (!saasZoneId) {
    const detail = `The CNAME connection for ${hostname} has no saved Cloudflare SaaS zone. Disconnect the address and connect it again.`;
    await finish({
      status: 'error',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
    throw new CustomDomainError(detail, 'saas_failed', 502);
  }

  let customHostnameId = row.custom_hostname_id
    ? String(row.custom_hostname_id)
    : null;
  let state: CustomHostnameState | null = null;
  let statusReadError = '';
  if (customHostnameId) {
    const read = await readCustomHostname(
      credentials,
      saasZoneId,
      customHostnameId,
      fetchImpl
    );
    if (read.ok) {
      state = read.state;
    } else if (read.status === 404) {
      customHostnameId = null;
    } else {
      statusReadError = `Cloudflare's CNAME status could not be read for ${hostname}: ${cloudflareReason(read.detail)}`;
    }
  }

  if (!customHostnameId) {
    const found = await findCustomHostname(
      credentials,
      saasZoneId,
      hostname,
      fetchImpl
    );
    if (!found.ok) {
      const detail = `Cloudflare could not look up the CNAME connection for ${hostname}: ${found.detail}`;
      await finish({
        status: 'error',
        https_status: 'pending',
        last_error: detail,
        verified_at: null,
      });
      throw new CustomDomainError(detail, 'saas_failed', 502);
    }
    customHostnameId = found.id;
    if (!customHostnameId) {
      const created = await createCustomHostname(
        credentials,
        saasZoneId,
        hostname,
        fetchImpl
      );
      if (created.ok) {
        customHostnameId = created.id;
      } else {
        // Another request or an interrupted retry may have created it already.
        const retry = await findCustomHostname(
          credentials,
          saasZoneId,
          hostname,
          fetchImpl
        );
        if (retry.ok && retry.id) {
          customHostnameId = retry.id;
        } else {
          const detail = created.detail;
          await finish({
            status: 'error',
            https_status: 'pending',
            last_error: detail,
            verified_at: null,
          });
          throw new CustomDomainError(detail, 'saas_failed', 502);
        }
      }
    }
    statusReadError = '';
  }

  const routes = await ensureCnameRoutes(credentials, {
    saasZoneId,
    hostname,
    workerName,
    fetchImpl,
  });
  if (!routes.ok) {
    await finish({
      custom_hostname_id: customHostnameId,
      saas_zone_id: saasZoneId,
      status: 'error',
      https_status: 'pending',
      last_error: routes.detail,
      verified_at: null,
    });
    throw new CustomDomainError(routes.detail, 'saas_failed', 502);
  }
  const routeFields: Record<string, string | null> = {
    connection_mode: 'cname',
    custom_hostname_id: customHostnameId,
    saas_zone_id: saasZoneId,
    saas_route_id: routes.routeId,
  };

  if (statusReadError) {
    return finish({
      ...routeFields,
      status: 'pending_certificate',
      https_status: 'pending',
      last_error: statusReadError,
      verified_at: null,
    });
  }

  if (!state) {
    const read = await readCustomHostname(
      credentials,
      saasZoneId,
      customHostnameId,
      fetchImpl
    );
    if (!read.ok) {
      if (read.status === 404) {
        return finish({
          ...routeFields,
          custom_hostname_id: null,
          status: 'pending_dns',
          https_status: 'pending',
          last_error: `Cloudflare no longer has the CNAME connection for ${hostname}. Click Check status to create it again.`,
          verified_at: null,
        });
      }
      const detail = `Cloudflare's CNAME status could not be read for ${hostname}: ${cloudflareReason(read.detail)}`;
      return finish({
        ...routeFields,
        status: 'pending_certificate',
        https_status: 'pending',
        last_error: detail,
        verified_at: null,
      });
    }
    state = read.state;
  }

  const issueText = [
    ...state.verificationErrors,
    ...state.sslValidationErrors,
  ]
    .filter(Boolean)
    .join(' ');
  if (FAILED_CUSTOM_HOSTNAME_STATUSES.has(state.status)) {
    const hint = target
      ? `Make sure the CNAME record for ${hostname} points to ${target}, then click Check status to try again, or disconnect and connect the address again.`
      : 'Click Check status to try again, or disconnect and connect the address again.';
    const detail = `Cloudflare reports that ${hostname} is ${state.status}.${issueText ? ` ${issueText}` : ''} ${hint}`;
    return finish({
      ...routeFields,
      status: 'error',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
  }
  if (FAILED_CUSTOM_HOSTNAME_SSL_STATUSES.has(state.sslStatus)) {
    const hint = target
      ? `Check that the CNAME record points to ${target} and that any CAA records allow the certificate authority, then click Check status, or disconnect and connect the address again.`
      : 'Click Check status to try again, or disconnect and connect the address again.';
    const detail = `Cloudflare could not issue the HTTPS certificate for ${hostname} (certificate status: ${state.sslStatus}).${issueText ? ` ${issueText}` : ''} ${hint}`;
    return finish({
      ...routeFields,
      status: 'error',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
  }
  if (
    ACTIVE_CUSTOM_HOSTNAME_STATUSES.has(state.status) &&
    state.sslStatus === 'active'
  ) {
    return finish({
      ...routeFields,
      status: 'active',
      https_status: 'active',
      last_error: null,
      verified_at: checkedAt,
    });
  }
  if (ACTIVE_CUSTOM_HOSTNAME_STATUSES.has(state.status)) {
    const detail = issueText
      ? `Cloudflare is still checking ${hostname} and the HTTPS certificate: ${issueText}`
      : null;
    return finish({
      ...routeFields,
      status: 'pending_certificate',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
  }
  const detail = issueText
    ? `Cloudflare has not validated ${hostname} yet: ${issueText}`
    : null;
  return finish({
    ...routeFields,
    status: 'pending_dns',
    https_status: 'pending',
    last_error: detail,
    verified_at: null,
  });
}

async function syncCustomDomain(
  row: DomainRow,
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch,
  nowMs: number
): Promise<DomainRow> {
  if (String(row.connection_mode) === 'cname') {
    return syncCnameDomain(row, credentials, fetchImpl, nowMs);
  }
  const checkedAt = new Date(nowMs).toISOString();
  const zoneReply = await readZoneById(credentials, String(row.zone_id), fetchImpl);
  if (!zoneReply.ok) {
    const detail = `Cloudflare could not read the domain zone "${row.zone_name}": ${zoneReply.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`;
    await updateDomainRow(row.id, {
      status: 'error',
      last_error: detail,
      last_checked_at: checkedAt,
      updated_at: checkedAt,
    });
    throw new CustomDomainError(detail, 'zone_failed', 502);
  }

  const zone = zoneReply.zone;
  await run(
    `UPDATE domain_zones
        SET zone_status = ?, name_servers = ?, updated_at = ?
      WHERE zone_id = ? AND workspace_id = ?`,
    [
      zone.status,
      JSON.stringify(zone.nameServers),
      checkedAt,
      String(row.zone_id),
      String(row.workspace_id),
    ]
  );
  const zoneFields: Record<string, string | null> = {
    zone_status: zone.status,
    name_servers: JSON.stringify(zone.nameServers),
    last_checked_at: checkedAt,
    updated_at: checkedAt,
  };

  if (zone.status !== 'active') {
    if (zone.status === 'deleted' || zone.status === 'deactivated' || zone.status === 'moved') {
      const detail = `Cloudflare reports that the domain zone "${zone.name}" is ${zone.status}. Add the domain again or check it in Cloudflare.`;
      await updateDomainRow(row.id, {
        ...zoneFields,
        status: 'error',
        https_status: 'pending',
        last_error: detail,
        verified_at: null,
      });
      throw new CustomDomainError(detail, 'zone_failed', 409);
    }
    await updateDomainRow(row.id, {
      ...zoneFields,
      status: row.cloudflare_domain_id ? 'pending_certificate' : 'pending_dns',
      https_status: 'pending',
      last_error: null,
      verified_at: null,
    });
    return (await readDomainRowById(row.id)) as DomainRow;
  }

  let domainId = row.cloudflare_domain_id ? String(row.cloudflare_domain_id) : null;
  let certId = row.certificate_id ? String(row.certificate_id) : null;

  if (domainId) {
    const current = await readWorkerDomain(credentials, domainId, fetchImpl);
    if (!current.ok) {
      if (current.status === 404) {
        domainId = null;
        certId = null;
      } else {
        const detail = `Cloudflare could not read the connected domain ${row.hostname}: ${current.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`;
        await updateDomainRow(row.id, {
          ...zoneFields,
          status: 'error',
          https_status: 'pending',
          last_error: detail,
          verified_at: null,
        });
        throw new CustomDomainError(detail, 'cloudflare_failed', 502);
      }
    } else if (current.service && current.service !== row.worker_name) {
      const detail = `${row.hostname} is attached to Worker "${current.service}", not this app's Worker "${row.worker_name}". Disconnect the web address and connect it again.`;
      await updateDomainRow(row.id, {
        ...zoneFields,
        status: 'error',
        https_status: 'pending',
        last_error: detail,
        verified_at: null,
      });
      throw new CustomDomainError(detail, 'attach_failed', 409);
    } else if (!current.enabled) {
      domainId = null;
      certId = null;
    } else if (current.certId) {
      certId = current.certId;
    }
  }

  if (!domainId) {
    const attached = await attachWorkerDomain(
      credentials,
      {
        hostname: String(row.hostname),
        service: String(row.worker_name),
        zoneId: String(row.zone_id),
        zoneName: String(row.zone_name),
      },
      fetchImpl
    );
    if (!attached.ok) {
      await updateDomainRow(row.id, {
        ...zoneFields,
        status: 'error',
        https_status: 'pending',
        last_error: attached.detail,
        verified_at: null,
      });
      throw new CustomDomainError(attached.detail, 'attach_failed', 502);
    }
    domainId = attached.id;
    certId = attached.certId;
  }

  const routeFields: Record<string, string | null> = {
    ...zoneFields,
    cloudflare_domain_id: domainId,
    certificate_id: certId,
  };

  const certificate = await readHttpsCertificate(
    credentials,
    String(row.zone_id),
    String(row.hostname),
    fetchImpl
  );
  if (!certificate.ok) {
    const detail = `The web address is connected to the app, but ${certificate.detail}`;
    await updateDomainRow(row.id, {
      ...routeFields,
      status: 'pending_certificate',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
    return (await readDomainRowById(row.id)) as DomainRow;
  }
  if (certificate.state.state === 'active') {
    await updateDomainRow(row.id, {
      ...routeFields,
      status: 'active',
      https_status: 'active',
      last_error: null,
      verified_at: checkedAt,
    });
    return (await readDomainRowById(row.id)) as DomainRow;
  }
  if (certificate.state.state === 'failed') {
    const detail = `Cloudflare could not issue the HTTPS certificate for ${row.hostname} (certificate status: ${certificate.state.status}). Click Check status to try again, or disconnect the web address and connect it again.`;
    await updateDomainRow(row.id, {
      ...routeFields,
      status: 'error',
      https_status: 'pending',
      last_error: detail,
      verified_at: null,
    });
    return (await readDomainRowById(row.id)) as DomainRow;
  }
  await updateDomainRow(row.id, {
    ...routeFields,
    status: 'pending_certificate',
    https_status: 'pending',
    last_error: null,
    verified_at: null,
  });
  return (await readDomainRowById(row.id)) as DomainRow;
}

export async function listCustomDomains(
  workspaceId: string,
  projectId: string
): Promise<CustomDomainRecord[]> {
  const rows = await all<DomainRow>(
    `SELECT * FROM project_domains
      WHERE workspace_id = ? AND project_id = ?
      ORDER BY created_at ASC, id ASC`,
    [workspaceId, projectId]
  );
  return rows.map(recordFromRow);
}

function isUniqueViolation(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.message} ${String((error as { code?: unknown }).code ?? '')}`
      : String(error);
  return /unique|duplicate key|23505/i.test(text);
}

export interface ConnectCustomDomainInput {
  workspaceId: string;
  projectId: string;
  project: BuildProject;
  rawHostname: string;
  zoneName?: string;
  /** How DNS points at ForgePilot: keep current DNS with a CNAME, or move name servers. */
  connection?: string;
  createdBy: string;
  credentials: CloudflareCredentialsInput;
  fetchImpl?: typeof fetch;
  now?: number;
  reservedHostnames?: string[];
}

export interface ConnectCustomDomainResult {
  domain: CustomDomainRecord;
  createdZone: boolean;
  message: string;
  warning?: string;
}

/**
 * Connects a custom web address in one of two ways. A CNAME keeps the user's
 * current DNS and email and adds a Cloudflare for SaaS custom hostname plus
 * Worker routes on the platform SaaS zone. The name-server option adds the
 * user's zone to the platform Cloudflare account and attaches a Worker custom
 * domain once the zone is active.
 */
export async function connectCustomDomain(
  input: ConnectCustomDomainInput
): Promise<ConnectCustomDomainResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const requestedConnection = (input.connection ?? 'nameservers').trim().toLowerCase();
  if (requestedConnection !== 'nameservers' && requestedConnection !== 'cname') {
    throw new CustomDomainError(
      'Choose either the CNAME record option or the Cloudflare name-server option.',
      'invalid_connection',
      400
    );
  }
  const connectionMode: CustomDomainConnection =
    requestedConnection === 'cname' ? 'cname' : 'nameservers';

  if (
    !hasPublishedPreview(input.project) &&
    !(await activeProductionWorkerName(input.projectId))
  ) {
    throw new CustomDomainError(
      'Publish or release this app first. After it has a live address, connect your own web address.',
      'project_not_published',
      409
    );
  }

  const { hostname, zoneName } =
    connectionMode === 'cname'
      ? normalizeCustomHostname(input.rawHostname, {
          reservedHostnames: input.reservedHostnames ?? platformReservedHostnames(),
        })
      : normalizeCustomHostname(input.rawHostname, {
          zoneName: input.zoneName,
          reservedHostnames: input.reservedHostnames ?? platformReservedHostnames(),
        });

  let cnameConfig: CnameSaasConfig | null = null;
  if (connectionMode === 'cname') {
    if (hostname === zoneName) {
      throw new CustomDomainError(
        `A CNAME record cannot be added to the root domain ${zoneName}. Use a subdomain such as www.${zoneName}, or choose the name-server option.`,
        'invalid_hostname',
        400
      );
    }
    cnameConfig = resolveCnameSaasConfig();
    if (!cnameConfig) {
      throw new CustomDomainError(
        'CNAME connections are not set up on this ForgePilot server. Add an active Cloudflare zone with Cloudflare for SaaS enabled and set CLOUDFLARE_SAAS_ZONE (or APP_URL), or choose the name-server option.',
        'cname_not_configured',
        503
      );
    }
    if (
      hostname === cnameConfig.zoneName ||
      hostname.endsWith(`.${cnameConfig.zoneName}`)
    ) {
      throw new CustomDomainError(
        'This web address belongs to ForgePilot. Enter a domain or subdomain you own.',
        'invalid_hostname',
        400
      );
    }
  }

  const existing = await all<DomainRow>(
    'SELECT * FROM project_domains WHERE hostname = ?',
    [hostname]
  );
  if (existing[0]) {
    const same =
      String(existing[0].workspace_id) === input.workspaceId &&
      String(existing[0].project_id) === input.projectId;
    if (same) {
      throw new CustomDomainError(
        'This web address is already connected to this app. Click Check status to refresh it.',
        'hostname_in_use',
        409
      );
    }
    const liveProject = await all<{ id: string }>(
      `SELECT id FROM projects
        WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`,
      [existing[0].workspace_id, existing[0].project_id]
    );
    if (liveProject[0]) {
      throw new CustomDomainError(
        'This web address is already connected to another app. Disconnect it there first.',
        'hostname_in_use',
        409
      );
    }
    // The app that owned this row was deleted. Its old route is free to
    // remove so the address can move to the new app without waiting for a sweep.
    if (String(existing[0].connection_mode ?? 'nameservers') === 'cname') {
      const cleaned = await cleanupCnameResources({
        hostname,
        saasZoneId: existing[0].saas_zone_id,
        customHostnameId: existing[0].custom_hostname_id,
        saasRouteId: existing[0].saas_route_id,
        credentials: input.credentials,
        fetchImpl,
      });
      if (!cleaned.ok) {
        throw new CustomDomainError(
          `This web address is still connected to a deleted app, and Cloudflare could not clean up its CNAME connection: ${cleaned.detail}`,
          'hostname_in_use',
          409
        );
      }
    } else if (existing[0].cloudflare_domain_id) {
      const detached = await detachWorkerDomainRecord(
        String(existing[0].cloudflare_domain_id),
        input.credentials,
        fetchImpl
      );
      if (!detached.ok) {
        throw new CustomDomainError(
          `This web address is still attached to a deleted app, and Cloudflare could not disconnect it: ${detached.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`,
          'hostname_in_use',
          409
        );
      }
    }
    await run('DELETE FROM project_domains WHERE id = ?', [existing[0].id]);
  }

  const countRows = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM project_domains WHERE workspace_id = ? AND project_id = ?',
    [input.workspaceId, input.projectId]
  );
  if (Number(countRows[0]?.count ?? 0) >= CUSTOM_DOMAIN_LIMIT) {
    throw new CustomDomainError(
      `One app can keep up to ${CUSTOM_DOMAIN_LIMIT} custom web addresses. Disconnect one before adding another.`,
      'domain_limit',
      409
    );
  }

  const workName =
    (await activeProductionWorkerName(input.projectId)) ??
    previewWorkerName(input.projectId);
  const id = `dom_${randomBytes(9).toString('hex')}`;
  let createdZone = false;

  if (connectionMode === 'cname') {
    const saas = await prepareCnameSaas(
      input.credentials,
      cnameConfig as CnameSaasConfig,
      fetchImpl
    );
    try {
      await run(
        `INSERT INTO project_domains
           (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
            name_servers, worker_name, cloudflare_domain_id, certificate_id, status,
            https_status, last_error, created_by, created_at, updated_at,
            last_checked_at, verified_at, connection_mode, custom_hostname_id,
            saas_zone_id, saas_route_id, cname_target)
         VALUES (?, ?, ?, ?, '', ?, 'external', '[]', ?, NULL, NULL, 'pending_dns',
                 'pending', NULL, ?, ?, ?, NULL, NULL, 'cname', NULL, ?, NULL, ?)`,
        [
          id,
          input.workspaceId,
          input.projectId,
          hostname,
          zoneName,
          workName,
          input.createdBy,
          nowIso,
          nowIso,
          saas.saasZoneId,
          saas.cnameTarget,
        ]
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new CustomDomainError(
          'This web address is already connected to an app. Reload and check the connected addresses.',
          'hostname_in_use',
          409
        );
      }
      throw error;
    }
  } else {
    const ensured = await ensureZone(
      input.credentials,
      {
        workspaceId: input.workspaceId,
        zoneName,
        hostname,
        createdBy: input.createdBy,
        nowIso,
      },
      fetchImpl
    );
    createdZone = ensured.created;
    try {
      await run(
        `INSERT INTO project_domains
           (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
            name_servers, worker_name, cloudflare_domain_id, certificate_id, status,
            https_status, last_error, created_by, created_at, updated_at,
            last_checked_at, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'pending', NULL, ?, ?, ?, NULL, NULL)`,
        [
          id,
          input.workspaceId,
          input.projectId,
          hostname,
          ensured.zone.id,
          ensured.zone.name,
          ensured.zone.status,
          JSON.stringify(ensured.zone.nameServers),
          workName,
          ensured.zone.status === 'active' ? 'pending_certificate' : 'pending_dns',
          input.createdBy,
          nowIso,
          nowIso,
        ]
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new CustomDomainError(
          'This web address is already connected to an app. Reload and check the connected addresses.',
          'hostname_in_use',
          409
        );
      }
      throw error;
    }
  }

  const stored = await readDomainRowById(id);
  if (!stored) {
    throw new CustomDomainError(
      'The web address could not be saved. Retry once the database is reachable.',
      'domain_unavailable',
      503
    );
  }

  const synced = await syncCustomDomain(stored, input.credentials, fetchImpl, nowMs);
  const domain = recordFromRow(synced);
  return {
    domain,
    createdZone,
    message: customDomainMessage(domain, input.project.name),
    ...(domain.lastError ? { warning: domain.lastError } : {}),
  };
}

export interface RefreshCustomDomainInput {
  workspaceId: string;
  id: string;
  credentials: CloudflareCredentialsInput;
  fetchImpl?: typeof fetch;
  now?: number;
}

export async function refreshCustomDomain(
  input: RefreshCustomDomainInput
): Promise<CustomDomainRecord> {
  const row = await readDomainRow(input.workspaceId, input.id);
  if (!row) {
    throw new CustomDomainError(
      'This workspace has no such custom web address.',
      'domain_not_found',
      404
    );
  }
  const synced = await syncCustomDomain(
    row,
    input.credentials,
    input.fetchImpl ?? fetch,
    input.now ?? Date.now()
  );
  return recordFromRow(synced);
}

export interface DisconnectCustomDomainInput {
  workspaceId: string;
  id: string;
  credentials: CloudflareCredentialsInput;
  fetchImpl?: typeof fetch;
  now?: number;
}

export async function disconnectCustomDomain(
  input: DisconnectCustomDomainInput
): Promise<{ domain: CustomDomainRecord; detached: boolean; message: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowIso = new Date(input.now ?? Date.now()).toISOString();
  const row = await readDomainRow(input.workspaceId, input.id);
  if (!row) {
    throw new CustomDomainError(
      'This workspace has no such custom web address.',
      'domain_not_found',
      404
    );
  }
  if (String(row.connection_mode ?? 'nameservers') === 'cname') {
    const cleaned = await cleanupCnameResources({
      hostname: String(row.hostname),
      saasZoneId: row.saas_zone_id,
      customHostnameId: row.custom_hostname_id,
      saasRouteId: row.saas_route_id,
      credentials: input.credentials,
      fetchImpl,
    });
    if (!cleaned.ok) {
      const detail = `Could not disconnect ${row.hostname} from Cloudflare: ${cleaned.detail}`;
      await updateDomainRow(row.id, {
        status: 'error',
        last_error: detail,
        updated_at: nowIso,
      });
      throw new CustomDomainError(detail, 'detach_failed', 502);
    }
    await run(
      'DELETE FROM project_domains WHERE workspace_id = ? AND id = ?',
      [input.workspaceId, row.id]
    );
    return {
      domain: recordFromRow(row),
      detached: cleaned.removed,
      message: cleaned.removed
        ? `${row.hostname} was disconnected from ${row.worker_name}. Cloudflare removed the CNAME connection. Your DNS records are unchanged; remove the CNAME record at your DNS provider when you no longer need it.`
        : `${row.hostname} was removed. It had not been connected to Cloudflare yet. Your DNS records are unchanged.`,
    };
  }
  const hadRoute = Boolean(row.cloudflare_domain_id);
  const otherAddresses = await all<{ count: number | string }>(
    "SELECT COUNT(*) AS count FROM project_domains WHERE zone_id = ? AND id <> ? AND connection_mode = 'nameservers'",
    [row.zone_id, row.id]
  );
  const lastForZone = Number(otherAddresses[0]?.count ?? 0) === 0;
  let detached = false;

  if (lastForZone) {
    // Deleting the zone releases the domain from the platform Cloudflare
    // account and removes its Worker route. If Cloudflare refuses, nothing
    // changes so the user can retry.
    const result = await deleteCloudflareZone(
      String(row.zone_id),
      input.credentials,
      fetchImpl
    );
    if (!result.ok) {
      const detail = `Could not disconnect ${row.hostname} because Cloudflare could not delete its zone: ${result.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`;
      await updateDomainRow(row.id, { last_error: detail, updated_at: nowIso });
      throw new CustomDomainError(detail, 'detach_failed', 502);
    }
    detached = hadRoute;
  } else if (row.cloudflare_domain_id) {
    const result = await detachWorkerDomainRecord(
      String(row.cloudflare_domain_id),
      input.credentials,
      fetchImpl
    );
    if (!result.ok) {
      const detail = `Could not disconnect ${row.hostname} from Cloudflare: ${result.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`;
      await updateDomainRow(row.id, {
        status: 'error',
        last_error: detail,
        updated_at: nowIso,
      });
      throw new CustomDomainError(detail, 'detach_failed', 502);
    }
    detached = result.status !== 404;
  }

  await run('DELETE FROM project_domains WHERE workspace_id = ? AND id = ?', [
    input.workspaceId,
    row.id,
  ]);
  if (lastForZone) {
    await run('DELETE FROM domain_zones WHERE zone_id = ? AND workspace_id = ?', [
      row.zone_id,
      input.workspaceId,
    ]);
  }
  return {
    domain: recordFromRow(row),
    detached,
    message: lastForZone
      ? `${row.hostname} was removed${hadRoute ? ` from ${row.worker_name}` : ''}. Cloudflare deleted the ${row.zone_name} zone. Change the name servers at your registrar to your previous DNS provider.`
      : hadRoute
        ? `${row.hostname} was disconnected from ${row.worker_name}. Cloudflare removed the route to the app. The zone stays in Cloudflare for your other connected addresses.`
        : `${row.hostname} was removed. It had not been connected to the app yet.`,
  };
}

export interface ProjectDomainDetachResult {
  detached: number;
  failed: number;
  note: string;
}

/**
 * Removes Cloudflare routes for every custom address of the given projects
 * before their preview Worker is deleted. Saved rows stay with an honest error
 * state until the Worker delete succeeds, so a failed delete can be retried
 * and the user can still see or reconnect the addresses.
 */
export interface ProjectDomainCleanupOptions {
  /** Also detach or remove addresses that point at the production Worker. */
  includeProduction?: boolean;
  /** The whole app is removed, not only its preview Worker. */
  removedProject?: boolean;
}

export async function detachCustomDomainsForProjects(
  workspaceId: string,
  projectIds: string[],
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch = fetch,
  options: ProjectDomainCleanupOptions = {}
): Promise<ProjectDomainDetachResult> {
  if (projectIds.length === 0) {
    return { detached: 0, failed: 0, note: '' };
  }
  const placeholders = projectIds.map(() => '?').join(', ');
  const rows = await all<DomainRow>(
    `SELECT * FROM project_domains
      WHERE workspace_id = ? AND project_id IN (${placeholders})
      ORDER BY created_at ASC, id ASC`,
    [workspaceId, ...projectIds]
  );
  let detached = 0;
  let failed = 0;
  for (const row of rows) {
    // A saved address on the production Worker must keep serving it when a
    // preview Worker is removed, unless the whole app is being retired.
    if (
      !options.includeProduction &&
      String(row.worker_name) !== previewWorkerName(String(row.project_id))
    ) {
      continue;
    }
    const removedMessage = options.removedProject
      ? 'The app was removed, so this address was disconnected.'
      : options.includeProduction
        ? 'The production Worker was being removed, so this address was disconnected.'
        : 'The preview Worker was being removed, so this address was disconnected. Click Check status to connect it again, or Disconnect to remove it.';
    if (String(row.connection_mode ?? 'nameservers') === 'cname') {
      if (!row.saas_zone_id && !row.custom_hostname_id && !row.saas_route_id) {
        continue;
      }
      const cleaned = await cleanupCnameResources({
        hostname: String(row.hostname),
        saasZoneId: row.saas_zone_id,
        customHostnameId: row.custom_hostname_id,
        saasRouteId: row.saas_route_id,
        credentials,
        fetchImpl,
      });
      if (!cleaned.ok) {
        failed += 1;
        await updateDomainRow(row.id, {
          status: 'error',
          last_error: `Could not disconnect ${row.hostname} from Cloudflare: ${cleaned.detail}`,
          updated_at: new Date().toISOString(),
        });
        continue;
      }
      detached += 1;
      await updateDomainRow(row.id, {
        custom_hostname_id: null,
        saas_zone_id: null,
        saas_route_id: null,
        status: 'error',
        https_status: 'pending',
        last_error: removedMessage,
        verified_at: null,
        updated_at: new Date().toISOString(),
      });
      continue;
    }
    if (!row.cloudflare_domain_id) continue;
    const result = await detachWorkerDomainRecord(
      String(row.cloudflare_domain_id),
      credentials,
      fetchImpl
    );
    if (!result.ok) {
      failed += 1;
      await updateDomainRow(row.id, {
        status: 'error',
        last_error: `Could not disconnect ${row.hostname} from Cloudflare: ${result.detail.replace(/^Cloudflare rejected the request:\s*/, '')}`,
        updated_at: new Date().toISOString(),
      });
      continue;
    }
    detached += 1;
    await updateDomainRow(row.id, {
      cloudflare_domain_id: null,
      certificate_id: null,
      status: 'error',
      https_status: 'pending',
      last_error: removedMessage,
      updated_at: new Date().toISOString(),
    });
  }
  const parts: string[] = [];
  if (detached > 0) {
    parts.push(
      options.removedProject
        ? `${detached} custom web address(es) were disconnected because the app was removed.`
        : options.includeProduction
          ? `${detached} custom web address(es) were disconnected while the production Worker was being removed.`
          : `${detached} custom web address(es) were disconnected while the preview was being removed.`
    );
  }
  if (failed > 0) {
    parts.push(
      `${failed} custom web address(es) could not be disconnected from Cloudflare and remain saved.`
    );
  }
  return { detached, failed, note: parts.join(' ') };
}

export interface ProjectDomainReleaseResult {
  removed: number;
  zonesDeleted: number;
  note: string;
}

/**
 * Removes saved addresses and empty zones after their preview Worker has been
 * deleted. A zone shared with another connected address stays in Cloudflare.
 */
export async function releaseRemovedProjectDomains(
  workspaceId: string,
  projectIds: string[],
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch = fetch,
  options: ProjectDomainCleanupOptions = {}
): Promise<ProjectDomainReleaseResult> {
  if (projectIds.length === 0) {
    return { removed: 0, zonesDeleted: 0, note: '' };
  }
  const placeholders = projectIds.map(() => '?').join(', ');
  const rows = await all<DomainRow>(
    `SELECT * FROM project_domains
      WHERE workspace_id = ? AND project_id IN (${placeholders})
      ORDER BY created_at ASC, id ASC`,
    [workspaceId, ...projectIds]
  );
  const removableRows = options.includeProduction
    ? rows
    : rows.filter(
        (row) =>
          String(row.worker_name) === previewWorkerName(String(row.project_id))
      );
  if (removableRows.length === 0) {
    return { removed: 0, zonesDeleted: 0, note: '' };
  }
  const zones = new Map<string, string>();
  for (const row of removableRows) {
    // CNAME connections keep the user's DNS; only name-server rows own a
    // Cloudflare zone that this platform may delete.
    if (String(row.connection_mode ?? 'nameservers') === 'cname') continue;
    if (!row.zone_id) continue;
    zones.set(String(row.zone_id), String(row.zone_name));
  }
  for (const row of removableRows) {
    await run('DELETE FROM project_domains WHERE workspace_id = ? AND id = ?', [
      workspaceId,
      row.id,
    ]);
  }
  let zonesDeleted = 0;
  const failedZones: string[] = [];
  for (const [zoneId, zoneName] of zones) {
    const remaining = await all<{ count: number | string }>(
      "SELECT COUNT(*) AS count FROM project_domains WHERE zone_id = ? AND connection_mode = 'nameservers'",
      [zoneId]
    );
    if (Number(remaining[0]?.count ?? 0) > 0) continue;
    const result = await deleteCloudflareZone(zoneId, credentials, fetchImpl);
    if (!result.ok) {
      failedZones.push(zoneName);
      continue;
    }
    await run('DELETE FROM domain_zones WHERE zone_id = ? AND workspace_id = ?', [
      zoneId,
      workspaceId,
    ]);
    zonesDeleted += 1;
  }
  const parts = [
    options.includeProduction
      ? `${removableRows.length} custom web address(es) were removed with the app.`
      : `${removableRows.length} preview custom web address(es) were removed with the preview.`,
  ];
  if (zonesDeleted > 0) {
    parts.push(
      `${zonesDeleted} Cloudflare zone(s) were deleted; change their name servers at the registrar to your previous DNS provider.`
    );
  }
  if (failedZones.length > 0) {
    parts.push(
      `Cloudflare zones ${failedZones.join(', ')} could not be deleted and stay in the Cloudflare account.`
    );
  }
  return { removed: removableRows.length, zonesDeleted, note: parts.join(' ') };
}

export interface MoveProjectDomainsInput {
  workspaceId: string;
  projectId: string;
  workerName: string;
  credentials: CloudflareCredentialsInput;
  fetchImpl?: typeof fetch;
  now?: number;
}

export interface ProjectDomainMoveResult {
  moved: number;
  failed: number;
  note: string;
}

/**
 * Switches every custom address of a project to the stable production Worker
 * when the first release is created. Later releases and rollbacks keep the
 * same Worker route and only replace its script.
 */
export async function moveProjectDomainsToWorker(
  input: MoveProjectDomainsInput
): Promise<ProjectDomainMoveResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows = await all<DomainRow>(
    `SELECT * FROM project_domains
      WHERE workspace_id = ? AND project_id = ?
      ORDER BY created_at ASC, id ASC`,
    [input.workspaceId, input.projectId]
  );
  let moved = 0;
  let failed = 0;
  for (const row of rows) {
    if (String(row.worker_name) === input.workerName) continue;
    if (String(row.connection_mode ?? 'nameservers') === 'cname') {
      const saasZoneId = row.saas_zone_id ? String(row.saas_zone_id) : '';
      if (!saasZoneId) {
        failed += 1;
        await updateDomainRow(row.id, {
          status: 'error',
          last_error: `Could not move ${row.hostname} to the production Worker: its Cloudflare SaaS zone is not saved. Disconnect and connect the address again.`,
          updated_at: nowIso,
        });
        continue;
      }
      const routes = await ensureCnameRoutes(input.credentials, {
        saasZoneId,
        hostname: String(row.hostname),
        workerName: input.workerName,
        fetchImpl,
      });
      if (!routes.ok) {
        failed += 1;
        await updateDomainRow(row.id, {
          status: 'error',
          last_error: `Could not move ${row.hostname} to the production Worker: ${routes.detail} The address stays on the preview Worker. Retry the release, or disconnect and connect the address again.`,
          updated_at: nowIso,
        });
        continue;
      }
      await updateDomainRow(row.id, {
        worker_name: input.workerName,
        saas_route_id: routes.routeId,
        last_error: null,
        updated_at: nowIso,
      });
      const updatedCname = await readDomainRowById(row.id);
      if (!updatedCname) {
        failed += 1;
        continue;
      }
      try {
        await syncCustomDomain(updatedCname, input.credentials, fetchImpl, nowMs);
        moved += 1;
      } catch {
        failed += 1;
      }
      continue;
    }
    if (row.cloudflare_domain_id) {
      const detached = await detachWorkerDomainRecord(
        String(row.cloudflare_domain_id),
        input.credentials,
        fetchImpl
      );
      if (!detached.ok) {
        failed += 1;
        await updateDomainRow(row.id, {
          status: 'error',
          last_error: `Could not move ${row.hostname} to the production Worker: ${detached.detail.replace(/^Cloudflare rejected the request:\s*/, '')} The address stays on the preview Worker. Retry the release, or disconnect and connect the address again.`,
          updated_at: nowIso,
        });
        continue;
      }
    }
    await updateDomainRow(row.id, {
      worker_name: input.workerName,
      cloudflare_domain_id: null,
      certificate_id: null,
      status: row.zone_status === 'active' ? 'pending_certificate' : 'pending_dns',
      https_status: 'pending',
      last_error: null,
      verified_at: null,
      updated_at: nowIso,
    });
    const updated = await readDomainRowById(row.id);
    if (!updated) {
      failed += 1;
      continue;
    }
    try {
      await syncCustomDomain(updated, input.credentials, fetchImpl, nowMs);
      moved += 1;
    } catch {
      // syncCustomDomain saved the error on the row when it could.
      failed += 1;
    }
  }
  const parts: string[] = [];
  if (moved > 0) {
    parts.push(`${moved} custom web address(es) were switched to the production Worker.`);
  }
  if (failed > 0) {
    parts.push(
      `${failed} custom web address(es) could not switch to the production release. Retry the release, or disconnect and connect them again in section 5.`
    );
  }
  return { moved, failed, note: parts.join(' ') };
}
