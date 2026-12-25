import type { ComposioTool } from './composio';

/** Most tools sent to the model when it picks one action for a task. */
export const COMPOSIO_SUGGEST_TOOL_LIMIT = 20;

type ActionKind = 'read' | 'write';

// Calibrated against the real GitHub and Vercel catalogs. The exact verb
// match must outweigh extra words in a long, still-relevant tool name.
const VERB_EXACT_BONUS = 8;
const VERB_KIND_BONUS = 2;
const RAW_ACTION_BONUS = 1;
const CLEAN_NAME_BONUS = 2;
const RAW_FORM_MISMATCH_PENALTY = 3;

// Common task filler. Leaving these in makes generic words such as "the" and
// "in" outrank the action and object the user actually named.
const TASK_STOP_WORDS = new Set([
  'a',
  'all',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'could',
  'current',
  'do',
  'does',
  'for',
  'from',
  'i',
  'in',
  'into',
  'is',
  'it',
  'me',
  'my',
  'need',
  'new',
  'of',
  'on',
  'or',
  'our',
  'please',
  'saved',
  'selected',
  'should',
  'that',
  'the',
  'this',
  'to',
  'use',
  'using',
  'want',
  'we',
  'with',
  'would',
  'you',
  'your',
]);

// Maps action words and short nouns to a canonical token. Canonical verbs also
// carry the read/write kind used when the task and tool verbs differ.
const WORD_ACTIONS: Partial<Record<string, { verb: string; kind?: ActionKind }>> = {
  get: { verb: 'get', kind: 'read' },
  list: { verb: 'get' },
  show: { verb: 'get' },
  fetch: { verb: 'get' },
  find: { verb: 'get' },
  search: { verb: 'get' },
  retrieve: { verb: 'get' },
  view: { verb: 'get' },
  read: { verb: 'get' },
  browse: { verb: 'get' },
  create: { verb: 'create', kind: 'write' },
  add: { verb: 'create' },
  make: { verb: 'create' },
  open: { verb: 'create' },
  start: { verb: 'create' },
  trigger: { verb: 'create' },
  upload: { verb: 'create' },
  update: { verb: 'update', kind: 'write' },
  edit: { verb: 'update' },
  modify: { verb: 'update' },
  change: { verb: 'update' },
  patch: { verb: 'update' },
  rename: { verb: 'update' },
  archive: { verb: 'update' },
  delete: { verb: 'delete', kind: 'write' },
  remove: { verb: 'delete' },
  destroy: { verb: 'delete' },
  drop: { verb: 'delete' },
  clear: { verb: 'delete' },
  cancel: { verb: 'delete' },
  erase: { verb: 'delete' },
  deploy: { verb: 'deploy', kind: 'write' },
  deployment: { verb: 'deploy' },
  promote: { verb: 'promote', kind: 'write' },
  rollback: { verb: 'rollback', kind: 'write' },
  restart: { verb: 'restart', kind: 'write' },
  close: { verb: 'close', kind: 'write' },
  merge: { verb: 'merge', kind: 'write' },
  repo: { verb: 'repository' },
  pr: { verb: 'pull' },
  content: { verb: 'file' },
  contents: { verb: 'file' },
};

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

// Raw words keep their singular/plural form for tie-breaking and suffix
// matching; trailing version digits such as PROJECT2 are stripped first.
function rawWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((word) => word.replace(/\d+$/, ''))
    .filter((word) => word.length > 1 && !TASK_STOP_WORDS.has(word));
}

function canonicalToken(word: string, isTask: boolean, index: number): string {
  const stemmed = stem(word);
  // "open" means create only at the start of a task; "check" is an action only
  // in the same position ("list checks" keeps the noun).
  if (stemmed === 'open') return isTask && index === 0 ? 'create' : stemmed;
  if (isTask && index === 0 && stemmed === 'check') return 'get';
  return WORD_ACTIONS[stemmed]?.verb ?? stemmed;
}

function canonicalWords(raw: string[], isTask: boolean): string[] {
  return raw.map((word, index) => canonicalToken(word, isTask, index));
}

function isActionVerb(word: string): boolean {
  return WORD_ACTIONS[word]?.kind !== undefined;
}

function matchesVerb(taskVerb: string, toolVerb: string): boolean {
  if (taskVerb === toolVerb) return true;
  // Vercel and GitHub expose deploying as "Create new deployment".
  return (
    (taskVerb === 'deploy' && toolVerb === 'create') ||
    (taskVerb === 'create' && toolVerb === 'deploy')
  );
}

type ScoredTool = {
  tool: ComposioTool;
  index: number;
  score: number;
  rawAction: boolean;
  rawExact: number;
};

