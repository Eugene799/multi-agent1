import { DEDUPLICATED_EXISTING_ROSTER_MAP, INITIAL_AGENTS } from './config';
import {
  isLegacyPreviewDeployment,
  LEGACY_PREVIEW_HOST,
} from './legacy-data-cleanup';
import type { BuildProject, VerificationCheckResult } from './types';

/**
 * Removes old internal preview records and repairs or flags any other stored
 * value that current types no longer allow. Used on every read, write and
 * restore so drifted data cannot return after the one-time migration.
 */
export function sanitizeStoredProject<T>(project: T): T {
  return repairStoredProjectTypeDrift(project).project;
}

const PROJECT_STATUSES = new Set([
  'completed',
  'running',
  'failed',
  'repaired',
  'cancelled',
]);
const PROJECT_PROFILES = new Set(['quick', 'standard', 'advanced']);
const PROJECT_TYPES = new Set([
  'fullstack-web-app',
  'marketing-website',
  'blog-content-site',
  'sales-funnel',
  'saas-starter',
  'ai-powered-app',
  'business-ops-dashboard',
]);
const DEPLOYMENT_PROVIDERS = new Set(['Cloudflare Workers']);
const DEPLOYMENT_ENVIRONMENTS = new Set(['preview', 'production']);
const DEPLOYMENT_STATUSES = new Set([
  'ready-for-preview',
  'awaiting-authorization',
  'blocked-missing-credentials',
  'deployed',
  'pending',
  'failed',
]);
const TASK_STATUSES = new Set([
  'planned',
  'pending',
  'queued',
  'running',
  'completed',
  'failed',
  'repaired',
  'cancelled',
]);
const TASK_PRIORITIES = new Set(['critical', 'high', 'normal']);
const CHECK_STATUSES = new Set([
  'passed',
  'failed',
  'repaired',
  'running',
  'pending',
  'not-run',
]);
const CHECK_CATEGORIES = new Set(['Build', 'Quality', 'Security', 'Runtime']);
const CHECK_IDS = new Set<VerificationCheckResult['id']>([
  'dependency-install',
  'typescript-validation',
  'linting',
  'production-build',
  'unit-tests',
  'route-page-checks',
  'api-endpoint-checks',
  'database-schema-checks',
  'secret-scanning',
  'security-review',
  'responsive-layout',
]);
const FILE_LANGUAGES = new Set([
  'typescript',
  'tsx',
  'javascript',
  'css',
  'json',
  'sql',
  'markdown',
  'env',
  'config',
]);

const AGENT_IDS = new Set<string>(INITIAL_AGENTS.map((agent) => agent.id));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validAgentId(raw: unknown, fallback: string): { id: string; repaired: boolean } {
  if (typeof raw === 'string') {
    if (AGENT_IDS.has(raw)) return { id: raw, repaired: false };
    const mapped =
      DEDUPLICATED_EXISTING_ROSTER_MAP[
        raw as keyof typeof DEDUPLICATED_EXISTING_ROSTER_MAP
      ];
    if (mapped && AGENT_IDS.has(mapped)) return { id: mapped, repaired: true };
  }
  return { id: fallback, repaired: true };
}

function languageForFile(path: string, current: unknown): unknown {
  if (typeof current === 'string' && FILE_LANGUAGES.has(current)) return current;
  const name = path.split('/').pop() ?? '';
  if (name.startsWith('.env')) return 'env';
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (ext === 'ts') return 'typescript';
  if (ext === 'tsx') return 'tsx';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return 'javascript';
  if (ext === 'css') return 'css';
  if (ext === 'json') return 'json';
  if (ext === 'sql') return 'sql';
  if (ext === 'md') return 'markdown';
  return 'config';
}

function addWarning(warnings: string[], message: string) {
  if (!warnings.includes(message)) warnings.push(message);
}

/**
 * Merges warning text, removes duplicates and caps the list at 50 entries.
 * New warnings take priority over old ones so a new flag is never dropped.
 */
