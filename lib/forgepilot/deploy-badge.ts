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
export function latestTokenDeployment(
  deployments: DeploymentRecord[]
): DeploymentRecord | undefined {
  return [...deployments]
    .filter(
      (deployment) =>
        deployment.provider === 'Cloudflare Workers' &&
        (deployment.status === 'deployed' ||
          deployment.status === 'ready-for-preview' ||
          deployment.status === 'failed')
    )
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
}

/**
 * A recorded publish that reached Cloudflare outweighs the configuration
 * probe, so the ledger proves the token even when the server-side environment
 * is unreadable; configuration only decides the wording before any attempt.
 */
export function resolveTokenBadge(
  deployments: DeploymentRecord[],
  cloudflareConfigured: boolean
): TokenBadgeState {
  const latest = latestTokenDeployment(deployments);

  if (latest?.status === 'ready-for-preview' || latest?.status === 'deployed') {
    return { label: 'Token Verified', tone: 'verified', detail: latest.notes };
  }
  if (latest?.status === 'failed') {
    return { label: 'Token Rejected', tone: 'rejected', detail: latest.notes };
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
