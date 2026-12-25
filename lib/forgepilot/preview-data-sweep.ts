import { resolveCloudflareCredentials } from './deploy-credentials';
import { listBuildPreviewScripts } from './deploy-publish';
import { logError, logInfo, logWarn } from './logger';
import { previewWorkerName } from './preview-names';
import {
  cleanupUnusedPublishedRoles,
  dropPublishedSchemaByName,
  isPublishedSchema,
  listPublishedSchemas,
  publishedProjectRole,
  publishedProjectSchema,
} from './published-db';
import { listAllProjectStates } from './store';

/** Most schemas one scheduled run cleans, so one run cannot run too long. */
export const PREVIEW_DATA_SWEEP_LIMIT = 25;

export interface PreviewDataSweepEnv {
  CLOUDFLARE_API_TOKEN?: string;
  CF_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  DATABASE_URL?: string;
}

export interface PreviewDataSweepInput {
  /** Published preview schema names found in Postgres. */
  schemas: string[];
  /** Every saved project, including deletion stamps. */
  projects: Array<{ id: string; deleted: boolean }>;
  /** Preview Worker names Cloudflare reports for the account. */
  workers: Set<string>;
  /** True only when the full Worker list was read without error. */
  workersKnown: boolean;
  limit?: number;
}

/**
 * Picks preview schemas that no longer have both a live project and its
 * preview Worker. A schema is kept only when a live project maps to it and
 * Cloudflare still reports that project's preview Worker. When Worker
 * ownership cannot be read, nothing is picked: a failed list must never look
 * like proof that every Worker is gone. Names that are not published preview
 * schemas are ignored.
 */
export function selectPreviewDataSweep(input: PreviewDataSweepInput): string[] {
  if (!input.workersKnown) return [];

  const liveWithWorker = new Set<string>();
  for (const project of input.projects) {
    if (project.deleted) continue;
    if (!input.workers.has(previewWorkerName(project.id))) continue;
    liveWithWorker.add(publishedProjectSchema(project.id));
  }

  const seen = new Set<string>();
  const targets: string[] = [];
  for (const schema of input.schemas) {
    if (!isPublishedSchema(schema)) continue;
    if (liveWithWorker.has(schema)) continue;
    if (seen.has(schema)) continue;
    seen.add(schema);
    targets.push(schema);
  }
  return targets.sort().slice(0, input.limit ?? PREVIEW_DATA_SWEEP_LIMIT);
}

export interface PreviewWorkerList {
  ok: boolean;
  workers: string[];
  detail?: string;
}

export interface PreviewSchemaDrop {
  dropped: boolean;
  roleDropped?: boolean;
}

export interface PreviewDataSweepDeps {
  listProjects?: () => Promise<Array<{ id: string; deleted: boolean }>>;
  listSchemas?: () => Promise<string[]>;
  listWorkers?: () => Promise<PreviewWorkerList>;
  dropSchema?: (schema: string) => Promise<PreviewSchemaDrop>;
  dropUnusedRoles?: () => Promise<string[]>;
  limit?: number;
}

export interface PreviewDataSweepResult {
  scanned: number;
  dropped: string[];
  failed: string[];
  rolesDropped: string[];
  skipped: 'workers_unavailable' | 'database_unavailable' | null;
  detail?: string;
}

function defaultDeps(env: PreviewDataSweepEnv): Required<PreviewDataSweepDeps> {
  return {
    listProjects: listAllProjectStates,
    listSchemas: () => listPublishedSchemas({ databaseUrl: env.DATABASE_URL }),
    listWorkers: async () => {
      const credentials = resolveCloudflareCredentials(
        env as Record<string, string | undefined>
      );
      if (!credentials.configured || !credentials.accountId) {
        return {
          ok: false,
          workers: [],
          detail: credentials.configured
            ? 'CLOUDFLARE_ACCOUNT_ID is not set, so preview Workers cannot be listed.'
            : 'CLOUDFLARE_API_TOKEN is not set, so preview Workers cannot be listed.',
        };
      }
      const listed = await listBuildPreviewScripts({
        token: credentials.token,
        accountId: credentials.accountId,
      });
      return {
        ok: listed.ok,
        workers: listed.scripts.map((script) => script.name),
        detail: listed.detail,
      };
    },
    dropSchema: (schema) =>
      dropPublishedSchemaByName(schema, { databaseUrl: env.DATABASE_URL }),
    dropUnusedRoles: () =>
      cleanupUnusedPublishedRoles({ databaseUrl: env.DATABASE_URL }),
    limit: PREVIEW_DATA_SWEEP_LIMIT,
  };
}

