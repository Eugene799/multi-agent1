import { PLATFORM_CONFIG } from './config';
import type { AgentDefinition, BuildProject } from './types';
import type { PlatformStateInput } from './store';

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; state: PlatformStateInput }
  | { ok: false; issues: ValidationIssue[] };

const PROJECT_STATUSES = new Set([
  'queued',
  'running',
  'completed',
  'failed',
  'repaired',
  'cancelled',
]);
const BUILD_PROFILES = new Set(['quick', 'standard', 'advanced']);
const PROJECT_TYPES = new Set([
  'fullstack-web-app',
  'marketing-website',
  'blog-content-site',
  'sales-funnel',
  'saas-starter',
  'ai-powered-app',
  'business-ops-dashboard',
]);

const MAX_ISSUES = 12;
const MAX_PROJECTS_TOO_MANY = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown, min = 1, max = 2000): value is string {
  return typeof value === 'string' && value.trim().length >= min && value.length <= max;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= min && value <= max;
}

function collectProjectIssues(
  project: unknown,
  index: number,
  agentIds: Set<string>,
  issues: ValidationIssue[]
) {
  const path = `projects[${index}]`;
  if (!isRecord(project)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  if (!isString(project.id, 1, 100)) {
    issues.push({ path: `${path}.id`, message: 'must be a non-empty string' });
  }
  if (!isString(project.name, 1, 120)) {
    issues.push({ path: `${path}.name`, message: 'must be 1-120 characters' });
  }
  if (typeof project.status !== 'string' || !PROJECT_STATUSES.has(project.status)) {
    issues.push({ path: `${path}.status`, message: 'must be a known build status' });
  }
  if (typeof project.profile !== 'string' || !BUILD_PROFILES.has(project.profile)) {
    issues.push({ path: `${path}.profile`, message: 'must be quick, standard or advanced' });
  }
  if (typeof project.projectType !== 'string' || !PROJECT_TYPES.has(project.projectType)) {
    issues.push({ path: `${path}.projectType`, message: 'must be a known project type' });
  }
  for (const key of ['selectedAgents', 'tasks', 'files', 'checks', 'repairs', 'logs', 'deployments']) {
    if (!Array.isArray(project[key])) {
      issues.push({ path: `${path}.${key}`, message: 'must be an array' });
    }
  }
  if (Array.isArray(project.selectedAgents)) {
    for (const agentId of project.selectedAgents) {
      if (typeof agentId !== 'string' || !agentIds.has(agentId)) {
        issues.push({
          path: `${path}.selectedAgents`,
          message: `unknown agent id ${JSON.stringify(agentId)}`,
        });
        break;
      }
    }
  }
  if (
    project.elapsedSeconds !== null &&
    (!isFiniteNumber(project.elapsedSeconds) || project.elapsedSeconds < 0)
  ) {
    issues.push({
      path: `${path}.elapsedSeconds`,
      message: 'must be null or a non-negative number',
    });
  }
  if (!isFiniteNumber(project.targetSeconds) || project.targetSeconds <= 0) {
    issues.push({ path: `${path}.targetSeconds`, message: 'must be greater than 0' });
  }
}

/**
 * A list of project ids a save names on purpose, either to delete or to restore.
 */
function collectProjectIdList(
  raw: unknown,
  path: string,
  issues: ValidationIssue[]
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    issues.push({ path, message: 'must be an array of project ids' });
    return undefined;
  }
  if (raw.length > MAX_PROJECTS_TOO_MANY) {
    issues.push({ path, message: `supports at most ${MAX_PROJECTS_TOO_MANY} ids` });
    return undefined;
  }

  const ids = raw.filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= 100
  );
  if (ids.length !== raw.length) {
    issues.push({ path, message: 'must contain only project ids' });
    return undefined;
  }
  return ids;
}

function collectAgentIssues(agent: unknown, index: number, issues: ValidationIssue[]) {
  const path = `agents[${index}]`;
  if (!isRecord(agent)) {
    issues.push({ path, message: 'must be an object' });
    return;
  }
  if (!isString(agent.id, 1, 100)) {
    issues.push({ path: `${path}.id`, message: 'must be a non-empty string' });
  }
  if (!isString(agent.name, 1, 120)) {
    issues.push({ path: `${path}.name`, message: 'must be 1-120 characters' });
  }
  if (!isFiniteNumber(agent.index)) {
    issues.push({ path: `${path}.index`, message: 'must be a number' });
  }
}

export function validatePlatformState(payload: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!isRecord(payload)) {
    return { ok: false, issues: [{ path: '', message: 'body must be a JSON object' }] };
  }

  const {
    agents,
    projects,
    concurrencyLimit,
    retentionDays,
    removedProjectIds,
    restoredProjectIds,
  } = payload;

  if (!Array.isArray(agents) || agents.length === 0) {
    issues.push({ path: 'agents', message: 'must contain at least one agent' });
  } else if (agents.length > 100) {
    issues.push({ path: 'agents', message: 'supports at most 100 agents' });
  }

  if (!Array.isArray(projects)) {
    issues.push({ path: 'projects', message: 'must be an array' });
  } else if (projects.length > MAX_PROJECTS_TOO_MANY) {
    issues.push({ path: 'projects', message: `supports at most ${MAX_PROJECTS_TOO_MANY} builds` });
  }

  // Saves merge projects by id, so a deleted or restored build is named here
  // instead of being inferred from a shorter list.
  const removedIds = collectProjectIdList(removedProjectIds, 'removedProjectIds', issues);
  const restoredIds = collectProjectIdList(
    restoredProjectIds,
    'restoredProjectIds',
    issues
  );

  if (!isIntInRange(concurrencyLimit, 1, PLATFORM_CONFIG.maxConcurrency)) {
    issues.push({
      path: 'concurrencyLimit',
      message: `must be an integer between 1 and ${PLATFORM_CONFIG.maxConcurrency}`,
    });
  }
  if (!isIntInRange(retentionDays, 1, 3650)) {
    issues.push({ path: 'retentionDays', message: 'must be an integer between 1 and 3650' });
  }

  if (issues.length === 0 && Array.isArray(agents)) {
    const agentIds = new Set<string>();
    agents.forEach((agent, index) => {
      collectAgentIssues(agent, index, issues);
      if (isRecord(agent) && typeof agent.id === 'string') {
        if (agentIds.has(agent.id)) {
          issues.push({ path: `agents[${index}].id`, message: `duplicate id ${agent.id}` });
        }
        agentIds.add(agent.id);
      }
    });

    if (Array.isArray(projects)) {
      const projectIds = new Set<string>();
      projects.forEach((project, index) => {
        collectProjectIssues(project, index, agentIds, issues);
        if (isRecord(project) && typeof project.id === 'string') {
          if (projectIds.has(project.id)) {
            issues.push({ path: `projects[${index}].id`, message: `duplicate id ${project.id}` });
          }
          projectIds.add(project.id);
        }
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues: issues.slice(0, MAX_ISSUES) };
  }

  return {
    ok: true,
    state: {
      agents: agents as AgentDefinition[],
      projects: projects as BuildProject[],
      concurrencyLimit: concurrencyLimit as number,
      retentionDays: retentionDays as number,
      ...(removedIds ? { removedProjectIds: removedIds } : {}),
      ...(restoredIds ? { restoredProjectIds: restoredIds } : {}),
    },
  };
}
