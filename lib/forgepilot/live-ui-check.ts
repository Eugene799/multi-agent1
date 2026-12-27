import { calculatePlatformAgentCensus } from './advanced-labs';
import { inferBuildFormFromPrompt } from './build-prompt-autofill';
import { BUILD_PROFILES, INITIAL_AGENTS, PROJECT_TYPE_CATALOG } from './config';
import { buildFixtureProject } from './fixture-project';
import type { BuildProject } from './types';

/**
 * Fixtures, CLI arguments and report formatting for the optional live UI
 * check. The browser route rules and safety verdict live in live-ui-safety.ts;
 * scripts/live-ui-check.ts drives the real site in Playwright.
 */

export const DEFAULT_LIVE_UI_BASE_URL = 'https://network-x-ai.win';
const LIVE_UI_PROJECT_ID = 'proj-live-ui-check';
export const LIVE_UI_PROJECT_NAME = 'Live UI Check Project';
export const LIVE_UI_TABLE_NAME = 'live_ui_checks';
export const LIVE_UI_AGENT_ERROR_MESSAGE = 'Live UI check: simulated agent outage.';
export const LIVE_UI_PROMPT =
  'Build a multi-tenant SaaS project management platform with SSO, team workspaces, and audit logs.';

export const LIVE_UI_USER = {
  id: 'live-ui-check-user',
  email: 'live-ui-check@example.test',
  name: 'Live UI Check',
  workspaceId: 'live-ui-check-workspace',
  workspaceName: 'Live UI Check Workspace',
  role: 'owner',
} as const;

const autofill = inferBuildFormFromPrompt(LIVE_UI_PROMPT);
export const LIVE_UI_AUTOFILL = {
  ...autofill,
  templateLabel: PROJECT_TYPE_CATALOG[autofill.projectType].label,
  profileLabel: BUILD_PROFILES[autofill.profile].name,
};

const census = calculatePlatformAgentCensus(INITIAL_AGENTS);
export const LIVE_UI_CENSUS = {
  namedPersistentRosterTotal: census.namedPersistentRosterTotal,
  metaRouterCount: census.metaRouterCount,
  ephemeralSwarmCapacity: census.ephemeralSwarmCapacity,
  grandTotalPlatformAgents: census.grandTotalPlatformAgents,
};

export type LiveUiCheckId =
  | 'build-studio-autofill'
  | 'agents-error-notice'
  | 'advanced-labs'
  | 'no-production-writes';

const LIVE_UI_CHECK_NAMES: Record<LiveUiCheckId, string> = {
  'build-studio-autofill': 'Build studio prompt autofill',
  'agents-error-notice': 'Agents error notice',
  'advanced-labs': 'Advanced labs',
  'no-production-writes': 'No production writes',
};

export interface LiveUiCheckResult {
  id: LiveUiCheckId;
  name: string;
  ok: boolean;
  detail: string;
}

export function liveUiCheckResult(
  id: LiveUiCheckId,
  ok: boolean,
  detail: string
): LiveUiCheckResult {
  return { id, name: LIVE_UI_CHECK_NAMES[id], ok, detail };
}

/** One PASS or FAIL line per check, in the same style as scripts/live-smoke.ts. */
export function formatLiveUiReport(checks: LiveUiCheckResult[]): string {
  return checks
    .map((check) => `${check.ok ? 'PASS' : 'FAIL'} ${check.name} — ${check.detail}`)
    .join('\n');
}

export interface LiveUiArgs {
  baseUrl: string;
  headed: boolean;
}

export type LiveUiArgsResult =
  | { ok: true; args: LiveUiArgs }
  | { ok: false; error: string };

const USAGE = 'Usage: bun scripts/live-ui-check.ts [base-url] [--headed]';

export function parseLiveUiArgs(argv: string[]): LiveUiArgsResult {
  let baseUrl = DEFAULT_LIVE_UI_BASE_URL;
  let headed = false;
  let hasBaseArg = false;

  for (const raw of argv) {
    const arg = raw.trim();
    if (arg === '--headed') {
      headed = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option "${arg}". ${USAGE}` };
    }
    if (hasBaseArg) {
      return { ok: false, error: `Unexpected argument "${arg}". ${USAGE}` };
    }
    baseUrl = arg;
    hasBaseArg = true;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, error: `"${baseUrl}" is not a valid http(s) base URL.` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `"${baseUrl}" is not a valid http(s) base URL.` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'The base URL must not have a query string or hash.' };
  }

  return { ok: true, args: { baseUrl: baseUrl.replace(/\/+$/, ''), headed } };
}

const PAGE_TSX = `'use client';

import { useEffect, useState } from 'react';

export default function Page() {
  const [status, setStatus] = useState('loading');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/health', { signal: controller.signal });
        const data = (await response.json()) as { status?: string };
        setStatus(data.status ?? 'unknown');
      } catch (error) {
        void error;
        setStatus('error');
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  return (
    <main>
      <h1>Live UI Check Project</h1>
      <p>{status}</p>
    </main>
  );
}
`;

/** Browser-only test project for the live UI check. */
export function buildLiveUiProject(): BuildProject {
  return buildFixtureProject({
    id: LIVE_UI_PROJECT_ID,
    name: LIVE_UI_PROJECT_NAME,
    prompt:
      'Fake test project for the optional live UI check. It is created in the browser and never saved to production.',
    packageName: 'live-ui-check-project',
    tableName: LIVE_UI_TABLE_NAME,
    pageTsx: PAGE_TSX,
  });
}

interface LiveUiWorkspaceResponse {
  projects: BuildProject[];
  concurrencyLimit: number;
  retentionDays: number;
  verifySetup: { runnerToken: boolean; dispatchToken: boolean };
}

/** Body of the mocked GET /api/projects response. */
export function buildLiveUiWorkspace(): LiveUiWorkspaceResponse {
  return {
    projects: [buildLiveUiProject()],
    concurrencyLimit: 8,
    retentionDays: 90,
    verifySetup: { runnerToken: false, dispatchToken: false },
  };
}
