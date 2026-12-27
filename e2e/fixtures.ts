import type { AgentId, BuildProject, GeneratedProjectFile } from '../lib/forgepilot/types';

export const TEST_PROJECT_NAME = 'Playwright Test Project';

const FIXTURE_TIME = '2026-01-01T00:00:00.000Z';

function fixtureFile(
  path: string,
  language: GeneratedProjectFile['language'],
  ownerAgentId: AgentId,
  content: string
): GeneratedProjectFile {
  return {
    path,
    language,
    ownerAgentId,
    content,
    sizeBytes: content.length,
    version: 1,
    lastModifiedAt: FIXTURE_TIME,
    secretScanClean: true,
    patches: [],
  };
}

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

const HEALTH_ROUTE_TS = `import { NextResponse } from 'next/server';

export function GET() {
  try {
    return NextResponse.json({ status: 'ok' });
  } catch (error) {
    return NextResponse.json({ status: 'error', detail: String(error) }, { status: 500 });
  }
}
`;

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: 'playwright-test-project',
    private: true,
    scripts: { start: 'next start' },
  },
  null,
  2
)}\n`;

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS playwright_checks (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
`;

export function buildTestProject(): BuildProject {
  const selectedAgents: AgentId[] = [
    'product-planner',
    'software-architect',
    'frontend-engineer',
    'backend-engineer',
    'database-engineer',
    'testing-agent',
    'security-agent',
    'review-repair-agent',
  ];
  return {
    id: 'proj-playwright-test',
    name: TEST_PROJECT_NAME,
    prompt:
      'Test project for the Playwright UI checks. Its files contain one unsafe HTML sink for the Advanced labs security scan.',
    projectType: 'saas-starter',
    profile: 'standard',
    status: 'completed',
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    elapsedSeconds: 42,
    targetSeconds: 240,
    metFastBuildTarget: true,
    concurrencyLimit: 8,
    selectedAgents,
    tasks: [],
    files: [
      fixtureFile('src/app/page.tsx', 'tsx', 'frontend-engineer', PAGE_TSX),
      fixtureFile('src/app/api/health/route.ts', 'typescript', 'backend-engineer', HEALTH_ROUTE_TS),
      fixtureFile('schema.sql', 'sql', 'database-engineer', SCHEMA_SQL),
      fixtureFile('package.json', 'json', 'devops-agent', PACKAGE_JSON),
    ],
    checks: [],
    repairs: [],
    logs: [],
    deployments: [],
    checkpointVersion: 1,
  };
}
