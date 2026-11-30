import {
  chatWithMultipleOllamaModels,
  DEFAULT_MULTI_MODEL_TEST_SUITE,
} from './ollama-client';

async function runMultiModelVerification() {
  const prompt =
    'Reply in one short sentence stating your model identity and confirming readiness for ForgePilot.';

  if (process.env.OLLAMA_API_KEY && process.env.OLLAMA_API_KEY.trim()) {
    const outputs = await chatWithMultipleOllamaModels({
      models: DEFAULT_MULTI_MODEL_TEST_SUITE,
      prompt,
    });
    console.log(JSON.stringify({ results: outputs }, null, 2));
    if (!outputs.some((r) => r.connected)) process.exitCode = 1;
    return;
  }

  try {
    const response = await fetch('http://localhost:3000/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        models: DEFAULT_MULTI_MODEL_TEST_SUITE,
        prompt,
      }),
    });
    const data = await response.json();
    console.log(JSON.stringify(data, null, 2));
    if (!data.connected) {
      process.exitCode = 1;
    }
  } catch {
    const fallbackOutputs = await chatWithMultipleOllamaModels({
      models: DEFAULT_MULTI_MODEL_TEST_SUITE,
      prompt,
    });
    console.log(JSON.stringify({ results: fallbackOutputs }, null, 2));
    if (!fallbackOutputs.some((r) => r.connected)) process.exitCode = 1;
  }
}

runMultiModelVerification();
