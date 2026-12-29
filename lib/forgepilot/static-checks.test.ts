import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatIssues,
  lintReport,
  typeScriptSyntaxReport,
} from './static-checks';
import {
  evaluatePreviewGate,
  evaluateVerificationGate,
  generateProjectFileTree,
  runVerificationPipeline,
} from './engine';
import { PROJECT_TYPE_CATALOG } from './config';
import { filesFingerprint } from './sandbox-verify';
import type { GeneratedProjectFile, ProjectType } from './types';

function file(path: string, content: string): GeneratedProjectFile {
  return {
    path,
    language: path.endsWith('.tsx') ? 'tsx' : 'typescript',
    ownerAgentId: 'frontend-engineer',
    content,
    sizeBytes: content.length,
    version: 1,
    lastModifiedAt: new Date(0).toISOString(),
    secretScanClean: true,
    patches: [],
  };
}

const CLEAN_PAGE = `'use client';

import { useState } from 'react';

export default function Page() {
  const [items, setItems] = useState<string[]>([]);
  return (
    <main>
      <h1>Items</h1>
      <img src="/logo.png" alt="Logo" />
      <button onClick={() => setItems([...items, 'item'])}>Add</button>
    </main>
  );
}
`;

test('a clean page parses and passes every design rule', () => {
  const files = [file('src/app/page.tsx', CLEAN_PAGE)];

  const syntax = typeScriptSyntaxReport(files);
  const lint = lintReport(files);

  assert.equal(syntax.checked, 1);
  assert.deepEqual(syntax.issues, []);
  assert.equal(lint.checked, 1);
  assert.deepEqual(lint.issues, []);
});

test('a real syntax error fails the parse check with its own location', () => {
  const broken = `export default function Page() {\n  return <main>Broken</main>;\n`;
  const syntax = typeScriptSyntaxReport([file('src/app/page.tsx', broken)]);

  assert.equal(syntax.issues.length, 1);
  assert.equal(syntax.issues[0]?.path, 'src/app/page.tsx');
  assert.equal(syntax.issues[0]?.rule, 'parse-error');
  assert.ok((syntax.issues[0]?.line ?? 0) >= 1);
  assert.match(syntax.issues[0]?.message ?? '', /cannot read this line/);
  assert.deepEqual(syntax.unparsable, ['src/app/page.tsx']);
});

test('the pipeline fails the TypeScript check on a file that does not parse', () => {
  const checks = runVerificationPipeline([
    file('src/app/page.tsx', 'export default function Page() { return (<main>;'),
  ]);
  const typescript = checks.find((c) => c.id === 'typescript-validation');
  const build = checks.find((c) => c.id === 'production-build');

  assert.equal(typescript?.status, 'failed');
  assert.match(typescript?.details ?? '', /1 syntax error/);
  assert.match(typescript?.diagnostics ?? '', /src\/app\/page\.tsx:\d+:\d+/);
  assert.equal(build?.status, 'not-run');
  assert.match(build?.details ?? '', /parse check above failed/);
});

test('unused imports are found by name, not by a matching property name', () => {
  const lint = lintReport([
    file(
      'src/app/page.tsx',
      `import { useState, map } from 'react';\nimport { cn } from '@/lib/utils';\n\nexport default function Page() {\n  const [value] = useState(0);\n  return <p className={cn('x')}>{value}{[1].map(String)}</p>;\n}\n`
    ),
  ]);

  assert.equal(lint.issues.length, 1);
  assert.equal(lint.issues[0]?.rule, 'unused-import');
  assert.match(lint.issues[0]?.message ?? '', /'map'/);
});

test('console calls, debugger statements, any types and empty catches are reported', () => {
  const lint = lintReport([
    file(
      'src/lib/helper.ts',
      `export function run(values: any[]) {\n  console.log('run');\n  debugger;\n  try {\n    return values.length;\n  } catch {\n  }\n}\n`
    ),
  ]);
  const rules = lint.issues.map((issue) => issue.rule).sort();

  assert.deepEqual(rules, [
    'no-console',
    'no-debugger',
    'no-empty-catch',
    'no-explicit-any',
  ]);
});

