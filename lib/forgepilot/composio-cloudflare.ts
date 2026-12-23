import {
  composioUserId,
  executeComposioAction,
  executeComposioProxy,
  getComposioEnvironment,
  listComposioConnectedAccounts,
  resolveComposioApiKey,
  type ComposioFetch,
} from './composio';
import {
  describeComposioCloudflareError,
  type CloudflareApiError,
} from './cloudflare-errors';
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

  constructor(
    message: string,
    details: { status?: number; code?: number } = {}
  ) {
    super(message);
    this.name = 'ComposioCloudflareError';
    this.status = details.status;
    this.code = details.code;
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
  let accounts: Awaited<ReturnType<typeof listComposioConnectedAccounts>>;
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
  const active =
    accounts.find(
      (account) =>
        account.toolkit === CLOUDFLARE_API_TOKEN_TOOLKIT &&
        account.status.toUpperCase() === 'ACTIVE'
    ) ??
    accounts.find(
      (account) =>
        isComposioCloudflareAccountToolkit(account.toolkit) &&
        account.status.toUpperCase() === 'ACTIVE'
    );
  if (!active) {
    return {
      ok: false,
      code: 'not_connected',
      detail:
        'No active Cloudflare connection was found. Connect Cloudflare in Integrations before deploying to your own account.',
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
