import {
  DEFAULT_OLLAMA_CLOUD_MODEL,
  chatWithOllamaCloud,
  type OllamaCloudChatInput,
  type OllamaCloudChatOutput,
} from './ollama-client';
import {
  AGENT_TASK_TIMEOUT_MAX_MS,
  INITIAL_AGENTS,
  clampAgentTimeoutMs,
} from './config';
import {
  applyControlledFilePatch,
  resolveRosterAgentId,
} from './engine';
import { normalizeProjectPath } from './model-generation';
import type {
  AgentDefinition,
  AgentId,
  AutoRouterDecision,
  BuildProject,
  GeneratedProjectFile,
} from './types';

const MAX_CONTEXT_FILES = 6;
const MAX_CONTEXT_FILE_CHARS = 4_500;
const MAX_CONTEXT_TOTAL_CHARS = 18_000;
const MAX_TASK_FILES = 8;
const MAX_TASK_FILE_CHARS = 40_000;
const MAX_TASK_TOTAL_CHARS = 80_000;
const MAX_AUTO_ROUTED_AGENTS = 4;

/**
 * Clamps an agent timeout to a safe range. A missing or invalid value uses the
 * maximum, so a bad saved setting cannot hang a request or abort it at once.
 */
export function resolveAgentExecutionTimeoutMs(timeoutMs?: number | null): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return AGENT_TASK_TIMEOUT_MAX_MS;
  }
  return clampAgentTimeoutMs(timeoutMs);
}

/** Applies per-agent timeout settings from a request to the trusted catalog. */
export function applyAgentTimeouts(
  catalog: AgentDefinition[],
  timeouts: Partial<Record<AgentId, number>> | undefined
): AgentDefinition[] {
  if (!timeouts) return catalog;
  return catalog.map((agent) => {
    const requested = timeouts[agent.id];
    if (requested === undefined) return agent;
    return { ...agent, timeoutMs: resolveAgentExecutionTimeoutMs(requested) };
  });
}

export type AgentModelChatFn = (
  input: OllamaCloudChatInput,
  options?: { timeoutMs: number }
) => Promise<OllamaCloudChatOutput>;

export interface AgentExecutionOptions {
  chat?: AgentModelChatFn;
  model?: string;
  /** Overrides the agent's own timeout for this run; still clamped. */
  timeoutMs?: number;
}

export interface AgentExecutionSuccess {
  ok: true;
  project: BuildProject;
  agentId: AgentId;
  model: string;
  latencyMs: number;
  totalTokens: number;
  changedPaths: string[];
  summary: string;
}

export interface AgentExecutionFailure {
  ok: false;
  agentId: AgentId;
  statusCode: number;
  errorReason: string;
}

export type AgentExecutionOutcome = AgentExecutionSuccess | AgentExecutionFailure;

export interface AutoRouterExecutionSuccess {
  ok: true;
  project: BuildProject;
  executions: AgentExecutionSuccess[];
}

export interface AutoRouterExecutionFailure {
  ok: false;
  agentId: AgentId;
  statusCode: number;
  errorReason: string;
  completedAgentIds: AgentId[];
}

export type AutoRouterExecutionOutcome =
  | AutoRouterExecutionSuccess
  | AutoRouterExecutionFailure;

interface AgentFileChange {
  path: string;
  content: string;
  summary: string;
}

type AgentPlanParseResult =
  | { ok: true; summary: string; files: AgentFileChange[] }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripCodeFences(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
}

function agentModel(options: AgentExecutionOptions): string {
  return (
    options.model?.trim() ||
    process.env.FORGEPILOT_MODEL?.trim() ||
    DEFAULT_OLLAMA_CLOUD_MODEL
  );
}

