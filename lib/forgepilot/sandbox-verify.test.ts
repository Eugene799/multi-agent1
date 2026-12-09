import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFailureSummary,
  filesFingerprint,
  mergeSandboxRows,
  parseTscOutput,
  sandboxCheckRows,
  sandboxMatchesFiles,
  sandboxPendingLabel,
  sandboxRowsNote,
  sandboxRunLabel,
  sandboxSetupNote,
  withSandboxVerification,
} from './sandbox-verify';
import { evaluateVerificationGate, runVerificationPipeline } from './engine';
import type {
  BuildProject,
  GeneratedProjectFile,
  VerificationCheckResult,
} from './types';

const PAGE: GeneratedProjectFile = {
  path: 'src/app/page.tsx',
  language: 'tsx',
  ownerAgentId: 'frontend-engineer',
  content: `import { useState } from 'react';\n\nexport default function Page() {\n  const [count] = useState(0);\n  return <main>{count}</main>;\n}\n`,
  sizeBytes: 1,
  version: 1,
  lastModifiedAt: new Date(0).toISOString(),
  secretScanClean: true,
  patches: [],
};

const PASS = { ok: true, durationMs: 2100, output: '' };
const FAIL_TSC = {
  ok: false,
  durationMs: 3200,
  output:
    "src/app/page.tsx(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n" +
    "src/app/api/items/route.ts(3,25): error TS2307: Cannot find module 'pg' or its corresponding type declarations.\n",
};
const FAIL_BUILD = {
  ok: false,
  durationMs: 9000,
  output: 'Failed to compile.\n\nModule not found: Can\'t resolve \'pg\'\n> Build failed because of webpack errors\n',
};

test('tsc output is read line by line with the code and the place', () => {
  const issues = parseTscOutput(FAIL_TSC.output);

  assert.equal(issues.length, 2);
  assert.equal(issues[0]?.file, 'src/app/page.tsx');
  assert.equal(issues[0]?.line, 12);
  assert.equal(issues[0]?.column, 5);
  assert.equal(issues[0]?.code, 'TS2322');
  assert.match(issues[0]?.message ?? '', /not assignable/);
});

test('a clean run reports both rows as passed with the real durations', () => {
  const [tsc, build] = sandboxCheckRows({
    tsc: PASS,
    build: { ok: true, durationMs: 45_000, output: 'Compiled successfully' },
  });

  assert.equal(tsc?.id, 'typescript-validation');
  assert.equal(tsc?.status, 'passed');
  assert.equal(tsc?.durationMs, 2100);
  assert.match(tsc?.name ?? '', /tsc --noEmit/);
  assert.match(tsc?.details ?? '', /0 type errors/);
  assert.equal(tsc?.diagnostics, undefined);

  assert.equal(build?.id, 'production-build');
  assert.equal(build?.status, 'passed');
  assert.equal(build?.durationMs, 45_000);
  assert.match(build?.details ?? '', /next build finished/);
  assert.equal(build?.diagnostics, undefined);
});

test('a failed run keeps the tool words in the row diagnostics', () => {
  const [tsc, build] = sandboxCheckRows({ tsc: FAIL_TSC, build: FAIL_BUILD });

  assert.equal(tsc?.status, 'failed');
  assert.match(tsc?.details ?? '', /2 type error\(s\)/);
  assert.match(tsc?.diagnostics ?? '', /TS2307 at src\/app\/api\/items\/route\.ts:3:25/);

  assert.equal(build?.status, 'failed');
  assert.match(build?.details ?? '', /next build failed/);
  assert.match(build?.diagnostics ?? '', /Module not found/);
});

