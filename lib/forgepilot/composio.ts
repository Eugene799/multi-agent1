import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const COMPOSIO_API_BASE = 'https://backend.composio.dev/api/v3.1';

export const COMPOSIO_TOOLKITS = {
  github: { label: 'GitHub', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_GITHUB' },
  vercel: { label: 'Vercel', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_VERCEL' },
  netlify: { label: 'Netlify', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_NETLIFY' },
  render: { label: 'Render', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_RENDER' },
  slack: { label: 'Slack', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_SLACK' },
  linear: { label: 'Linear', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_LINEAR' },
  googledrive: { label: 'Google Drive', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_GOOGLE_DRIVE' },
  cloudflare: { label: 'Cloudflare', authConfigEnv: 'COMPOSIO_AUTH_CONFIG_CLOUDFLARE' },
} as const;

export type ComposioToolkit = keyof typeof COMPOSIO_TOOLKITS;
export type ComposioFetch = typeof fetch;

// ForgePilot exposes app-facing toolkit keys, but two of them map to a
// different Composio toolkit slug. Cloudflare uses Composio's API-token
// toolkit (Bearer auth); the legacy "cloudflare" toolkit expects a Global API
// Key and account email, so existing connections with it are still accepted by
// the app-facing key. Netlify has no standalone Composio toolkit, so it uses
// the Netlify MCP toolkit.
export const COMPOSIO_TOOLKIT_SLUGS: Partial<Record<ComposioToolkit, string>> = {
  netlify: 'netlify_mcp',
  cloudflare: 'cloudflare_api_key',
};

export function composioToolkitSlug(toolkit: ComposioToolkit): string {
  return COMPOSIO_TOOLKIT_SLUGS[toolkit] ?? toolkit;
}

/** Maps a Composio toolkit slug to the app-facing toolkit key. */
export function appComposioToolkit(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  const match = Object.entries(COMPOSIO_TOOLKIT_SLUGS).find(
    ([, mapped]) => mapped === normalized
  );
  return match ? match[0] : normalized;
}

/** True for an app toolkit key or any Composio toolkit slug it maps to. */
export function isSupportedComposioToolkitSlug(slug: string): boolean {
  const normalized = slug.trim().toLowerCase();
  return (
    isComposioToolkit(normalized) ||
    Object.values(COMPOSIO_TOOLKIT_SLUGS).includes(normalized)
  );
}

/** Finds the active account for one app toolkit, preferring its current slug. */
export function findActiveComposioAccount<
  T extends { toolkit: string; status: string },
>(accounts: T[], toolkit: string): T | null {
  const active = accounts.filter(
    (account) =>
      appComposioToolkit(account.toolkit) === toolkit &&
      account.status.toUpperCase() === 'ACTIVE'
  );
  const canonical = isComposioToolkit(toolkit)
    ? composioToolkitSlug(toolkit)
    : toolkit;
  return active.find((account) => account.toolkit === canonical) ?? active[0] ?? null;
}

function resolveSessionToolkitSlug(
  toolkit: ComposioToolkit,
  override?: string
): string {
  const value = override?.trim().toLowerCase() ?? '';
  return value && isSupportedComposioToolkitSlug(value)
    ? value
    : composioToolkitSlug(toolkit);
}

type ComposioEnv = Record<string, string | undefined>;

export async function getComposioEnvironment(): Promise<ComposioEnv> {
  try {
    const context = await getCloudflareContext({ async: true });
    return { ...process.env, ...context.env } as ComposioEnv;
  } catch {
    return process.env;
  }
}

export function resolveComposioApiKey(env: ComposioEnv = process.env): string {
  const value = (env.COMPOSIO_API_KEY || '').trim();
  return value && !/^your[-_ ]|^my_/i.test(value) ? value : '';
}

export function resolveComposioAuthConfig(
  toolkit: string,
  env: ComposioEnv = process.env
): string {
  if (!isComposioToolkit(toolkit)) return '';
  const value = (env[COMPOSIO_TOOLKITS[toolkit].authConfigEnv] || '').trim();
  return value && !/^your[-_ ]|^my_/i.test(value) ? value : '';
}

function hasValidAppUrl(env: ComposioEnv): boolean {
  try {
    const url = new URL((env.APP_URL || '').trim());
    return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
  } catch {
    return false;
  }
}

export function isComposioToolkit(value: string): value is ComposioToolkit {
  return Object.prototype.hasOwnProperty.call(COMPOSIO_TOOLKITS, value);
}

export function composioUserId(workspaceId: string, userId: string): string {
  const digest = createHash('sha256')
    .update(`${workspaceId}:${userId}`)
    .digest('hex')
    .slice(0, 40);
  return `fp_${digest}`;
}

function signComposioPayload(payload: unknown, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyComposioSignedPayload<T>(token: string, secret: string): T | null {
  const [encoded, signature, extra] = token.split('.');
  if (!encoded || !signature || extra) return null;
  const expected = createHmac('sha256', secret).update(encoded).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null;
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export const COMPOSIO_CONNECT_STATE_COOKIE = 'fp_composio_connect';
export const COMPOSIO_CONNECT_STATE_TTL_MS = 15 * 60 * 1000;

export interface ComposioConnectState {
  nonce: string;
  userId: string;
  workspaceId: string;
  toolkit: ComposioToolkit;
  expiresAt: number;
}

/** Signs a short-lived state for a Composio connect link's callback. */
export function createComposioConnectState(params: {
  userId: string;
  workspaceId: string;
  toolkit: ComposioToolkit;
  secret: string;
  now?: number;
}): string {
  const payload: ComposioConnectState = {
    nonce: randomBytes(18).toString('base64url'),
    userId: params.userId,
    workspaceId: params.workspaceId,
    toolkit: params.toolkit,
    expiresAt: (params.now ?? Date.now()) + COMPOSIO_CONNECT_STATE_TTL_MS,
  };
  return signComposioPayload(payload, params.secret);
}

/** Compares two signed connect states without leaking their contents by timing. */
export function equalComposioConnectState(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Verifies a connect callback state against the signed-in member, workspace,
 * toolkit, and expiry. An invalid or foreign state returns null.
 */
export function verifyComposioConnectState(params: {
  state: string;
  secret: string;
  userId: string;
  workspaceId: string;
  toolkit?: ComposioToolkit;
  now?: number;
}): ComposioConnectState | null {
  const parsed = verifyComposioSignedPayload<Partial<ComposioConnectState>>(
    params.state,
    params.secret
  );
  if (!parsed || typeof parsed !== 'object') return null;
  if (
    typeof parsed.nonce !== 'string' ||
    typeof parsed.userId !== 'string' ||
    typeof parsed.workspaceId !== 'string' ||
    typeof parsed.toolkit !== 'string' ||
    !isComposioToolkit(parsed.toolkit) ||
    (params.toolkit !== undefined && parsed.toolkit !== params.toolkit) ||
    typeof parsed.expiresAt !== 'number' ||
    parsed.expiresAt <= (params.now ?? Date.now()) ||
    parsed.userId !== params.userId ||
    parsed.workspaceId !== params.workspaceId
  ) {
    return null;
  }
  return parsed as ComposioConnectState;
}

export interface ComposioApproval {
  userId: string;
  projectId: string;
  toolkit: ComposioToolkit;
  toolSlug: string;
  arguments: Record<string, unknown>;
  expiresAt: number;
}

export function createComposioApprovalToken(params: Omit<ComposioApproval, 'expiresAt'> & {
  secret: string;
  now?: number;
}): string {
  const payload: ComposioApproval = {
    userId: params.userId,
    projectId: params.projectId,
    toolkit: params.toolkit,
    toolSlug: params.toolSlug,
    arguments: params.arguments,
    expiresAt: (params.now ?? Date.now()) + 5 * 60 * 1000,
  };
  return signComposioPayload(payload, params.secret);
}

export function verifyComposioApprovalToken(params: {
  token: string;
  secret: string;
  userId: string;
  projectId: string;
  toolkit: string;
  toolSlug: string;
  now?: number;
}): ComposioApproval | null {
  const payload = verifyComposioSignedPayload<ComposioApproval>(params.token, params.secret);
  if (!payload || typeof payload !== 'object') return null;
  if (
    typeof payload.expiresAt !== 'number' ||
    payload.expiresAt <= (params.now ?? Date.now()) ||
    payload.userId !== params.userId ||
    payload.projectId !== params.projectId ||
    payload.toolkit !== params.toolkit ||
    payload.toolSlug !== params.toolSlug ||
    !isComposioToolkit(payload.toolkit) ||
    !isRecord(payload.arguments)
  ) {
    return null;
  }
  return payload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getComposioToolkits(env: ComposioEnv = process.env) {
  return Object.entries(COMPOSIO_TOOLKITS).map(([id, definition]) => ({
    id: id as ComposioToolkit,
    label: definition.label,
    configured: Boolean(resolveComposioApiKey(env) && resolveComposioAuthConfig(id, env) && hasValidAppUrl(env)),
  }));
}

function apiHeaders(apiKey: string): HeadersInit {
  return {
    'x-api-key': apiKey,
    'content-type': 'application/json',
  };
}

export async function createComposioConnectLink(params: {
  apiKey: string;
  userId: string;
  authConfigId: string;
  callbackUrl: string;
  fetchImpl?: ComposioFetch;
}): Promise<{ redirectUrl: string }> {
  const response = await (params.fetchImpl ?? fetch)(
    `${COMPOSIO_API_BASE}/connected_accounts/link`,
    {
      method: 'POST',
      headers: apiHeaders(params.apiKey),
      body: JSON.stringify({
        user_id: params.userId,
        auth_config_id: params.authConfigId,
        callback_url: params.callbackUrl,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    }
  );
  const result = await response.json().catch(() => null) as { redirect_url?: unknown; error?: unknown } | null;
  if (!response.ok || typeof result?.redirect_url !== 'string') {
    throw new Error(`Composio could not create the connection link (HTTP ${response.status}).`);
  }
  const redirect = new URL(result.redirect_url);
  if (redirect.protocol !== 'https:' || redirect.hostname !== 'connect.composio.dev') {
    throw new Error('Composio returned an unexpected connection URL.');
  }
  return { redirectUrl: redirect.toString() };
}

export interface ComposioConnectedAccount {
  id: string;
  toolkit: string;
  status: string;
  displayName: string | null;
  createdAt: string | null;
}

export async function listComposioConnectedAccounts(params: {
  apiKey: string;
  userId: string;
  fetchImpl?: ComposioFetch;
}): Promise<ComposioConnectedAccount[]> {
  const url = new URL(`${COMPOSIO_API_BASE}/connected_accounts`);
  url.searchParams.set('user_ids', params.userId);
  const response = await (params.fetchImpl ?? fetch)(url, {
    headers: { 'x-api-key': params.apiKey },
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  const result = await response.json().catch(() => null) as {
    items?: Array<Record<string, unknown>>;
    connected_accounts?: Array<Record<string, unknown>>;
  } | null;
  if (!response.ok) throw new Error(`Composio could not list connected accounts (HTTP ${response.status}).`);
  const accounts = result?.items ?? result?.connected_accounts ?? [];
  return accounts.flatMap((account) => {
    const toolkit = typeof account.toolkit === 'string'
      ? account.toolkit
      : typeof account.toolkit === 'object' && account.toolkit !== null && 'slug' in account.toolkit
        ? String((account.toolkit as { slug: unknown }).slug)
        : '';
    const id = typeof account.id === 'string' ? account.id : '';
    if (!id || !toolkit) return [];
    const state = account.state as { val?: { displayName?: unknown } } | undefined;
    const createdAtRaw = account.created_at ?? account.createdAt;
    const createdAt =
      typeof createdAtRaw === 'string' && createdAtRaw.trim()
        ? createdAtRaw.trim()
        : null;
    return [{
      id,
      toolkit: toolkit.toLowerCase(),
      status: typeof account.status === 'string' ? account.status : 'UNKNOWN',
      displayName: typeof state?.val?.displayName === 'string' ? state.val.displayName : null,
      createdAt,
    }];
  });
}

interface ComposioSession {
  session_id?: unknown;
  sessionId?: unknown;
}

export interface ComposioTool {
  slug: string;
  name: string;
  description: string;
  inputParameters: Record<string, unknown>;
}

async function createSession(params: {
  apiKey: string;
  userId: string;
  toolkit: ComposioToolkit;
  toolkitSlug?: string;
  fetchImpl: ComposioFetch;
}): Promise<string> {
  const toolkitSlug = resolveSessionToolkitSlug(params.toolkit, params.toolkitSlug);
  const response = await params.fetchImpl(`${COMPOSIO_API_BASE}/tool_router/session`, {
    method: 'POST',
    headers: apiHeaders(params.apiKey),
    body: JSON.stringify({
      user_id: params.userId,
      toolkits: { enable: [toolkitSlug] },
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  const result = await response.json().catch(() => null) as ComposioSession | null;
  const sessionId = typeof result?.session_id === 'string'
    ? result.session_id
    : typeof result?.sessionId === 'string' ? result.sessionId : '';
  if (!response.ok || !sessionId) {
    throw new Error(`Composio could not create a ${params.toolkit} session (HTTP ${response.status}).`);
  }
  return sessionId;
}

export async function getComposioTools(params: {
  apiKey: string;
  userId: string;
  toolkit: ComposioToolkit;
  /** Session toolkit slug of the active connected account, when not default. */
  toolkitSlug?: string;
  fetchImpl?: ComposioFetch;
}): Promise<{ sessionId: string; tools: ComposioTool[] }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const sessionId = await createSession({ ...params, fetchImpl });
  const bySlug = new Map<string, ComposioTool>();
  const toolkitPrefix = `${resolveSessionToolkitSlug(params.toolkit, params.toolkitSlug)}_`;
  let cursor = '';
  // Cloudflare toolkits expose more than 100 tools, so follow every page
  // instead of stopping at the first response.
  for (let page = 0; page < 10; page += 1) {
    const url = new URL(`${COMPOSIO_API_BASE}/tool_router/session/${encodeURIComponent(sessionId)}/tools`);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetchImpl(url, {
      headers: { 'x-api-key': params.apiKey },
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });
    const result = await response.json().catch(() => null) as {
      items?: Array<Record<string, unknown>>;
      next_cursor?: unknown;
      nextCursor?: unknown;
    } | null;
    if (!response.ok) throw new Error(`Composio could not load ${params.toolkit} tools (HTTP ${response.status}).`);
    for (const tool of result?.items ?? []) {
      const slug = typeof tool.slug === 'string' ? tool.slug : '';
      if (!slug || !slug.toLowerCase().startsWith(toolkitPrefix) || bySlug.has(slug)) continue;
      bySlug.set(slug, {
        slug,
        name: typeof tool.name === 'string' ? tool.name : slug,
        description: typeof tool.description === 'string' ? tool.description.slice(0, 500) : '',
        inputParameters: typeof tool.input_parameters === 'object' && tool.input_parameters !== null
          ? tool.input_parameters as Record<string, unknown>
          : {},
      });
    }
    const nextCursor = typeof result?.next_cursor === 'string'
      ? result.next_cursor
      : typeof result?.nextCursor === 'string'
        ? result.nextCursor
        : '';
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return { sessionId, tools: [...bySlug.values()] };
}

/**
 * Deletes one Composio connected account and asks Composio to revoke the
 * upstream grant as well. A missing account counts as already gone.
 */
export async function deleteComposioConnectedAccount(params: {
  apiKey: string;
  connectedAccountId: string;
  fetchImpl?: ComposioFetch;
}): Promise<boolean> {
  const id = params.connectedAccountId.trim();
  if (!id) return false;
  const url = new URL(`${COMPOSIO_API_BASE}/connected_accounts/${encodeURIComponent(id)}`);
  url.searchParams.set('revoke_on_delete', 'true');
  try {
    const response = await (params.fetchImpl ?? fetch)(url, {
      method: 'DELETE',
      headers: { 'x-api-key': params.apiKey },
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}

/**
 * Executes one tool slug directly against a specific connected account. This
 * avoids a tool-router session, which would pick the default account when a
 * user connected more than one account for the same toolkit.
 */
export async function executeComposioAction(params: {
  apiKey: string;
  userId: string;
  connectedAccountId: string;
  toolSlug: string;
  arguments: Record<string, unknown>;
  fetchImpl?: ComposioFetch;
  timeoutMs?: number;
}): Promise<unknown> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `${COMPOSIO_API_BASE}/tools/execute/${encodeURIComponent(params.toolSlug)}`,
    {
      method: 'POST',
      headers: apiHeaders(params.apiKey),
      body: JSON.stringify({
        user_id: params.userId,
        connected_account_id: params.connectedAccountId,
        arguments: params.arguments,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(params.timeoutMs ?? 30000),
    }
  );
  const result = await response.json().catch(() => null) as {
    data?: unknown;
    error?: unknown;
    successful?: unknown;
  } | null;
  if (!response.ok) {
    throw new Error(`Composio action failed (HTTP ${response.status}).`);
  }
  if (
    result?.successful === false ||
    (typeof result?.error === 'string' && result.error.trim().length > 0)
  ) {
    const reason = typeof result?.error === 'string' ? `: ${result.error.slice(0, 240)}` : '.';
    throw new Error(`Composio reported that the action failed${reason}`);
  }
  return result?.data ?? null;
}

/**
 * Calls the Composio tool proxy to run one authenticated Cloudflare REST
 * endpoint with the connected account. The proxy returns the upstream HTTP
 * status alongside the parsed Cloudflare response body.
 */
export async function executeComposioProxy(params: {
  apiKey: string;
  userId: string;
  connectedAccountId: string;
  endpoint: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  body?: Record<string, unknown> | null;
  fetchImpl?: ComposioFetch;
  timeoutMs?: number;
}): Promise<{ status: number; data: unknown }> {
  if (!params.endpoint.startsWith('/') || params.endpoint.startsWith('//')) {
    throw new Error('The Composio proxy endpoint must be a relative path.');
  }
  const payload: Record<string, unknown> = {
    user_id: params.userId,
    connected_account_id: params.connectedAccountId,
    endpoint: params.endpoint,
    method: params.method,
  };
  if (params.body !== undefined) payload.body = params.body;
  const response = await (params.fetchImpl ?? fetch)(
    `${COMPOSIO_API_BASE}/tools/execute/proxy`,
    {
      method: 'POST',
      headers: apiHeaders(params.apiKey),
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: AbortSignal.timeout(params.timeoutMs ?? 30000),
    }
  );
  const result = await response.json().catch(() => null) as {
    status?: unknown;
    data?: unknown;
  } | null;
  if (!response.ok) {
    throw new Error(`Composio proxy request failed (HTTP ${response.status}).`);
  }
  return {
    status:
      typeof result?.status === 'number' && Number.isFinite(result.status)
        ? result.status
        : response.status,
    data: result?.data ?? null,
  };
}

export async function executeComposioTool(params: {
  apiKey: string;
  userId: string;
  toolkit: ComposioToolkit;
  toolkitSlug?: string;
  toolSlug: string;
  arguments: Record<string, unknown>;
  fetchImpl?: ComposioFetch;
}): Promise<unknown> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const { sessionId, tools } = await getComposioTools({ ...params, fetchImpl });
  if (!tools.some((tool) => tool.slug === params.toolSlug)) {
    throw new Error('The requested action is not available for this connected toolkit.');
  }
  const response = await fetchImpl(
    `${COMPOSIO_API_BASE}/tool_router/session/${encodeURIComponent(sessionId)}/execute`,
    {
      method: 'POST',
      headers: apiHeaders(params.apiKey),
      body: JSON.stringify({ tool_slug: params.toolSlug, arguments: params.arguments }),
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
    }
  );
  const result = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(`Composio action failed (HTTP ${response.status}).`);
  if (result?.result_type === 'failed' || result?.resultType === 'failed') {
    throw new Error('Composio reported that the action failed.');
  }
  return result?.data ?? result;
}
