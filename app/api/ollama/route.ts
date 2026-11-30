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

export async function GET() {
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
  let body: {
    model?: string;
    models?: string[];
    prompt?: string;
    systemPrompt?: string;
  } = {};

  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const promptText =
    body.prompt?.trim() ||
    'Reply with a concise one-sentence architecture readiness confirmation.';
  const systemPrompt =
    body.systemPrompt?.trim() ||
    'You are a ForgePilot specialized coding agent running via Ollama Cloud.';

  if (Array.isArray(body.models) && body.models.length > 0) {
    const cleanedModels = body.models
      .map((m) => String(m).trim())
      .filter(Boolean)
      .slice(0, 10);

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

  const modelTested = body.model?.trim() || DEFAULT_OLLAMA_CLOUD_MODEL;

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