function scoreTool(
  tool: ComposioTool,
  index: number,
  taskWords: Set<string>,
  taskVerb: string,
  rawVerb: string,
  rawNouns: Array<{ raw: string; word: string }>
): ScoredTool {
  const slugRaw = rawWords(tool.slug);
  const nameRaw = rawWords(tool.name);
  const descriptionRaw = rawWords(tool.description);
  const slugTokens = canonicalWords(slugRaw, false);
  const nameTokens = canonicalWords(nameRaw, false);
  const slugWords = new Set(slugTokens);
  const nameWords = new Set(nameTokens);
  const descriptionWords = new Set(canonicalWords(descriptionRaw, false));

  let base = 0;
  for (const word of taskWords) {
    if (slugWords.has(word)) base += 4;
    if (nameWords.has(word)) base += 2;
    if (descriptionWords.has(word)) base += 1;
  }
  if (base === 0) return { tool, index, score: 0, rawAction: false, rawExact: 0 };

  // The first slug token is the service prefix; it is not a tool-specific
  // word. Extra action verbs (for example "update" in "create or update")
  // also do not make a tool less focused on the requested action.
  const serviceWord = slugTokens[0] ?? '';
  const toolVerbIndex = slugTokens.findIndex(isActionVerb);
  const toolVerb = toolVerbIndex >= 0 ? slugTokens[toolVerbIndex] : '';
  const toolRawVerb = toolVerbIndex >= 0 ? slugRaw[toolVerbIndex] : '';

  let verbBonus = 0;
  if (taskVerb && toolVerb) {
    if (matchesVerb(taskVerb, toolVerb)) verbBonus = VERB_EXACT_BONUS;
    else if (WORD_ACTIONS[taskVerb]?.kind === WORD_ACTIONS[toolVerb]?.kind) verbBonus = VERB_KIND_BONUS;
  }

  const countExtras = (tokens: string[]): number => {
    const seen = new Set<string>();
    let extras = 0;
    for (const word of tokens) {
      if (seen.has(word)) continue;
      seen.add(word);
      if (word === serviceWord || taskWords.has(word) || isActionVerb(word)) continue;
      extras += 1;
    }
    return extras;
  };
  const slugExtras = countExtras(slugTokens);
  const nameExtras = countExtras(nameTokens);

  const nameContentWords = [...nameWords].filter(
    (word) => word !== serviceWord && (!isActionVerb(word) || taskWords.has(word))
  );
  const cleanName =
    nameContentWords.length > 0 && nameContentWords.every((word) => taskWords.has(word));
  const cleanNameBonus =
    cleanName && taskVerb && toolVerb && matchesVerb(taskVerb, toolVerb) ? CLEAN_NAME_BONUS : 0;

  const slugNameRaw = new Set([...slugRaw, ...nameRaw]);
  const rawEntries = [
    ...slugRaw.map((raw, i) => ({ raw, word: slugTokens[i] })),
    ...nameRaw.map((raw, i) => ({ raw, word: nameTokens[i] })),
  ];
  let rawExact = 0;
  let rawMismatch = 0;
  for (const noun of rawNouns) {
    if (slugNameRaw.has(noun.raw)) {
      rawExact += 1;
    } else if (rawEntries.some((entry) => entry.word === noun.word)) {
      rawMismatch += 1;
    }
  }

  const rawAction = Boolean(rawVerb && rawVerb === toolRawVerb);
  const score =
    base +
    verbBonus +
    cleanNameBonus +
    (rawAction ? RAW_ACTION_BONUS : 0) -
    slugExtras -
    nameExtras -
    rawMismatch * RAW_FORM_MISMATCH_PENALTY;

  return { tool, index, score, rawAction, rawExact };
}

function tokenizeTask(task: string): {
  words: Set<string>;
  rawVerb: string;
  rawNouns: Array<{ raw: string; word: string }>;
} {
  const raw = rawWords(task);
  const tokens = canonicalWords(raw, true);
  const verbIndex = tokens.findIndex(isActionVerb);
  const rawNouns = raw
    .map((word, index) => ({ raw: word, word: tokens[index] }))
    .filter((_, index) => index !== verbIndex);
  return {
    words: new Set(tokens),
    rawVerb: verbIndex >= 0 ? raw[verbIndex] : '',
    rawNouns,
  };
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
  const { words, rawVerb, rawNouns } = tokenizeTask(task);
  const taskVerb = [...words].find(isActionVerb) ?? '';
  const ranked = tools
    .map((tool, index) => scoreTool(tool, index, words, taskVerb, rawVerb, rawNouns))
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.rawAction) - Number(a.rawAction) ||
        b.rawExact - a.rawExact ||
        a.index - b.index
    );
  const matched = ranked.filter((entry) => entry.score > 0).slice(0, limit);
  return (matched.length > 0 ? matched : ranked.slice(0, limit)).map((entry) => entry.tool);
}
