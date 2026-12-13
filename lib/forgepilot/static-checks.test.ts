import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatIssues,
  lintReport,
  typeScriptSyntaxReport,
} from './static-checks';
import {
  evaluateVerificationGate,
  generateProjectFileTree,
  runVerificationPipeline,
} from './engine';
import { PROJECT_TYPE_CATALOG } from './config';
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

test('the gate opens on the checks that ran and names the ones that did not', () => {
  const gate = evaluateVerificationGate(
    runVerificationPipeline([file('src/app/page.tsx', CLEAN_PAGE)])
  );

  assert.equal(gate.open, true);
  assert.equal(gate.passed, 2);
  assert.equal(gate.notRun, 9);
  assert.equal(gate.blockingChecks.length, 0);
  assert.match(gate.reason, /2\/2 verification checks that ran passed/);
  assert.match(gate.reason, /9 check\(s\) did not run/);
});

test('a real failure still blocks the gate while the other rows are not run', () => {
  const gate = evaluateVerificationGate(
    runVerificationPipeline([
      file('src/app/page.tsx', 'export default function Page() { return (<main>;'),
    ])
  );

  assert.equal(gate.open, false);
  assert.equal(gate.blockingChecks.length, 1);
  assert.equal(gate.blockingChecks[0]?.id, 'typescript-validation');
});

test('diagnostics name the file, the line and the rule', () => {
  const issues = lintReport([
    file('src/app/page.tsx', `export default function Page() { console.log('x'); return null; }`),
  ]).issues;

  assert.match(formatIssues(issues), /no-console at src\/app\/page\.tsx:1:/);
});
