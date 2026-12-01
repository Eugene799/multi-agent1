import { NextResponse } from 'next/server';
import {
  chatWithMultipleOllamaModels,
  chatWithOllamaCloud,
  DEFAULT_MULTI_MODEL_TEST_SUITE,
  DEFAULT_OLLAMA_CLOUD_MODEL,
  listOllamaCloudModels,
  OLLAMA_CLOUD_HOST,
} from '@/lib/forgepilot/ollama-client';
import type { OllamaConnectionTestResult } from '@/lib/forgepilot/types';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';

async function currentUser(request: Request) {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

function unauthenticated() {
  return NextResponse.json(
    { error: { code: 'unauthenticated', message: 'Sign in to use this workspace.' } },
    { status: 401 }
  );
}

export async function GET(request: Request) {
  if (!(await currentUser(request))) return unauthenticated();

  const apiKey = process.env.OLLAMA_API_KEY?.trim();
  const cloudModels = await listOllamaCloudModels();

  return NextResponse.json({
    configured: Boolean(apiKey && apiKey !== 'MY_OLLAMA_API_KEY'),
    endpoint: OLLAMA_CLOUD_HOST,
    defaultModel: DEFAULT_OLLAMA_CLOUD_MODEL,
    defaultMultiModelSuite: DEFAULT_MULTI_MODEL_TEST_SUITE,
    availableCloudModels: cloudModels,
    sdk: 'ollama (new Ollama({ host: "https://ollama.com", headers: { Authorization: "Bearer " + key } }))',
    authScheme: 'Authorization: Bearer <OLLAMA_API_KEY> (server-side only)',
    docsReferences: [
      'https://docs.ollama.com/api/introduction.md',
      'https://docs.ollama.com/api/authentication.md',
      'https://docs.ollama.com/llms.txt',
      'https://ollama.com/api/tags',
    ],
  });
}

export async function POST(request: Request) {
  if (!(await currentUser(request))) return unauthenticated();

  let rawBody: unknown;

  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } },
      { status: 400 }
    );
  }

  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return NextResponse.json(
      { error: { code: 'invalid_body', message: 'Request body must be a JSON object.' } },
      { status: 400 }
    );
  }

  const knownFields = ['model', 'models', 'prompt', 'systemPrompt'];
  const unknownFields = Object.keys(rawBody).filter((key) => !knownFields.includes(key));
  if (unknownFields.length > 0) {
    return NextResponse.json(
      {
        error: {
          code: 'unknown_field',
          message: 'Request body contains fields this endpoint does not accept.',
          details: { unknownFields, acceptedFields: knownFields },
        },
      },
      { status: 400 }
    );
  }

  const body = rawBody as {
    model?: unknown;
    models?: unknown;
    prompt?: unknown;
    systemPrompt?: unknown;
  };

  const isOptionalString = (value: unknown, maxLength: number): value is string | undefined =>
    value === undefined || (typeof value === 'string' && value.length <= maxLength);

  if (!isOptionalString(body.model, 200)) {
    return NextResponse.json(
      { error: { code: 'invalid_model', message: '"model" must be a string of at most 200 characters.' } },
      { status: 400 }
    );
  }

  if (!isOptionalString(body.prompt, 4000)) {
    return NextResponse.json(
      { error: { code: 'invalid_prompt', message: '"prompt" must be a string of at most 4000 characters.' } },
      { status: 400 }
    );
  }

  if (!isOptionalString(body.systemPrompt, 4000)) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_system_prompt',
          message: '"systemPrompt" must be a string of at most 4000 characters.',
        },
      },
      { status: 400 }
    );
  }

  if (
    body.models !== undefined &&
    (!Array.isArray(body.models) ||
      body.models.length > 10 ||
      body.models.some((entry) => typeof entry !== 'string'))
  ) {
    return NextResponse.json(
      {
        error: {
          code: 'invalid_models',
          message: '"models" must be an array of at most 10 strings.',
        },
      },
      { status: 400 }
    );
  }

  const validated = body as {
    model?: string;
    models?: string[];
    prompt?: string;
    systemPrompt?: string;
  };

  const promptText =
    validated.prompt?.trim() ||
    'Reply with a concise one-sentence architecture readiness confirmation.';
  const systemPrompt =
    validated.systemPrompt?.trim() ||
    'You are a ForgePilot specialized coding agent running via Ollama Cloud.';

  if (Array.isArray(validated.models) && validated.models.length > 0) {
    const cleanedModels = validated.models
      .map((m) => m.trim())
      .filter(Boolean)
      .slice(0, 10);

    if (cleanedModels.length === 0) {
      return NextResponse.json(
        { error: { code: 'invalid_models', message: '"models" must contain at least one model id.' } },
        { status: 400 }
      );
    }

    const outputs = await chatWithMultipleOllamaModels({
      models: cleanedModels,
      prompt: promptText,
      systemPrompt,
    });

    const results: OllamaConnectionTestResult[] = outputs.map((out) => ({
      connected: out.connected,
      configured: out.configured,
      endpoint: `${out.host}/api/chat`,
      modelTested: out.model,
      statusCode: out.statusCode,
      latencyMs: out.latencyMs,
      responsePreview: out.reply,
      errorReason: out.errorReason,
      usage: out.usage,
      timestamp: out.timestamp,
    }));

    const firstSuccess = results.find((r) => r.connected) ?? results[0];

    return NextResponse.json(
      {
        ...firstSuccess,
        results,
        modelsTestedCount: results.length,
        modelsSucceededCount: results.filter((r) => r.connected).length,
      },
      { status: 200 }
    );
  }

  const modelTested = validated.model?.trim() || DEFAULT_OLLAMA_CLOUD_MODEL;

  const chatOutput = await chatWithOllamaCloud({
    model: modelTested,
    prompt: promptText,
    systemPrompt,
  });

  const result: OllamaConnectionTestResult = {
    connected: chatOutput.connected,
    configured: chatOutput.configured,
    endpoint: `${chatOutput.host}/api/chat`,
    modelTested: chatOutput.model,
    statusCode: chatOutput.statusCode,
    latencyMs: chatOutput.latencyMs,
    responsePreview: chatOutput.reply,
    errorReason: chatOutput.errorReason,
    usage: chatOutput.usage,
    timestamp: chatOutput.timestamp,
  };

  return NextResponse.json(result, { status: 200 });
}
