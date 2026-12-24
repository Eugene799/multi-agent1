import type { ComposioTool } from './composio';

/** Most tools sent to the model when it picks one action for a task. */
export const COMPOSIO_SUGGEST_TOOL_LIMIT = 20;

type ActionKind = 'read' | 'write';

// "for" appears in many tool descriptions and does not name an action.
const TASK_STOP_WORDS = new Set(['for']);

// Maps action words to a canonical verb. Canonical verbs also carry the
// read/write kind used to compare the task verb with a tool verb.
const WORD_ACTIONS: Partial<Record<string, { verb: string; kind?: ActionKind }>> = {
  get: { verb: 'get', kind: 'read' },
  list: { verb: 'get' },
  show: { verb: 'get' },
  create: { verb: 'create', kind: 'write' },
  delete: { verb: 'delete', kind: 'write' },
  cancel: { verb: 'delete' },
  erase: { verb: 'delete' },
  deploy: { verb: 'deploy', kind: 'write' },
  deployment: { verb: 'deploy' },
  repo: { verb: 'repository' },
  pr: { verb: 'pull' },
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

function isActionVerb(word: string): boolean {
  return WORD_ACTIONS[word]?.kind !== undefined;
}

function valueTokens(value: string, isTask: boolean): string[] {
  const words = value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !TASK_STOP_WORDS.has(word))
    .map(stem);
  return words.map((word, index) => {
    // "open" means create only at the start of a task; elsewhere it is literal
    // ("list open issues"), so it must not point at create tools.
    if (word === 'open') return isTask && index === 0 ? 'create' : word;
    return WORD_ACTIONS[word]?.verb ?? word;
  });
}

function scoreTool(tool: ComposioTool, taskWords: Set<string>, taskVerb: string): number {
  const slugTokens = valueTokens(tool.slug, false);
  const slugWords = new Set(slugTokens);
  const nameWords = new Set(valueTokens(tool.name, false));
  const descriptionWords = new Set(valueTokens(tool.description, false));
  let score = 0;
  for (const word of taskWords) {
    if (slugWords.has(word)) score += 4;
    if (nameWords.has(word)) score += 2;
    if (descriptionWords.has(word)) score += 1;
  }
  // A verb bonus only orders tools that share a word with the task. On its
  // own it would let every write tool match any write task.
  if (score === 0) return 0;
  const toolVerb = slugTokens.find(isActionVerb) ?? '';
  if (!taskVerb || !toolVerb) return score;
  if (taskVerb === toolVerb) return score + 6;
  return WORD_ACTIONS[taskVerb]?.kind === WORD_ACTIONS[toolVerb]?.kind ? score + 2 : score;
}

/**
 * Ranks one service's tools against the user's task and returns only the best
 * few, so the AI suggestion request stays small and focused.
 *
 * Tools with no matching words are left out when any tool matches. When none
 * match, the first tools in catalog order are returned so the request still has
 * a bounded set of choices.
 */
export function selectComposioToolsForTask(
  tools: ComposioTool[],
  task: string,
  options: { limit?: number } = {}
): ComposioTool[] {
  if (tools.length === 0) return [];
  const limit = options.limit ?? COMPOSIO_SUGGEST_TOOL_LIMIT;
  const taskTokens = valueTokens(task, true);
  const taskWords = new Set(taskTokens);
  const taskVerb = taskTokens.find(isActionVerb) ?? '';
  const ranked = tools
    .map((tool) => ({ tool, score: scoreTool(tool, taskWords, taskVerb) }))
    .sort((a, b) => b.score - a.score); // Ties keep catalog order.
  const matched = ranked.filter((entry) => entry.score > 0).slice(0, limit);
  return (matched.length > 0 ? matched : ranked.slice(0, limit)).map((entry) => entry.tool);
}