async function dropRolesSafely(
  dropUnusedRoles: () => Promise<string[]>
): Promise<string[]> {
  try {
    return await dropUnusedRoles();
  } catch (error) {
    logError('preview_cleanup.roles_failed', error);
    return [];
  }
}

/**
 * Drops published preview schemas whose project or preview Worker is gone,
 * then drops preview roles whose schema is gone. If the project or schema read
 * fails, nothing is dropped. If the Worker list fails, no schema is dropped,
 * because a failed read cannot prove a Worker is missing; orphan roles with no
 * schema are still cleaned because no Worker can use them.
 */
export async function sweepOrphanPreviewData(
  env: PreviewDataSweepEnv = {},
  deps: PreviewDataSweepDeps = {}
): Promise<PreviewDataSweepResult> {
  const defaults = defaultDeps(env);
  const listProjects = deps.listProjects ?? defaults.listProjects;
  const listSchemas = deps.listSchemas ?? defaults.listSchemas;
  const listWorkers = deps.listWorkers ?? defaults.listWorkers;
  const dropSchema = deps.dropSchema ?? defaults.dropSchema;
  const dropUnusedRoles = deps.dropUnusedRoles ?? defaults.dropUnusedRoles;
  const limit = deps.limit ?? defaults.limit;

  const result: PreviewDataSweepResult = {
    scanned: 0,
    dropped: [],
    failed: [],
    rolesDropped: [],
    skipped: null,
  };

  let schemas: string[];
  let projects: Array<{ id: string; deleted: boolean }>;
  try {
    [schemas, projects] = await Promise.all([listSchemas(), listProjects()]);
  } catch (error) {
    logError('preview_cleanup.read_failed', error);
    return { ...result, skipped: 'database_unavailable' };
  }
  result.scanned = schemas.length;

  let workers: PreviewWorkerList;
  try {
    workers = await listWorkers();
  } catch (error) {
    logError('preview_cleanup.workers_failed', error);
    workers = { ok: false, workers: [], detail: 'The Worker list request failed.' };
  }

  if (!workers.ok) {
    result.rolesDropped = await dropRolesSafely(dropUnusedRoles);
    result.skipped = 'workers_unavailable';
    result.detail = workers.detail ?? 'Preview Workers could not be listed.';
    logWarn('preview_cleanup.skipped', {
      reason: result.skipped,
      detail: result.detail,
      scanned: result.scanned,
      rolesDropped: result.rolesDropped.length,
    });
    return result;
  }

  const targets = selectPreviewDataSweep({
    schemas,
    projects,
    workers: new Set(workers.workers),
    workersKnown: true,
    limit,
  });

  for (const schema of targets) {
    try {
      const dropped = await dropSchema(schema);
      if (!dropped.dropped) {
        result.failed.push(schema);
        logError(
          'preview_cleanup.schema_failed',
          new Error('The schema was not dropped.'),
          { schema }
        );
        continue;
      }
      result.dropped.push(schema);
      if (dropped.roleDropped) {
        result.rolesDropped.push(publishedProjectRole(schema));
      }
    } catch (error) {
      result.failed.push(schema);
      logError('preview_cleanup.schema_failed', error, { schema });
    }
  }

  const remainingRoles = await dropRolesSafely(dropUnusedRoles);
  result.rolesDropped = [...new Set([...result.rolesDropped, ...remainingRoles])];

  if (result.dropped.length > 0 || result.rolesDropped.length > 0 || result.failed.length > 0) {
    logInfo('preview_cleanup.swept', {
      scanned: result.scanned,
      dropped: result.dropped.length,
      failed: result.failed.length,
      rolesDropped: result.rolesDropped.length,
    });
  }

  return result;
}
