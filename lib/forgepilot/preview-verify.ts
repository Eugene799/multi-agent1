import { chooseApiProbe, type ApiProbe } from './full-stack-check';
import type { BuildProject, DeploymentRecord } from './types';

/**
 * What a runner outside Cloudflare saw when it fetched a published preview.
 * The platform's own fetch never reaches a workers.dev preview, so this
 * evidence is the only way a pending publish can become verified.
 */
export interface PostPublishApiEvidence {
  route: string;
  usesDatabase: boolean;
  status: number | null;
  contentType: string;
  jsonValid: boolean;
}

export interface PreviewEvidence {
  /** Status of the page request, or null when nothing answered. */
  httpStatus: number | null;
  contentType: string;
  /** The shell carried the app's `<div id="root">`. */
  hasMountPoint: boolean;
  appScriptStatus: number | null;
  /** The app script contained the React boot call. */
  appScriptBoots: boolean;
  stylesheetStatus: number | null;
  stylesheetHasRules: boolean;
  /** Result of calling a real GET API route, when the build has one. */
  api?: PostPublishApiEvidence;
}

/** One publish that waits for a check from outside the platform Worker. */
export interface PendingPreview {
  projectId: string;
  deploymentId: string;
  url: string;
  /** When the publish was recorded, so a long wait can be seen. */
  queuedAt?: string;
  /** The GET API route the outside check should call, when the build has one. */
  api?: ApiProbe;
}

/**
 * How long a publish may wait for its outside check. The verify workflow runs
 * every 15 minutes, so 30 minutes means two runs did not answer.
 */
export const PREVIEW_CHECK_OVERDUE_MS = 30 * 60_000;

/**
 * Publishes that waited longer than one check window. A sweep that stopped
 * working leaves every publish pending and says nothing, so these are the ones
 * to report.
 */
export function overduePreviews<T extends PendingPreview>(
  pending: T[],
  now: number,
  limitMs: number = PREVIEW_CHECK_OVERDUE_MS
): T[] {
  return pending.filter((entry) => {
    if (!entry.queuedAt) return false;
    const at = Date.parse(entry.queuedAt);
    return Number.isFinite(at) && now - at > limitMs;
  });
}

function latestDeployment(project: BuildProject): DeploymentRecord | undefined {
  return [...(project.deployments ?? [])].sort((a, b) =>
    b.timestamp.localeCompare(a.timestamp)
  )[0];
}

/** The latest publish of each build that waits for an outside check. */
export function pendingPreviews(projects: BuildProject[]): PendingPreview[] {
  const pending: PendingPreview[] = [];
  for (const project of projects) {
    const latest = latestDeployment(project);
    if (!latest || latest.status !== 'pending' || !latest.url) continue;
    const api = chooseApiProbe(project.files ?? []);
    pending.push({
      projectId: project.id,
      deploymentId: latest.id,
      url: latest.url,
      queuedAt: latest.timestamp,
      ...(api ? { api } : {}),
    });
  }
  return pending;
}

/**
 * The verdict one sentence of evidence supports, and that sentence. Every rule
 * here is something the runner's bytes can prove; anything finer stays unsaid.
 */
export interface PostPublishCheckResult {
  ok: boolean;
  detail: string;
}

