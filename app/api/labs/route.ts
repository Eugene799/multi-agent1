import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { runVerificationPipeline } from '@/lib/forgepilot/engine';
import {
  chatWithMultipleOllamaModels,
  chatWithOllamaCloud,
} from '@/lib/forgepilot/ollama-client';
import { logError } from '@/lib/forgepilot/logger';
import type { ConsensusDto, SelfHealResultDto, AbVariantDto } from '@/lib/forgepilot/labs-real';
import type { GeneratedProjectFile } from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CONSENSUS_MODELS = ['kimi-k2.7-code', 'deepseek-v4.1-flash', 'glm-5.3-flash'];
const JUDGE_MODEL = 'qwen3-coder-next';

function inferLanguage(path: string): GeneratedProjectFile['language'] {
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.ts')) return 'typescript';
  if (path.endsWith('.css')) return 'css';
  if (path.endsWith('.json')) return 'json';
  if (path.endsWith('.sql')) return 'sql';
  if (path.endsWith('.md')) return 'markdown';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'javascript';
  return 'config';
}

function checkSyntax(path: string, content: string): { passed: boolean; message: string } {
  const file: GeneratedProjectFile = {
    path,
    language: inferLanguage(path),
    ownerAgentId: 'review-repair-agent',
    content,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    version: 1,
    lastModifiedAt: new Date().toISOString(),
    patches: [],
    secretScanClean: !/sk_live_[A-Za-z0-9]+|BEGIN [A-Z ]*PRIVATE KEY/.test(content),
  };
  const checks = runVerificationPipeline([file], false);
  const syntax = checks.find((c) => c.id === 'typescript-validation');
  return {
    passed: syntax?.status === 'passed',
    message: syntax?.details ?? 'Syntax check did not run.',
  };
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z0-9]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenced ? fenced[1] : trimmed;
}

