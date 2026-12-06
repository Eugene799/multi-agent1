import { PLATFORM_CONFIG } from './config';
import { describeCloudflareError } from './cloudflare-errors';

export type DeploymentProvider = 'Cloudflare Workers';

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
export const CLOUDFLARE_WORKER_NAME = PLATFORM_CONFIG.deployWorkerName;

type Env = Record<string, string | undefined>;

function cleanSecret(value?: string): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^MY_/i.test(trimmed)) return '';
  if (/^your[-_ ]/i.test(trimmed)) return '';
  return trimmed;
}

export interface CloudflareCredentials {
  token: string;
  accountId: string;
  configured: boolean;
  variableName: string;
}

export function resolveCloudflareCredentials(
  env: Env = process.env
): CloudflareCredentials {
  const candidates: Array<[string, string]> = [
    ['CLOUDFLARE_API_TOKEN', cleanSecret(env.CLOUDFLARE_API_TOKEN)],
    ['CF_API_TOKEN', cleanSecret(env.CF_API_TOKEN)],
  ];
  const match = candidates.find(([, value]) => Boolean(value));

  return {
    token: match ? match[1] : '',
    accountId: cleanSecret(env.CLOUDFLARE_ACCOUNT_ID),
    configured: Boolean(match),
    variableName: match ? match[0] : 'CLOUDFLARE_API_TOKEN',
  };
}

export interface ProviderCredentials {
  provider: DeploymentProvider;
  variableName: string;
  token: string;
  endpoint: string;
  accountId: string;
  configured: boolean;
}

export function resolveProviderCredentials(
  provider: DeploymentProvider = 'Cloudflare Workers',
  env: Env = process.env
): ProviderCredentials {
  const cloudflare = resolveCloudflareCredentials(env);
  return {
    provider,
    variableName: cloudflare.variableName,
    token: cloudflare.token,
    endpoint: CLOUDFLARE_API_BASE,
    accountId: cloudflare.accountId,
    configured: cloudflare.configured,
  };
}

/**
 * An account-owned token (`cfat_…`) is only accepted at the account endpoint;
 * the user endpoint answers 401 "Invalid API Token" for it. Without an account
 * id the user endpoint is the only one that can be called.
 */
export function buildCloudflareTokenVerifyUrl(accountId = ''): string {
  return accountId
    ? `${CLOUDFLARE_API_BASE}/accounts/${accountId}/tokens/verify`
    : `${CLOUDFLARE_API_BASE}/user/tokens/verify`;
}

export interface CloudflareVerification {
  verified: boolean;
  detail: string;
}

async function verifyAt(
  url: string,
  endpoint: 'account' | 'user',
  token: string,
  accountId: string,
  fetchImpl: typeof fetch
): Promise<CloudflareVerification> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: 'no-store',
    });

    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: { id?: string; status?: string };
      errors?: Array<{ code?: number; message?: string }>;
    } | null;

    if (!res.ok || !data?.success) {
      const reason = describeCloudflareError(data?.errors, res.status);
      return {
        verified: false,
        detail: `Cloudflare API rejected the token at the ${endpoint} endpoint: ${reason}`,
      };
    }

    const status = data.result?.status || 'unknown';
    if (status !== 'active') {
      return {
        verified: false,
        detail: `Cloudflare API token is not active (status: ${status})`,
      };
    }

    return {
      verified: true,
      detail: accountId
        ? `Cloudflare API token verified at the ${endpoint} endpoint (status: active) for account ${accountId}.`
        : `Cloudflare API token verified at the ${endpoint} endpoint (status: active).`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return {
      verified: false,
      detail: `Cloudflare API verification failed: ${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Proves the stored Cloudflare API token against the read-only token-verify
 * endpoint. With an account id the account endpoint is used, which is the only
 * one that accepts an account-owned token; a token it rejects is retried once at
 * the user endpoint so a user token still verifies. Returns verified=false with
 * a human-readable detail on any failure.
 */
export async function verifyCloudflareToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch = fetch
): Promise<CloudflareVerification> {
  const attempts: Array<{ url: string; endpoint: 'account' | 'user' }> = [
    { url: buildCloudflareTokenVerifyUrl(accountId), endpoint: accountId ? 'account' : 'user' },
  ];
  if (accountId) {
    attempts.push({ url: buildCloudflareTokenVerifyUrl(), endpoint: 'user' });
  }

  let failure: CloudflareVerification | null = null;
  for (const attempt of attempts) {
    const result = await verifyAt(
      attempt.url,
      attempt.endpoint,
      token,
      accountId,
      fetchImpl
    );
    if (result.verified) return result;
    // Keep the first failure: it comes from the endpoint that should have
    // accepted this token, so its reason is the one worth reporting.
    failure = failure ?? result;
  }

  return failure as CloudflareVerification;
}

const TOKEN_VERIFY_CACHE_TTL_MS = 60_000;

let tokenVerifyCache: {
  accountId: string;
  token: string;
  expiresAt: number;
  verification: CloudflareVerification;
} | null = null;

/**
 * Reuses a token verification for a short window, so a signed-in visitor
 * mounting the Deployment and Settings views costs at most one Cloudflare call
 * instead of one live call (and up to an 8 s network wait) per mount.
 */
export async function verifyCloudflareTokenCached(
  token: string,
  accountId: string,
  now: number = Date.now()
): Promise<CloudflareVerification> {
  if (
    tokenVerifyCache &&
    tokenVerifyCache.accountId === accountId &&
    tokenVerifyCache.token === token &&
    tokenVerifyCache.expiresAt > now
  ) {
    return tokenVerifyCache.verification;
  }
  const verification = await verifyCloudflareToken(token, accountId);
  tokenVerifyCache = {
    accountId,
    token,
    expiresAt: now + TOKEN_VERIFY_CACHE_TTL_MS,
    verification,
  };
  return verification;
}

export function resetCloudflareTokenVerifyCacheForTests(): void {
  tokenVerifyCache = null;
}
