import { logWarn } from './logger';

const DEFAULT_REPO = 'Eugene799/multi-agent1';
const DEFAULT_WORKFLOW = 'verify-builds.yml';
/** Health must answer fast, so the read gives up quickly. */
const READ_TIMEOUT_MS = 1_500;
/** One read a minute is enough: the workflow runs every 15 minutes. */
const CACHE_MS = 60_000;
/** Two runs are enough to see two failures in a row. */
const RUNS_READ = 2;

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
  /** Finished runs at the top that did not pass: two means the check is broken. */
  streak: number;
}

/** The GitHub settings a read needs. A cron has bindings, not `process.env`. */
export interface OutsideCheckConfig {
  token?: string;
  repo?: string;
  workflow?: string;
}

/** The settings a read can take from the environment or from Worker bindings. */
export interface OutsideCheckEnv {
  GITHUB_ACTIONS_TOKEN?: string;
  FORGEPILOT_GITHUB_REPO?: string;
  FORGEPILOT_VERIFY_WORKFLOW?: string;
}

export interface OutsideCheckReadOptions {
  now?: number;
  config?: OutsideCheckConfig;
}

const NO_TOKEN = 'No GITHUB_ACTIONS_TOKEN is set, so the last outside check was not read.';
const NO_ANSWER = 'GitHub did not answer the read of the last outside check in time.';
const NO_RUNS = 'GitHub reports no run of the outside check yet.';

let cached: { at: number; value: OutsideCheckRead } | null = null;

/** A test clears the cache, so one case cannot see another case's answer. */
export function resetOutsideCheckCache(): void {
  cached = null;
}

/** Reads the three settings, and leaves any unset one undefined. */
export function outsideCheckConfig(
  env: OutsideCheckEnv = process.env as OutsideCheckEnv
): OutsideCheckConfig {
  return {
    token: env.GITHUB_ACTIONS_TOKEN,
    repo: env.FORGEPILOT_GITHUB_REPO,
    workflow: env.FORGEPILOT_VERIFY_WORKFLOW,
  };
}

function resolved(config?: OutsideCheckConfig) {
  const env = outsideCheckConfig();
  const pick = (value: string | undefined, fallback = '') => value?.trim() || fallback;
  return {
    token: pick(config?.token ?? env.token),
    repo: pick(config?.repo ?? env.repo, DEFAULT_REPO),
    workflow: pick(config?.workflow ?? env.workflow, DEFAULT_WORKFLOW),
  };
}

async function fetchLastRuns(config?: OutsideCheckConfig): Promise<OutsideCheckRead> {
  const { token, repo, workflow } = resolved(config);
  if (!token) return { status: null, reason: NO_TOKEN, streak: 0 };

  // Only finished runs answer the question. An unfinished run at the top would
  // hide the failures under it and make two in a row look like one.
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?per_page=${RUNS_READ}&status=completed`;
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
        streak: 0,
      };
    }
    const body = (await response.json()) as { workflow_runs?: Array<Record<string, unknown>> };
    const runs = (body.workflow_runs ?? []).filter((run) => typeof run.conclusion === 'string');
    const first = runs[0];
    if (!first) return { status: null, reason: NO_RUNS, streak: 0 };
    // How many finished runs at the top did not pass. Two means the check is
    // broken, not that one run hit a flake.
    const passed = runs.findIndex((run) => run.conclusion === 'success');
    return {
      status: {
        workflow,
        status: typeof first.status === 'string' ? first.status : 'unknown',
        conclusion: typeof first.conclusion === 'string' ? first.conclusion : null,
        createdAt: typeof first.created_at === 'string' ? first.created_at : '',
        url: typeof first.html_url === 'string' ? first.html_url : '',
      },
      reason: null,
      streak: passed === -1 ? runs.length : passed,
    };
  } catch (error) {
    logWarn('health.outside_check_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return { status: null, reason: NO_ANSWER, streak: 0 };
  }
}

/**
 * The last outside-check runs. A reader needs two facts: did the check that
 * settles a publish work, and has it failed twice in a row? A run every 15
 * minutes changes less often than health is polled, so the answer is kept for a
 * minute. It never throws, so a caller can start it and collect it later.
 */
export async function readOutsideCheck(
  options: OutsideCheckReadOptions = {}
): Promise<OutsideCheckRead> {
  const now = options.now ?? Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.value;
  const value = await fetchLastRuns(options.config);
  cached = { at: now, value };
  return value;
}

/** One line a reader sees when the last finished run did not pass. */
export function outsideCheckWarning(status: OutsideCheckStatus): string | null {
  if (!status.conclusion || status.conclusion === 'success') return null;
  const when = status.createdAt ? ` at ${status.createdAt}` : '';
  return `The last outside check ended in ${status.conclusion}${when}. A publish it should have checked may have no result.`;
}
