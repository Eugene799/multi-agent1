import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import { chatWithOllamaCloud } from '@/lib/forgepilot/ollama-client';
import { logError } from '@/lib/forgepilot/logger';
import { consumeComposioApproval, readPlatformState, recordAudit } from '@/lib/forgepilot/store';
import {
  COMPOSIO_CONNECT_STATE_COOKIE,
  COMPOSIO_CONNECT_STATE_TTL_MS,
  COMPOSIO_TOOLKITS,
  appComposioToolkit,
  composioToolkitSlug,
  composioUserId,
  createComposioConnectState,
  findActiveComposioAccount,
  isSupportedComposioToolkitSlug,
  createComposioApprovalToken,
  createComposioConnectLink,
  deleteComposioConnectedAccount,
  executeComposioAction,
  getComposioEnvironment,
  verifyComposioApprovalToken,
  getComposioTools,
  getComposioToolkits,
  isComposioToolkit,
  listComposioConnectedAccounts,
  resolveComposioApiKey,
  resolveComposioAuthConfig,
} from '@/lib/forgepilot/composio';
import { selectComposioToolsForTask } from '@/lib/forgepilot/composio-tool-selection';
import {
  inspectComposioCloudflareConnection,
  resolveComposioCloudflareConnection,
} from '@/lib/forgepilot/composio-cloudflare';
import type { CloudflareTokenCheck } from '@/lib/forgepilot/cloudflare-connection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonObjectWithinLimit(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  try {
    return JSON.stringify(value).length <= 20_000;
  } catch {
    return false;
  }
}

type ComposioActionAuditDetail = {
  projectId: string;
  toolkit: string;
  toolSlug: string;
};

function composioActionAuditDetailFromBody(body: Record<string, unknown>): ComposioActionAuditDetail {
  return {
    projectId: typeof body.projectId === 'string' ? body.projectId : '',
    toolkit: typeof body.toolkit === 'string' ? body.toolkit : '',
    toolSlug: typeof body.toolSlug === 'string' ? body.toolSlug : '',
  };
}

function safeComposioFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^Composio (?:action failed|could not list connected accounts) \(HTTP \d{3}\)\.$/.test(message)) {
    return message;
  }
  if (message.startsWith('Composio reported that the action failed')) {
    return 'Composio reported that the action failed.';
  }
  return 'The Composio action failed before it completed.';
}

function composioActionAuditEntry(detail: ComposioActionAuditDetail, reason: string): string {
  const entry: Record<string, string> = {
    projectId: detail.projectId.slice(0, 120),
    toolkit: detail.toolkit.slice(0, 80),
    toolSlug: detail.toolSlug.slice(0, 160),
  };
  const cleanReason = reason.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (cleanReason) entry.reason = cleanReason;
  return JSON.stringify(entry);
}

async function recordComposioActionAudit(
  user: { workspaceId: string; id: string },
  outcome: 'refused' | 'failed',
  detail: ComposioActionAuditDetail,
  reason: string
): Promise<void> {
  try {
    await recordAudit(
      user.workspaceId,
      user.id,
      `composio.action.${outcome}`,
      composioActionAuditEntry(detail, reason)
    );
  } catch (error) {
    // The refusal or failure must still reach the caller when the audit write fails.
    logError('composio.action.audit_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
      outcome,
      toolkit: detail.toolkit.slice(0, 80),
      toolSlug: detail.toolSlug.slice(0, 160),
    });
  }
}

async function refuseComposioAction(
  user: { workspaceId: string; id: string },
  detail: ComposioActionAuditDetail,
  message: string,
  status = 400
) {
  await recordComposioActionAudit(user, 'refused', detail, message);
  return errorResponse(message, status);
}

async function getContext(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) return null;
  const env = await getComposioEnvironment();
  const apiKey = resolveComposioApiKey(env);
  if (!apiKey) return { user, apiKey: '', env };
  return {
    user,
    apiKey,
    env,
    composioUserId: composioUserId(user.workspaceId, user.id),
  };
}

