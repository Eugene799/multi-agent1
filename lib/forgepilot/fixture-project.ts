import type { AgentId, BuildProject, GeneratedProjectFile } from './types';

const FIXTURE_TIME = '2026-01-01T00:00:00.000Z';
const FIXTURE_AGENTS: AgentId[] = [
  'product-planner',
  'software-architect',
  'frontend-engineer',
  'backend-engineer',
  'database-engineer',
  'testing-agent',
  'security-agent',
  'review-repair-agent',
];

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

const HEALTH_ROUTE_TS = `import { NextResponse } from 'next/server';

export function GET() {
  try {
    return NextResponse.json({ status: 'ok' });
  } catch (error) {
    return NextResponse.json({ status: 'error', detail: String(error) }, { status: 500 });
  }
}
`;

function packageJson(name: string): string {
  return `${JSON.stringify(
    {
      name,
      private: true,
      scripts: { start: 'next start' },
    },
    null,
    2
  )}\n`;
}

function schemaSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
`;
}

export interface FixtureProjectSpec {
  id: string;
  name: string;
  prompt: string;
  packageName: string;
  tableName: string;
  pageTsx: string;
}

/** Shared shape for fake projects used by browser checks. */
export function buildFixtureProject(spec: FixtureProjectSpec): BuildProject {
  return {
    id: spec.id,
    name: spec.name,
    prompt: spec.prompt,
    projectType: 'saas-starter',
    profile: 'standard',
    status: 'completed',
    createdAt: FIXTURE_TIME,
    updatedAt: FIXTURE_TIME,
    elapsedSeconds: 42,
    targetSeconds: 240,
    metFastBuildTarget: true,
    concurrencyLimit: 8,
    selectedAgents: [...FIXTURE_AGENTS],
    tasks: [],
    files: [
      fixtureFile('src/app/page.tsx', 'tsx', 'frontend-engineer', spec.pageTsx),
      fixtureFile('src/app/api/health/route.ts', 'typescript', 'backend-engineer', HEALTH_ROUTE_TS),
      fixtureFile('schema.sql', 'sql', 'database-engineer', schemaSql(spec.tableName)),
      fixtureFile('package.json', 'json', 'devops-agent', packageJson(spec.packageName)),
    ],
    checks: [],
    repairs: [],
    logs: [],
    deployments: [],
    checkpointVersion: 1,
  };
}
