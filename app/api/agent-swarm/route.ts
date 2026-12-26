import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { AGENT_SWARM_SPECIALISTS } from '@/lib/forgepilot/agent-swarm';
import { chatWithOllamaCloud, type OllamaCloudChatOutput } from '@/lib/forgepilot/ollama-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
    AGENT_SWARM_SPECIALISTS.map(async (specialist) => {
      const started = Date.now();
      try {
        const result = await chatWithOllamaCloud({
          model: specialist.model,
          prompt: `Objective: ${objective}\n\nAnalyze this objective from your specialist focus: ${specialist.focus}. Return concrete findings and recommendations, not code execution claims.`,
          systemPrompt: `You are the ${specialist.title} in a software engineering swarm. Be specific, concise, and identify risks.`,
        });
        const succeeded = result.connected && Boolean(result.reply.trim());
        return {
          id: specialist.id,
          title: specialist.title,
          agentId: specialist.agentId,
          model: result.model,
          status: succeeded ? 'completed' as const : 'failed' as const,
          durationMs: Date.now() - started,
          output: result.reply,
          error: succeeded ? undefined : result.errorReason ?? 'The model returned an empty reply.',
        };
      } catch (error) {
        return {
          id: specialist.id,
          title: specialist.title,
          agentId: specialist.agentId,
          model: specialist.model,
          status: 'failed' as const,
          durationMs: Date.now() - started,
          output: '',
          error: error instanceof Error ? error.message : 'The model request failed.',
        };
      }
    })
  );

  if (specialistResults.some((result) => result.status !== 'completed')) {
    return NextResponse.json(
      { objective, specialists: specialistResults, synthesis: null, durationMs: Date.now() - startedAt },
      { status: 502 }
    );
  }

  const synthesisModel = 'gemma4:31b';
  let synthesisResult: OllamaCloudChatOutput;
  try {
    synthesisResult = await chatWithOllamaCloud({
      model: synthesisModel,
      prompt: `Objective: ${objective}\n\nSpecialist findings:\n${specialistResults
        .map((result) => `## ${result.title}\n${result.output}`)
        .join('\n\n')}\n\nSynthesize a prioritized, consistent plan. Call out disagreements and unresolved risks. Do not claim code was changed.`,
      systemPrompt: 'You are the swarm lead. Merge specialist analysis into one actionable plan and preserve important caveats.',
    });
  } catch (error) {
    return NextResponse.json(
      {
        objective,
        specialists: specialistResults,
        synthesis: null,
        synthesisError: error instanceof Error ? error.message : 'The synthesis request failed.',
        durationMs: Date.now() - startedAt,
      },
      { status: 502 }
    );
  }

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
