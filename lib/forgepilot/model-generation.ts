import type { AgentId, GeneratedProjectFile, ProjectType } from './types';

// Kept local so this module stays free of the Ollama SDK and can be imported by
// the browser bundle. The default matches ollama-client's DEFAULT_OLLAMA_CLOUD_MODEL.
export const DEFAULT_MODEL_GENERATION_MODEL = 'glm-5.3-flash';

/**
 * Model-backed project generation.
 *
 * The deterministic engine (`engine.ts`) renders a fixed template tree for every
 * build. This module asks an Ollama Cloud model for a real file plan and the file
 * contents for the requested product, validates that reply, and returns plain
 * payloads. The engine turns each payload into a `GeneratedProjectFile` and runs
 * the unchanged 11-point verification gate over the result, so model output can
 * never skip the secret scan, security review, or type/lint checks.
 *
 * Without `OLLAMA_API_KEY` (or with an injected chat function that fails), the
 * caller falls back to the deterministic template tree.
 */

export const MODEL_GENERATION_FILE_LIMIT = 24;
export const MODEL_GENERATION_MAX_FILE_CHARS = 40_000;
export const MODEL_GENERATION_MAX_TOTAL_CHARS = 180_000;
export const MODEL_GENERATION_MIN_FILES = 3;

export const MODEL_IMPROVEMENT_FILE_LIMIT = 12;
export const MODEL_IMPROVEMENT_MAX_FILE_CHARS = 40_000;
export const MODEL_IMPROVEMENT_MAX_TOTAL_CHARS = 120_000;
export const MODEL_IMPROVEMENT_MIN_FILES = 1;
export const MODEL_IMPROVEMENT_CONTEXT_CHAR_BUDGET = 80_000;
export const MODEL_IMPROVEMENT_CONTEXT_FILE_CHARS = 24_000;
export const MODEL_IMPROVEMENT_CONTEXT_FILE_LIMIT = 24;

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
const BLOCKED_SEGMENTS = new Set([
  '..',
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'coverage',
]);
const BLOCKED_FILE_NAMES = new Set(['.env', '.env.local', '.env.production']);

const EXTENSION_LANGUAGES: Record<string, GeneratedProjectFile['language']> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  css: 'css',
  json: 'json',
  sql: 'sql',
  md: 'markdown',
  yml: 'config',
  yaml: 'config',
  toml: 'config',
};

const MODEL_OWNER_AGENTS: AgentId[] = [
  'software-architect',
  'frontend-engineer',
  'backend-engineer',
  'database-engineer',
  'authentication-agent',
  'ai-integration-agent',
  'devops-agent',
  'testing-agent',
  'security-agent',
  'ui-ux-designer',
  'content-agent',
  'docs',
];

export interface ModelFilePayload {
  path: string;
  language: GeneratedProjectFile['language'];
  ownerAgentId: AgentId;
  content: string;
  summary: string;
}

export interface ModelChatRequest {
  model: string;
  systemPrompt: string;
  prompt: string;
}

export interface ModelChatReply {
  ok: boolean;
  text: string;
  model: string;
  latencyMs: number;
  failureReason?: string;
  /** True when the provider answered but the answer was unusable (e.g. empty). */
  retryable?: boolean;
}

export type ModelChatFn = (request: ModelChatRequest) => Promise<ModelChatReply>;

export interface ModelGenerationInput {
  projectName: string;
  prompt: string;
  projectType: ProjectType;
  feedback?: string;
}

export interface ModelImprovementInput extends ModelGenerationInput {
  files: GeneratedProjectFile[];
}

export interface ModelGenerationOutcome {
  files: ModelFilePayload[];
  source: 'model' | 'deterministic-fallback';
  model: string;
  latencyMs: number;
  failureReason?: string;
  /**
   * True when the model answered but its plan was unusable (broken JSON, an
   * unsafe path, an unsafe plan). A second generation usually succeeds, so a
   * caller may ask once more; a transport failure is not retryable.
   */
  retryable?: boolean;
}

export type ParseModelFilePlanResult =
  | { ok: true; files: ModelFilePayload[] }
  | { ok: false; reason: string };

export const MODEL_GENERATION_SYSTEM_PROMPT =
  "You are ForgePilot's code synthesis engine. You reply with one JSON object and nothing else: no prose, no markdown, no code fences.";