test('console.error and console.warn are allowed; debug logging is not', () => {
  const lint = lintReport([
    file(
      'src/app/api/items/route.ts',
      `export async function GET() {\n  try {\n    return new Response('ok');\n  } catch (error) {\n    console.error('load failed', error);\n    console.warn('retrying');\n    console.log('debug');\n    return new Response('bad', { status: 500 });\n  }\n}\n`
    ),
  ]);

  assert.equal(lint.issues.length, 1);
  assert.equal(lint.issues[0]?.rule, 'no-console');
  assert.match(lint.issues[0]?.message ?? '', /console\.log/);
});

test('<img> without alt text is reported; one with alt is not', () => {
  const lint = lintReport([
    file(
      'src/app/page.tsx',
      `export default function Page() {\n  return <main><img src="/a.png" /><img src="/b.png" alt="B" /></main>;\n}\n`
    ),
  ]);

  assert.equal(lint.issues.length, 1);
  assert.equal(lint.issues[0]?.rule, 'img-alt-text');
  assert.equal(lint.issues[0]?.line, 2);
});

test('only TypeScript and JavaScript files are read', () => {
  const files = [
    file('README.md', '# broken markdown {{{'),
    file('src/styles.css', 'main { color: red;'),
    file('src/lib/data.json', '{ not json'),
  ];

  const syntax = typeScriptSyntaxReport(files);
  const lint = lintReport(files);

  assert.equal(syntax.checked, 0);
  assert.deepEqual(syntax.issues, []);
  assert.equal(lint.checked, 0);
});

test('every generated template passes both real checks', () => {
  for (const projectType of Object.keys(PROJECT_TYPE_CATALOG) as ProjectType[]) {
    const files = generateProjectFileTree(
      'Template Probe',
      'A portal with a database and auth',
      projectType
    );
    const syntax = typeScriptSyntaxReport(files);
    const lint = lintReport(files);

    assert.ok(syntax.checked >= 5, `${projectType} has source files to read`);
    assert.deepEqual(syntax.issues, [], `${projectType} parses cleanly`);
    assert.deepEqual(lint.issues, [], `${projectType} passes the design rules`);
  }
});

test('the rows that run nothing say so and carry no duration', () => {
  const checks = runVerificationPipeline([file('src/app/page.tsx', CLEAN_PAGE)]);
  const notRun = checks.filter((check) => check.status === 'not-run');

  assert.deepEqual(
    notRun.map((check) => check.id).sort(),
    [
      'api-endpoint-checks',
      'database-schema-checks',
      'dependency-install',
      'production-build',
      'responsive-layout',
      'route-page-checks',
      'secret-scanning',
      'security-review',
      'unit-tests',
    ]
  );
  for (const check of notRun) {
    assert.match(check.details, /^Not run:/, check.id);
    assert.equal(check.durationMs, 0, check.id);
  }

  const secretScan = checks.find((check) => check.id === 'secret-scanning');
  assert.match(secretScan?.details ?? '', /Not run: no secret scanner runs here/);
});

test('the gate stays blocked until the real full-stack check passes', () => {
  const checks = runVerificationPipeline([file('src/app/page.tsx', CLEAN_PAGE)]);
  const gate = evaluateVerificationGate(checks);

  assert.equal(gate.open, false);
  assert.equal(gate.passed, 2);
  assert.equal(gate.notRun, 9);
  assert.equal(gate.fullStackMissing, true);
  assert.deepEqual(
    gate.blockingChecks.map((check) => check.id),
    [
      'dependency-install',
      'production-build',
      'unit-tests',
      'api-endpoint-checks',
      'database-schema-checks',
    ]
  );
  assert.match(gate.reason, /Promotion blocked: 5 verification check\(s\) are not passing/);
  assert.match(gate.reason, /real full-stack check must also pass/);

  const required = new Set([
    'dependency-install',
    'production-build',
    'unit-tests',
    'api-endpoint-checks',
    'database-schema-checks',
  ]);
  const withFullStack = checks.map((check) =>
    required.has(check.id)
      ? { ...check, status: 'passed' as const, durationMs: 1, details: 'Required real check passed.' }
      : check
  );
  const open = evaluateVerificationGate(withFullStack);
  assert.equal(open.open, true);
  assert.equal(open.notRun, 4);
  assert.match(open.reason, /including the real full-stack check on the current files/);
  assert.match(open.reason, /4 check\(s\) did not run/);
});

const FAST_REQUIRED_IDS = new Set([
  'dependency-install',
  'production-build',
  'unit-tests',
]);