test('the row label shows when the sandbox ran and on which files', () => {
  const files = [
    { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
  ];
  const project = {
    files,
    sandboxVerification: {
      ranAt: '2026-12-09T07:34:00.000Z',
      fingerprint: filesFingerprint(files as unknown as GeneratedProjectFile[]),
      rows: [],
    },
  } as unknown as BuildProject;

  const label = sandboxRunLabel(project);
  assert.match(
    label ?? '',
    /Real sandbox run 2026-12-09 07:34 UTC on files [0-9a-f]{12}\.$/
  );
  assert.doesNotMatch(label ?? '', /out of date/);

  const edited = {
    ...project,
    files: [...project.files, { path: 'src/app/extra.ts', content: 'export const x = 1;' }],
  } as unknown as BuildProject;
  assert.match(sandboxRunLabel(edited) ?? '', /out of date/);
});

test('a request newer than the result shows the pending note', () => {
  const files = [
    { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
  ];
  const base = {
    files,
    sandboxVerification: {
      ranAt: '2026-12-09T07:00:00.000Z',
      fingerprint: filesFingerprint(files as unknown as GeneratedProjectFile[]),
      rows: [],
    },
    sandboxRunRequestedAt: '2026-12-09T08:20:00.000Z',
  } as unknown as BuildProject;

  const shortlyAfter = Date.parse('2026-12-09T08:25:00.000Z');
  assert.match(
    sandboxPendingLabel(base, shortlyAfter) ?? '',
    /Sandbox run requested at 08:20 UTC/
  );

  const muchLater = Date.parse('2026-12-09T08:40:00.000Z');
  assert.match(
    sandboxPendingLabel(base, muchLater) ?? '',
    /The sandbox run requested at 08:20 UTC did not arrive\. Save the build again/
  );

  const answered = {
    ...base,
    sandboxVerification: { ...base.sandboxVerification, ranAt: '2026-12-09T08:26:00.000Z' },
  } as unknown as BuildProject;
  assert.equal(sandboxPendingLabel(answered), null, 'a later result answers the request');
});

test('the setup note names the missing secret and goes away when both are set', () => {
  const both = sandboxSetupNote({ runnerToken: false, dispatchToken: false }) ?? '';
  assert.match(both, /FORGEPILOT_VERIFY_TOKEN and GITHUB_ACTIONS_TOKEN are not set/);

  const runnerOnly = sandboxSetupNote({ runnerToken: false, dispatchToken: true }) ?? '';
  assert.match(runnerOnly, /FORGEPILOT_VERIFY_TOKEN is not set/);
  assert.doesNotMatch(runnerOnly, /GITHUB_ACTIONS_TOKEN/);

  const dispatchOnly = sandboxSetupNote({ runnerToken: true, dispatchToken: false }) ?? '';
  assert.match(dispatchOnly, /GITHUB_ACTIONS_TOKEN is not set/);
  assert.doesNotMatch(dispatchOnly, /FORGEPILOT_VERIFY_TOKEN/);

  assert.equal(sandboxSetupNote({ runnerToken: true, dispatchToken: true }), null);
});

test('a requested run with no runner secret says one thing, not two', () => {
  const project = {
    files: [],
    sandboxRunRequestedAt: '2026-12-09T08:20:00.000Z',
  } as unknown as BuildProject;
  const shortlyAfter = Date.parse('2026-12-09T08:25:00.000Z');

  const note = sandboxRowsNote(
    { runnerToken: false, dispatchToken: true },
    project,
    shortlyAfter
  );
  assert.ok(note, 'the rows have a note');
  assert.equal(note.tone, 'blocked');
  assert.match(note.text, /requested at 08:20 UTC, but it cannot save a result/);
  assert.match(note.text, /FORGEPILOT_VERIFY_TOKEN is not set/);
  assert.doesNotMatch(note.text, /arrives in a minute or two/);

  // The note stays true after the window instead of claiming the run did not arrive.
  const later = sandboxRowsNote(
    { runnerToken: false, dispatchToken: true },
    project,
    Date.parse('2026-12-09T09:00:00.000Z')
  );
  assert.match(later?.text ?? '', /cannot save a result/);
  assert.doesNotMatch(later?.text ?? '', /did not arrive/);

  // With both secrets set the waiting note is still the only note.
  const waiting = sandboxRowsNote(
    { runnerToken: true, dispatchToken: true },
    project,
    shortlyAfter
  );
  assert.equal(waiting?.tone, 'waiting');
  assert.match(waiting?.text ?? '', /arrives in a minute or two/);
});

test('a refused dispatch shows GitHub\'s words on the rows, then goes away', () => {
  const files = [
    { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
  ];
  const refused = {
    files,
    checks: [],
    sandboxDispatchError:
      'GitHub answered 403 — Resource not accessible by personal access token',
  } as unknown as BuildProject;

  const note = sandboxRowsNote({ runnerToken: true, dispatchToken: true }, refused);
  assert.ok(note, 'the rows have a note');
  assert.equal(note.tone, 'blocked');
  assert.match(note.text, /no run started/);
  assert.match(note.text, /403/);
  assert.match(note.text, /Resource not accessible by personal access token/);
  assert.match(note.text, /stay NOT RUN/);

  // A result for these files answers the request, so the refusal is not shown.
  const answered = withSandboxVerification(
    refused,
    sandboxCheckRows({
      tsc: { ok: true, durationMs: 100, output: '' },
      build: { ok: true, durationMs: 100, output: '' },
    })
  );
  assert.equal(answered.sandboxDispatchError, undefined);
  assert.equal(sandboxRowsNote({ runnerToken: true, dispatchToken: true }, answered), null);
});

test('a project with no sandbox run has no label', () => {
  const project = { files: [] } as unknown as BuildProject;
  assert.equal(sandboxRunLabel(project), null);
});

test('a tsc that could not run says that, not "0 errors"', () => {
  const [tsc] = sandboxCheckRows({
    tsc: {
      ok: false,
      durationMs: 0,
      output: 'tsc is not installed in the generated project: package.json has no typescript dependency.',
      code: null,
    },
    build: PASS,
  });

  assert.equal(tsc?.status, 'failed');
  assert.match(tsc?.details ?? '', /did not finish cleanly/);
  assert.doesNotMatch(tsc?.details ?? '', /0 type error/);
  assert.match(tsc?.diagnostics ?? '', /tsc is not installed/);
});

test('a tsc that fails without printable errors still fails the row', () => {
  const [tsc] = sandboxCheckRows({
    tsc: { ok: false, durationMs: 500, output: 'error TS5042: Option build must be the first argument.' },
    build: PASS,
  });

  assert.equal(tsc?.status, 'failed');
});

test('the sandbox rows replace the old rows and leave the rest alone', () => {
  const old: VerificationCheckResult[] = [
    { id: 'dependency-install', name: '1. Dependency Installation', category: 'Build', agentId: 'devops-agent', status: 'not-run', durationMs: 0, details: 'Not run: ...' },
    { id: 'typescript-validation', name: '2. TypeScript Syntax Check (real parser)', category: 'Build', agentId: 'testing-agent', status: 'passed', durationMs: 1, details: '5 files parsed' },
  ];
  const rows = sandboxCheckRows({ tsc: FAIL_TSC, build: FAIL_BUILD });
  const merged = mergeSandboxRows(old, rows);

  assert.equal(merged.length, 3);
  assert.equal(merged[0]?.status, 'not-run');
  assert.equal(merged[1]?.status, 'failed');
  assert.match(merged[1]?.name ?? '', /tsc --noEmit/);
  assert.equal(merged[2]?.id, 'production-build');
  assert.equal(merged[2]?.status, 'failed');
});

test('a failed sandbox run blocks the gate through the same rows', () => {
  const pipelineRows = runVerificationPipeline([PAGE]);
  const rows = sandboxCheckRows({ tsc: FAIL_TSC, build: FAIL_BUILD });
  const gate = evaluateVerificationGate(mergeSandboxRows(pipelineRows, rows));

  assert.equal(gate.open, false);
  assert.deepEqual(
    gate.blockingChecks.map((check) => check.id),
    ['typescript-validation', 'production-build']
  );
  assert.match(gate.reason, /tsc --noEmit/);
  assert.match(gate.reason, /Production Bundle Compilation/);
});

test('a clean sandbox run leaves the gate open on the checks that ran', () => {
  const pipelineRows = runVerificationPipeline([PAGE]);
  const rows = sandboxCheckRows({
    tsc: PASS,
    build: { ok: true, durationMs: 30_000, output: 'Compiled successfully' },
  });
  const gate = evaluateVerificationGate(mergeSandboxRows(pipelineRows, rows));

  assert.equal(gate.open, true);
  assert.equal(gate.passed, 3);
  assert.equal(gate.notRun, 8);
});

function projectWith(files: GeneratedProjectFile[]): BuildProject {
  return {
    id: 'proj-sandbox-test',
    name: 'Sandbox Test',
    prompt: 'A page',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    status: 'completed',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    elapsedSeconds: 45,
    targetSeconds: 180,
    metFastBuildTarget: true,
    concurrencyLimit: 6,
    selectedAgents: [],
    tasks: [],
    files,
    checks: runVerificationPipeline(files),
    repairs: [],
    logs: [],
    deployments: [],
    checkpointVersion: 1,
  };
}

test('a re-run of the checks keeps the saved sandbox rows', () => {
  const project = projectWith([PAGE]);
  const verified = withSandboxVerification(
    project,
    sandboxCheckRows({ tsc: FAIL_TSC, build: FAIL_BUILD })
  );

  assert.ok(verified.sandboxVerification?.rows.length === 2);

  const rerun = runVerificationPipeline(
    verified.files,
    false,
    verified.sandboxVerification
  );
  const tsc = rerun.find((check) => check.id === 'typescript-validation');
  const build = rerun.find((check) => check.id === 'production-build');

  assert.match(tsc?.name ?? '', /tsc --noEmit/);
  assert.equal(tsc?.status, 'failed');
  assert.match(tsc?.diagnostics ?? '', /TS2307/);
  assert.equal(build?.status, 'failed');
  assert.equal(evaluateVerificationGate(rerun).open, false);
});

test('the fingerprint follows the files, not their order', () => {
  const other: GeneratedProjectFile = { ...PAGE, path: 'src/app/page2.tsx' };

  assert.equal(filesFingerprint([PAGE, other]), filesFingerprint([other, PAGE]));
  assert.notEqual(filesFingerprint([PAGE]), filesFingerprint([other]));
  assert.notEqual(
    filesFingerprint([PAGE]),
    filesFingerprint([{ ...PAGE, content: `${PAGE.content}\n// edited\n` }])
  );
});

test('an edited file drops the saved sandbox rows on the next run', () => {
  const project = projectWith([PAGE]);
  const verified = withSandboxVerification(
    project,
    sandboxCheckRows({ tsc: FAIL_TSC, build: FAIL_BUILD })
  );

  assert.ok(sandboxMatchesFiles(verified.files, verified.sandboxVerification));

  const edited = [{ ...PAGE, content: `${PAGE.content}\n// fixed\n` }];
  assert.equal(sandboxMatchesFiles(edited, verified.sandboxVerification), false);

  const rerun = runVerificationPipeline(edited, false, verified.sandboxVerification);
  const tsc = rerun.find((check) => check.id === 'typescript-validation');
  const build = rerun.find((check) => check.id === 'production-build');

  assert.match(tsc?.name ?? '', /real parser/);
  assert.equal(tsc?.status, 'passed');
  assert.equal(build?.status, 'not-run');
});

test('a re-run without a saved result falls back to the parse rows', () => {
  const rerun = runVerificationPipeline([PAGE], false);
  const tsc = rerun.find((check) => check.id === 'typescript-validation');
  const build = rerun.find((check) => check.id === 'production-build');

  assert.match(tsc?.name ?? '', /real parser/);
  assert.equal(build?.status, 'not-run');
});

test('a build failure summary lists the error lines', () => {
  const summary = buildFailureSummary(FAIL_BUILD.output);

  assert.match(summary, /Failed to compile/);
  assert.match(summary, /Module not found/);
});