/** Keeps a saved agent prompt and still states the JSON-only reply rule. */
function resolveSystemPrompt(custom?: string): string {
  const trimmed = custom?.trim();
  if (!trimmed) return MODEL_GENERATION_SYSTEM_PROMPT;
  if (trimmed.includes('JSON')) return trimmed;
  return `${trimmed}\n\n${MODEL_GENERATION_SYSTEM_PROMPT}`;
}

export function buildModelGenerationPrompt(input: ModelGenerationInput): string {
  return [
    `Project name: "${input.projectName}"`,
    `Project type: ${input.projectType}`,
    `Specification: "${input.prompt}"`,
    ...(input.feedback?.trim()
      ? [
          '',
          'GitHub pull request feedback to fix in this build:',
          input.feedback.trim(),
          'Resolve every item above. Keep existing behavior that already works.',
        ]
      : []),
    '',
    'Return JSON with exactly this shape:',
    '{"files":[{"path":"relative/file/path","content":"complete file body","summary":"one short sentence","ownerAgentId":"frontend-engineer"}]}',
    '',
    'Rules:',
    `- Between ${MODEL_GENERATION_MIN_FILES} and ${MODEL_GENERATION_FILE_LIMIT} files for a runnable Next.js 15 App Router project.`,
    ...(input.projectType === 'fullstack-web-app'
      ? [
          '- Include package.json with dev and build scripts, .env.example (variable names with empty values only), README.md, src/app/page.tsx, at least one src/app/api/**/route.ts handler, and at least one SQL migration under src/db/migrations/. The migration must create the tables used by the API.',
          '- This is a working product, not just a codebase: build the requested product features, connect the page to its API, persist data through PostgreSQL, and make the migration match the API data model. Choose route and table names to fit the specification; do not substitute a generic items app.',
          '- Include real setup instructions in README.md, including DATABASE_URL, migration application, npm install, npm run dev, and npm run build.',
        ]
      : ['- Include the files and setup required by the requested project type; do not add a database unless the specification needs one.']),
    '- Every "content" is the complete file body, never a description, diff, or placeholder comment.',
    '- "path" is relative, uses forward slashes, and never starts with "/" or contains "..".',
    '- Use these file types only: .ts, .tsx, .js, .jsx, .mjs, .json, .css, .sql, .md, .yml, .yaml, plus .env.example. Never return images or binary files.',
    `- "ownerAgentId" is one of: ${MODEL_OWNER_AGENTS.join(', ')}. Assign files to the department that implements them: frontend-engineer owns the page, backend-engineer owns API handlers, database-engineer owns SQL migrations, testing-agent owns real tests, devops-agent owns package/config setup, and security-agent owns authentication or access-control files. Do not assign the whole project to one department.`,
    '- Never include real secrets or API keys; read them from process.env instead.',
    ...(input.projectType === 'fullstack-web-app'
      ? [
          '- src/app/page.tsx is the screen a reviewer sees first. Start it with "use client", keep data in useState, and load the requested product data from the matching API route with fetch in useEffect.',
          '- API route handlers read and write PostgreSQL through pg using process.env.DATABASE_URL, with parameterized queries and tables created by .sql migration files. Never store persistent data in module-level arrays.'
        ]
      : []),
    '- If the plan has src/middleware.ts, export its config as a plain object and never add `as const` or `satisfies` to it. Write `export const config = { matcher: ["/api/:path*"] };`. Next.js fails the build when middleware config carries a type assertion.',
    ...(input.projectType === 'fullstack-web-app'
      ? ['- Put every table the API uses in a .sql migration file; the publish step runs those files before the build goes live.']
      : []),
    '- src/app/page.tsx renders real content before that fetch answers. Write two or three sample records as a plain array inside page.tsx and seed useState with it. Never import the sample from another file: the preview frame bundles the page and its relative imports only, so a sample that lives elsewhere breaks the preview. Let the fetch replace the sample. The preview frame has no API server, so a page that starts empty stays empty.',
    '- Style with Tailwind utility classes only (Tailwind 4). A bare class such as className="card" renders unstyled in the preview.',
    '- Write the full class name in the markup for each state, e.g. className="bg-emerald-500/20 text-emerald-300" on the status pill itself. Never pick a class from a map or a template string: the preview compiler reads only the class names it finds written in the file, so a class chosen at runtime renders unstyled.',
    '- The outermost element carries the page background and min-h-screen, e.g. className="min-h-screen bg-slate-950 text-slate-100", because the preview frame starts white.',
    '- The preview frame is about 320px wide. Keep a table to three columns with short labels, and let a cell wrap: no fixed column widths, no whitespace-nowrap and no min-w-[...] on the table. A fourth column is cut off at the frame edge.',
    '- The page and its components may import only react and react-dom, never a database client, fs or a node built-in. Keep it a plain component: no async, no "use server"; the preview runs with no server.',
    '- package.json lists exactly these versions. dependencies: {"next":"^15.4.9","react":"^19.2.1","react-dom":"^19.2.1"}. devDependencies: {"@types/node":"^20","@types/react":"^19","@types/react-dom":"^19","typescript":"^5.9.3","tailwindcss":"4.1.11","@tailwindcss/postcss":"4.1.11"}.',
    '- Write "tailwindcss" and "@tailwindcss/postcss" as 4.1.11, never 4.0.0 or a range: other versions fail `next build` here.',
    '- List every package the code imports in package.json. Import no package that is not in that file. If the code uses pg, add "pg":"^8.14.0" and "@types/pg":"^8.11.10".',
    '- Import a file in src with the alias form "@/lib/data", never "../../lib/data". Every import must name a file in the plan.',
    '- Type every event handler. Give each button a prop with its own type, for example onRemove: (id: number) => void, and call it as onClick={() => onRemove(id)}. Never pass a handler that takes an argument straight to onClick, and never leave the event parameter implicit.',
  ].join('\n');
}

