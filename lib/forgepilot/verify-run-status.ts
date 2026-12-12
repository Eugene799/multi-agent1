import { logWarn } from './logger';

const DEFAULT_REPO = 'Eugene799/multi-agent1';
const DEFAULT_WORKFLOW = 'verify-builds.yml';
/** Health must answer fast, so the read gives up quickly. */
const READ_TIMEOUT_MS = 1_500;
/** One read a minute is enough: the workflow runs every 15 minutes. */
const CACHE_MS = 60_000;

/** What GitHub last said about the workflow that checks a publish from outside. */
export interface OutsideCheckStatus {
  workflow: string;
  /** `completed`, `in_progress` or `queued`. */
  status: string;
  /** `success`, `failure`, `cancelled`… or null while a run is not finished. */
  conclusion: string | null;
  createdAt: string;
  /** The run's page, so a reader can open it. */
  url: string;
}

/** The last run, or null with one sentence saying why it could not be read. */
export interface OutsideCheckRead {
  status: OutsideCheckStatus | null;
  reason: string | null;
}

const NO_TOKEN = 'No GITHUB_ACTIONS_TOKEN is set, so the last outside check was not read.';
const NO_ANSWER = 'GitHub did not answer the read of the last outside check in time.';
const NO_RUNS = 'GitHub reports no run of the outside check yet.';

let cached: { at: number; value: OutsideCheckRead } | null = null;

/** A test clears the cache, so one case cannot see another case's answer. */
export function resetOutsideCheckCache(): void {
  cached = null;
}

function githubConfig() {
  return {
    token: process.env.GITHUB_ACTIONS_TOKEN?.trim() ?? '',
    repo: process.env.FORGEPILOT_GITHUB_REPO?.trim() || DEFAULT_REPO,
    workflow: process.env.FORGEPILOT_VERIFY_WORKFLOW?.trim() || DEFAULT_WORKFLOW,
  };
}

async function fetchLastRun(): Promise<OutsideCheckRead> {
  const { token, repo, workflow } = githubConfig();
  if (!token) return { status: null, reason: NO_TOKEN };

  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=1`;
  try {
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'forgepilot-health',
      },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) {
      logWarn('health.outside_check_failed', { status: response.status, workflow });
      return {
        status: null,
        reason: `GitHub answered ${response.status}, so the last outside check was not read.`,
      };
    }
    const body = (await response.json()) as { workflow_runs?: Array<Record<string, unknown>> };
    const run = body.workflow_runs?.[0];
    if (!run) return { status: null, reason: NO_RUNS };
    return {
      status: {
        workflow,
        status: typeof run.status === 'string' ? run.status : 'unknown',
        conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
        createdAt: typeof run.created_at === 'string' ? run.created_at : '',
        url: typeof run.html_url === 'string' ? run.html_url : '',
      },
      reason: null,
    };
  } catch (error) {
    logWarn('health.outside_check_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return { status: null, reason: NO_ANSWER };
  }
}

/**
 * The last outside-check run. A reader needs one fact: did the check that
 * settles a publish work? A run every 15 minutes changes less often than health
 * is polled, so the answer is kept for a minute. It never throws, so a caller
 * can start it and collect it later.
 */
export async function readOutsideCheck(now: number = Date.now()): Promise<OutsideCheckRead> {
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const value = await fetchLastRun();
  cached = { at: now, value };
  return value;
}

/** One line a reader sees when the last finished run did not pass. */
export function outsideCheckWarning(status: OutsideCheckStatus): string | null {
  if (!status.conclusion || status.conclusion === 'success') return null;
  const when = status.createdAt ? ` at ${status.createdAt}` : '';
  return `The last outside check ended in ${status.conclusion}${when}. A publish it should have checked may have no result.`;
}