export function mergeStoredDataWarnings(
  existing: unknown,
  additions: readonly string[]
): string[] {
  const merged: string[] = [];
  if (Array.isArray(existing)) {
    for (const entry of existing) {
      if (typeof entry === 'string') addWarning(merged, entry);
    }
  }
  for (const addition of additions) addWarning(merged, addition);
  return merged.length > 50 ? merged.slice(merged.length - 50) : merged;
}

function repairDeployments(
  raw: unknown,
  warnings: string[]
): { value: unknown[]; changed: boolean } {
  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      addWarning(warnings, 'Deployment list was not an array and was reset to empty.');
      return { value: [], changed: true };
    }
    return { value: [], changed: false };
  }
  let changed = false;
  const kept: unknown[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      changed = true;
      addWarning(warnings, 'Removed a deployment record that was not an object.');
      continue;
    }
    const provider = entry.provider;
    if (typeof provider !== 'string' || !DEPLOYMENT_PROVIDERS.has(provider)) {
      changed = true;
      const id = typeof entry.id === 'string' ? entry.id : 'unknown id';
      addWarning(
        warnings,
        `Removed deployment record ${id} with unsupported provider ${JSON.stringify(provider ?? null)}.`
      );
      continue;
    }
    let deploymentChanged = false;
    const next: Record<string, unknown> = { ...entry };
    if (
      typeof next.environment !== 'string' ||
      !DEPLOYMENT_ENVIRONMENTS.has(next.environment)
    ) {
      addWarning(
        warnings,
        `Deployment ${String(next.id ?? 'unknown')} had unsupported environment ${JSON.stringify(next.environment ?? null)}; set to preview.`
      );
      next.environment = 'preview';
      deploymentChanged = true;
    }
    if (typeof next.status !== 'string' || !DEPLOYMENT_STATUSES.has(next.status)) {
      addWarning(
        warnings,
        `Deployment ${String(next.id ?? 'unknown')} had unsupported status ${JSON.stringify(next.status ?? null)}; set to failed.`
      );
      next.status = 'failed';
      deploymentChanged = true;
    }
    if (typeof next.id !== 'string' || next.id.trim().length === 0) {
      next.id = `dep-legacy-${kept.length + 1}`;
      deploymentChanged = true;
    }
    if (typeof next.timestamp !== 'string' || !next.timestamp) {
      next.timestamp = new Date(0).toISOString();
      deploymentChanged = true;
    }
    if (typeof next.notes !== 'string') {
      next.notes = '';
      deploymentChanged = true;
    }
    if (typeof next.userAuthorized !== 'boolean') {
      next.userAuthorized = false;
      deploymentChanged = true;
    }
    if (typeof next.credentialsConfigured !== 'boolean') {
      next.credentialsConfigured = false;
      deploymentChanged = true;
    }
    if (deploymentChanged) changed = true;
    kept.push(deploymentChanged ? next : entry);
  }
  return { value: kept, changed };
}