const IMPROVEMENT_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'make',
  'add',
  'use',
  'using',
  'project',
  'code',
  'file',
  'files',
  'page',
  'component',
  'feature',
  'change',
  'update',
  'build',
  'please',
  'should',
  'keep',
  'only',
  'when',
  'then',
  'have',
  'has',
  'are',
  'was',
  'were',
  'will',
  'not',
  'but',
  'all',
  'any',
  'can',
  'you',
  'your',
  'its',
  'their',
  'our',
  'app',
  'application',
]);

function improvementFocusWords(text: string): string[] {
  const words = (text.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{2,}/g) ?? []).filter(
    (word) => !IMPROVEMENT_STOP_WORDS.has(word)
  );
  return [...new Set(words)].slice(0, 40);
}

function improvementFileScore(file: GeneratedProjectFile, words: string[]): number {
  const path = file.path.toLowerCase();
  let score = 0;
  if (
    !path.includes('/') &&
    /^(package\.json|readme\.md|pyproject\.toml|cargo\.toml|go\.mod|tsconfig\.json|requirements\.txt)$/.test(path)
  ) {
    score += 8;
  }
  if (/^(src\/)?(app|pages|components|lib|server|api)\//.test(path)) score += 2;
  const content = file.content.toLowerCase();
  for (const word of words) {
    if (path.includes(word)) score += 6;
    if (content.includes(word)) score += 2;
  }
  return score;
}

/**
 * Picks the files whose current content the improvement prompt shows to the
 * model. The ranked order puts files named by the instruction first, then the
 * files a project usually needs. Files that fit are included whole; a large
 * file is left out rather than shown cut, so the model cannot overwrite it
 * with a partial copy.
 */
export function selectImprovementContextFiles(
  files: GeneratedProjectFile[],
  focusText: string
): GeneratedProjectFile[] {
  const words = improvementFocusWords(focusText);
  const ranked = files
    .map((file, index) => ({ file, index, score: improvementFileScore(file, words) }))
    .filter((item) => item.file.content.length <= MODEL_IMPROVEMENT_CONTEXT_FILE_CHARS)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const picked: typeof ranked = [];
  let chars = 0;
  for (const item of ranked) {
    if (picked.length >= MODEL_IMPROVEMENT_CONTEXT_FILE_LIMIT) break;
    if (chars + item.file.content.length > MODEL_IMPROVEMENT_CONTEXT_CHAR_BUDGET) continue;
    picked.push(item);
    chars += item.file.content.length;
  }
  picked.sort((a, b) => a.index - b.index);
  return picked.map((item) => item.file);
}

export function buildModelImprovementPrompt(input: ModelImprovementInput): string {
  const contextFiles = selectImprovementContextFiles(input.files, `${input.prompt}\n${input.feedback ?? ''}`);
  const paths = input.files.map((file) => file.path).sort((a, b) => a.localeCompare(b));
  const context = contextFiles.flatMap((file) => [
    `--- FILE: ${file.path} ---`,
    file.content,
    `--- END FILE: ${file.path} ---`,
    '',
  ]);

  return [
    'You are improving an existing project in ForgePilot. Return only the files whose contents must change or that must be added. Files you do not return stay exactly as they are.',
    `Project name: "${input.projectName}"`,
    `Project type: ${input.projectType}`,
    `Instruction: "${input.prompt}"`,
    ...(input.feedback?.trim()
      ? ['', 'Additional feedback to fix in this build:', input.feedback.trim(), 'Resolve every item above.']
      : []),
    '',
    `Existing project paths (${paths.length}):`,
    ...paths.map((path) => `- ${path}`),
    '',
    'Current contents of files you may edit:',
    ...(context.length > 0 ? context : ['(No existing file fits in the context. You may only add new files.)']),
    '',
    'Return JSON with exactly this shape:',
    '{"files":[{"path":"relative/file/path","content":"complete file body","summary":"one short sentence","ownerAgentId":"frontend-engineer"}]}',
    '',
    'Rules:',
    `- Return ${MODEL_IMPROVEMENT_MIN_FILES} to ${MODEL_IMPROVEMENT_FILE_LIMIT} files that must change or be added. Never return a file whose content did not change.`,
    '- Every "content" is the complete file body, never a description, diff, or placeholder comment.',
    '- Edit an existing file only when its current content appears under "Current contents of files you may edit". Do not guess the content of a file that is not shown.',
    '- You may create a new file at a safe path when the instruction needs one.',
    '- Preserve the existing framework, language, package manager, folder layout, dependencies, imports, and working behavior unless the instruction asks to change them.',
    '- Never add Next.js files, template scaffolding, or template dependencies to a project that does not already use them.',
    '- "path" is relative, uses forward slashes, and never starts with "/" or contains "..". Never edit files in node_modules, .git, .next, dist, build or coverage, and never create .env files.',
    `- "ownerAgentId" is one of: ${MODEL_OWNER_AGENTS.join(', ')}.`,
    '- Never include real secrets or API keys; read them from process.env instead.',
  ].join('\n');
}

/**
 * Unwraps a fence only when it encloses the whole reply. A reply is valid JSON
 * whose generated files contain their own markdown fences (a README with shell
 * examples), and matching the first pair inside the JSON used to cut the reply
 * down to that inner block: the parser then saw no `{` and reported that the
 * model sent no JSON object.
 */
function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;

  const fenced = trimmed.match(/^```[A-Za-z0-9_-]*[^\S\r\n]*\r?\n?([\s\S]*?)\r?\n?```$/);
  return (fenced ? fenced[1] : trimmed).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeProjectPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\.\//, '');
  if (!trimmed || trimmed.length > 200) return null;
  if (trimmed.startsWith('/') || trimmed.includes('\\')) return null;
  if (!SAFE_PATH.test(trimmed)) return null;

  const segments = trimmed.split('/');
  if (segments.some((segment) => segment.length === 0 || BLOCKED_SEGMENTS.has(segment))) {
    return null;
  }

  const fileName = segments[segments.length - 1];
  if (BLOCKED_FILE_NAMES.has(fileName)) return null;

  return trimmed;
}

