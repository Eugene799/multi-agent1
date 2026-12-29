import type { BuildProject, VerificationCheckResult } from '../lib/forgepilot/types';
import { buildFixtureProject } from '../lib/forgepilot/fixture-project';

export const TEST_PROJECT_NAME = 'Playwright Test Project';

// The page includes one deliberate unsafe HTML sink. The static security scan
// must report it as exposed instead of claiming the project is clean.
const PAGE_TSX = `'use client';

import { useEffect, useState } from 'react';

export default function Page({ html }: { html: string }) {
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
      <h1>Playwright Test Project</h1>
      <div dangerouslySetInnerHTML={{ __html: html }} />
      <p>{status}</p>
    </main>
  );
}
`;

export function buildTestProject(): BuildProject {
  return buildFixtureProject({
    id: 'proj-playwright-test',
    name: TEST_PROJECT_NAME,
    prompt:
      'Test project for the Playwright UI checks. Its files contain one unsafe HTML sink for the Advanced labs security scan.',
    packageName: 'playwright-test-project',
    tableName: 'playwright_checks',
    pageTsx: PAGE_TSX,
  });
}

/**
 * A build with no measured elapsed time, planned agent tasks, an initial file
 * ownership patch and one ran check. It matches the shape the new engine makes,
 * so browser checks see real planned and unmeasured states.
 */
export function buildPlannedTestProject(): BuildProject {
  const base = buildTestProject();
  const checkedAt = '2026-01-01T00:00:00.000Z';
  const ranCheck: VerificationCheckResult = {
    id: 'typescript-validation',
    name: 'TypeScript / JavaScript syntax validation',
    category: 'Build',
    agentId: 'review-repair-agent',
    status: 'passed',
    durationMs: 12,
    details: 'One fixture check ran and passed.',
  };
  const notRunCheck: VerificationCheckResult = {
    id: 'production-build',
    name: 'Production build verification',
    category: 'Build',
    agentId: 'review-repair-agent',
    status: 'not-run',
    durationMs: 0,
    details: 'Not run in this fixture.',
  };

  return {
    ...base,
    id: 'proj-playwright-planned',
    elapsedSeconds: null,
    metFastBuildTarget: null,
    // Required real checks (install, build, tests and full-stack) have not run,
    // so deriveBuildStatusFromChecks keeps the build running.
    status: 'running',
    files: base.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? {
            ...file,
            patches: [
              {
                id: 'patch-init-1',
                agentId: 'frontend-engineer',
                timestamp: checkedAt,
                operation: 'create',
                summary: 'Initial page materialization.',
                conflictDetected: false,
              },
              ...file.patches,
            ],
          }
        : file
    ),
    checks: [ranCheck, notRunCheck],
    tasks: [
      {
        id: 'task-product-planner',
        title: 'Product Scope & Acceptance Decomposition',
        description: 'Plan the product scope before any agent runs.',
        agentId: 'product-planner',
        dependencies: [],
        wave: 1,
        priority: 'critical',
        status: 'planned',
        assignedModel: 'glm-5.3-flash',
        durationMs: 0,
        retryCount: 0,
        targetFiles: ['src/app/page.tsx'],
      },
      {
        id: 'task-frontend-engineer',
        title: 'Frontend Implementation',
        description: 'Build the page after the plan is ready.',
        agentId: 'frontend-engineer',
        dependencies: ['task-product-planner'],
        wave: 3,
        priority: 'high',
        status: 'planned',
        assignedModel: 'kimi-k2.7-code',
        durationMs: 0,
        retryCount: 0,
        targetFiles: ['src/app/page.tsx'],
      },
    ],
  };
}
