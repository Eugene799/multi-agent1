import { NextResponse } from 'next/server';
import { INITIAL_AGENTS } from '@/lib/forgepilot/config';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { chatWithOllamaCloud } from '@/lib/forgepilot/ollama-client';
import type { AgentId } from '@/lib/forgepilot/types';

export const runtime = 'nodejs';

function errorResponse(code: string, message: string, status: number) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) return errorResponse('unauthenticated', 'Sign in to run an agent task.', 401);
  if (!canWrite(user.role)) return errorResponse('forbidden', 'This account has read-only access to the workspace.', 403);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse('invalid_json', 'Request body must be valid JSON.', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse('invalid_body', 'Request body must be a JSON object.', 400);
  }

  const input = body as Record<string, unknown>;
  const agentId = input.agentId;
  const directive = input.directive;
  const model = input.model;
  const systemPrompt = input.systemPrompt;
  const projectName = input.projectName;
  const projectPrompt = input.projectPrompt;
  const agent = typeof agentId === 'string'
    ? INITIAL_AGENTS.find((entry) => entry.id === agentId as AgentId)
    : undefined;

  if (!agent) return errorResponse('unknown_agent', 'Agent ID is not in the platform catalog.', 400);
  if (agent.id === 'security-agent' || agent.id === 'red-team-agent' || agent.id === 'chaos-engineer') {
    return errorResponse('specialist_restricted', 'This specialist is not available for live task execution.', 403);
  }
  if (typeof directive !== 'string' || !directive.trim() || directive.length > 4000) {
    return errorResponse('invalid_directive', 'Directive must contain 1 to 4000 characters.', 400);
  }
  if (typeof model !== 'string' || !model.trim() || model.length > 200) {
    return errorResponse('invalid_model', 'Model must contain 1 to 200 characters.', 400);
  }
  if (typeof systemPrompt !== 'string' || !systemPrompt.trim() || systemPrompt.length > 4000) {
    return errorResponse('invalid_system_prompt', 'System prompt must contain 1 to 4000 characters.', 400);
  }
  if (typeof projectName !== 'string' || projectName.length > 200 || typeof projectPrompt !== 'string' || projectPrompt.length > 4000) {
    return errorResponse('invalid_project', 'Project context is invalid.', 400);
  }

  try {
    const result = await chatWithOllamaCloud({
      model: model.trim(),
      systemPrompt: `${systemPrompt.trim()}\n\nReturn a concise, practical response to the assigned task. Do not claim files were changed or checks were run unless they actually were.`,
      prompt: [
        `Project: ${projectName}`,
        `Project specification: ${projectPrompt}`,
        `Assigned task: ${directive.trim()}`,
        'Return findings or a proposed implementation plan only; do not claim execution that did not occur.',
      ].join('\n\n'),
    }, { timeoutMs: 120_000 });

    const success = result.connected && result.reply.trim().length > 0;
    const error = result.errorReason ?? (success ? undefined : 'The model returned an empty reply.');
    return NextResponse.json({
      agentId: agent.id,
      agentName: agent.name,
      model: result.model,
      success,
      response: result.reply,
      error,
      latencyMs: result.latencyMs,
    }, { status: success ? 200 : 503 });
  } catch (error) {
    return NextResponse.json({
      agentId: agent.id,
      agentName: agent.name,
      model: model.trim(),
      success: false,
      response: '',
      error: error instanceof Error ? error.message : 'Model provider request failed.',
      latencyMs: 0,
    }, { status: 503 });
  }
}