/**
 * Every safe path gets a language label. A plan is refused for unsafe paths,
 * oversized or empty content and duplicates, not for a configuration file the
 * label table does not name, because one unfamiliar extension used to discard
 * a whole usable plan (observed: `next.config.mjs`) and send the build back to
 * the template.
 */
export function languageForPath(path: string): GeneratedProjectFile['language'] {
  const fileName = path.split('/').pop() ?? '';
  if (fileName.startsWith('.env')) return 'env';

  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return 'config';
  const extension = fileName.slice(dot + 1).toLowerCase();
  return EXTENSION_LANGUAGES[extension] ?? 'config';
}

export function inferOwnerForPath(path: string): AgentId {
  if (path.startsWith('src/app/api/') || path.includes('/server/')) return 'backend-engineer';
  if (path.startsWith('src/db/') || path.endsWith('.sql')) return 'database-engineer';
  if (path.endsWith('.css')) return 'ui-ux-designer';
  if (/auth|session|guard|security/i.test(path)) return 'authentication-agent';
  if (/provider|ollama|model/i.test(path)) return 'ai-integration-agent';
  if (/test|spec/i.test(path)) return 'testing-agent';
  if (path.startsWith('docs/') || path.endsWith('.md')) return 'docs';
  if (path.startsWith('deploy/') || path.includes('worker') || path.includes('wrangler')) {
    return 'devops-agent';
  }
  if (path.endsWith('.tsx')) return 'frontend-engineer';
  return 'software-architect';
}

