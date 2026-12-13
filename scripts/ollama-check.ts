/**
 * Sends one chat request to Ollama Cloud through the app's own client and
 * prints the reply. Run it from the project root, where `.env.local` supplies
 * OLLAMA_API_KEY:
 *
 *   bun scripts/ollama-check.ts
 */
import { chatWithOllamaCloud } from '@/lib/forgepilot/ollama-client';

const prompt =
  process.argv.slice(2).join(' ').trim() ||
  'In one short sentence, say which model you are.';

const output = await chatWithOllamaCloud({ prompt });

console.log(
  JSON.stringify(
    {
      endpoint: `${output.host}/api/chat`,
      model: output.model,
      connected: output.connected,
      statusCode: output.statusCode,
      latencyMs: output.latencyMs,
      reply: output.reply,
      errorReason: output.errorReason,
    },
    null,
    2
  )
);

process.exit(output.connected ? 0 : 1);
