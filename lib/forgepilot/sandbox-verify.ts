import type { BuildProject, VerificationCheckResult } from './types';

export interface TscIssue {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
}

export interface SandboxCommandResult {
  ok: boolean;
  durationMs: number;
  output: string;
}

export interface SandboxRunResult {
  tsc: SandboxCommandResult;
  build: SandboxCommandResult;
}

const TSC_LINE = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.*)$/gm;

/** Reads the error lines that `tsc --noEmit` prints. */
export function parseTscOutput(output: string): TscIssue[] {
  const issues: TscIssue[] = [];
  for (const match of output.matchAll(TSC_LINE)) {
    issues.push({
      file: match[1] ?? '',
      line: Number(match[2] ?? 0),
      column: Number(match[3] ?? 0),
      code: match[4] ?? '',
      message: (match[5] ?? '').trim(),
    });
  }
  return issues;
}

/** The lines of a failed `next build` that say what went wrong. */
export function buildFailureSummary(output: string): string {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /error|failed|cannot find|module not found/i.test(line));
  const unique = [...new Set(lines)].slice(0, 4);
  return unique.length > 0
    ? unique.join('\n')
    : output.trim().split('\n').slice(-4).join('\n');
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Turns one sandbox run into the two gate rows it covers. The rows carry the
 * real command, its real duration and, on failure, the tool's own words.
 */
export function sandboxCheckRows(run: SandboxRunResult): VerificationCheckResult[] {
  const issues = parseTscOutput(run.tsc.output);
  const typeErrors = issues.length;
  const buildFailed = !run.build.ok;

  return [
    {
      id: 'typescript-validation',
      name: '2. TypeScript Type Checker (tsc --noEmit)',
      category: 'Build',
      agentId: 'testing-agent',
      status: typeErrors === 0 && run.tsc.ok ? 'passed' : 'failed',
      durationMs: run.tsc.durationMs,
      details:
        typeErrors === 0 && run.tsc.ok
          ? `tsc --noEmit finished with 0 type errors in ${seconds(run.tsc.durationMs)}.`
          : `${typeErrors} type error(s) from tsc --noEmit in ${seconds(run.tsc.durationMs)}.`,
      diagnostics:
        typeErrors === 0 && run.tsc.ok
          ? undefined
          : issues
              .slice(0, 5)
              .map(
                (issue) =>
                  `${issue.code} at ${issue.file}:${issue.line}:${issue.column} — ${issue.message}`
              )
              .join('\n'),
    },
    {
      id: 'production-build',
      name: '4. Production Bundle Compilation',
      category: 'Build',
      agentId: 'devops-agent',
      status: buildFailed ? 'failed' : 'passed',
      durationMs: run.build.durationMs,
      details: buildFailed
        ? `next build failed in ${seconds(run.build.durationMs)}.`
        : `next build finished in ${seconds(run.build.durationMs)}.`,
      diagnostics: buildFailed ? buildFailureSummary(run.build.output) : undefined,
    },
  ];
}

/**
 * Saves one sandbox run on the build: the two rows and the date. The rows are
 * also merged into the table so the change shows at once.
 */
export function withSandboxVerification(
  project: BuildProject,
  rows: VerificationCheckResult[],
  ranAt = new Date().toISOString()
): BuildProject {
  return {
    ...project,
    checks: mergeSandboxRows(project.checks, rows),
    sandboxVerification: { ranAt, rows },
  };
}

/** Puts the sandbox rows in place of the old ones, keeping every other row. */
export function mergeSandboxRows(
  checks: VerificationCheckResult[],
  rows: VerificationCheckResult[]
): VerificationCheckResult[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const merged = checks.map((check) => byId.get(check.id) ?? check);
  for (const row of rows) {
    if (!merged.some((check) => check.id === row.id)) merged.push(row);
  }
  return merged;
}
