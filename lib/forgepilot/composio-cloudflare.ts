import {
  composioUserId,
  deleteComposioConnectedAccount,
  executeComposioAction,
  executeComposioProxy,
  getComposioEnvironment,
  listComposioConnectedAccounts,
  resolveComposioApiKey,
  type ComposioFetch,
} from './composio';
import {
  classifyCloudflareAuthIssue,
  COMPOSIO_RECONNECT_GUIDANCE,
  describeComposioCloudflareError,
  type CloudflareApiError,
} from './cloudflare-errors';
import type { CloudflareTokenCheck } from './cloudflare-connection';
import { isPreviewWorkerName, isProductionWorkerName } from './preview-names';

export const CLOUDFLARE_COMPOSIO_DEPLOY_TOOL = 'CLOUDFLARE_DEPLOY_WORKER_SCRIPT';
export const CLOUDFLARE_API_KEY_COMPOSIO_DEPLOY_TOOL =
  'CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT';

export type ComposioCloudflareToolkit = 'cloudflare' | 'cloudflare_api_key';

const CLOUDFLARE_API_TOKEN_TOOLKIT: ComposioCloudflareToolkit = 'cloudflare_api_key';

/** Both API-token (current) and Global API Key (legacy) accounts are accepted. */
export function isComposioCloudflareAccountToolkit(
  toolkit: string
): toolkit is ComposioCloudflareToolkit {
  return toolkit === 'cloudflare' || toolkit === CLOUDFLARE_API_TOKEN_TOOLKIT;
}

export class ComposioCloudflareError extends Error {
  readonly status?: number;
  readonly code?: number;
  readonly errors?: CloudflareApiError[];

  constructor(
    message: string,
    details: { status?: number; code?: number; errors?: CloudflareApiError[] } = {}
  ) {
    super(message);
    this.name = 'ComposioCloudflareError';
    this.status = details.status;
    this.code = details.code;
    this.errors = details.errors;
  }
}

export interface ComposioCloudflareConnection {
  apiKey: string;
  userId: string;
  connectedAccountId: string;
  displayName: string | null;
  /** Composio toolkit that owns the connection. */
  toolkit: ComposioCloudflareToolkit;
}

export interface CloudflareComposioAccount {
  id: string;
  name: string;
}

/** An account list entry paired with its deploy-permission check. */
export interface CheckedCloudflareComposioAccount extends CloudflareComposioAccount {
  tokenCheck: CloudflareTokenCheck;
}

export interface ComposioPreviewScriptInfo {
  name: string;
  modifiedAt: string | null;
}

export interface ComposioPreviewScriptListResult {
  ok: boolean;
  scripts: ComposioPreviewScriptInfo[];
  total: number;
  detail: string;
}

type ComposioEnv = Record<string, string | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCloudflareErrors(
  data: Record<string, unknown> | null
): CloudflareApiError[] | undefined {
  const rawErrors = Array.isArray(data?.errors) ? data.errors : undefined;
  return rawErrors?.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    return [
      {
        code: typeof entry.code === 'number' ? entry.code : undefined,
        message: typeof entry.message === 'string' ? entry.message : undefined,
      },
    ];
  });
}

function decodeQuotedText(raw: string): string {
  try {
    const value: unknown = JSON.parse(`"${raw}"`);
    return typeof value === 'string' ? value : raw;
  } catch {
    return raw;
  }
}

/**
 * Composio puts the Cloudflare response inside its own error text when a tool
 * fails. Recover that response so the member sees the permission or token fix
 * instead of raw JSON. The text can be cut off by the Composio error limit, so
 * the fallback reads the first message and code directly from the text.
 */
function describeComposioActionFailure(
  error: unknown,
  requestLabel: string
): string | null {
  const text = error instanceof Error ? error.message : '';
  if (!text) return null;
  const statusMatch = text.match(/HTTP status:\s*(\d{3})/i);
  const status = statusMatch ? Number(statusMatch[1]) : 502;
  const jsonStart = text.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed: unknown = JSON.parse(text.slice(jsonStart));
      if (isRecord(parsed)) {
        const errors = parseCloudflareErrors(parsed);
        if (errors && errors.length > 0) {
          return describeComposioCloudflareError(errors, status, requestLabel);
        }
      }
    } catch {
      // Fall through to the text search below.
    }
  }
  const messageMatch = text.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!messageMatch) return null;
  const codeMatch = text.match(/"code"\s*:\s*(\d+)/);
  return describeComposioCloudflareError(
    [
      {
        code: codeMatch ? Number(codeMatch[1]) : undefined,
        message: decodeQuotedText(messageMatch[1]),
      },
    ],
    status,
    requestLabel
  );
}