/** Fetches the chosen API route and records what the response proved. */
export async function fetchPostPublishApiEvidence(
  baseUrl: string,
  api: ApiProbe,
  fetchImpl: typeof fetch = fetch
): Promise<PostPublishApiEvidence> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetchImpl(`${baseUrl}${api.path}`, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    const body = await response.text().catch(() => '');
    let jsonValid = false;
    try {
      JSON.parse(body);
      jsonValid = true;
    } catch {
      jsonValid = false;
    }
    return {
      route: api.path,
      usesDatabase: api.usesDatabase,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      jsonValid,
    };
  } catch {
    return {
      route: api.path,
      usesDatabase: api.usesDatabase,
      status: null,
      contentType: '',
      jsonValid: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The verdict one API route call supports. A 200 JSON answer from a route that
 * uses the database confirms the database query worked; a route without a
 * database still confirms it answered.
 */
export function describePostPublishCheck(
  evidence: PostPublishApiEvidence,
  checkedAt: string
): PostPublishCheckResult {
  if (evidence.status !== 200) {
    return {
      ok: false,
      detail: `GET ${evidence.route} answered ${evidence.status ?? 'nothing'} at ${checkedAt}`,
    };
  }
  if (!/application\/json/i.test(evidence.contentType)) {
    return {
      ok: false,
      detail: `GET ${evidence.route} answered as ${evidence.contentType || 'no content type'}, not JSON at ${checkedAt}`,
    };
  }
  if (!evidence.jsonValid) {
    return {
      ok: false,
      detail: `GET ${evidence.route} answered HTTP 200 with invalid JSON at ${checkedAt}`,
    };
  }
  return {
    ok: true,
    detail: evidence.usesDatabase
      ? `GET ${evidence.route} answered HTTP 200 with JSON and the database query succeeded at ${checkedAt}`
      : `GET ${evidence.route} answered HTTP 200 with JSON at ${checkedAt}`,
  };
}

export function describePreviewCheck(
  evidence: PreviewEvidence,
  checkedAt: string
): { verified: boolean; reason: string } {
  if (evidence.httpStatus !== 200) {
    return {
      verified: false,
      reason: `the page answered ${evidence.httpStatus ?? 'nothing'} at ${checkedAt}`,
    };
  }
  if (!/text\/html/i.test(evidence.contentType)) {
    return {
      verified: false,
      reason: `the page answered as ${evidence.contentType || 'no content type'}, not HTML`,
    };
  }
  if (!evidence.hasMountPoint) {
    return { verified: false, reason: 'the page carried no #root mount point' };
  }
  if (evidence.appScriptStatus !== 200 || !evidence.appScriptBoots) {
    return {
      verified: false,
      reason: `the app script did not boot React (status ${
        evidence.appScriptStatus ?? 'none'
      })`,
    };
  }
  if (evidence.stylesheetStatus !== 200 || !evidence.stylesheetHasRules) {
    return {
      verified: false,
      reason: `the stylesheet was ${
        evidence.stylesheetStatus === 200 ? 'served without a rule' : 'not served'
      } (status ${evidence.stylesheetStatus ?? 'none'})`,
    };
  }
  return {
    verified: true,
    reason: `the page, its app script and a stylesheet with rules answered at ${checkedAt}`,
  };
}

/**
 * Applies one outside check to the publish it names. A record that is no longer
 * pending keeps its result, so a late or repeated answer cannot rewrite a
 * publish that already has one.
 */
export function withPreviewCheck(
  project: BuildProject,
  deploymentId: string,
  evidence: PreviewEvidence,
  checkedAt: string
): BuildProject | null {
  const record = (project.deployments ?? []).find((entry) => entry.id === deploymentId);
  if (!record || record.status !== 'pending') return null;

  const page = describePreviewCheck(evidence, checkedAt);
  const api = evidence.api ? describePostPublishCheck(evidence.api, checkedAt) : null;
  const verified = page.verified && (api ? api.ok : true);
  const reason = api ? `${page.reason}; ${api.detail}` : page.reason;
  const databaseNote = record.databaseChanges
    ? ` ${record.databaseChanges.detail}`
    : '';
  const updated: DeploymentRecord = {
    ...record,
    status: verified ? 'deployed' : 'failed',
    verifiedAt: verified ? checkedAt : undefined,
    notes: `${record.notes} Outside check from GitHub Actions: ${reason}.${databaseNote}`,
    ...(api && evidence.api
      ? {
          postPublishCheck: {
            route: evidence.api.route,
            usesDatabase: evidence.api.usesDatabase,
            ok: api.ok,
            status: evidence.api.status,
            checkedAt,
            detail: api.detail,
          },
        }
      : {}),
  };

  return {
    ...project,
    deployments: (project.deployments ?? []).map((entry) =>
      entry.id === deploymentId ? updated : entry
    ),
  };
}
