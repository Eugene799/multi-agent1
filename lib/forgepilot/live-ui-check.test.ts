import test from 'node:test';
import assert from 'node:assert/strict';
import { parseErSchemaFromProject } from './advanced-labs';
import { scanProjectResilience, scanProjectSecurity } from './labs-real';
import {
  DEFAULT_LIVE_UI_BASE_URL,
  LIVE_UI_AUTOFILL,
  LIVE_UI_CENSUS,
  LIVE_UI_PROJECT_NAME,
  LIVE_UI_TABLE_NAME,
  LIVE_UI_USER,
  buildLiveUiProject,
  buildLiveUiWorkspace,
  formatLiveUiReport,
  liveUiCheckResult,
  parseLiveUiArgs,
} from './live-ui-check';

test('live UI check defaults to production and accepts a base URL and --headed', () => {
  assert.equal(DEFAULT_LIVE_UI_BASE_URL, 'https://network-x-ai.win');
  assert.deepEqual(parseLiveUiArgs([]), {
    ok: true,
    args: { baseUrl: 'https://network-x-ai.win', headed: false },
  });
  assert.deepEqual(parseLiveUiArgs(['https://preview.example.test/', '--headed']), {
    ok: true,
    args: { baseUrl: 'https://preview.example.test', headed: true },
  });
  assert.deepEqual(parseLiveUiArgs(['--headed', 'http://127.0.0.1:3000']), {
    ok: true,
    args: { baseUrl: 'http://127.0.0.1:3000', headed: true },
  });
});

test('live UI check rejects unknown flags and invalid base URLs', () => {
  const invalid = [
    ['--wat'],
    ['https://a.example.test', 'https://b.example.test'],
    ['not-a-url'],
    ['ftp://example.test'],
    ['https://example.test/?x=1'],
    ['https://example.test/#x'],
  ];
  for (const argv of invalid) {
    const result = parseLiveUiArgs(argv);
    assert.equal(result.ok, false, argv.join(' '));
  }
});

test('live autofill fixture targets SaaS starter, advanced profile, and 12 slots', () => {
  assert.deepEqual(LIVE_UI_AUTOFILL, {
    name: 'Multi-Tenant SaaS Project Management Platform',
    projectType: 'saas-starter',
    profile: 'advanced',
    concurrency: 12,
    templateLabel: 'Multi-Tenant SaaS Starter',
    profileLabel: 'Advanced Build (50-Agent Catalog Swarm)',
  });
});

test('fake test project is browser-only, clean, and builds the Advanced labs schema', () => {
  const project = buildLiveUiProject();
  assert.equal(project.id, 'proj-live-ui-check');
  assert.equal(project.name, LIVE_UI_PROJECT_NAME);
  assert.equal(LIVE_UI_USER.email, 'live-ui-check@example.test');
  assert.equal(LIVE_UI_USER.role, 'owner');
  assert.deepEqual(
    project.files.map((file) => file.path),
    ['src/app/page.tsx', 'src/app/api/health/route.ts', 'schema.sql', 'package.json']
  );
  assert.equal(project.files.every((file) => file.secretScanClean), true);

  const graph = parseErSchemaFromProject(project);
  assert.equal(
    graph.tables.some((table) => table.tableName === LIVE_UI_TABLE_NAME),
    true
  );
  const security = scanProjectSecurity(project);
  assert.equal(security.filesScanned, project.files.length);
  assert.equal(security.vulnerableCount, 0);
  assert.ok(scanProjectResilience(project).checks.length > 0);
  assert.deepEqual(LIVE_UI_CENSUS, {
    namedPersistentRosterTotal: 50,
    metaRouterCount: 1,
    ephemeralSwarmCapacity: 4,
    grandTotalPlatformAgents: 55,
  });

  project.name = 'Mutated';
  assert.equal(buildLiveUiWorkspace().projects[0].name, LIVE_UI_PROJECT_NAME);
});

test('live UI report formats one PASS or FAIL line per check', () => {
  assert.equal(
    formatLiveUiReport([
      liveUiCheckResult('build-studio-autofill', true, 'autofilled'),
      liveUiCheckResult('advanced-labs', false, 'labs crashed'),
    ]),
    'PASS Build studio prompt autofill — autofilled\nFAIL Advanced labs — labs crashed'
  );
  assert.equal(liveUiCheckResult('no-production-writes', true, 'none').name, 'No production writes');
});
