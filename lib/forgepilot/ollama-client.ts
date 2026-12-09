import { Ollama } from 'ollama';

export const OLLAMA_CLOUD_HOST = 'https://ollama.com';
export const DEFAULT_OLLAMA_CLOUD_MODEL = 'glm-5.3-flash';

/**
 * A file-plan reply is large (observed: 17,807 completion tokens in 40s), so a
 * model call may run for minutes. The SDK has no deadline of its own, and a
 * Worker request that waits on it never answers. Every call is bounded here so
 * the caller can fall back instead of hanging.
 */
export const DEFAULT_OLLAMA_CHAT_TIMEOUT_MS = 45_000;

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
  /**
   * Asks Ollama to constrain the reply to one JSON object. Without it a long
   * planning prompt can come back as prose (or as reasoning with no answer).
   */
  format?: 'json';
  /** Turns a thinking model's reasoning off, so the answer is the reply itself. */
  think?: boolean;
}

export interface OllamaCloudCallOptions {
  /** Wall-clock deadline for one request. Defaults to DEFAULT_OLLAMA_CHAT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Transport override, so a test can answer without the network. */
  fetch?: typeof fetch;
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
  /** Reasoning characters the model returned instead of an answer, when known. */
  thinkingCharacters?: number;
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
 *
 * The SDK accepts a transport, so an abort signal is attached to every request
 * it makes. That cancels the fetch itself when the deadline passes; the client
 * has no `signal` field on its request objects.
 */
export function createOllamaCloudClient(
  apiKey?: string,
  options?: { signal?: AbortSignal; fetch?: typeof fetch }
): Ollama {
  const key = (apiKey ?? process.env.OLLAMA_API_KEY ?? '').trim();
  const signal = options?.signal;
  const transport = options?.fetch ?? fetch;
  return new Ollama({
    host: OLLAMA_CLOUD_HOST,
    headers: {
      Authorization: 'Bearer ' + key,
    },
    ...(signal
      ? {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            transport(input, { ...init, signal }),
        }
      : options?.fetch
        ? { fetch: transport }
        : {}),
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
 * Maps an Ollama Cloud failure onto an HTTP status code and an operator-readable reason.
 * A 403 from ollama.com means the key authenticated but the account may not run inference
 * (observed live: "your subscription payment is past due").
 */
export function describeOllamaFailure(params: {
  statusCode?: number;
  message: string;
  model: string;
  configured: boolean;
}): { statusCode: number; reason: string } {
  const { message, model, configured } = params;
  let statusCode = params.statusCode ?? (configured ? 502 : 401);

  if (!params.statusCode) {
    if (message.includes('401') || /unauthorized/i.test(message)) {
      statusCode = 401;
    } else if (message.includes('402')) {
      statusCode = 402;
    } else if (message.includes('403') || /forbidden|past due|payment/i.test(message)) {
      statusCode = 403;
    } else if (/not found/i.test(message)) {
      statusCode = 404;
    } else if (message.includes('429') || /rate limit/i.test(message)) {
      statusCode = 429;
    }
  }

  let reason = message;
  if (statusCode === 401) {
    reason = `HTTP 401 Unauthorized from https://ollama.com: OLLAMA_API_KEY is missing or invalid (${message}).`;
  } else if (statusCode === 402) {
    reason = `HTTP 402 Payment Required: model "${model}" is not included in your current Ollama Cloud plan (${message}).`;
  } else if (statusCode === 403 && /past due|payment/i.test(message)) {
    reason = `HTTP 403 Forbidden: the OLLAMA_API_KEY is valid (https://ollama.com/api/tags succeeds) but Ollama Cloud refuses inference for this account because its subscription payment is past due. Update the payment method at https://ollama.com/settings/billing, then retry. Raw: ${message}`;
  } else if (statusCode === 403) {
    reason = `HTTP 403 Forbidden from https://ollama.com: this account or key may not run model "${model}" (${message}).`;
  } else if (statusCode === 404) {
    reason = `HTTP 404 Not Found: model "${model}" is not available on https://ollama.com (${message}).`;
  } else if (statusCode === 429) {
    reason = `HTTP 429 Too Many Requests: the Ollama Cloud usage limit was reached (${message}).`;
  }

  return { statusCode, reason };
}

/**
 * Calls Ollama Cloud (https://ollama.com/api/chat) via the official `ollama` package
 * using model `glm-5.3-flash` by default (or any specified model from https://ollama.com/api/tags).
 * Call exclusively from server-side code so OLLAMA_API_KEY is never exposed to the browser.
 */
export async function chatWithOllamaCloud(
  input: OllamaCloudChatInput,
  options?: OllamaCloudCallOptions
): Promise<OllamaCloudChatOutput> {
  const startedAt = Date.now();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_OLLAMA_CHAT_TIMEOUT_MS;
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const client = createOllamaCloudClient(key, {
    signal: controller.signal,
    fetch: options?.fetch,
  });

  try {
    const response = await client.chat({
      model,
      messages,
      stream: false,
      ...(input.format ? { format: input.format } : {}),
      ...(input.think === undefined ? {} : { think: input.think }),
    });

    const latencyMs = Date.now() - startedAt;
    const promptTokens = response.prompt_eval_count ?? 0;
    const completionTokens = response.eval_count ?? 0;
    const thinking = (response.message as { thinking?: string } | undefined)?.thinking ?? '';

    return {
      connected: true,
      configured: isConfigured,
      host: OLLAMA_CLOUD_HOST,
      model: response.model || model,
      statusCode: 200,
      latencyMs,
      reply: response.message?.content ?? '',
      ...(thinking.length > 0 ? { thinkingCharacters: thinking.length } : {}),
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      timestamp: new Date().toISOString(),
    };
  } catch (err: unknown) {
    const latencyMs = Date.now() - startedAt;

    if (controller.signal.aborted) {
      return {
        connected: false,
        configured: isConfigured,
        host: OLLAMA_CLOUD_HOST,
        model,
        statusCode: 504,
        latencyMs,
        reply: '',
        errorReason: `HTTP 504 Gateway Timeout: ${OLLAMA_CLOUD_HOST} did not answer model "${model}" within ${Math.round(timeoutMs / 1000)}s.`,
        timestamp: new Date().toISOString(),
      };
    }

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

    const { statusCode, reason: friendlyReason } = describeOllamaFailure({
      statusCode: rawStatus,
      message: rawMessage,
      model,
      configured: isConfigured,
    });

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
  } finally {
    clearTimeout(timer);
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
