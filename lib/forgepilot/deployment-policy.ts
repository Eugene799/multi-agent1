export type DeploymentCheck = { status: string };

export type DeploymentGateDecision =
  | { status: 'failed'; httpStatus: 409; notes: string }
  | { status: 'awaiting-authorization'; httpStatus: 200; notes: string }
  | null;

export function evaluateDeploymentGate(
  checks: DeploymentCheck[],
  userAuthorized: boolean
): DeploymentGateDecision {
  const passedChecks = checks.filter(
    (check) => check.status === 'passed' || check.status === 'repaired'
  ).length;

  if (checks.length === 0 || passedChecks !== checks.length) {
    return {
      status: 'failed',
      httpStatus: 409,
      notes: `Production staging blocked: ${passedChecks}/${checks.length} saved verification checks passed. Resolve all checks and save the project before retrying.`,
    };
  }

  if (!userAuthorized) {
    return {
      status: 'awaiting-authorization',
      httpStatus: 200,
      notes: 'Production deployment blocked: Explicit user authorization checkbox was not confirmed.',
    };
  }

  return null;
}