function repairTasks(
  raw: unknown,
  warnings: string[]
): { value: unknown[]; changed: boolean } {
  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      addWarning(warnings, 'Task list was not an array and was reset to empty.');
      return { value: [], changed: true };
    }
    return { value: [], changed: false };
  }
  let changed = false;
  let statusFixes = 0;
  let priorityFixes = 0;
  let agentFixes = 0;
  let modelFixes = 0;
  let droppedTasks = 0;
  const mappedTasks = raw.map((entry) => {
    if (!isRecord(entry)) {
      changed = true;
      droppedTasks += 1;
      return null;
    }
    let taskChanged = false;
    const next: Record<string, unknown> = { ...entry };
    if (typeof next.status !== 'string' || !TASK_STATUSES.has(next.status)) {
      next.status = next.status === 'queued' ? 'queued' : 'planned';
      statusFixes += 1;
      taskChanged = true;
    }
    if (typeof next.priority !== 'string' || !TASK_PRIORITIES.has(next.priority)) {
      next.priority = 'normal';
      priorityFixes += 1;
      taskChanged = true;
    }
    const agent = validAgentId(next.agentId, 'review-repair-agent');
    if (agent.repaired) {
      next.agentId = agent.id;
      agentFixes += 1;
      taskChanged = true;
    }
    if (typeof next.assignedModel !== 'string' || !next.assignedModel.trim()) {
      next.assignedModel = 'glm-5.3-flash';
      modelFixes += 1;
      taskChanged = true;
    }
    if (!isFiniteNumber(next.durationMs) || next.durationMs < 0) {
      next.durationMs = 0;
      taskChanged = true;
    }
    if (!isFiniteNumber(next.retryCount) || next.retryCount < 0) {
      next.retryCount = 0;
      taskChanged = true;
    }
    if (!Array.isArray(next.targetFiles)) {
      next.targetFiles = [];
      taskChanged = true;
    }
    if (!Array.isArray(next.dependencies)) {
      next.dependencies = [];
      taskChanged = true;
    }
    if (!isFiniteNumber(next.wave) || next.wave < 0) {
      next.wave = 0;
      taskChanged = true;
    }
    if (taskChanged) changed = true;
    return taskChanged ? next : entry;
  });
  const tasks = mappedTasks.filter((entry) => entry !== null);
  if (droppedTasks > 0) {
    addWarning(warnings, `Removed ${droppedTasks} task record(s) that were not objects.`);
  }
  if (statusFixes > 0) addWarning(warnings, `Repaired task status on ${statusFixes} task(s).`);
  if (priorityFixes > 0) addWarning(warnings, `Repaired task priority on ${priorityFixes} task(s).`);
  if (agentFixes > 0) addWarning(warnings, `Repaired task agent id on ${agentFixes} task(s).`);
  if (modelFixes > 0) addWarning(warnings, `Repaired task model on ${modelFixes} task(s).`);
  return { value: tasks, changed };
}

function repairChecks(
  raw: unknown,
  warnings: string[]
): { value: VerificationCheckResult[]; changed: boolean } {
  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      addWarning(warnings, 'Check list was not an array and was reset to empty.');
      return { value: [], changed: true };
    }
    return { value: [], changed: false };
  }
  let changed = false;
  const checks: VerificationCheckResult[] = [];
  let dropped = 0;
  let statusFixes = 0;
  for (const entry of raw) {
    if (!isRecord(entry)) {
      changed = true;
      dropped += 1;
      continue;
    }
    if (typeof entry.id !== 'string' || !CHECK_IDS.has(entry.id as VerificationCheckResult['id'])) {
      changed = true;
      dropped += 1;
      addWarning(
        warnings,
        `Removed verification row with unknown check id ${JSON.stringify(entry.id ?? null)}.`
      );
      continue;
    }
    let checkChanged = false;
    const next: Record<string, unknown> = { ...entry };
    if (typeof next.status !== 'string' || !CHECK_STATUSES.has(next.status)) {
      next.status = 'not-run';
      statusFixes += 1;
      checkChanged = true;
    }
    if (typeof next.category !== 'string' || !CHECK_CATEGORIES.has(next.category)) {
      next.category = 'Quality';
      checkChanged = true;
    }
    const agent = validAgentId(next.agentId, 'review-repair-agent');
    if (agent.repaired) {
      next.agentId = agent.id;
      checkChanged = true;
    }
    if (typeof next.name !== 'string' || !next.name) {
      next.name = String(next.id);
      checkChanged = true;
    }
    if (typeof next.details !== 'string') {
      next.details = '';
      checkChanged = true;
    }
    if (!isFiniteNumber(next.durationMs) || next.durationMs < 0) {
      next.durationMs = 0;
      checkChanged = true;
    }
    if (checkChanged) changed = true;
    checks.push((checkChanged ? next : entry) as unknown as VerificationCheckResult);
  }
  if (dropped > 0 && !warnings.some((w) => w.includes('unknown check id'))) {
    addWarning(warnings, `Removed ${dropped} verification row(s) with an unknown shape.`);
  }
  if (statusFixes > 0) addWarning(warnings, `Repaired check status on ${statusFixes} check(s).`);
  return { value: checks, changed };
}

