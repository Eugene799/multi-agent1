import type { DeploymentRecord } from './types';

export interface TokenBadgeState {
  label: 'Token Verified' | 'Token Rejected' | 'Token Pending' | 'Token Unverified';
  tone: 'verified' | 'rejected' | 'pending';
  detail: string;
}

/**
 * The newest deployment that actually exercised the stored Cloudflare token.
 * A preview publish and a production promotion both run token verification,
 * so either outcome proves or rejects the token. Blocked and unauthorized
 * gates prove nothing, and the in-app preview sandbox never reached
 * Cloudflare.
 */
function latestCloudflareDeployment(
  deployments: DeploymentRecord[]
): DeploymentRecord | undefined {
  return [...deployments]
    .filter((deployment) => deployment.provider === 'Cloudflare Workers')
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
}

export function latestTokenDeployment(
  deployments: DeploymentRecord[]
): DeploymentRecord | undefined {
  return latestCloudflareDeployment(
    deployments.filter(
      (deployment) =>
        deployment.status === 'deployed' ||
        deployment.status === 'pending' ||
        deployment.status === 'ready-for-preview' ||
        deployment.status === 'failed'
    )
  );
}

/**
 * A recorded publish that reached Cloudflare outweighs the configuration
 * probe, so the ledger proves the token even when the server-side environment
 * is unreadable; configuration only decides the wording before any attempt.
 */
export interface TokenProbe {
  /** Result of Cloudflare's read-only token-verify call. */
  verified: boolean;
  detail: string;
}

export function resolveTokenBadge(
  deployments: DeploymentRecord[],
  cloudflareConfigured: boolean,
  tokenProbe?: TokenProbe | null
): TokenBadgeState {
  const latest = latestTokenDeployment(deployments);

  if (
    latest?.status === 'ready-for-preview' ||
    latest?.status === 'deployed' ||
    latest?.status === 'pending'
  ) {
    return { label: 'Token Verified', tone: 'verified', detail: latest.notes };
  }
  if (latest?.status === 'failed') {
    return { label: 'Token Rejected', tone: 'rejected', detail: latest.notes };
  }
  // A read-only check on the status path can settle the token before any
  // publish attempt exists, so the badge never has to claim it is unverified.
  if (tokenProbe?.verified) {
    return { label: 'Token Verified', tone: 'verified', detail: tokenProbe.detail };
  }
  if (tokenProbe) {
    return { label: 'Token Rejected', tone: 'rejected', detail: tokenProbe.detail };
  }
  if (!cloudflareConfigured) {
    return {
      label: 'Token Pending',
      tone: 'pending',
      detail:
        'CLOUDFLARE_API_TOKEN is not configured in the project settings, so no verification has run.',
    };
  }
  return {
    label: 'Token Unverified',
    tone: 'pending',
    detail:
      'CLOUDFLARE_API_TOKEN is configured in the project settings but has not been verified against Cloudflare yet. Run a gated deploy once to verify it.',
  };
}

export type GateTone = 'ok' | 'pending' | 'bad';

export interface GateStatusState {
  status: string;
  tone: GateTone;
}

/**
 * The Settings screen's gated-deployment row. Its wording lives here beside the
 * badge so the two views cannot drift: both read the same token evidence, and
 * `cloudflareConfigured` is null when the server status could not be read.
 */
export function resolveGateStatus(
  deployments: DeploymentRecord[],
  cloudflareConfigured: boolean | null,
  tokenProbe?: TokenProbe | null
): GateStatusState {
  const latest = latestTokenDeployment(deployments);
  // Blocked and unauthorized gates never exercise the token, so they are read
  // separately once the evidence above and the configuration probe are out.
  const latestAttempt = latestCloudflareDeployment(deployments);

  if (latest?.status === 'deployed') {
    return {
      status:
        latest.environment === 'production'
          ? 'Deployed to Cloudflare Workers'
          : 'Token verified · preview published',
      tone: 'ok',
    };
  }
  if (latest?.status === 'ready-for-preview') {
    return { status: 'Token verified · release staged', tone: 'ok' };
  }
  if (latest?.status === 'pending') {
    return { status: 'Token verified · preview check pending', tone: 'pending' };
  }
  if (latest?.status === 'failed') {
    return { status: 'Gate rejected the token', tone: 'bad' };
  }
  if (tokenProbe?.verified) {
    return { status: 'Token verified · no publish attempt yet', tone: 'ok' };
  }
  if (tokenProbe) {
    return { status: 'Gate rejected the token', tone: 'bad' };
  }
  if (cloudflareConfigured === null) {
    return { status: 'Server deploy status unavailable', tone: 'pending' };
  }
  if (!cloudflareConfigured) {
    return {
      status: 'Blocked: CLOUDFLARE_API_TOKEN not configured',
      tone: 'bad',
    };
  }
  if (latestAttempt?.status === 'blocked-missing-credentials') {
    return { status: 'Blocked: token not configured', tone: 'bad' };
  }
  if (latestAttempt?.status === 'awaiting-authorization') {
    return { status: 'Awaiting production authorization', tone: 'pending' };
  }
  return { status: 'No token attempt yet', tone: 'pending' };
}
