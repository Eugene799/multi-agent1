import { Ollama } from 'ollama';

export const OLLAMA_CLOUD_HOST = 'https://ollama.com';
export const DEFAULT_OLLAMA_CLOUD_MODEL = 'glm-5.3-flash';

export const DEFAULT_MULTI_MODEL_TEST_SUITE = [
  'glm-5.3-flash',
  'kimi-k2.7-code',
  'deepseek-v4.1-flash',
  'gemma4:31b',
  'mistral-large-4',
  'gpt-oss:20b',
];

export interface OllamaCloudChatInput {
  model?: string;
  prompt: string;
  systemPrompt?: string;
}

export interface OllamaCloudChatOutput {
  connected: boolean;
  configured: boolean;
  host: string;
  model: string;
  statusCode: number;
  latencyMs: number;
  reply: string;
  errorReason?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  timestamp: string;
}

/**
 * Creates an official Ollama JS client configured for Ollama Cloud (https://ollama.com)
 * with explicit Authorization: Bearer header using process.env.OLLAMA_API_KEY.
 */
export function createOllamaCloudClient(apiKey?: string): Ollama {
  const key = (apiKey ?? process.env.OLLAMA_API_KEY ?? '').trim();
  return new Ollama({
    host: OLLAMA_CLOUD_HOST,
    headers: {
      Authorization: 'Bearer ' + key,
    },
  });
}

/**
 * Fetches available cloud models from https://ollama.com/api/tags via the official `ollama` SDK.
 */
export async function listOllamaCloudModels(): Promise<
  Array<{ name: string; capabilities: string[] }>
> {
  try {
    const client = createOllamaCloudClient();
    const listResponse = await client.list();
    return (listResponse.models || []).map((m) => ({
      name: m.name,
      capabilities: Array.isArray(
        (m as unknown as { capabilities?: string[] }).capabilities
      )
        ? ((m as unknown as { capabilities: string[] }).capabilities ?? [])
        : [],
    }));
  } catch {
    return DEFAULT_MULTI_MODEL_TEST_SUITE.map((name) => ({
      name,
      capabilities: ['completion', 'thinking', 'tools'],
    }));
  }
}

/**
 * Calls Ollama Cloud (https://ollama.com/api/chat) via the official `ollama` package
 * using model `glm-5.3-flash` by default (or any specified model from https://ollama.com/api/tags).
 * Call exclusively from server-side code so OLLAMA_API_KEY is never exposed to the browser.
 */
export async function chatWithOllamaCloud(
  input: OllamaCloudChatInput
): Promise<OllamaCloudChatOutput> {
  const startedAt = Date.now();
  const key = (process.env.OLLAMA_API_KEY ?? '').trim();
  const isConfigured = Boolean(key && key !== 'MY_OLLAMA_API_KEY');
  const model = (input.model ?? '').trim() || DEFAULT_OLLAMA_CLOUD_MODEL;
  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];

  if (input.systemPrompt?.trim()) {
    messages.push({
      role: 'system',
      content: input.systemPrompt.trim(),
    });
  }
  messages.push({
    role: 'user',
    content:
      input.prompt.trim() ||
      `Confirm connectivity from ForgePilot using ${model} in one short sentence.`,
  });

  const client = createOllamaCloudClient(key);

  try {
    const response = await client.chat({
      model,
      messages,
      stream: false,
    });

    const latencyMs = Date.now() - startedAt;
    const promptTokens = response.prompt_eval_count ?? 0;
    const completionTokens = response.eval_count ?? 0;

    return {
      connected: true,
      configured: isConfigured,
      host: OLLAMA_CLOUD_HOST,
      model: response.model || model,
      statusCode: 200,
      latencyMs,
      reply: response.message?.content ?? '',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      timestamp: new Date().toISOString(),
    };
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt;
    const rawStatus =
      typeof err === 'object' &&
      err !== null &&
      'status_code' in err &&
      typeof (err as { status_code: unknown }).status_code === 'number'
        ? (err as { status_code: number }).status_code
        : undefined;

    const rawMessage =
      err instanceof Error
        ? err.message
        : 'Failed to connect to Ollama Cloud API at https://ollama.com';

    let statusCode = rawStatus ?? (!isConfigured ? 401 : 502);
    if (!rawStatus) {
      if (rawMessage.includes('401') || /unauthorized/i.test(rawMessage)) {
        statusCode = 401;
      } else if (rawMessage.includes('402')) {
        statusCode = 402;
      } else if (rawMessage.includes('404') || /not found/i.test(rawMessage)) {
        statusCode = 404;
      } else if (
        rawMessage.includes('429') ||
        /rate limit|limit/i.test(rawMessage)
      ) {
        statusCode = 429;
      }
    }

    let friendlyReason = rawMessage;
    if (statusCode === 401) {
      friendlyReason = `HTTP 401 Unauthorized from https://ollama.com: OLLAMA_API_KEY is missing or invalid (${rawMessage}).`;
    } else if (statusCode === 402) {
      friendlyReason = `HTTP 402 Payment Required: Model "${model}" is not included in your current Ollama Cloud plan (${rawMessage}).`;
    } else if (statusCode === 404) {
      friendlyReason = `HTTP 404 Not Found: Model "${model}" was not found on https://ollama.com/api/tags (${rawMessage}).`;
    } else if (statusCode === 429) {
      friendlyReason = `HTTP 429 Too Many Requests: You have reached your Ollama Cloud usage limit (${rawMessage}).`;
    }

    return {
      connected: false,
      configured: isConfigured,
      host: OLLAMA_CLOUD_HOST,
      model,
      statusCode,
      latencyMs,
      reply: '',
      errorReason: friendlyReason,
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Dispatches chat requests concurrently across multiple Ollama Cloud models
 * (e.g. glm-5.3-flash, kimi-k2.7-code, deepseek-v4.1-flash, gemma4:31b, mistral-large-4, gpt-oss:20b).
 */
export async function chatWithMultipleOllamaModels(params: {
  models?: string[];
  prompt: string;
  systemPrompt?: string;
}): Promise<OllamaCloudChatOutput[]> {
  const modelsToCall =
    params.models && params.models.length > 0
      ? params.models
      : DEFAULT_MULTI_MODEL_TEST_SUITE;

  return Promise.all(
    modelsToCall.map((modelName) =>
      chatWithOllamaCloud({
        model: modelName,
        prompt: params.prompt,
        systemPrompt: params.systemPrompt,
      })
    )
  );
}
