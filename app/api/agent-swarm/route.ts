import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { chatWithOllamaCloud } from '@/lib/forgepilot/ollama-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SPECIALISTS = [
  {
    id: 'database',
    title: 'Database specialist',
    agentId: 'database-engineer',
    model: 'kimi-k2.7-code',
    focus: 'data model, transactions, consistency, and migrations',
  },
  {
    id: 'backend',
    title: 'Backend specialist',
    agentId: 'backend-engineer',
    model: 'glm-5.3-flash',
    focus: 'API behavior, security boundaries, reliability, and failure handling',
  },
  {
    id: 'quality',
    title: 'Quality and accessibility specialist',
    agentId: 'accessibility',
    model: 'deepseek-v4.1-flash',
    focus: 'testability, accessibility, edge cases, and user impact',
  },
  {
    id: 'testing',
    title: 'Testing specialist',
    agentId: 'testing-agent',
    model: 'qwen2.5-coder:32b',
    focus: 'test coverage, meaningful assertions, and repeatable verification',
  },
] as const;

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in to run the agent swarm.' } },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } },
      { status: 400 }
    );
  }

  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== 'objective') ||
    typeof (body as { objective?: unknown }).objective !== 'string' ||
    !(body as { objective: string }).objective.trim() ||
    (body as { objective: string }).objective.length > 2000
  ) {
    return NextResponse.json(
      { error: { code: 'invalid_objective', message: 'Provide an objective of 1–2000 characters.' } },
      { status: 400 }
    );
  }

  const objective = (body as { objective: string }).objective.trim();
  const startedAt = Date.now();
  const specialistResults = await Promise.all(
    SPECIALISTS.map(async (specialist) => {
      const started = Date.now();
      const result = await chatWithOllamaCloud({
        model: specialist.model,
        prompt: `Objective: ${objective}\n\nAnalyze this objective from your specialist focus: ${specialist.focus}. Return concrete findings and recommendations, not code execution claims.`,
        systemPrompt: `You are the ${specialist.title} in a software engineering swarm. Be specific, concise, and identify risks.`,
      });
      return {
        id: specialist.id,
        title: specialist.title,
        agentId: specialist.agentId,
        model: result.model,
        status: result.connected && result.reply.trim() ? 'completed' : 'failed',
        durationMs: Date.now() - started,
        output: result.reply,
        error: result.connected && result.reply.trim() ? undefined : result.errorReason ?? 'The model returned an empty reply.',
      };
    })
  );

  if (specialistResults.some((result) => result.status !== 'completed')) {
    return NextResponse.json(
      { objective, specialists: specialistResults, synthesis: null, durationMs: Date.now() - startedAt },
      { status: 502 }
    );
  }

  const synthesisModel = 'gemma4:31b';
  const synthesisResult = await chatWithOllamaCloud({
    model: synthesisModel,
    prompt: `Objective: ${objective}\n\nSpecialist findings:\n${specialistResults
      .map((result) => `## ${result.title}\n${result.output}`)
      .join('\n\n')}\n\nSynthesize a prioritized, consistent plan. Call out disagreements and unresolved risks. Do not claim code was changed.`,
    systemPrompt: 'You are the swarm lead. Merge specialist analysis into one actionable plan and preserve important caveats.',
  });

  if (!synthesisResult.connected || !synthesisResult.reply.trim()) {
    return NextResponse.json(
      {
        objective,
        specialists: specialistResults,
        synthesis: null,
        synthesisError: synthesisResult.errorReason ?? 'The synthesis model returned an empty reply.',
        durationMs: Date.now() - startedAt,
      },
      { status: 502 }
    );
  }

  return NextResponse.json({
    objective,
    specialists: specialistResults,
    synthesis: { model: synthesisResult.model, output: synthesisResult.reply },
    durationMs: Date.now() - startedAt,
  });
}