/**
 * Parses and validates a model reply as a file plan. One invalid entry rejects
 * the whole plan, because silently dropping a file would ship a build that does
 * not match what the model produced.
 */
interface ModelPlanLimits {
  minFiles: number;
  maxFiles: number;
  maxFileChars: number;
  maxTotalChars: number;
}

function parseModelPlan(raw: string, limits: ModelPlanLimits): ParseModelFilePlanResult {
  const text = stripCodeFences(raw);
  const objectStart = text.indexOf('{');
  const objectEnd = text.lastIndexOf('}');
  const arrayStart = text.indexOf('[');
  const arrayEnd = text.lastIndexOf(']');

  let parsed: unknown;
  try {
    if (objectStart !== -1 && objectEnd > objectStart) {
      parsed = JSON.parse(text.slice(objectStart, objectEnd + 1));
    } else if (arrayStart !== -1 && arrayEnd > arrayStart) {
      parsed = JSON.parse(text.slice(arrayStart, arrayEnd + 1));
    } else {
      return { ok: false, reason: 'The model reply did not contain a JSON object.' };
    }
  } catch {
    return { ok: false, reason: 'The model reply was not valid JSON.' };
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.files)
      ? parsed.files
      : null;

  if (!entries) {
    return { ok: false, reason: 'The model reply did not contain a "files" array.' };
  }
  if (entries.length < limits.minFiles) {
    return {
      ok: false,
      reason: `The model plan held ${entries.length} file(s); at least ${limits.minFiles} are required.`,
    };
  }
  if (entries.length > limits.maxFiles) {
    return {
      ok: false,
      reason: `The model plan held ${entries.length} files; at most ${limits.maxFiles} are accepted.`,
    };
  }

  const files: ModelFilePayload[] = [];
  const seenPaths = new Set<string>();
  let totalChars = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const label = `files[${index}]`;

    if (!isRecord(entry)) {
      return { ok: false, reason: `${label} is not an object.` };
    }

    const path = normalizeProjectPath(entry.path);
    if (!path) {
      return { ok: false, reason: `${label}.path is not a safe relative project path.` };
    }
    if (seenPaths.has(path)) {
      return { ok: false, reason: `${label}.path repeats "${path}".` };
    }

    const language = languageForPath(path);

    if (typeof entry.content !== 'string' || entry.content.trim().length === 0) {
      return { ok: false, reason: `${label}.content must be a non-empty string.` };
    }
    if (entry.content.length > limits.maxFileChars) {
      return {
        ok: false,
        reason: `${label}.content exceeds ${limits.maxFileChars} characters.`,
      };
    }

    totalChars += entry.content.length;
    if (totalChars > limits.maxTotalChars) {
      return {
        ok: false,
        reason: `The model plan exceeds ${limits.maxTotalChars} total characters.`,
      };
    }

    const summary =
      typeof entry.summary === 'string' && entry.summary.trim().length > 0
        ? entry.summary.trim().slice(0, 300)
        : `Generated file for ${path}`;

    const proposedOwner =
      typeof entry.ownerAgentId === 'string' &&
      MODEL_OWNER_AGENTS.includes(entry.ownerAgentId as AgentId)
        ? (entry.ownerAgentId as AgentId)
        : inferOwnerForPath(path);

    seenPaths.add(path);
    files.push({ path, language, ownerAgentId: proposedOwner, content: entry.content, summary });
  }

  return { ok: true, files };
}

export function parseModelFilePlan(raw: string): ParseModelFilePlanResult {
  return parseModelPlan(raw, {
    minFiles: MODEL_GENERATION_MIN_FILES,
    maxFiles: MODEL_GENERATION_FILE_LIMIT,
    maxFileChars: MODEL_GENERATION_MAX_FILE_CHARS,
    maxTotalChars: MODEL_GENERATION_MAX_TOTAL_CHARS,
  });
}

export function parseModelImprovementPlan(raw: string): ParseModelFilePlanResult {
  return parseModelPlan(raw, {
    minFiles: MODEL_IMPROVEMENT_MIN_FILES,
    maxFiles: MODEL_IMPROVEMENT_FILE_LIMIT,
    maxFileChars: MODEL_IMPROVEMENT_MAX_FILE_CHARS,
    maxTotalChars: MODEL_IMPROVEMENT_MAX_TOTAL_CHARS,
  });
}

