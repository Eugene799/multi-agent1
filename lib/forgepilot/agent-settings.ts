import type { AgentDefinition, AgentId } from './types';

export const AGENT_MODEL_MAX_CHARS = 200;
export const AGENT_PROMPT_MAX_CHARS = 12_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Applies validated per-agent model and system prompt choices onto a trusted
 * server catalog. Unknown agents, wrong types, empty values and values over the
 * limit reject the whole map, so a saved setting can never replace a server
 * field such as ownership paths or timeout limits.
 */
export function resolveAgentSettings(
  catalog: AgentDefinition[],
  rawModels: unknown,
  rawPrompts: unknown
): AgentDefinition[] | null {
  if (rawPrompts !== undefined && !isRecord(rawPrompts)) return null;
  const known = new Set<AgentId>(catalog.map((agent) => agent.id));
  const promptByAgent = new Map<string, string>();
  for (const [agentId, prompt] of Object.entries((rawPrompts ?? {}) as Record<string, unknown>)) {
    if (!known.has(agentId as AgentId) || typeof prompt !== 'string') return null;
    const trimmed = prompt.trim();
    if (trimmed.length === 0 || trimmed.length > AGENT_PROMPT_MAX_CHARS) return null;
    promptByAgent.set(agentId, trimmed);
  }

  if (rawModels !== undefined && !isRecord(rawModels)) return null;
  const entries = Object.entries((rawModels ?? {}) as Record<string, unknown>);
  if (entries.length > catalog.length) return null;
  const modelByAgent = new Map<string, string>();
  for (const [agentId, model] of entries) {
    if (!known.has(agentId as AgentId) || typeof model !== 'string') return null;
    const trimmed = model.trim();
    if (trimmed.length === 0 || trimmed.length > AGENT_MODEL_MAX_CHARS) return null;
    modelByAgent.set(agentId, trimmed);
  }

  return catalog.map((agent) => {
    const model = modelByAgent.get(agent.id);
    const prompt = promptByAgent.get(agent.id);
    return {
      ...agent,
      ...(model ? { assignedModel: model } : {}),
      ...(prompt ? { systemPrompt: prompt } : {}),
    };
  });
}
