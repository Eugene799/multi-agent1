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
    '- Include package.json, .env.example (variable names with empty values only), README.md, src/app/page.tsx, src/app/api/items/route.ts and a database schema file.',
    '- Every "content" is the complete file body, never a description, diff, or placeholder comment.',
    '- "path" is relative, uses forward slashes, and never starts with "/" or contains "..".',
    '- Use these file types only: .ts, .tsx, .js, .jsx, .mjs, .json, .css, .sql, .md, .yml, .yaml, plus .env.example. Never return images or binary files.',
    `- "ownerAgentId" is one of: ${MODEL_OWNER_AGENTS.join(', ')}.`,
    '- Never include real secrets or API keys; read them from process.env instead.',
    '- src/app/page.tsx is the screen a reviewer sees first. Start it with "use client", keep data in useState, and load it with fetch("/api/items") in useEffect.',
    '- src/app/api/items/route.ts is the data API behind that page. Read and write PostgreSQL through pg using process.env.DATABASE_URL, with parameterized queries and a table created by a .sql migration file in the plan (for example src/db/migrations/0001_init.sql). Never store data in module-level arrays.',
    '- If the plan has src/middleware.ts, export its config as a plain object and never add `as const` or `satisfies` to it. Write `export const config = { matcher: ["/api/:path*"] };`. Next.js fails the build when middleware config carries a type assertion.',
    '- Put every table the API uses in a .sql migration file; the publish step runs those files before the build goes live.',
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
export function parseModelFilePlan(raw: string): ParseModelFilePlanResult {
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
  if (entries.length < MODEL_GENERATION_MIN_FILES) {
    return {
      ok: false,
      reason: `The model plan held ${entries.length} file(s); at least ${MODEL_GENERATION_MIN_FILES} are required.`,
    };
  }
  if (entries.length > MODEL_GENERATION_FILE_LIMIT) {
    return {
      ok: false,
      reason: `The model plan held ${entries.length} files; at most ${MODEL_GENERATION_FILE_LIMIT} are accepted.`,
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
    if (entry.content.length > MODEL_GENERATION_MAX_FILE_CHARS) {
      return {
        ok: false,
        reason: `${label}.content exceeds ${MODEL_GENERATION_MAX_FILE_CHARS} characters.`,
      };
    }

    totalChars += entry.content.length;
    if (totalChars > MODEL_GENERATION_MAX_TOTAL_CHARS) {
      return {
        ok: false,
        reason: `The model plan exceeds ${MODEL_GENERATION_MAX_TOTAL_CHARS} total characters.`,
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

/**
 * Asks the model for a file plan and contents. Every failure path (no key, a
 * failed request, a reply that is not valid JSON, an unsafe plan) returns
 * `deterministic-fallback` with no files, so the caller can use the template
 * tree instead of shipping an unverified build.
 */
export async function generateProjectFilePlanWithModel(
  input: ModelGenerationInput,
  options?: { chat?: ModelChatFn; model?: string }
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
      systemPrompt: MODEL_GENERATION_SYSTEM_PROMPT,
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
