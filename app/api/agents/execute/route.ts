import { NextResponse } from 'next/server';

import {
  applyAgentTimeouts,
  dispatchAutoRoutedTeamWithModel,
  executeTargetedAgentTaskWithModel,
} from '@/lib/forgepilot/agent-execution';
import { resolveAgentSettings } from '@/lib/forgepilot/agent-settings';
import { INITIAL_AGENTS } from '@/lib/forgepilot/config';
import { routeJobWithAutoRouter } from '@/lib/forgepilot/engine';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { validatePlatformState } from '@/lib/forgepilot/state-validation';
import type { AgentDefinition, AgentId, BuildProject } from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function currentUser(request: Request) {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

function unauthenticated() {
  return NextResponse.json(
    { error: { code: 'unauthenticated', message: 'Sign in to use this workspace.' } },
    { status: 401 }
  );
}

function invalidBody(message: string) {
  return NextResponse.json(
    { error: { code: 'invalid_body', message } },
    { status: 400 }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function POST(request: Request) {
  const user = await currentUser(request);
  if (!user) return unauthenticated();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidBody('Request body must be valid JSON.');
  }
  if (!isRecord(body)) return invalidBody('Request body must be a JSON object.');

  const { mode, project, agentId, directive, jobDescription, agentPrompt } = body;
  if (mode !== 'targeted' && mode !== 'auto') {
    return invalidBody('"mode" must be "targeted" or "auto".');
  }
  if (!isRecord(project)) return invalidBody('"project" must be a project object.');
  if (directive !== undefined && (typeof directive !== 'string' || directive.length > 4_000)) {
    return invalidBody('"directive" must be a string of at most 4000 characters.');
  }
  if (
    jobDescription !== undefined &&
    (typeof jobDescription !== 'string' || jobDescription.length > 4_000)
  ) {
    return invalidBody('"jobDescription" must be a string of at most 4000 characters.');
  }
  if (agentPrompt !== undefined && (typeof agentPrompt !== 'string' || agentPrompt.length > 12_000)) {
    return invalidBody('"agentPrompt" must be a string of at most 12000 characters.');
  }
  if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 200)) {
    return invalidBody('"model" must be a string of at most 200 characters.');
  }
  if (body.agentTimeouts !== undefined) {
    if (!isRecord(body.agentTimeouts)) {
      return invalidBody('"agentTimeouts" must map agent ids to timeout milliseconds.');
    }
    const entries = Object.entries(body.agentTimeouts);
    if (entries.length > INITIAL_AGENTS.length) {
      return invalidBody('"agentTimeouts" lists too many agents.');
    }
    for (const [agentId, value] of entries) {
      if (!INITIAL_AGENTS.some((agent) => agent.id === agentId)) {
        return invalidBody(`Unknown agent id "${agentId}" in "agentTimeouts".`);
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return invalidBody(`"agentTimeouts.${agentId}" must be a positive number.`);
      }
    }
  }
  const timedAgents = applyAgentTimeouts(
    INITIAL_AGENTS,
    isRecord(body.agentTimeouts)
      ? (body.agentTimeouts as Partial<Record<AgentId, number>>)
      : undefined
  );

  // Saved per-agent models and system prompts apply to targeted and Auto
  // Router runs; one shared validator keeps both routes in step.
  const configuredAgents = resolveAgentSettings(
    timedAgents,
    body.agentModels,
    body.agentPrompts
  );
  if (!configuredAgents) {
    return invalidBody(
      '"agentModels" must map known agent ids to model names of at most 200 characters, and "agentPrompts" to prompts of at most 12000 characters.'
    );
  }

  const validation = validatePlatformState({
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: 1,
    retentionDays: 30,
  });
  if (!validation.ok) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_project',
          message: 'The project payload failed validation.',
          details: validation.issues.slice(0, 10),
        },
      },
      { status: 400 }
    );
  }

  const validatedProject = project as unknown as BuildProject;
  const model = typeof body.model === 'string' ? body.model.trim() || undefined : undefined;

  try {
    if (mode === 'targeted') {
      if (typeof agentId !== 'string') return invalidBody('"agentId" is required for targeted tasks.');
      const canonical = configuredAgents.find((agent) => agent.id === agentId);
      if (!canonical) return invalidBody(`Unknown agent id "${agentId}".`);

      const agent: AgentDefinition =
        typeof agentPrompt === 'string' && agentPrompt.trim().length > 0
          ? { ...canonical, systemPrompt: agentPrompt }
          : canonical;

      const outcome = await executeTargetedAgentTaskWithModel(
        validatedProject,
        agent,
        typeof directive === 'string' ? directive : undefined,
        { model }
      );

      if (!outcome.ok) {
        logError('agents.targeted_execution_failed', new Error(outcome.errorReason), {
          workspaceId: user.workspaceId,
          agentId: outcome.agentId,
          upstreamStatus: outcome.statusCode,
        });
        return NextResponse.json(
          {
            ...(outcome.project ? { project: outcome.project } : {}),
            error: {
              code: 'agent_execution_failed',
              message: outcome.errorReason,
              agentId: outcome.agentId,
              upstreamStatus: outcome.statusCode,
            },
          },
          { status: outcome.statusCode === 400 ? 400 : 502 }
        );
      }

      return NextResponse.json({
        project: outcome.project,
        execution: {
          agentId: outcome.agentId,
          model: outcome.model,
          latencyMs: outcome.latencyMs,
          promptTokens: outcome.promptTokens,
          completionTokens: outcome.completionTokens,
          totalTokens: outcome.totalTokens,
          changedPaths: outcome.changedPaths,
          summary: outcome.summary,
        },
      });
    }

    const job = typeof jobDescription === 'string' ? jobDescription.trim() : '';
    if (!job) return invalidBody('"jobDescription" is required for Auto Router tasks.');

    const decision = routeJobWithAutoRouter(job);
    if (!decision) {
      return NextResponse.json(
        {
          error: {
            code: 'auto_router_no_match',
            message: 'Auto Router could not select an agent for this job description.',
          },
        },
        { status: 400 }
      );
    }

    const outcome = await dispatchAutoRoutedTeamWithModel(
      validatedProject,
      decision,
      job,
      configuredAgents,
      { model }
    );

    if (!outcome.ok) {
      logError('agents.auto_router_execution_failed', new Error(outcome.errorReason), {
        workspaceId: user.workspaceId,
        agentId: outcome.agentId,
        upstreamStatus: outcome.statusCode,
        completedAgentIds: outcome.completedAgentIds,
      });
      return NextResponse.json(
        {
          ...(outcome.project ? { project: outcome.project } : {}),
          error: {
            code: 'agent_execution_failed',
            message: outcome.errorReason,
            agentId: outcome.agentId,
            upstreamStatus: outcome.statusCode,
            completedAgentIds: outcome.completedAgentIds,
          },
        },
        { status: outcome.statusCode === 400 ? 400 : 502 }
      );
    }

    return NextResponse.json({
      project: outcome.project,
      decision,
      executions: outcome.executions.map((execution) => ({
        agentId: execution.agentId,
        model: execution.model,
        latencyMs: execution.latencyMs,
        promptTokens: execution.promptTokens,
        completionTokens: execution.completionTokens,
        totalTokens: execution.totalTokens,
        changedPaths: execution.changedPaths,
        summary: execution.summary,
      })),
    });
  } catch (error) {
    logError('agents.execute_failed', error, { workspaceId: user.workspaceId, mode });
    return NextResponse.json(
      {
        error: {
          code: 'agent_execution_failed',
          message: 'The agent task could not be completed. No project changes were applied.',
        },
      },
      { status: 502 }
    );
  }
}

export function GET() {
  return NextResponse.json(
    { error: { code: 'method_not_allowed', message: 'Use POST to execute an agent task.' } },
    { status: 405 }
  );
}