function contextScore(file: GeneratedProjectFile, agent: AgentDefinition, directive: string): number {
  const lowerPath = file.path.toLowerCase();
  const lowerDirective = directive.toLowerCase();
  let score = 0;

  for (const ownedPath of agent.ownedPaths ?? []) {
    const owned = ownedPath.toLowerCase();
    if (lowerPath === owned) score += 100;
    else if (lowerPath.startsWith(owned.replace(/\*+$/, ''))) score += 60;
  }
  if (lowerDirective.includes(lowerPath)) score += 40;
  const basename = lowerPath.split('/').pop() ?? lowerPath;
  if (basename.length > 2 && lowerDirective.includes(basename)) score += 15;
  if (/^(src|app|lib|components|pages)\//.test(lowerPath)) score += 5;
  return score;
}

function selectContextFiles(
  project: BuildProject,
  agent: AgentDefinition,
  directive: string
): GeneratedProjectFile[] {
  const candidates = project.files
    .filter((file) => !file.path.startsWith('node_modules/'))
    .filter((file) => file.language !== 'json' || file.path === 'package.json')
    .map((file, index) => ({
      file,
      index,
      score: contextScore(file, agent, directive),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const selected: GeneratedProjectFile[] = [];
  let totalChars = 0;

  for (const { file } of candidates) {
    if (selected.length >= MAX_CONTEXT_FILES) break;
    const remaining = MAX_CONTEXT_TOTAL_CHARS - totalChars;
    if (remaining < 400) break;
    const content = file.content.slice(0, Math.min(MAX_CONTEXT_FILE_CHARS, remaining));
    selected.push({ ...file, content });
    totalChars += content.length;
  }

  return selected;
}

export function buildAgentTaskPrompt(params: {
  project: BuildProject;
  agent: AgentDefinition;
  directive: string;
}): string {
  const { project, agent, directive } = params;
  const contextFiles = selectContextFiles(project, agent, directive);

  return [
    `You are executing a real task as the ${agent.name} (${agent.id}) inside ForgePilot.`,
    'Inspect the supplied project context and return concrete, actionable work for this project.',
    '',
    'Project:',
    `- Name: ${project.name}`,
    `- Type: ${project.projectType}`,
    `- Original request: ${project.prompt.slice(0, 1_500)}`,
    '',
    'Task directive:',
    directive.trim() || agent.roleSummary,
    '',
    agent.ownedPaths?.length
      ? `Primary owned paths: ${agent.ownedPaths.join(', ')}`
      : 'You may edit any safe project path relevant to the task.',
    '',
    'Return ONLY a JSON object with this exact shape:',
    '{"summary":"what you verified or changed, with concrete evidence","files":[{"path":"relative/path","content":"complete replacement file content","summary":"what changed in this file"}]}',
    '',
    'Rules:',
    '- Use files: [] when the task needs analysis only or no file needs changing.',
    `- Return complete file contents, never a diff. At most ${MAX_TASK_FILES} files and ${MAX_TASK_FILE_CHARS} characters per file.`,
    '- Paths must be safe relative project paths. Do not return node_modules paths, secrets, or fabricated results.',
    '- The summary must state what was actually found or changed; do not claim checks you did not run.',
    '',
    contextFiles.length > 0
      ? `Project files (${contextFiles.length} of ${project.files.length}, selected by relevance):`
      : 'Project files: none exist yet.',
    ...contextFiles.flatMap((file) => [
      '',
      `--- FILE: ${file.path} ---`,
      file.content,
      `--- END FILE: ${file.path} ---`,
    ]),
  ].join('\n');
}

export function parseAgentExecutionPlan(raw: string): AgentPlanParseResult {
  const text = stripCodeFences(raw);
  const objectStart = text.indexOf('{');
  const objectEnd = text.lastIndexOf('}');
  if (objectStart === -1 || objectEnd <= objectStart) {
    return { ok: false, reason: 'The model reply did not contain a JSON object.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(objectStart, objectEnd + 1));
  } catch {
    return { ok: false, reason: 'The model reply was not valid JSON.' };
  }

  if (!isRecord(parsed)) {
    return { ok: false, reason: 'The model reply must be a JSON object.' };
  }
  if (typeof parsed.summary !== 'string' || parsed.summary.trim().length === 0) {
    return { ok: false, reason: 'The model reply must include a non-empty "summary" string.' };
  }
  if (!Array.isArray(parsed.files)) {
    return { ok: false, reason: 'The model reply must include a "files" array.' };
  }
  if (parsed.files.length > MAX_TASK_FILES) {
    return {
      ok: false,
      reason: `The task returned ${parsed.files.length} files; at most ${MAX_TASK_FILES} are accepted.`,
    };
  }

  const files: AgentFileChange[] = [];
  const seenPaths = new Set<string>();
  let totalChars = 0;

  for (let index = 0; index < parsed.files.length; index += 1) {
    const entry = parsed.files[index];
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
    if (typeof entry.content !== 'string' || entry.content.trim().length === 0) {
      return { ok: false, reason: `${label}.content must be a non-empty string.` };
    }
    if (entry.content.length > MAX_TASK_FILE_CHARS) {
      return {
        ok: false,
        reason: `${label}.content exceeds ${MAX_TASK_FILE_CHARS} characters.`,
      };
    }
    totalChars += entry.content.length;
    if (totalChars > MAX_TASK_TOTAL_CHARS) {
      return {
        ok: false,
        reason: `The task exceeds ${MAX_TASK_TOTAL_CHARS} total characters.`,
      };
    }

    seenPaths.add(path);
    files.push({
      path,
      content: entry.content,
      summary:
        typeof entry.summary === 'string' && entry.summary.trim().length > 0
          ? entry.summary.trim().slice(0, 300)
          : `Updated by ${path}`,
    });
  }

  return { ok: true, summary: parsed.summary.trim().slice(0, 2_000), files };
}

export async function executeTargetedAgentTaskWithModel(
  project: BuildProject,
  agent: AgentDefinition,
  customDirective?: string,
  options: AgentExecutionOptions = {}
): Promise<AgentExecutionOutcome> {
  const startedAt = new Date();
  const directive =
    customDirective?.trim() ||
    'Execute deep verification and module boundary optimization for your owned area.';
  const prompt = buildAgentTaskPrompt({ project, agent, directive });
  const requestedModel = agentModel(options);
  const requestedTimeoutMs = resolveAgentExecutionTimeoutMs(
    options.timeoutMs ?? agent.timeoutMs
  );
  const chat: AgentModelChatFn =
    options.chat ??
    ((input, chatOptions) =>
      chatWithOllamaCloud(input, {
        timeoutMs: chatOptions?.timeoutMs ?? requestedTimeoutMs,
      }));

  let output: OllamaCloudChatOutput;
  try {
    output = await chat(
      {
        model: requestedModel,
        systemPrompt: agent.systemPrompt,
        prompt,
        format: 'json',
      },
      { timeoutMs: requestedTimeoutMs }
    );
  } catch (error) {
    return {
      ok: false,
      agentId: agent.id,
      statusCode: 502,
      errorReason:
        error instanceof Error
          ? `Ollama request failed: ${error.message}`
          : 'Ollama request failed before a reply was returned.',
    };
  }

  if (!output.connected) {
    return {
      ok: false,
      agentId: agent.id,
      statusCode: output.statusCode >= 500 ? 504 : 502,
      errorReason:
        output.errorReason ??
        `${agent.name} could not complete because Ollama returned no connected reply.`,
    };
  }

  const plan = parseAgentExecutionPlan(output.reply);
  if (!plan.ok) {
    return {
      ok: false,
      agentId: agent.id,
      statusCode: 502,
      errorReason: `${agent.name} returned an unusable task result: ${plan.reason}`,
    };
  }

  let files = project.files;
  const changedPaths: string[] = [];
  for (const change of plan.files) {
    const patch = applyControlledFilePatch(
      files,
      change.path,
      agent.id,
      change.content,
      change.summary
    );
    files = patch.updatedFiles;
    changedPaths.push(change.path);
  }

  const completedAt = new Date();
  const latencyMs = output.latencyMs;
  const totalTokens = output.usage?.totalTokens ?? 0;
  const now = completedAt.toISOString();
  const taskId = `task-model-${agent.id}-${completedAt.getTime()}`;
  const wave = Math.max(0, ...project.tasks.map((task) => task.wave)) + 1;
  const summary =
    plan.summary.length > 0
      ? plan.summary
      : `${agent.name} completed without reporting a summary.`;

  const updatedProject: BuildProject = {
    ...project,
    files,
    tasks: [
      ...project.tasks,
      {
        id: taskId,
        title: `Targeted: ${agent.name}`,
        description: directive,
        agentId: agent.id,
        dependencies: [],
        wave,
        priority: 'high',
        status: 'completed',
        assignedModel: output.model || requestedModel,
        startedAt: startedAt.toISOString(),
        completedAt: now,
        durationMs: latencyMs,
        retryCount: 0,
        targetFiles: changedPaths.length > 0 ? changedPaths : agent.ownedPaths?.slice(0, 6) ?? [],
        outputSummary: summary.slice(0, 600),
        providerSource: 'ollama-cloud',
      },
    ],
    logs: [
      ...project.logs,
      {
        id: `log-agent-${agent.id}-${completedAt.getTime()}`,
        timestamp: now,
        level: 'success',
        agentId: agent.id,
        durationMs: latencyMs,
        message: `${agent.name} completed via ${output.model || requestedModel} (${(
          latencyMs / 1000
        ).toFixed(1)}s, ${totalTokens} tokens, ${changedPaths.length} file(s) updated): ${summary.slice(0, 260)}`,
      },
    ],
    sandboxVerification: undefined,
    checkpointVersion: project.checkpointVersion + 1,
    updatedAt: now,
  };

  return {
    ok: true,
    project: updatedProject,
    agentId: agent.id,
    model: output.model || requestedModel,
    latencyMs,
    totalTokens,
    changedPaths,
    summary,
  };
}

export async function dispatchAutoRoutedTeamWithModel(
  project: BuildProject,
  decision: AutoRouterDecision,
  jobDescription: string,
  agentsCatalog: AgentDefinition[] = INITIAL_AGENTS,
  options: AgentExecutionOptions = {}
): Promise<AutoRouterExecutionOutcome> {
  const orderedIds: AgentId[] = [];
  for (const rosterId of decision.order) {
    const resolved = resolveRosterAgentId(rosterId);
    if (!orderedIds.includes(resolved)) orderedIds.push(resolved);
  }
  const limitedIds = orderedIds.slice(0, MAX_AUTO_ROUTED_AGENTS);
  if (limitedIds.length === 0) {
    return {
      ok: false,
      agentId: 'product-planner',
      statusCode: 400,
      errorReason: 'Auto Router selected no agents to execute.',
      completedAgentIds: [],
    };
  }

  let updated = project;
  const executions: AgentExecutionSuccess[] = [];

  for (const agentId of limitedIds) {
    const agent = agentsCatalog.find((candidate) => candidate.id === agentId);
    if (!agent) {
      return {
        ok: false,
        agentId,
        statusCode: 400,
        errorReason: `Auto Router selected unknown agent "${agentId}".`,
        completedAgentIds: executions.map((execution) => execution.agentId),
      };
    }
    const outcome = await executeTargetedAgentTaskWithModel(
      updated,
      agent,
      `Auto Router task (${agentId}): ${jobDescription}`,
      options
    );
    if (!outcome.ok) {
      return {
        ok: false,
        agentId: outcome.agentId,
        statusCode: outcome.statusCode,
        errorReason: outcome.errorReason,
        completedAgentIds: executions.map((execution) => execution.agentId),
      };
    }
    updated = outcome.project;
    executions.push(outcome);
  }

  return { ok: true, project: updated, executions };
}