function newestAccountByCreatedAt<T extends { createdAt?: string | null }>(
  accounts: T[]
): T | null {
  let newest: T | null = null;
  let newestTime = Number.NEGATIVE_INFINITY;
  for (const account of accounts) {
    const time = account.createdAt ? Date.parse(account.createdAt) : Number.NaN;
    if (
      newest === null ||
      (Number.isFinite(time) && (!Number.isFinite(newestTime) || time > newestTime))
    ) {
      newest = account;
      newestTime = Number.isFinite(time) ? time : newestTime;
    }
  }
  return newest;
}

/**
 * Picks the newest active Cloudflare account, preferring the API-token
 * toolkit when both the current and legacy toolkits have a connection.
 */
function newestActiveCloudflareAccount<
  T extends { toolkit: string; status: string; createdAt?: string | null },
>(accounts: T[]): T | null {
  const active = accounts.filter(
    (account) =>
      isComposioCloudflareAccountToolkit(account.toolkit) &&
      account.status.toUpperCase() === 'ACTIVE'
  );
  return (
    newestAccountByCreatedAt(active.filter((account) => account.toolkit === CLOUDFLARE_API_TOKEN_TOOLKIT)) ??
    newestAccountByCreatedAt(active)
  );
}

/**
 * Finds the signed-in member's active Cloudflare connection for this
 * workspace. The Composio user id is derived from the workspace and member,
 * so a connection made by another workspace is never visible here.
 */
export async function resolveComposioCloudflareConnection(params: {
  workspaceId: string;
  userId: string;
  env?: ComposioEnv;
  fetchImpl?: ComposioFetch;
  /** Connected accounts the caller already listed, so no second call is made. */
  accounts?: Awaited<ReturnType<typeof listComposioConnectedAccounts>>;
}): Promise<
  | { ok: true; connection: ComposioCloudflareConnection }
  | {
      ok: false;
      code: 'not_configured' | 'not_connected' | 'connection_error';
      detail: string;
    }
> {
  const env = params.env ?? (await getComposioEnvironment());
  const apiKey = resolveComposioApiKey(env);
  if (!apiKey) {
    return {
      ok: false,
      code: 'not_configured',
      detail:
        'Composio is not configured on the server. Add COMPOSIO_API_KEY to enable Cloudflare deployment through Composio.',
    };
  }
  const userId = composioUserId(params.workspaceId, params.userId);
  let accounts = params.accounts;
  if (!accounts) {
    try {
      accounts = await listComposioConnectedAccounts({
        apiKey,
        userId,
        fetchImpl: params.fetchImpl,
      });
    } catch (error) {
      return {
        ok: false,
        code: 'connection_error',
        detail:
          error instanceof Error
            ? error.message
            : 'Composio could not be reached to check Cloudflare connections.',
      };
    }
  }
  const listed = accounts ?? [];
  // If an older connection could not be removed, prefer the newest active
  // token connection so the Deployment page still uses the token just added.
  const active = newestActiveCloudflareAccount(listed);
  if (!active) {
    return {
      ok: false,
      code: 'not_connected',
      detail:
        'No active Cloudflare connection was found. Use Connect Cloudflare or Reconnect Cloudflare on the Deployment page before deploying to your own account.',
    };
  }
  return {
    ok: true,
    connection: {
      apiKey,
      userId,
      connectedAccountId: active.id,
      displayName: active.displayName,
      toolkit:
        active.toolkit === CLOUDFLARE_API_TOKEN_TOOLKIT
          ? CLOUDFLARE_API_TOKEN_TOOLKIT
          : 'cloudflare',
    },
  };
}

export interface CloudflareConnectionCleanupResult {
  ok: boolean;
  removedIds: string[];
  failedIds: string[];
  detail: string;
}

/**
 * Removes the member's older Cloudflare connected accounts after a reconnect,
 * so only the replacement connection remains. The replacement must be an
 * active Cloudflare account for this member, and other toolkits are untouched.
 */