export async function GET(request: Request) {
  const context = await getContext(request);
  if (!context) return errorResponse('Sign in to manage connected services.', 401);
  const ollamaKey = context.env.OLLAMA_API_KEY?.trim() ?? '';
  const aiConfigured = Boolean(ollamaKey && ollamaKey !== 'MY_OLLAMA_API_KEY');
  if (!context.apiKey) {
    return NextResponse.json({ configured: false, aiConfigured, toolkits: getComposioToolkits(context.env), accounts: [] }, { headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const accounts = await listComposioConnectedAccounts({ apiKey: context.apiKey, userId: context.composioUserId! });
    const supported = new Set(Object.keys(COMPOSIO_TOOLKITS));
    // The Composio callback lands here right after a connect, so check the
    // connected Cloudflare token now instead of waiting for a failed publish.
    let cloudflareTokenCheck: CloudflareTokenCheck | null = null;
    const cloudflare = await resolveComposioCloudflareConnection({
      workspaceId: context.user.workspaceId,
      userId: context.user.id,
      env: context.env,
      accounts,
    });
    if (cloudflare.ok) {
      try {
        const inspected = await inspectComposioCloudflareConnection({
          connection: cloudflare.connection,
        });
        cloudflareTokenCheck = inspected.tokenCheck;
      } catch {
        cloudflareTokenCheck = null;
      }
    }
    return NextResponse.json({
      configured: true,
      aiConfigured,
      toolkits: getComposioToolkits(context.env),
      accounts: accounts
        .map((account) => ({ ...account, toolkit: appComposioToolkit(account.toolkit) }))
        .filter((account) => supported.has(account.toolkit)),
      cloudflareTokenCheck,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return errorResponse('Could not load connected services from Composio.', 502);
  }
}

export async function POST(request: Request) {
  const context = await getContext(request);
  if (!context) return errorResponse('Sign in to use connected services.', 401);
  if (!context.apiKey) {
    let body: unknown = null;
    try {
      body = await request.json();
    } catch {
      // Keep the unconfigured-server response when the body is not valid JSON.
    }
    if (isRecord(body) && body.action === 'execute') {
      return refuseComposioAction(
        context.user,
        composioActionAuditDetailFromBody(body),
        'Composio is not configured on the server.',
        503
      );
    }
    return errorResponse('Composio is not configured on the server.', 503);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Request body must be valid JSON.');
  }
  if (!isRecord(body) || typeof body.action !== 'string') return errorResponse('An action is required.');
  const rawToolkit = typeof body.toolkit === 'string' ? body.toolkit : '';
  const executeActionAudit =
    body.action === 'execute' ? composioActionAuditDetailFromBody(body) : null;
  const origin = request.headers.get('origin');
  if (!origin) {
    if (executeActionAudit) {
      return refuseComposioAction(context.user, executeActionAudit, 'Origin header is required.', 403);
    }
    return errorResponse('Origin header is required.', 403);
  }
  try {
    if (new URL(origin).origin !== new URL(request.url).origin) {
      if (executeActionAudit) {
        return refuseComposioAction(context.user, executeActionAudit, 'Cross-origin requests are not allowed.', 403);
      }
      return errorResponse('Cross-origin requests are not allowed.', 403);
    }
  } catch {
    if (executeActionAudit) {
      return refuseComposioAction(context.user, executeActionAudit, 'Invalid request origin.', 403);
    }
    return errorResponse('Invalid request origin.', 403);
  }
  if (!isComposioToolkit(rawToolkit)) {
    if (executeActionAudit) {
      return refuseComposioAction(context.user, executeActionAudit, 'Choose a supported Composio service.');
    }
    return errorResponse('Choose a supported Composio service.');
  }
  const toolkit = rawToolkit;
  const userId = context.composioUserId!;
  let executeCompleted = false;

  try {
    if (body.action === 'connect') {
      if (!canWrite(context.user.role)) return errorResponse('Read-only members cannot connect services.', 403);
      const authConfigId = resolveComposioAuthConfig(toolkit, context.env);
      if (!authConfigId) return errorResponse(`Composio auth config for ${toolkit} is not configured.`, 503);
      const configuredBase = context.env.APP_URL?.trim();
      if (!configuredBase || /^MY_/i.test(configuredBase)) return errorResponse('Set APP_URL to the public app URL before connecting services.', 503);
      let baseUrl: URL;
      try {
        baseUrl = new URL(configuredBase);
      } catch {
        return errorResponse('APP_URL must be a valid public URL.', 503);
      }
      if (baseUrl.protocol !== 'https:' && baseUrl.hostname !== 'localhost') return errorResponse('APP_URL must use HTTPS.', 503);
      // The callback uses this signed state to prove the reconnect started
      // from this member before it removes the older Cloudflare connection.
      const state =
        toolkit === 'cloudflare'
          ? createComposioConnectState({
              userId: context.user.id,
              workspaceId: context.user.workspaceId,
              toolkit,
              secret: context.apiKey,
            })
          : '';
      const callback = new URL('/api/composio/callback', baseUrl.origin);
      if (state) callback.searchParams.set('state', state);
      if (toolkit === 'cloudflare') callback.searchParams.set('toolkit', 'cloudflare');
      const link = await createComposioConnectLink({
        apiKey: context.apiKey,
        userId,
        authConfigId,
        callbackUrl: callback.toString(),
      });
      const response = NextResponse.json(link, { headers: { 'Cache-Control': 'no-store' } });
      if (state) {
        response.cookies.set(COMPOSIO_CONNECT_STATE_COOKIE, state, {
          httpOnly: true,
          sameSite: 'lax',
          secure: sessionCookieOptions(request).secure,
          path: '/api/composio',
          maxAge: Math.floor(COMPOSIO_CONNECT_STATE_TTL_MS / 1000),
        });
      }
      return response;
    }

    if (body.action === 'disconnect') {
      if (!canWrite(context.user.role)) return errorResponse('Read-only members cannot disconnect services.', 403);
      if (body.confirmed !== true) return errorResponse('Confirm the disconnect before it revokes the saved token.', 403);
      const accounts = await listComposioConnectedAccounts({ apiKey: context.apiKey, userId });
      const label = COMPOSIO_TOOLKITS[toolkit].label;
      const matches = accounts.filter((account) => appComposioToolkit(account.toolkit) === toolkit);
      if (matches.length === 0) return errorResponse(`No ${label} account is connected.`, 409);
      let removed = 0;
      let failed = 0;
      for (const account of matches) {
        const deleted = await deleteComposioConnectedAccount({ apiKey: context.apiKey, connectedAccountId: account.id });
        if (deleted) removed += 1;
        else failed += 1;
      }
      await recordAudit(context.user.workspaceId, context.user.id, 'composio.disconnected', JSON.stringify({ toolkit, removed, failed }));
      if (failed > 0) {
        const noun = matches.length === 1 ? 'connection' : 'connections';
        return errorResponse(`Composio could not remove ${failed} of ${matches.length} ${label} ${noun}. Try again.`, 502);
      }
      return NextResponse.json({ disconnected: true, removed }, { headers: { 'Cache-Control': 'no-store' } });
    }

    let actionToolkitSlug: string | undefined;
    let activeConnectedAccountId = '';
    if (body.action === 'tools' || body.action === 'suggest' || body.action === 'execute') {
      const accounts = await listComposioConnectedAccounts({ apiKey: context.apiKey, userId });
      const activeAccount = findActiveComposioAccount(accounts, toolkit);
      if (!activeAccount) {
        const message = `Connect an active ${COMPOSIO_TOOLKITS[toolkit].label} account first.`;
        if (executeActionAudit) return refuseComposioAction(context.user, executeActionAudit, message, 409);
        return errorResponse(message, 409);
      }
      activeConnectedAccountId = activeAccount.id;
      if (isSupportedComposioToolkitSlug(activeAccount.toolkit)) {
        actionToolkitSlug = activeAccount.toolkit;
      }
    }

    if (body.action === 'tools') {
      const result = await getComposioTools({ apiKey: context.apiKey, toolkit, toolkitSlug: actionToolkitSlug });
      return NextResponse.json({ tools: result.tools.map(({ slug, name, description, inputParameters }) => ({ slug, name, description, inputParameters })) }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (body.action === 'suggest') {
      const ollamaKey = context.env.OLLAMA_API_KEY?.trim() ?? '';
      if (!ollamaKey || ollamaKey === 'MY_OLLAMA_API_KEY') return errorResponse('AI suggestions are not configured on the server. Set OLLAMA_API_KEY.', 503);
      const task = typeof body.task === 'string' ? body.task.trim() : '';
      const projectId = typeof body.projectId === 'string' ? body.projectId : '';
      if (!task || task.length > 2000) return errorResponse('Describe the task in 1–2,000 characters.');
      if (!projectId || projectId.length > 120) return errorResponse('Select a saved project first.');
      const project = (await readPlatformState(context.user.workspaceId)).projects.find((item) => item.id === projectId);
      if (!project) return errorResponse('The selected project was not found in this workspace.', 404);
      const { tools } = await getComposioTools({ apiKey: context.apiKey, toolkit, toolkitSlug: actionToolkitSlug });
      if (tools.length === 0) return errorResponse('No actions are available for this service.', 409);
      // Rank by the task first: a full GitHub catalog has over 1,000 tools,
      // and sending every schema makes the model call slow and less accurate.
      const candidateTools = selectComposioToolsForTask(tools, task);
      const modelResult = await chatWithOllamaCloud({
        prompt: JSON.stringify({
          task,
          toolkit,
          project: { id: project.id, name: project.name, prompt: project.prompt, checkpointVersion: project.checkpointVersion, files: project.files.map((file) => file.path) },
          tools: candidateTools,
        }),
        systemPrompt: 'Select at most one action from the supplied connected-service tools. Return only JSON: {"toolSlug":"exact slug","arguments":{},"explanation":"short reason"}. Never invent tools or arguments. If no safe match exists return {"toolSlug":"","arguments":{},"explanation":"No suitable action"}. Do not execute anything.',
        format: 'json',
        think: false,
      }, { apiKey: ollamaKey });
      if (!modelResult.connected) return errorResponse(modelResult.errorReason || 'AI suggestion is unavailable.', 502);
      const text = modelResult.reply.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      let suggestion: unknown;
      try { suggestion = JSON.parse(text); } catch { return errorResponse('AI returned an invalid action suggestion.', 502); }
      if (!isRecord(suggestion) || typeof suggestion.toolSlug !== 'string' || typeof suggestion.explanation !== 'string' || !isRecord(suggestion.arguments)) {
        return errorResponse('AI returned an incomplete action suggestion.', 502);
      }
      const selected = candidateTools.find((tool) => tool.slug === suggestion.toolSlug);
      if (!selected) return errorResponse('AI suggested an action outside the available tool list.', 502);
      return NextResponse.json({
        suggestion: {
          toolSlug: selected.slug,
          toolName: selected.name,
          arguments: suggestion.arguments,
          explanation: suggestion.explanation.slice(0, 500),
          approvalToken: createComposioApprovalToken({
            secret: context.apiKey,
            userId,
            projectId,
            toolkit,
            toolSlug: selected.slug,
            arguments: suggestion.arguments,
          }),
        },
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (body.action === 'execute' && executeActionAudit) {
      const refuseExecute = (message: string, status = 400) =>
        refuseComposioAction(context.user, executeActionAudit, message, status);
      if (!canWrite(context.user.role)) {
        return refuseExecute('Read-only members cannot run connected-service actions.', 403);
      }
      if (body.confirmed !== true) {
        return refuseExecute('Explicit action confirmation is required.', 403);
      }
      const projectId = typeof body.projectId === 'string' ? body.projectId : '';
      if (!projectId || projectId.length > 120) {
        return refuseExecute('Select a saved project first.');
      }
      const project = (await readPlatformState(context.user.workspaceId)).projects.find((item) => item.id === projectId);
      if (!project) {
        return refuseExecute('The selected project was not found in this workspace.', 404);
      }
      const toolSlug = typeof body.toolSlug === 'string' ? body.toolSlug : '';
      const toolPrefixes = Array.from(
        new Set(
          [toolkit, composioToolkitSlug(toolkit), actionToolkitSlug]
            .filter((value): value is string => Boolean(value))
            .map((value) => `${value.toLowerCase()}_`)
        )
      );
      if (!toolSlug || !toolPrefixes.some((prefix) => toolSlug.toLowerCase().startsWith(prefix))) {
        return refuseExecute('Action does not belong to the selected service.');
      }
      const approvalToken = typeof body.approvalToken === 'string' ? body.approvalToken : '';
      const approved = verifyComposioApprovalToken({ token: approvalToken, secret: context.apiKey, userId, projectId, toolkit, toolSlug });
      if (!approved) {
        return refuseExecute('Action approval is invalid or expired. Request a fresh suggestion and review it again.', 403);
      }
      if (!jsonObjectWithinLimit(approved.arguments)) {
        return refuseExecute('Approved action arguments exceed the 20 KB limit.');
      }
      const consumed = await consumeComposioApproval({
        workspaceId: context.user.workspaceId,
        userId: context.user.id,
        nonce: approved.nonce,
        expiresAt: approved.expiresAt,
      });
      if (!consumed) {
        return refuseExecute('This action approval was already used. Request a fresh suggestion and review it again.', 409);
      }
      const result = await executeComposioAction({ apiKey: context.apiKey, userId, connectedAccountId: activeConnectedAccountId, toolSlug, arguments: approved.arguments });
      executeCompleted = true;
      await recordAudit(context.user.workspaceId, context.user.id, 'composio.action.completed', JSON.stringify({ projectId, toolkit, toolSlug }));
      return NextResponse.json({ result: result ?? null }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return errorResponse('Unsupported Composio action.');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Composio request failed.';
    if (executeActionAudit && !executeCompleted) {
      await recordComposioActionAudit(context.user, 'failed', executeActionAudit, safeComposioFailureReason(error));
    }
    return errorResponse(message, 502);
  }
}