function repairFiles(
  raw: unknown,
  warnings: string[]
): { value: unknown[]; changed: boolean } {
  if (!Array.isArray(raw)) {
    if (raw !== undefined) {
      addWarning(warnings, 'File list was not an array and was reset to empty.');
      return { value: [], changed: true };
    }
    return { value: [], changed: false };
  }
  let changed = false;
  let fixed = 0;
  let droppedFiles = 0;
  const mappedFiles = raw.map((entry) => {
    if (!isRecord(entry)) {
      changed = true;
      droppedFiles += 1;
      return null;
    }
    let fileChanged = false;
    const next: Record<string, unknown> = { ...entry };
    const path = typeof next.path === 'string' ? next.path : '';
    const language = languageForFile(path, next.language);
    if (language !== next.language) {
      next.language = language;
      fileChanged = true;
    }
    const owner = validAgentId(next.ownerAgentId, 'software-architect');
    if (owner.repaired) {
      next.ownerAgentId = owner.id;
      fileChanged = true;
    }
    if (!Array.isArray(next.patches)) {
      next.patches = [];
      fileChanged = true;
    }
    if (!isFiniteNumber(next.version) || next.version < 0) {
      next.version = 1;
      fileChanged = true;
    }
    if (!isFiniteNumber(next.sizeBytes) || next.sizeBytes < 0) {
      next.sizeBytes =
        typeof next.content === 'string' ? new TextEncoder().encode(next.content).length : 0;
      fileChanged = true;
    }
    if (fileChanged) {
      changed = true;
      fixed += 1;
    }
    return fileChanged ? next : entry;
  });
  const files = mappedFiles.filter((entry) => entry !== null);
  if (droppedFiles > 0) {
    addWarning(warnings, `Removed ${droppedFiles} file record(s) that were not objects.`);
  }
  if (fixed > 0) addWarning(warnings, `Repaired type fields on ${fixed} file record(s).`);
  return { value: files, changed };
}

function repairStoredTimings(
  raw: unknown,
  warnings: string[]
): { value: unknown; changed: boolean } {
  if (raw === undefined) return { value: raw, changed: false };
  if (!isRecord(raw)) {
    addWarning(warnings, 'Build timings were not an object and were removed.');
    return { value: undefined, changed: true };
  }
  let changed = false;
  let invalidDurations = 0;
  const next: Record<string, unknown> = { ...raw };
  if (!isFiniteNumber(next.durationMs) || next.durationMs < 0) {
    next.durationMs = 0;
    changed = true;
    invalidDurations += 1;
  }
  if (next.steps !== undefined) {
    if (!Array.isArray(next.steps)) {
      addWarning(warnings, 'Build timing steps were not an array and were reset to empty.');
      next.steps = [];
      changed = true;
    } else {
      let dropped = 0;
      const steps: unknown[] = [];
      for (const step of next.steps) {
        if (!isRecord(step)) {
          dropped += 1;
          changed = true;
          continue;
        }
        if (!isFiniteNumber(step.durationMs) || step.durationMs < 0) {
          steps.push({ ...step, durationMs: 0 });
          invalidDurations += 1;
          changed = true;
        } else {
          steps.push(step);
        }
      }
      if (dropped > 0) {
        addWarning(warnings, `Removed ${dropped} build timing step(s) that were not objects.`);
      }
      if (dropped > 0 || invalidDurations > 0) next.steps = steps;
    }
  }
  if (invalidDurations > 0) {
    addWarning(warnings, 'Repaired invalid build timing duration(s).');
  }
  return { value: changed ? next : raw, changed };
}

function repairStoredSandboxVerification(
  raw: unknown,
  warnings: string[]
): { value: unknown; changed: boolean } {
  if (raw === undefined) return { value: raw, changed: false };
  if (!isRecord(raw)) {
    addWarning(warnings, 'Sandbox verification was not an object and was removed.');
    return { value: undefined, changed: true };
  }
  let changed = false;
  let invalidDurations = 0;
  let droppedRows = 0;
  const next: Record<string, unknown> = { ...raw };
  if (next.rows !== undefined) {
    if (!Array.isArray(next.rows)) {
      addWarning(warnings, 'Sandbox verification rows were not an array and were reset to empty.');
      next.rows = [];
      changed = true;
    } else {
      const rows: unknown[] = [];
      for (const row of next.rows) {
        if (!isRecord(row)) {
          droppedRows += 1;
          changed = true;
          continue;
        }
        if (!isFiniteNumber(row.durationMs) || row.durationMs < 0) {
          rows.push({ ...row, durationMs: 0 });
          invalidDurations += 1;
          changed = true;
        } else {
          rows.push(row);
        }
      }
      if (droppedRows > 0) {
        addWarning(warnings, `Removed ${droppedRows} sandbox verification row(s) that were not objects.`);
      }
      if (droppedRows > 0 || invalidDurations > 0) next.rows = rows;
    }
  }
  if (invalidDurations > 0) {
    addWarning(warnings, 'Repaired invalid sandbox check duration(s).');
  }
  return { value: changed ? next : raw, changed };
}