/**
 * Asks the model for a file plan and contents. Every failure path (no key, a
 * failed request, a reply that is not valid JSON, an unsafe plan) returns
 * `deterministic-fallback` with no files, so the caller can use the template
 * tree instead of shipping an unverified build.
 */
export async function generateProjectFilePlanWithModel(
  input: ModelGenerationInput,
  options?: { chat?: ModelChatFn; model?: string; systemPrompt?: string }
): Promise<ModelGenerationOutcome> {
  const model =
    (options?.model ?? process.env.FORGEPILOT_MODEL ?? '').trim() ||
    DEFAULT_MODEL_GENERATION_MODEL;
  const chat = options?.chat;

  if (!chat) {
    const key = (process.env.OLLAMA_API_KEY ?? '').trim();
    return {
      files: [],
      source: 'deterministic-fallback',
      model,
      latencyMs: 0,
      failureReason:
        !key || key === 'MY_OLLAMA_API_KEY'
          ? 'OLLAMA_API_KEY is not configured, so the deterministic template tree was used.'
          : 'No model chat client was supplied, so the deterministic template tree was used.',
    };
  }

  const startedAt = Date.now();
  let reply: ModelChatReply;

  try {
    reply = await chat({
      model,
      systemPrompt: resolveSystemPrompt(options?.systemPrompt),
      prompt: buildModelGenerationPrompt(input),
    });
  } catch (error) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model,
      latencyMs: Date.now() - startedAt,
      failureReason: `The model call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }

  if (!reply.ok) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model: reply.model || model,
      latencyMs: reply.latencyMs,
      failureReason: reply.failureReason || 'The model did not return a usable reply.',
      retryable: reply.retryable === true,
    };
  }

  const parsedPlan = parseModelFilePlan(reply.text);
  if (!parsedPlan.ok) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model: reply.model || model,
      latencyMs: reply.latencyMs,
      failureReason: parsedPlan.reason,
      retryable: true,
    };
  }

  return {
    files: parsedPlan.files,
    source: 'model',
    model: reply.model || model,
    latencyMs: reply.latencyMs,
  };
}

/**
 * Asks the model for only the files an improvement changes. A failed or
 * unusable reply returns no files and a reason, so the caller keeps the
 * existing project files instead of replacing them.
 */
export async function generateModelImprovementWithModel(
  input: ModelImprovementInput,
  options?: { chat?: ModelChatFn; model?: string; systemPrompt?: string }
): Promise<ModelGenerationOutcome> {
  const model =
    (options?.model ?? process.env.FORGEPILOT_MODEL ?? '').trim() ||
    DEFAULT_MODEL_GENERATION_MODEL;
  const chat = options?.chat;

  if (!chat) {
    const key = (process.env.OLLAMA_API_KEY ?? '').trim();
    return {
      files: [],
      source: 'deterministic-fallback',
      model,
      latencyMs: 0,
      failureReason:
        !key || key === 'MY_OLLAMA_API_KEY'
          ? 'OLLAMA_API_KEY is not configured, so the existing files were kept unchanged.'
          : 'No model chat client was supplied, so the existing files were kept unchanged.',
    };
  }

  const startedAt = Date.now();
  let reply: ModelChatReply;

  try {
    reply = await chat({
      model,
      systemPrompt: resolveSystemPrompt(options?.systemPrompt),
      prompt: buildModelImprovementPrompt(input),
    });
  } catch (error) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model,
      latencyMs: Date.now() - startedAt,
      failureReason: `The model call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    };
  }

  if (!reply.ok) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model: reply.model || model,
      latencyMs: reply.latencyMs,
      failureReason: reply.failureReason || 'The model did not return a usable reply.',
      retryable: reply.retryable === true,
    };
  }

  const parsedPlan = parseModelImprovementPlan(reply.text);
  if (!parsedPlan.ok) {
    return {
      files: [],
      source: 'deterministic-fallback',
      model: reply.model || model,
      latencyMs: reply.latencyMs,
      failureReason: parsedPlan.reason,
      retryable: true,
    };
  }

  return {
    files: parsedPlan.files,
    source: 'model',
    model: reply.model || model,
    latencyMs: reply.latencyMs,
  };
}
