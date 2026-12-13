import type {
  BuildProject,
  GeneratedProjectFile,
  SandboxVerification,
  VerificationCheckResult,
} from './types';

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
  /** Exit status, when the command ran at all. */
  code?: number | null;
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

function tailLines(output: string, limit = 4): string {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-limit)
    .join('\n');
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
          : typeErrors > 0
            ? `${typeErrors} type error(s) from tsc --noEmit in ${seconds(run.tsc.durationMs)}.`
            : `tsc --noEmit did not finish cleanly${
                typeof run.tsc.code === 'number' ? ` (exit code ${run.tsc.code})` : ''
              } in ${seconds(run.tsc.durationMs)}.`,
      diagnostics:
        typeErrors === 0 && run.tsc.ok
          ? undefined
          : typeErrors > 0
            ? issues
                .slice(0, 5)
                .map(
                  (issue) =>
                    `${issue.code} at ${issue.file}:${issue.line}:${issue.column} — ${issue.message}`
                )
                .join('\n')
            : tailLines(run.tsc.output) || undefined,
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
 * A short hash of every file path and its text, in path order. It answers one
 * question: are these the same files the sandbox ran on? It is not a security
 * hash, and it does not need to be, because a stale row is the only risk.
 */
export function filesFingerprint(files: GeneratedProjectFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // BigInt from strings: the TypeScript target is below ES2020, where the
  // literal form is not allowed.
  let hash = BigInt('0xcbf29ce484222325');
  const prime = BigInt('0x100000001b3');
  const mask = BigInt('0xffffffffffffffff');
  for (const file of sorted) {
    const bytes = new TextEncoder().encode(`${file.path}\0${file.content}\0`);
    for (const byte of bytes) {
      hash ^= BigInt(byte);
      hash = (hash * prime) & mask;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

/** True when the saved sandbox result describes these exact files. */
export function sandboxMatchesFiles(
  files: GeneratedProjectFile[],
  sandbox?: SandboxVerification
): boolean {
  return Boolean(sandbox && sandbox.fingerprint === filesFingerprint(files));
}

/**
 * The line the test table puts under the tsc and build rows: when the sandbox
 * ran and on which files, so a reader can tell it from a fresh in-app check.
 */
export function sandboxRunLabel(project: BuildProject): string | null {
  const sandbox = project.sandboxVerification;
  if (!sandbox) return null;
  const when = new Date(sandbox.ranAt);
  const stamp = Number.isNaN(when.getTime())
    ? sandbox.ranAt
    : `${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const files = sandbox.fingerprint.slice(0, 12);
  return sandboxMatchesFiles(project.files, sandbox)
    ? `Real sandbox run ${stamp} on files ${files}.`
    : `Real sandbox run ${stamp} on files ${files}; the files changed after it, so this result is out of date.`;
}

/** A requested run that has not answered after this long is reported, not shown as pending. */
export const SANDBOX_PENDING_WINDOW_MS = 15 * 60 * 1000;

/** A request that is still waiting for a result, and whether it is overdue. */
interface PendingRequest {
  stamp: string;
  expired: boolean;
}

function pendingRequest(project: BuildProject, now: number): PendingRequest | null {
  const requestedAt = project.sandboxRunRequestedAt;
  if (!requestedAt) return null;
  const requestedMs = Date.parse(requestedAt);
  if (!Number.isFinite(requestedMs)) return null;
  // A result that ran after the request answers it, even on the same files.
  const ranAt = project.sandboxVerification?.ranAt;
  if (ranAt) {
    const ranMs = Date.parse(ranAt);
    if (Number.isFinite(ranMs) && ranMs >= requestedMs) return null;
  }
  return {
    stamp: `${new Date(requestedMs).toISOString().slice(11, 16)} UTC`,
    expired: now - requestedMs > SANDBOX_PENDING_WINDOW_MS,
  };
}

/**
 * The note the tsc and build rows show while a requested run has not landed
 * yet. It returns null once a result for these files is saved.
 */
export function sandboxPendingLabel(project: BuildProject, now = Date.now()): string | null {
  const pending = pendingRequest(project, now);
  if (!pending) return null;
  if (pending.expired) {
    return `The sandbox run requested at ${pending.stamp} did not arrive. Save the build again to ask for a new run.`;
  }
  return `Sandbox run requested at ${pending.stamp}; the real tsc and build result arrives in a minute or two.`;
}

/** Which of the two secrets a real sandbox run needs are set on the Worker. */
export interface SandboxSetup {
  /** FORGEPILOT_VERIFY_TOKEN: the CI runner uses it to read the build queue. */
  runnerToken: boolean;
  /** GITHUB_ACTIONS_TOKEN: a save uses it to start a run at once. */
  dispatchToken: boolean;
}

/**
 * The note the tsc and build rows show when a secret they need is not set, so a
 * reader knows why the rows stay NOT RUN instead of guessing.
 */
export function sandboxSetupNote(setup: SandboxSetup): string | null {
  if (setup.runnerToken && setup.dispatchToken) return null;
  if (!setup.runnerToken && !setup.dispatchToken) {
    return 'The real tsc and build checks cannot run: the Worker secrets FORGEPILOT_VERIFY_TOKEN and GITHUB_ACTIONS_TOKEN are not set. These rows stay NOT RUN until they are set.';
  }
  if (!setup.runnerToken) {
    return 'The real tsc and build checks cannot run: the Worker secret FORGEPILOT_VERIFY_TOKEN is not set, so the sandbox cannot read the build queue. These rows stay NOT RUN until it is set.';
  }
  return 'A save cannot start a sandbox run at once: the Worker secret GITHUB_ACTIONS_TOKEN is not set. The 15-minute run can still fill these rows.';
}

/**
 * The note the tsc and build rows show when GitHub refused the last request to
 * run the sandbox. It carries GitHub's own words, so the cause is visible on
 * the rows and not only in the log.
 */
export function sandboxDispatchNote(project: BuildProject): string | null {
  const reason = project.sandboxDispatchError?.trim();
  if (!reason) return null;
  // A result for these files answers the request, so the refusal is history.
  if (sandboxMatchesFiles(project.files, project.sandboxVerification)) return null;
  return `A save asked GitHub to run the sandbox, but no run started: ${reason}. These rows stay NOT RUN until the token can start the workflow.`;
}

/** One note for the tsc and build rows, with the tone it should be shown in. */
export interface SandboxRowsNote {
  text: string;
  /** 'waiting' while a run can still arrive, 'blocked' when a secret is missing. */
  tone: 'waiting' | 'blocked';
}

/**
 * The single note the tsc and build rows show, so a reader never sees both
 * "the result arrives in a minute or two" and "the checks cannot run".
 * A missing FORGEPILOT_VERIFY_TOKEN wins: the requested run cannot save a
 * result, so the rows stay NOT RUN until the secret is set.
 */
export function sandboxRowsNote(
  setup: SandboxSetup,
  project: BuildProject,
  now = Date.now()
): SandboxRowsNote | null {
  if (!setup.runnerToken) {
    const pending = pendingRequest(project, now);
    const text = pending
      ? `A sandbox run was requested at ${pending.stamp}, but it cannot save a result: the Worker secret FORGEPILOT_VERIFY_TOKEN is not set. These rows stay NOT RUN until it is set.`
      : sandboxSetupNote(setup);
    return text ? { text, tone: 'blocked' } : null;
  }
  // A refused request is the cause of the empty rows, so it wins over the
  // general setup note and over the waiting note.
  const refused = sandboxDispatchNote(project);
  if (refused) return { text: refused, tone: 'blocked' };
  const waiting = sandboxPendingLabel(project, now);
  const text = waiting ?? sandboxSetupNote(setup);
  if (!text) return null;
  return { text, tone: waiting ? 'waiting' : 'blocked' };
}

/**
 * Saves one sandbox run on the build: the two rows, the date and the hash of
 * the files it ran on. The rows are also merged into the table at once.
 */
export function withSandboxVerification(
  project: BuildProject,
  rows: VerificationCheckResult[],
  ranAt = new Date().toISOString()
): BuildProject {
  return {
    ...project,
    checks: mergeSandboxRows(project.checks, rows),
    sandboxVerification: {
      ranAt,
      fingerprint: filesFingerprint(project.files),
      rows,
    },
    // The result is here, so the "run requested" and refusal notes are no
    // longer true.
    sandboxRunRequestedAt: undefined,
    sandboxDispatchError: undefined,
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
