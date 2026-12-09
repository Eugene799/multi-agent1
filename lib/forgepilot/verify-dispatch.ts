import { logError } from './logger';
import { sandboxMatchesFiles } from './sandbox-verify';
import type { SandboxSetup } from './sandbox-verify';
import type { BuildProject } from './types';

const DEFAULT_REPO = 'Eugene799/multi-agent1';
const DEFAULT_WORKFLOW = 'verify-builds.yml';
const DISPATCH_TIMEOUT_MS = 5_000;

export type DispatchOutcome = 'sent' | 'skipped' | 'failed';

/** What the save learned from GitHub, and why when no run started. */
export interface DispatchResult {
  outcome: DispatchOutcome;
  /** GitHub's own words when it refused the request, for the log and the rows. */
  reason?: string;
}

/**
 * GitHub's answer as one plain line: the status and its own message. The rows
 * show it, so a reader sees the cause and not only "it did not work".
 */
function refusalReason(status: number, message: string): string {
  const words = message.trim().replace(/\s+/g, ' ');
  return words ? `GitHub answered ${status} — ${words}` : `GitHub answered ${status}`;
}

/** Reads the `message` field of a GitHub error body, if there is one. */
async function githubMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    return typeof body.message === 'string' ? body.message : '';
  } catch {
    return '';
  }
}

function repo(): string {
  return process.env.FORGEPILOT_GITHUB_REPO?.trim() || DEFAULT_REPO;
}

function ref(): string {
  return process.env.FORGEPILOT_GITHUB_REF?.trim() || 'main';
}

/**
 * True when at least one build has files and no real result for those files.
 * The queue in /api/verify uses the same rule.
 */
export function projectIdsNeedingVerify(projects: BuildProject[]): string[] {
  return projects
    .filter(
      (project) =>
        project.files.length > 0 &&
        (!project.sandboxVerification ||
          !sandboxMatchesFiles(project.files, project.sandboxVerification))
    )
    .map((project) => project.id);
}

export function projectsNeedingVerify(projects: BuildProject[]): number {
  return projectIdsNeedingVerify(projects).length;
}

/**
 * Stamps the given builds as waiting for a sandbox run. The caller puts this
 * list into the save's own write, so the marker lands with the build instead of
 * in a later write that a parallel save could overwrite.
 */
export function markVerifyRequested(
  projects: BuildProject[],
  projectIds: string[],
  requestedAt: string | null,
  dispatchError?: string
): BuildProject[] {
  const ids = new Set(projectIds);
  return projects.map((project) =>
    ids.has(project.id)
      ? {
          ...project,
          sandboxRunRequestedAt: requestedAt ?? undefined,
          sandboxDispatchError: dispatchError,
        }
      : project
  );
}

/**
 * Reads the two Worker secrets a real sandbox run needs, as yes or no. The
 * panel shows this so a reader knows why the rows stay NOT RUN.
 */
export function verifySetup(): SandboxSetup {
  return {
    runnerToken: Boolean(process.env.FORGEPILOT_VERIFY_TOKEN?.trim()),
    dispatchToken: Boolean(process.env.GITHUB_ACTIONS_TOKEN?.trim()),
  };
}

/**
 * Asks GitHub to run the verify workflow now for the workspace that saved, so
 * the saved builds get their real tsc and build rows in a minute or two
 * instead of at the next 15-minute run. The workspace and the build ids travel
 * as workflow inputs, because the default queue is the seeded workspace.
 * A missing token or a failed request never fails the save. A refusal is
 * logged with GitHub's own words and returned, so the rows can say why they
 * stay NOT RUN.
 */
export async function dispatchVerifyRun(
  workspaceId: string,
  projectIds: string[] = []
): Promise<DispatchResult> {
  const token = process.env.GITHUB_ACTIONS_TOKEN?.trim();
  if (!token) return { outcome: 'skipped' };

  const inputs: Record<string, string> = {};
  if (workspaceId.trim()) inputs.workspace = workspaceId.trim();
  if (projectIds.length > 0) inputs.projects = projectIds.join(',');

  const workflow = process.env.FORGEPILOT_VERIFY_WORKFLOW?.trim() || DEFAULT_WORKFLOW;
  const url = `https://api.github.com/repos/${repo()}/actions/workflows/${workflow}/dispatches`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'forgepilot-verify-dispatch',
      },
      body: JSON.stringify({ ref: ref(), inputs }),
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
    if (response.status === 204) return { outcome: 'sent' };
    const reason = refusalReason(response.status, await githubMessage(response));
    logError('verify.dispatch_failed', new Error(reason), {
      status: response.status,
      reason,
      repo: repo(),
      workflow,
    });
    return { outcome: 'failed', reason };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = `no answer from GitHub — ${message}`;
    logError('verify.dispatch_failed', new Error(reason), { reason, repo: repo(), workflow });
    return { outcome: 'failed', reason };
  }
}
