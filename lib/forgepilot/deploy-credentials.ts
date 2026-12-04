import { PLATFORM_CONFIG } from './config';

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

export function buildCloudflareTokenVerifyUrl(): string {
  return `${CLOUDFLARE_API_BASE}/user/tokens/verify`;
}

export interface CloudflareVerification {
  verified: boolean;
  detail: string;
}

/**
 * Proves the stored Cloudflare API token against the read-only token-verify endpoint.
 * Returns verified=false with a human-readable detail on any failure.
 */
export async function verifyCloudflareToken(
  token: string,
  accountId: string,
  fetchImpl: typeof fetch = fetch
): Promise<CloudflareVerification> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(buildCloudflareTokenVerifyUrl(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: 'no-store',
    });

    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: { id?: string; status?: string };
      errors?: Array<{ message?: string }>;
    } | null;

    if (!res.ok || !data?.success) {
      const reason =
        data?.errors?.[0]?.message || `HTTP ${res.status}`;
      return {
        verified: false,
        detail: `Cloudflare API rejected the token: ${reason}`,
      };
    }

    const status = data.result?.status || 'unknown';
    if (status !== 'active') {
      return {
        verified: false,
        detail: `Cloudflare API token is not active (status: ${status})`,
      };
    }

    const scope = accountId
      ? ` Account scope ${accountId} is configured but was not exercised by this check.`
      : ' No account id is configured.';
    return {
      verified: true,
      detail: `Cloudflare API token verified (status: active).${scope}`,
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