export async function retireReplacedCloudflareConnections(params: {
  workspaceId: string;
  userId: string;
  /** The connected account id from the callback, when Composio sent one. */
  replacementId: string;
  /** If the callback named no id, keep the newest active Cloudflare account. */
  keepNewestActive?: boolean;
  env?: ComposioEnv;
  /** Connected accounts the caller already listed, so no second call is made. */
  accounts?: Awaited<ReturnType<typeof listComposioConnectedAccounts>>;
  fetchImpl?: ComposioFetch;
}): Promise<CloudflareConnectionCleanupResult> {
  let replacementId = params.replacementId.trim();
  const empty = (detail: string): CloudflareConnectionCleanupResult => ({
    ok: false,
    removedIds: [],
    failedIds: [],
    detail,
  });
  if (!replacementId && !params.keepNewestActive) {
    return empty('No replacement Cloudflare connection was named.');
  }
  const env = params.env ?? (await getComposioEnvironment());
  const apiKey = resolveComposioApiKey(env);
  if (!apiKey) {
    return empty(
      'Composio is not configured on the server. Add COMPOSIO_API_KEY to enable Cloudflare deployment through Composio.'
    );
  }
  const userId = composioUserId(params.workspaceId, params.userId);
  let accounts = params.accounts;
  if (!accounts) {
    try {
      accounts = await listComposioConnectedAccounts({
        apiKey,
        userId,
        fetchImpl: params.fetchImpl,
      });
    } catch (error) {
      return empty(
        error instanceof Error
          ? error.message
          : 'Composio could not be reached to check Cloudflare connections.'
      );
    }
  }
  let replacement = replacementId
    ? accounts.find((account) => account.id === replacementId)
    : undefined;
  if (!replacement && !replacementId && params.keepNewestActive) {
    replacement = newestActiveCloudflareAccount(accounts) ?? undefined;
    if (replacement) replacementId = replacement.id;
  }
  if (!replacement) {
    return empty(
      replacementId
        ? 'The new Cloudflare connection was not found for this member.'
        : 'No active Cloudflare connection was found to keep after the reconnect.'
    );
  }
  if (!isComposioCloudflareAccountToolkit(replacement.toolkit)) {
    return empty('The new connection is not a Cloudflare connection.');
  }
  if (replacement.status.toUpperCase() !== 'ACTIVE') {
    return empty('The new Cloudflare connection is not active yet.');
  }
  const older = accounts.filter(
    (account) =>
      account.id !== replacementId && isComposioCloudflareAccountToolkit(account.toolkit)
  );
  const removedIds: string[] = [];
  const failedIds: string[] = [];
  for (const account of older) {
    const deleted = await deleteComposioConnectedAccount({
      apiKey,
      connectedAccountId: account.id,
      fetchImpl: params.fetchImpl,
    });
    if (deleted) removedIds.push(account.id);
    else failedIds.push(account.id);
  }
  if (failedIds.length > 0) {
    return {
      ok: false,
      removedIds,
      failedIds,
      detail: `Composio could not remove ${failedIds.length} older Cloudflare connection(s).`,
    };
  }
  return {
    ok: true,
    removedIds,
    failedIds,
    detail:
      removedIds.length > 0
        ? `Removed ${removedIds.length} older Cloudflare connection(s).`
        : 'No older Cloudflare connections remained.',
  };
}

async function cloudflareProxy(params: {
  connection: ComposioCloudflareConnection;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  endpoint: string;
  body?: Record<string, unknown>;
  fetchImpl?: ComposioFetch;
  timeoutMs?: number;
  /** Names the action in a rejected-token message, e.g. "Worker upload". */
  requestLabel: string;
}): Promise<{ status: number; data: Record<string, unknown> }> {
  let reply: { status: number; data: unknown };
  try {
    reply = await executeComposioProxy({
      apiKey: params.connection.apiKey,
      userId: params.connection.userId,
      connectedAccountId: params.connection.connectedAccountId,
      endpoint: params.endpoint,
      method: params.method,
      body: params.body,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
  } catch (error) {
    throw new ComposioCloudflareError(
      error instanceof Error
        ? error.message
        : 'Composio could not reach Cloudflare.'
    );
  }
  const data = isRecord(reply.data) ? reply.data : null;
  const status = reply.status;
  if (status < 200 || status >= 300 || !data || data.success === false) {
    const errors = parseCloudflareErrors(data);
    const reason = describeComposioCloudflareError(
      errors,
      status,
      params.requestLabel
    );
    throw new ComposioCloudflareError(reason, {
      status,
      code: errors?.[0]?.code,
      errors,
    });
  }
  return { status, data };
}

/** Lists the Cloudflare accounts the connected account can deploy to. */
export async function listComposioCloudflareAccounts(params: {
  connection: ComposioCloudflareConnection;
  fetchImpl?: ComposioFetch;
}): Promise<CloudflareComposioAccount[]> {
  const reply = await cloudflareProxy({
    connection: params.connection,
    method: 'GET',
    endpoint: '/accounts',
    fetchImpl: params.fetchImpl,
    requestLabel: 'account lookup',
  });
  const result = reply.data.result;
  if (!Array.isArray(result)) return [];
  return result.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim()) return [];
    const id = entry.id.trim();
    return [
      {
        id,
        name:
          typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : id,
      },
    ];
  });
}