export interface StoredProjectRepairResult<T = BuildProject> {
  project: T;
  changed: boolean;
  warnings: string[];
}

/**
 * Scans a stored project for values the current types no longer allow and
 * repairs what has a safe current form. Deployment records from removed
 * providers are removed and every repair is recorded in storedDataWarnings,
 * so no old provider value reaches the UI and the change stays visible.
 */
export function repairStoredProjectTypeDrift<T>(
  input: T
): StoredProjectRepairResult<T> {
  if (!isRecord(input)) {
    return { project: input, changed: false, warnings: [] };
  }
  const warnings: string[] = [];
  let changed = false;
  const next: Record<string, unknown> = { ...input };

  for (const key of [
    'selectedAgents',
    'tasks',
    'files',
    'checks',
    'repairs',
    'logs',
    'deployments',
  ] as const) {
    if (next[key] !== undefined && !Array.isArray(next[key])) {
      next[key] = [];
      changed = true;
      if (key !== 'deployments' && key !== 'tasks' && key !== 'checks' && key !== 'files') {
        addWarning(warnings, `${key} was not an array and was reset to empty.`);
      }
    }
  }

  if (Array.isArray(next.deployments)) {
    const deployments = next.deployments as unknown[];
    const legacyPreviews = deployments.filter(isLegacyPreviewDeployment);
    if (legacyPreviews.length > 0) {
      next.deployments = deployments.filter((entry) => !isLegacyPreviewDeployment(entry));
      changed = true;
      addWarning(
        warnings,
        `Removed ${legacyPreviews.length} internal preview deployment record(s) (${LEGACY_PREVIEW_HOST}).`
      );
    }
  }

  const deployments = repairDeployments(next.deployments, warnings);
  if (deployments.changed) {
    next.deployments = deployments.value;
    changed = true;
  }

  for (const key of ['repairs', 'logs'] as const) {
    if (!Array.isArray(next[key])) continue;
    const entries = next[key] as unknown[];
    const kept = entries.filter(isRecord);
    const loopChanged = kept.length !== entries.length;
    let invalidDurations = 0;
    const repaired = kept.map((entry) => {
      if (!('durationMs' in entry)) return entry;
      if (isFiniteNumber(entry.durationMs) && entry.durationMs >= 0) return entry;
      invalidDurations += 1;
      if (key === 'logs') {
        const copy = { ...entry };
        delete copy.durationMs;
        return copy;
      }
      return { ...entry, durationMs: 0 };
    });
    if (loopChanged || invalidDurations > 0) {
      next[key] = repaired;
      changed = true;
    }
    if (loopChanged) {
      addWarning(
        warnings,
        `Removed ${entries.length - kept.length} ${key} record(s) that were not objects.`
      );
    }
    if (invalidDurations > 0) {
      addWarning(
        warnings,
        key === 'logs'
          ? `Removed invalid duration from ${invalidDurations} log record(s).`
          : `Repaired duration on ${invalidDurations} repair record(s).`
      );
    }
  }

  const tasks = repairTasks(next.tasks, warnings);
  if (tasks.changed) {
    next.tasks = tasks.value;
    changed = true;
  }

  const checks = repairChecks(next.checks, warnings);
  if (checks.changed) {
    next.checks = checks.value;
    changed = true;
  }

  const files = repairFiles(next.files, warnings);
  if (files.changed) {
    next.files = files.value;
    changed = true;
  }

  const timings = repairStoredTimings(next.timings, warnings);
  if (timings.changed) {
    if (timings.value === undefined) delete next.timings;
    else next.timings = timings.value;
    changed = true;
  }

  const sandbox = repairStoredSandboxVerification(next.sandboxVerification, warnings);
  if (sandbox.changed) {
    if (sandbox.value === undefined) delete next.sandboxVerification;
    else next.sandboxVerification = sandbox.value;
    changed = true;
  }

  if (
    Array.isArray(next.selectedAgents) &&
    next.selectedAgents.some((id) => typeof id !== 'string' || !AGENT_IDS.has(id))
  ) {
    const seen = new Set<string>();
    const agents: string[] = [];
    let repaired = 0;
    for (const raw of next.selectedAgents) {
      const agent = validAgentId(raw, 'review-repair-agent');
      if (agent.repaired) repaired += 1;
      if (!seen.has(agent.id)) {
        seen.add(agent.id);
        agents.push(agent.id);
      }
    }
    next.selectedAgents = agents;
    changed = true;
    addWarning(warnings, `Repaired ${repaired} selected agent id(s).`);
  }

  if (typeof next.profile !== 'string' || !PROJECT_PROFILES.has(next.profile)) {
    addWarning(
      warnings,
      `Unsupported build profile ${JSON.stringify(next.profile ?? null)}; set to standard.`
    );
    next.profile = 'standard';
    changed = true;
  }
  if (typeof next.projectType !== 'string' || !PROJECT_TYPES.has(next.projectType)) {
    addWarning(
      warnings,
      `Unsupported project type ${JSON.stringify(next.projectType ?? null)}; set to fullstack-web-app.`
    );
    next.projectType = 'fullstack-web-app';
    changed = true;
  }
  if (typeof next.status !== 'string' || !PROJECT_STATUSES.has(next.status)) {
    const previous = next.status;
    if (previous === 'queued') next.status = 'running';
    else if (
      Array.isArray(next.checks) &&
      next.checks.some(
        (check) => isRecord(check) && check.status === 'failed'
      )
    ) {
      next.status = 'failed';
    } else {
      next.status = 'running';
    }
    changed = true;
    addWarning(
      warnings,
      `Unsupported build status ${JSON.stringify(previous ?? null)}; set to ${String(next.status)}.`
    );
  }
  if (!isFiniteNumber(next.targetSeconds) || next.targetSeconds <= 0) {
    next.targetSeconds = 180;
    changed = true;
    addWarning(warnings, 'Invalid target duration; set to 180s.');
  }
  if (
    next.elapsedSeconds !== null &&
    next.elapsedSeconds !== undefined &&
    (!isFiniteNumber(next.elapsedSeconds) || next.elapsedSeconds < 0)
  ) {
    next.elapsedSeconds = null;
    changed = true;
    addWarning(warnings, 'Invalid elapsed time; cleared so it stays not measured.');
  }
  if (typeof next.metFastBuildTarget !== 'boolean' && next.metFastBuildTarget !== null) {
    next.metFastBuildTarget =
      isFiniteNumber(next.elapsedSeconds) && isFiniteNumber(next.targetSeconds)
        ? next.elapsedSeconds <= next.targetSeconds
        : null;
    changed = true;
  }

  const rawWarnings = next.storedDataWarnings;
  const existingWarnings = Array.isArray(rawWarnings)
    ? rawWarnings.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const mergedWarnings = mergeStoredDataWarnings(existingWarnings, warnings);
  if (mergedWarnings.length > 0) {
    if (JSON.stringify(mergedWarnings) !== JSON.stringify(rawWarnings)) {
      next.storedDataWarnings = mergedWarnings;
      changed = true;
    }
  } else if (rawWarnings !== undefined && !Array.isArray(rawWarnings)) {
    next.storedDataWarnings = [];
    changed = true;
  } else if (Array.isArray(rawWarnings) && existingWarnings.length !== rawWarnings.length) {
    next.storedDataWarnings = existingWarnings;
    changed = true;
  }

  return {
    project: (changed ? next : input) as T,
    changed,
    warnings,
  };
}

/** True when a parsed value is a project-like record to scan. */
export function isStoredProjectRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.id === 'string';
}