function parseJudge(text: string): { winner: string; reasoning: string; scores: Record<string, number> } | null {
  const cleaned = stripFences(text);
  try {
    const parsed = JSON.parse(cleaned) as {
      winner?: string;
      reasoning?: string;
      scores?: Record<string, number>;
    };
    if (parsed.winner && parsed.reasoning) {
      return {
        winner: parsed.winner,
        reasoning: parsed.reasoning,
        scores: parsed.scores ?? {},
      };
    }
  } catch {
    // Fall through to regex extraction.
  }
  const winner = /"winner"\s*:\s*"([^"]+)"/.exec(cleaned)?.[1];
  const reasoning = /"reasoning"\s*:\s*"([^"]+)"/.exec(cleaned)?.[1];
  return winner && reasoning ? { winner, reasoning, scores: {} } : null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected error';
}

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: { code: 'unauthenticated', message: 'Sign in to use the engineering labs.' } },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let body: {
    action?: string;
    path?: string;
    content?: string;
    instruction?: string;
    hypothesis?: string;
    incident?: string;
    url?: string;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } },
      { status: 400 }
    );
  }

  try {
    if (body.action === 'consensus') {
      const path = (body.path || '').trim();
      const content = body.content || '';
      if (!path || !content) {
        return NextResponse.json(
          { error: { code: 'invalid_request', message: 'Choose a file with content for consensus.' } },
          { status: 400 }
        );
      }
      if (content.length > 60000) {
        return NextResponse.json(
          { error: { code: 'file_too_large', message: 'File is too large for live consensus (60K character limit).' } },
          { status: 400 }
        );
      }
      const instruction = (body.instruction || 'Improve this file for correctness, security, and clarity.').slice(0, 1000);
      const prompt = `Task: ${instruction}

Target file: ${path}

Return ONLY the complete updated file content, with no markdown fences or commentary. Keep the same language and preserve existing exports unless the task requires changing them.

Current content:
${content}`;

      const outputs = await chatWithMultipleOllamaModels({
        models: CONSENSUS_MODELS,
        prompt,
        systemPrompt:
          'You are a senior software engineer. Return the full updated source file only. Do not include explanations or markdown fences.',
      });

      const candidates = outputs.map((out) => {
        const proposed = stripFences(out.reply || '');
        const syntax = out.connected && proposed ? checkSyntax(path, proposed) : { passed: false, message: out.errorReason || 'Model did not respond.' };
        return {
          model: out.model,
          connected: out.connected,
          latencyMs: out.latencyMs,
          totalTokens: out.usage?.totalTokens ?? 0,
          replyPreview: (out.reply || '').slice(0, 400),
          proposedContent: proposed,
          syntaxPassed: syntax.passed,
          syntaxMessage: syntax.message,
        };
      });

      const valid = candidates.filter((c) => c.connected && c.syntaxPassed && c.proposedContent.trim());
      if (valid.length === 0) {
        return NextResponse.json(
          { error: { code: 'models_unavailable', message: 'No consensus model returned valid code. Check OLLAMA_API_KEY and try again.' } },
          { status: 502 }
        );
      }

      const judgePrompt = `You are judging ${valid.length} candidate solutions for ${path}.
Score each candidate 0-100 for correctness, safety and clarity, choose one winner, and reply with strict JSON only:
{"winner":"<model id exactly as listed>","reasoning":"<one paragraph>","scores":{"<model id>":number}}
Candidates:
${valid
  .map((c, i) => `--- Candidate ${i + 1} (model: ${c.model}) ---\n${c.proposedContent.slice(0, 12000)}`)
  .join('\n\n')}`;
      const judgeOut = await chatWithOllamaCloud({
        model: JUDGE_MODEL,
        prompt: judgePrompt,
        systemPrompt: 'You are a strict code review judge. Reply with JSON only.',
      });
      const judged = judgeOut.connected ? parseJudge(judgeOut.reply) : null;
      if (!judged) {
        return NextResponse.json(
          { error: { code: 'judge_unavailable', message: 'The consensus judge did not return a valid decision. Try again.' } },
          { status: 502 }
        );
      }
      const winner = valid.find((c) => c.model === judged.winner) ?? valid[0];
      const syntax = checkSyntax(path, winner.proposedContent);
      const dto: ConsensusDto = {
        targetPath: path,
        judgeModel: judgeOut.model,
        winnerModel: winner.model,
        reasoning: judged.reasoning,
        winnerContent: winner.proposedContent,
        syntaxPassed: syntax.passed,
        syntaxMessage: syntax.message,
        candidates: candidates.map((c) => ({
          ...c,
          score: typeof judged.scores?.[c.model] === 'number' ? judged.scores[c.model] : undefined,
        })),
      };
      return NextResponse.json(dto, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (body.action === 'competition') {
      const instruction = (body.instruction || '').trim().slice(0, 1500);
      if (!instruction) {
        return NextResponse.json(
          { error: { code: 'invalid_request', message: 'Enter a competition task.' } },
          { status: 400 }
        );
      }
      const models = ['kimi-k2.7-code', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'gemma4:31b'];
      const outputs = await chatWithMultipleOllamaModels({
        models,
        prompt: `Solve this coding task. Reply with only the code or concise solution.\n\nTask: ${instruction}`,
        systemPrompt: 'You are a coding model competing on a shared task. Return concrete code only.',
      });
      const connected = outputs.filter((o) => o.connected && o.reply.trim());
      if (connected.length === 0) {
        return NextResponse.json(
          { error: { code: 'models_unavailable', message: 'No competition model responded. Check OLLAMA_API_KEY and retry.' } },
          { status: 502 }
        );
      }
      const judgeOut = await chatWithOllamaCloud({
        model: JUDGE_MODEL,
        prompt: `Judge these coding solutions for the task "${instruction}".
Reply with strict JSON only: {"winner":"<model id>","reasoning":"<one paragraph>","scores":{"<model id>":0-100}}
${connected.map((o) => `--- ${o.model} ---\n${o.reply.slice(0, 8000)}`).join('\n\n')}`,
        systemPrompt: 'You are a strict coding competition judge. Reply with JSON only.',
      });
      const judged = judgeOut.connected ? parseJudge(judgeOut.reply) : null;
      if (!judged) {
        return NextResponse.json(
          { error: { code: 'judge_unavailable', message: 'The competition judge did not return a valid decision.' } },
          { status: 502 }
        );
      }
      const winner = connected.find((o) => o.model === judged.winner) ?? connected[0];
      return NextResponse.json(
        {
          judgeModel: judgeOut.model,
          reasoning: judged.reasoning,
          winnerModel: winner.model,
          results: outputs.map((o) => ({
            model: o.model,
            connected: o.connected,
            latencyMs: o.latencyMs,
            totalTokens: o.usage?.totalTokens ?? 0,
            responsePreview: o.reply.slice(0, 800),
            score: typeof judged.scores?.[o.model] === 'number' ? judged.scores[o.model] : null,
            isWinner: o.model === winner.model,
            errorReason: o.errorReason,
          })),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (body.action === 'selfheal') {
      const path = (body.path || '').trim();
      const content = body.content || '';
      const incident = (body.incident || '').slice(0, 500);
      if (!path || !content) {
        return NextResponse.json(
          { error: { code: 'invalid_request', message: 'Choose a file to inspect for self-healing.' } },
          { status: 400 }
        );
      }
      const out = await chatWithOllamaCloud({
        model: 'glm-5.3-flash',
        prompt: `Harden this file for the reported production incident: "${incident}".
Audit the real code below, fix concrete bugs you find, and return ONLY the complete updated file content without markdown fences or commentary.

File: ${path}
${content}`,
        systemPrompt:
          'You are a self-healing engineer. Only change what the code needs. Preserve exports and return source only.',
      });
      if (!out.connected || !out.reply.trim()) {
        return NextResponse.json(
          { error: { code: 'model_unavailable', message: out.errorReason || 'Ollama did not respond.' } },
          { status: 502 }
        );
      }
      const proposed = stripFences(out.reply);
      const syntax = checkSyntax(path, proposed);
      const dto: SelfHealResultDto = {
        model: out.model,
        latencyMs: out.latencyMs,
        totalTokens: out.usage?.totalTokens ?? 0,
        targetPath: path,
        originalContent: content,
        proposedContent: proposed,
        explanation: `Model proposed ${proposed === content.trim() ? 'no change' : 'a code change'} for ${path}. Syntax check: ${syntax.message}`,
        syntaxPassed: syntax.passed,
        syntaxMessage: syntax.message,
      };
      return NextResponse.json(dto, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (body.action === 'ab') {
      const path = (body.path || '').trim();
      const content = body.content || '';
      const hypothesis = (body.hypothesis || '').slice(0, 1000);
      if (!path || !content || !hypothesis) {
        return NextResponse.json(
          { error: { code: 'invalid_request', message: 'Choose a file and enter a hypothesis.' } },
          { status: 400 }
        );
      }
      const out = await chatWithOllamaCloud({
        model: 'glm-5.3-flash',
        prompt: `Create a challenger variant of this file to test this product hypothesis: "${hypothesis}".
Return ONLY the complete updated file content without markdown fences or commentary. Keep existing behavior intact except for the variant change.

File: ${path}
${content}`,
        systemPrompt: 'You are a product experiment engineer. Return the full updated source file only.',
      });
      if (!out.connected || !out.reply.trim()) {
        return NextResponse.json(
          { error: { code: 'model_unavailable', message: out.errorReason || 'Ollama did not respond.' } },
          { status: 502 }
        );
      }
      const variantB = stripFences(out.reply);
      const syntaxA = checkSyntax(path, content);
      const syntaxB = checkSyntax(path, variantB);
      const variants: AbVariantDto[] = [
        { name: 'Variant A (current)', content, syntaxPassed: syntaxA.passed, syntaxMessage: syntaxA.message },
        { name: 'Variant B (generated challenger)', content: variantB, syntaxPassed: syntaxB.passed, syntaxMessage: syntaxB.message },
      ];
      return NextResponse.json(
        {
          path,
          hypothesis,
          model: out.model,
          latencyMs: out.latencyMs,
          totalTokens: out.usage?.totalTokens ?? 0,
          variants,
          status: 'awaiting-traffic',
          note: 'Variants are real generated code. Conversion metrics require live traffic; no winner is declared until measured.',
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (body.action === 'ingest') {
      const rawUrl = (body.url || '').trim();
      if (!rawUrl) {
        return NextResponse.json(
          { error: { code: 'invalid_request', message: 'Provide an https URL to fetch.' } },
          { status: 400 }
        );
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return NextResponse.json(
          { error: { code: 'invalid_url', message: 'URL is not valid.' } },
          { status: 400 }
        );
      }
      if (parsedUrl.protocol !== 'https:') {
        return NextResponse.json(
          { error: { code: 'invalid_url', message: 'Only https URLs are allowed.' } },
          { status: 400 }
        );
      }
      const host = parsedUrl.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host.endsWith('.local') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host === '::1'
      ) {
        return NextResponse.json(
          { error: { code: 'invalid_url', message: 'Private and loopback hosts are not allowed.' } },
          { status: 400 }
        );
      }
      const res = await fetch(parsedUrl.toString(), {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': 'ForgePilot-Labs/1.0' },
      });
      if (!res.ok) {
        return NextResponse.json(
          { error: { code: 'fetch_failed', message: `Source responded with HTTP ${res.status}.` } },
          { status: 502 }
        );
      }
      const text = (await res.text()).slice(0, 200000);
      return NextResponse.json({ text }, { headers: { 'Cache-Control': 'no-store' } });
    }

    return NextResponse.json(
      { error: { code: 'unknown_action', message: 'Unknown labs action.' } },
      { status: 400 }
    );
  } catch (error) {
    logError('labs.request_failed', error, { userId: user.id, action: body.action });
    return NextResponse.json(
      { error: { code: 'labs_failed', message: describeError(error) } },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