function withFastRequiredPassing(checks: ReturnType<typeof runVerificationPipeline>) {
  return checks.map((check) =>
    FAST_REQUIRED_IDS.has(check.id)
      ? { ...check, status: 'passed' as const, durationMs: 1, details: 'Fast required check passed.' }
      : check
  );
}

function previewContext(
  files: ReturnType<typeof file>[],
  rows: ReturnType<typeof runVerificationPipeline>
) {
  return {
    files,
    sandbox: {
      ranAt: new Date(0).toISOString(),
      fingerprint: filesFingerprint(files),
      rows,
    },
  };
}

test('the preview gate waits for the fast required checks, then opens before the full-stack check', () => {
  const files = [file('src/app/page.tsx', CLEAN_PAGE)];
  const checks = runVerificationPipeline(files);
  const waiting = evaluatePreviewGate(checks, { files });
  assert.equal(waiting.open, false, 'the preview gate waits for install, build and tests');
  assert.deepEqual(
    waiting.blockingChecks.map((check) => check.id),
    ['dependency-install', 'typescript-validation', 'production-build', 'unit-tests']
  );
  assert.match(waiting.reason, /no real sandbox result/);

  const fastPassed = withFastRequiredPassing(checks);
  const ready = evaluateVerificationGate(fastPassed, previewContext(files, fastPassed));
  const preview = evaluatePreviewGate(fastPassed, previewContext(files, fastPassed));

  assert.equal(ready.open, false, 'the ready-to-deploy gate still waits for full-stack checks');
  assert.equal(preview.open, true, 'the preview gate does not wait for full-stack checks');
  assert.match(preview.reason, /Preview gate open/);
});

test('the preview gate stays closed for passed rows without a fresh sandbox result', () => {
  const files = [file('src/app/page.tsx', CLEAN_PAGE)];
  const fastPassed = withFastRequiredPassing(runVerificationPipeline(files));
  const noSandbox = evaluatePreviewGate(fastPassed, { files });
  assert.equal(noSandbox.open, false);
  assert.match(noSandbox.reason, /no real sandbox result/);
  assert.deepEqual(
    noSandbox.blockingChecks.map((check) => check.id),
    ['dependency-install', 'typescript-validation', 'production-build', 'unit-tests']
  );

  const oldFiles = files;
  const edited = [file('src/app/page.tsx', `${CLEAN_PAGE}\n// edited`) ];
  const stale = evaluatePreviewGate(
    fastPassed,
    { files: edited, sandbox: previewContext(oldFiles, fastPassed).sandbox }
  );
  assert.equal(stale.open, false);
  assert.match(stale.reason, /ran on older files/);
});

test('the preview gate ignores a failed full-stack row but not a failed fast row', () => {
  const checks = withFastRequiredPassing(
    runVerificationPipeline([file('src/app/page.tsx', CLEAN_PAGE)])
  );
  const withFailedFullStack = checks.map((check) =>
    check.id === 'api-endpoint-checks'
      ? { ...check, status: 'failed' as const, durationMs: 1, details: 'API check failed.' }
      : check
  );
  const files = [file('src/app/page.tsx', CLEAN_PAGE)];
  const context = previewContext(files, withFailedFullStack);
  assert.equal(evaluatePreviewGate(withFailedFullStack, context).open, true);
  assert.equal(evaluateVerificationGate(withFailedFullStack, context).open, false);

  const withFailedFast = withFailedFullStack.map((check) =>
    check.id === 'typescript-validation' ? { ...check, status: 'failed' as const } : check
  );
  const blocked = evaluatePreviewGate(withFailedFast, previewContext(files, withFailedFast));
  assert.equal(blocked.open, false);
  assert.deepEqual(
    blocked.blockingChecks.map((check) => check.id),
    ['typescript-validation']
  );
});

test('a real failure still blocks the gate while the other rows are not run', () => {
  const gate = evaluateVerificationGate(
    runVerificationPipeline([
      file('src/app/page.tsx', 'export default function Page() { return (<main>;'),
    ])
  );

  assert.equal(gate.open, false);
  assert.ok(gate.blockingChecks.some((check) => check.id === 'typescript-validation'));
});

test('diagnostics name the file, the line and the rule', () => {
  const issues = lintReport([
    file('src/app/page.tsx', `export default function Page() { console.log('x'); return null; }`),
  ]).issues;

  assert.match(formatIssues(issues), /no-console at src\/app\/page\.tsx:1:/);
});
