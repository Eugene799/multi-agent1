import type { VerificationCheckResult } from './types';

/**
 * Checks a clean sandbox must run before a build counts as complete or can be
 * published. The rows come from the real install, tsc, next build and test run
 * on the saved files, never from the in-process parse check.
 */
export const BUILD_REQUIRED_CHECK_IDS = [
  'dependency-install',
  'typescript-validation',
  'production-build',
  'unit-tests',
] as const;

export const FULL_STACK_CHECK_IDS = [
  'api-endpoint-checks',
  'database-schema-checks',
] as const;

export const FULL_STACK_CHECK_NAMES: Record<string, string> = {
  'api-endpoint-checks': '7. API Endpoint Contract & Error Sanitization',
  'database-schema-checks': '8. PostgreSQL Schema & Migration Integrity',
};

/** Names of the real sandbox rows for the fast build checks. */
export const BUILD_REQUIRED_CHECK_NAMES: Record<
  (typeof BUILD_REQUIRED_CHECK_IDS)[number],
  string
> = {
  'dependency-install': '1. Dependency Installation & Lockfile Resolution',
  'typescript-validation': '2. TypeScript Type Checker (tsc --noEmit)',
  'production-build': '4. Production Bundle Compilation',
  'unit-tests': '5. Unit Test Runner (npm test)',
};

/** Every row a complete sandbox run must record, including the full-stack run. */
export const SANDBOX_REQUIRED_CHECK_IDS = [
  ...BUILD_REQUIRED_CHECK_IDS,
  ...FULL_STACK_CHECK_IDS,
] as const;

/**
 * One label for a check status in every gate list, so the preview, promotion
 * and production release notices never show raw values such as `not-run`.
 */
export function gateCheckStatusLabel(
  status: VerificationCheckResult['status'] | string
): string {
  return status === 'not-run' ? 'not run on the current files' : status;
}

const REQUIRED_SET = new Set<string>(BUILD_REQUIRED_CHECK_IDS);

export function isRequiredBuildCheck(id: VerificationCheckResult['id']): boolean {
  return REQUIRED_SET.has(id);
}

/**
 * Derives a build status from the checks. Any failed check fails the build.
 * A build is complete only when every required real check passed or was
 * repaired; while one is missing, not run or still running, it stays running.
 */
export function deriveBuildStatusFromChecks(
  checks: Array<Pick<VerificationCheckResult, 'id' | 'status'>>
): 'running' | 'failed' | 'completed' {
  if (checks.some((check) => check.status === 'failed')) return 'failed';
  if (
    checks.some(
      (check) => check.status === 'running' || check.status === 'pending'
    )
  ) {
    return 'running';
  }
  const passed = new Set(
    checks
      .filter((check) => check.status === 'passed' || check.status === 'repaired')
      .map((check) => check.id)
  );
  const everyRequiredPassed = BUILD_REQUIRED_CHECK_IDS.every((id) =>
    passed.has(id)
  );
  return everyRequiredPassed ? 'completed' : 'running';
}