const TOKEN_CHECK_OK_DETAIL =
  'The connected Cloudflare token has the permissions needed to deploy Workers.';

const MISSING_WORKERS_EDIT_DETAIL = `The connected Cloudflare token is missing Workers Scripts: Edit. ${COMPOSIO_RECONNECT_GUIDANCE}`;

const TOKEN_CHECK_TTL_MS = 60_000;
const TOKEN_CHECK_TIMEOUT_MS = 12_000;

function passedTokenCheck(): CloudflareTokenCheck {
  return {
    ok: true,
    missingPermissions: [],
    tokenRejected: false,
    detail: TOKEN_CHECK_OK_DETAIL,
  };
}

/**
 * Checks that the connected token can edit Workers before a publish fails.
 * Cloudflare has no read-only endpoint for a token's own permissions, and a
 * read-only token still lists accounts and Workers. The subdomain update for
 * a random Worker name that does not exist is therefore used as a probe:
 * Cloudflare answers 404 with code 10007 when Workers Scripts: Edit is present
 * and 403 / permission denied when it is missing. Nothing is created. Any
 * other answer is treated as an unchecked token, so it never blocks a publish.
 */
export async function checkComposioCloudflareToken(params: {
  connection: ComposioCloudflareConnection;
  accountId: string;
  fetchImpl?: ComposioFetch;
}): Promise<CloudflareTokenCheck> {
  const probeName = `multi-agent1-permission-probe-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  try {
    await cloudflareProxy({
      connection: params.connection,
      method: 'POST',
      endpoint: `/accounts/${encodeURIComponent(params.accountId)}/workers/scripts/${probeName}/subdomain`,
      body: { enabled: true },
      fetchImpl: params.fetchImpl,
      timeoutMs: TOKEN_CHECK_TIMEOUT_MS,
      requestLabel: 'token permission check',
    });
    return passedTokenCheck();
  } catch (error) {
    if (!(error instanceof ComposioCloudflareError)) return passedTokenCheck();
    if (error.code === 10007) {
      // The probe Worker is missing, so the token had permission for the update.
      return passedTokenCheck();
    }
    const issue = classifyCloudflareAuthIssue(error.errors, error.status ?? 0);
    if (issue === 'missing_permission') {
      return {
        ok: false,
        missingPermissions: ['Workers Scripts: Edit'],
        tokenRejected: false,
        detail: MISSING_WORKERS_EDIT_DETAIL,
      };
    }
    if (issue === 'invalid_token') {
      return {
        ok: false,
        missingPermissions: [],
        tokenRejected: true,
        detail: describeComposioCloudflareError(
          error.errors,
          error.status ?? 502,
          'token permission check'
        ),
      };
    }
    // A provider or network failure does not prove a permission is missing, so
    // it must not block a publish that could succeed.
    return passedTokenCheck();
  }
}

const tokenCheckCache = new Map<
  string,
  { expiresAt: number; check: CloudflareTokenCheck }
>();

/**
 * Reuses a token permission result for a short window, keyed by the connected
 * account and Cloudflare account. A reconnect creates a new connected account
 * id, so its check runs fresh right after the connect callback.
 */
export async function checkComposioCloudflareTokenCached(params: {
  connection: ComposioCloudflareConnection;
  accountId: string;
  fetchImpl?: ComposioFetch;
  now?: number;
}): Promise<CloudflareTokenCheck> {
  const key = `${params.connection.connectedAccountId}:${params.accountId}`;
  const now = params.now ?? Date.now();
  const cached = tokenCheckCache.get(key);
  if (cached && cached.expiresAt > now) return cached.check;
  const check = await checkComposioCloudflareToken({
    connection: params.connection,
    accountId: params.accountId,
    fetchImpl: params.fetchImpl,
  });
  tokenCheckCache.set(key, { expiresAt: now + TOKEN_CHECK_TTL_MS, check });
  return check;
}

export function resetCloudflareTokenCheckCacheForTests(): void {
  tokenCheckCache.clear();
}

export interface ComposioCloudflareInspection {
  accounts: CheckedCloudflareComposioAccount[];
  /** Combined check across all listed accounts; null when none were listed. */
  tokenCheck: CloudflareTokenCheck | null;
  detail: string;
}

/** Lists the connected accounts and checks each one's Workers edit permission. */
export async function inspectComposioCloudflareConnection(params: {
  connection: ComposioCloudflareConnection;
  fetchImpl?: ComposioFetch;
}): Promise<ComposioCloudflareInspection> {
  const listed = await listComposioCloudflareAccounts({
    connection: params.connection,
    fetchImpl: params.fetchImpl,
  });
  if (listed.length === 0) {
    return {
      accounts: [],
      tokenCheck: null,
      detail:
        'The connected Cloudflare account did not return any Cloudflare accounts to deploy to.',
    };
  }
  const accounts: CheckedCloudflareComposioAccount[] = await Promise.all(
    listed.map(async (account) => ({
      ...account,
      tokenCheck: await checkComposioCloudflareTokenCached({
        connection: params.connection,
        accountId: account.id,
        fetchImpl: params.fetchImpl,
      }),
    }))
  );
  const failed = accounts.flatMap((account) =>
    account.tokenCheck.ok ? [] : [account.tokenCheck]
  );
  const tokenCheck: CloudflareTokenCheck =
    failed.length === 0
      ? passedTokenCheck()
      : {
          ok: false,
          missingPermissions: [
            ...new Set(failed.flatMap((check) => check.missingPermissions)),
          ],
          tokenRejected: failed.some((check) => check.tokenRejected),
          detail: failed[0].detail,
        };
  return {
    accounts,
    tokenCheck,
    detail: tokenCheck.ok
      ? 'Connected Cloudflare account is ready.'
      : tokenCheck.detail,
  };
}

/**
 * Deploys the Worker module through the Composio Cloudflare tool, enables its
 * workers.dev subdomain, and reads the account subdomain. Errors are returned
 * as plain text so the deployment record can show them safely.
 */
export async function deployWorkerThroughComposio(params: {
  connection: ComposioCloudflareConnection;
  accountId: string;
  workerName: string;
  scriptContent: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  fetchImpl?: ComposioFetch;
}): Promise<{ ok: true; subdomain: string; detail: string } | { ok: false; detail: string }> {
  if (
    !isPreviewWorkerName(params.workerName) &&
    !isProductionWorkerName(params.workerName)
  ) {
    return { ok: false, detail: `"${params.workerName}" is not a Worker name this platform publishes.` };
  }
  const accountSegment = encodeURIComponent(params.accountId);
  const workerSegment = encodeURIComponent(params.workerName);
  try {
    const args: Record<string, unknown> = {
      account_id: params.accountId,
      script_name: params.workerName,
      script_content: params.scriptContent,
      compatibility_date: params.compatibilityDate,
    };
    if (params.compatibilityFlags && params.compatibilityFlags.length > 0) {
      args.compatibility_flags = params.compatibilityFlags;
    }
    const deployTool =
      params.connection.toolkit === CLOUDFLARE_API_TOKEN_TOOLKIT
        ? CLOUDFLARE_API_KEY_COMPOSIO_DEPLOY_TOOL
        : CLOUDFLARE_COMPOSIO_DEPLOY_TOOL;
    const upload = await executeComposioAction({
      apiKey: params.connection.apiKey,
      userId: params.connection.userId,
      connectedAccountId: params.connection.connectedAccountId,
      toolSlug: deployTool,
      arguments: args,
      fetchImpl: params.fetchImpl,
      timeoutMs: 60_000,
    });
    if (isRecord(upload) && upload.success === false) {
      return {
        ok: false,
        detail: describeComposioCloudflareError(
          parseCloudflareErrors(upload),
          502,
          'Worker upload'
        ),
      };
    }
    await cloudflareProxy({
      connection: params.connection,
      method: 'POST',
      endpoint: `/accounts/${accountSegment}/workers/scripts/${workerSegment}/subdomain`,
      body: { enabled: true },
      fetchImpl: params.fetchImpl,
      requestLabel: 'Worker address update',
    });
    const subdomainReply = await cloudflareProxy({
      connection: params.connection,
      method: 'GET',
      endpoint: `/accounts/${accountSegment}/workers/subdomain`,
      fetchImpl: params.fetchImpl,
      requestLabel: 'workers.dev address lookup',
    });
    const result = isRecord(subdomainReply.data.result)
      ? subdomainReply.data.result
      : null;
    const subdomain =
      result && typeof result.subdomain === 'string' ? result.subdomain.trim() : '';
    if (!subdomain) {
      return {
        ok: false,
        detail:
          'Cloudflare did not report a workers.dev subdomain for this account, so the Worker URL could not be built.',
      };
    }
    return {
      ok: true,
      subdomain,
      detail: 'Composio deployed the Worker through the connected Cloudflare account.',
    };
  } catch (error) {
    if (error instanceof ComposioCloudflareError) {
      return { ok: false, detail: error.message };
    }
    const described = describeComposioActionFailure(error, 'Worker upload');
    if (described) return { ok: false, detail: described };
    const raw =
      error instanceof Error
        ? error.message
        : 'Composio could not deploy the Worker to Cloudflare.';
    // Never show a raw provider response body on the Deployment page.
    const clean = raw.replace(/\s*Response:\s*\{[\s\S]*$/i, '').trim();
    return {
      ok: false,
      detail: clean
        ? `Composio could not upload the Worker to Cloudflare: ${clean}`
        : 'Composio could not upload the Worker to Cloudflare.',
    };
  }
}

/** Lists preview Workers in one connected Cloudflare account. */
export async function listCloudflareWorkersThroughComposio(params: {
  connection: ComposioCloudflareConnection;
  accountId: string;
  fetchImpl?: ComposioFetch;
}): Promise<ComposioPreviewScriptListResult> {
  try {
    const reply = await cloudflareProxy({
      connection: params.connection,
      method: 'GET',
      endpoint: `/accounts/${encodeURIComponent(params.accountId)}/workers/scripts`,
      fetchImpl: params.fetchImpl,
      requestLabel: 'Worker list request',
    });
    const result = Array.isArray(reply.data.result) ? reply.data.result : [];
    const scripts = result.length;
    const previews = result
      .map((entry) => {
        if (!isRecord(entry)) return { name: '', modifiedAt: null };
        return {
          name: String(entry.id ?? ''),
          modifiedAt:
            typeof entry.modified_on === 'string' ? entry.modified_on : null,
        };
      })
      .filter((script) => isPreviewWorkerName(script.name));
    return {
      ok: true,
      scripts: previews,
      total: scripts,
      detail: `Found ${previews.length} preview Worker(s) among ${scripts} connected-account Worker(s).`,
    };
  } catch (error) {
    return {
      ok: false,
      scripts: [],
      total: 0,
      detail:
        error instanceof Error
          ? error.message
          : 'Composio could not list Workers in the connected Cloudflare account.',
    };
  }
}

/** Deletes one preview or production Worker from a connected Cloudflare account. */
export async function deleteCloudflareWorkerThroughComposio(params: {
  connection: ComposioCloudflareConnection;
  accountId: string;
  workerName: string;
  fetchImpl?: ComposioFetch;
}): Promise<{ deleted: boolean; workerName: string; detail: string }> {
  if (
    !isPreviewWorkerName(params.workerName) &&
    !isProductionWorkerName(params.workerName)
  ) {
    return {
      deleted: false,
      workerName: params.workerName,
      detail: `"${params.workerName}" is not a Worker this platform published, so it was not deleted.`,
    };
  }
  try {
    await cloudflareProxy({
      connection: params.connection,
      method: 'DELETE',
      endpoint: `/accounts/${encodeURIComponent(params.accountId)}/workers/scripts/${encodeURIComponent(params.workerName)}`,
      fetchImpl: params.fetchImpl,
      requestLabel: 'Worker delete request',
    });
    return {
      deleted: true,
      workerName: params.workerName,
      detail: `Cloudflare deleted the preview Worker "${params.workerName}" through Composio.`,
    };
  } catch (error) {
    // Two targets can point at the same Cloudflare account, so a delete can
    // arrive after the Worker is already gone. Cloudflare's missing-Worker
    // code (10007) still means the delete goal is reached; other 404s stay
    // failures so a wrong account or endpoint is never reported as success.
    if (error instanceof ComposioCloudflareError && error.code === 10007) {
      return {
        deleted: true,
        workerName: params.workerName,
        detail: `Cloudflare already had no Worker "${params.workerName}" in the connected account.`,
      };
    }
    return {
      deleted: false,
      workerName: params.workerName,
      detail:
        error instanceof Error
          ? error.message
          : 'Composio could not delete the Worker from Cloudflare.',
    };
  }
}
