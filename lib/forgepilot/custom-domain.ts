import { randomBytes } from 'node:crypto';
import { all, run } from './db';
import { describeCloudflareError } from './cloudflare-errors';
import { CLOUDFLARE_API_BASE } from './deploy-credentials';
import { previewWorkerName } from './preview-names';
import type { BuildProject } from './types';

export const CUSTOM_DOMAIN_LIMIT = 5;
const CLOUDFLARE_TIMEOUT_MS = 20_000;
const DEFAULT_PLATFORM_HOSTS = ['network-x-ai.win'];

/**
 * Second-level public suffixes common enough to meet in customer domains.
 * They stop `app.example.co.uk` from being added to Cloudflare as `co.uk`.
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'ac.uk',
  'co.id',
  'co.il',
  'co.in',
  'co.jp',
  'co.ke',
  'co.kr',
  'co.nz',
  'co.th',
  'co.uk',
  'co.za',
  'com.ar',
  'com.au',
  'com.br',
  'com.cn',
  'com.co',
  'com.hk',
  'com.mx',
  'com.my',
  'com.ng',
  'com.pe',
  'com.ph',
  'com.pk',
  'com.sg',
  'com.tr',
  'com.tw',
  'com.ua',
  'com.vn',
  'edu.au',
  'gov.uk',
  'me.uk',
  'ne.jp',
  'net.au',
  'net.br',
  'net.cn',
  'net.in',
  'net.nz',
  'net.za',
  'org.au',
  'org.br',
  'org.cn',
  'org.in',
  'org.nz',
  'org.uk',
  'or.jp',
]);

export type CustomDomainStatus =
  | 'pending_dns'
  | 'pending_certificate'
  | 'active'
  | 'error';

export type CustomDomainHttpsStatus = 'pending' | 'active';

export type CustomDomainErrorCode =
  | 'invalid_hostname'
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
  cloudflareDomainId: string | null;
  certificateId: string | null;
  status: CustomDomainStatus;
  httpsStatus: CustomDomainHttpsStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  lastCheckedAt: string | null;
  verifiedAt: string | null;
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
  return (project.deployments ?? []).some(
    (deployment) =>
      deployment.environment === 'preview' &&
      Boolean(deployment.url) &&
      (deployment.status === 'deployed' || deployment.status === 'pending')
  );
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
    cloudflareDomainId: row.cloudflare_domain_id ? String(row.cloudflare_domain_id) : null,
    certificateId: row.certificate_id ? String(row.certificate_id) : null,
    status: domainStatus(String(row.status)),
    httpsStatus: httpsStatus(String(row.https_status)),
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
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
      return domain.nameServers.length > 0
        ? `${domain.hostname} is saved. At your domain registrar, change the name servers to ${domain.nameServers.join(' and ')}. Then click Check status.`
        : `${domain.hostname} is saved. Cloudflare did not return name servers yet; click Check status to read them again.`;
    case 'pending_certificate':
      return domain.lastError
        ? `${domain.hostname} is connected to ${projectName}, but HTTPS is not confirmed yet.`
        : `${domain.hostname} is connected to ${projectName}. Cloudflare is still issuing the HTTPS certificate. Click Check status in a few minutes.`;
    case 'error':
      return (
        domain.lastError ||
        `Cloudflare could not finish connecting ${domain.hostname}. Click Check status to try again.`
      );
  }
}

async function syncCustomDomain(
  row: DomainRow,
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch,
  nowMs: number
): Promise<DomainRow> {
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
 * Adds the domain's zone to the platform Cloudflare account, stores the link,
 * and starts the Worker custom domain as soon as the zone is active. While the
 * zone waits for the registrar's name servers, the row stays in pending_dns.
 */
export async function connectCustomDomain(
  input: ConnectCustomDomainInput
): Promise<ConnectCustomDomainResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (!hasPublishedPreview(input.project)) {
    throw new CustomDomainError(
      'Publish this app first. After it has a live address, connect your own web address.',
      'project_not_published',
      409
    );
  }

  const { hostname, zoneName } = normalizeCustomHostname(input.rawHostname, {
    zoneName: input.zoneName,
    reservedHostnames: input.reservedHostnames ?? platformReservedHostnames(),
  });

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
    if (existing[0].cloudflare_domain_id) {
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
  const workName = previewWorkerName(input.projectId);
  const id = `dom_${randomBytes(9).toString('hex')}`;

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
    createdZone: ensured.created,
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
  const hadRoute = Boolean(row.cloudflare_domain_id);
  const otherAddresses = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM project_domains WHERE zone_id = ? AND id <> ?',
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
export async function detachCustomDomainsForProjects(
  workspaceId: string,
  projectIds: string[],
  credentials: CloudflareCredentialsInput,
  fetchImpl: typeof fetch = fetch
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
      last_error:
        'The preview Worker was being removed, so this address was disconnected. Click Check status to connect it again, or Disconnect to remove it.',
      updated_at: new Date().toISOString(),
    });
  }
  const parts: string[] = [];
  if (detached > 0) {
    parts.push(
      `${detached} custom web address(es) were disconnected while the preview was being removed.`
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
  fetchImpl: typeof fetch = fetch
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
  if (rows.length === 0) {
    return { removed: 0, zonesDeleted: 0, note: '' };
  }
  const zones = new Map<string, string>();
  for (const row of rows) {
    zones.set(String(row.zone_id), String(row.zone_name));
  }
  await run(
    `DELETE FROM project_domains
      WHERE workspace_id = ? AND project_id IN (${placeholders})`,
    [workspaceId, ...projectIds]
  );
  let zonesDeleted = 0;
  const failedZones: string[] = [];
  for (const [zoneId, zoneName] of zones) {
    const remaining = await all<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM project_domains WHERE zone_id = ?',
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
  const parts = [`${rows.length} custom web address(es) were removed with the preview.`];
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
  return { removed: rows.length, zonesDeleted, note: parts.join(' ') };
}
