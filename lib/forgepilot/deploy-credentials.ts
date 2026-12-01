export type DeploymentProvider =
  | 'Server4Agent MCP'
  | 'Cloud Run'
  | 'Vercel'
  | 'Docker Self-Hosted';

export const SERVER4AGENT_MCP_ENDPOINT = 'https://mcp.server4agent.com';

type Env = Record<string, string | undefined>;

function cleanSecret(value?: string): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^MY_/i.test(trimmed)) return '';
  if (/^your[-_ ]/i.test(trimmed)) return '';
  return trimmed;
}

export interface ProviderCredentials {
  provider: DeploymentProvider;
  variableName: string;
  token: string;
  endpoint: string;
  configured: boolean;
}

export function resolveServer4AgentCredentials(
  env: Env = process.env
): ProviderCredentials {
  const rawDeployToken = cleanSecret(env.DEPLOYMENT_PROVIDER_TOKEN);
  const rawServer4AgentKey = cleanSecret(env.SERVER4AGENT_API_KEY);
  const rawMcpUrl = (env.SERVER4AGENT_MCP_URL || '').trim();

  // A token pasted into SERVER4AGENT_MCP_URL is used as the token; the endpoint stays the default.
  const mcpUrlLooksLikeHttp = /^https?:\/\//i.test(rawMcpUrl);
  const fallbackTokenFromUrl =
    !mcpUrlLooksLikeHttp && rawMcpUrl.length >= 8 ? rawMcpUrl : '';

  const token = rawDeployToken || rawServer4AgentKey || fallbackTokenFromUrl;

  return {
    provider: 'Server4Agent MCP',
    variableName: rawDeployToken
      ? 'DEPLOYMENT_PROVIDER_TOKEN'
      : rawServer4AgentKey
        ? 'SERVER4AGENT_API_KEY'
        : fallbackTokenFromUrl
          ? 'SERVER4AGENT_MCP_URL'
          : 'DEPLOYMENT_PROVIDER_TOKEN',
    token,
    endpoint: mcpUrlLooksLikeHttp ? rawMcpUrl : SERVER4AGENT_MCP_ENDPOINT,
    configured: Boolean(token),
  };
}

export interface VercelCredentials {
  token: string;
  teamId: string;
  configured: boolean;
  variableName: string;
}

export function resolveVercelCredentials(env: Env = process.env): VercelCredentials {
  const candidates: Array<[string, string]> = [
    ['VERCEL_TOKEN', cleanSecret(env.VERCEL_TOKEN)],
    ['VERCEL_API_TOKEN', cleanSecret(env.VERCEL_API_TOKEN)],
    ['VERCEL_ACCESS_TOKEN', cleanSecret(env.VERCEL_ACCESS_TOKEN)],
  ];
  const match = candidates.find(([, value]) => Boolean(value));

  return {
    token: match ? match[1] : '',
    teamId: cleanSecret(env.VERCEL_TEAM_ID) || cleanSecret(env.VERCEL_ORG_ID),
    configured: Boolean(match),
    variableName: match ? match[0] : 'VERCEL_TOKEN',
  };
}

export function resolveProviderCredentials(
  provider: DeploymentProvider,
  env: Env = process.env
): ProviderCredentials {
  if (provider === 'Vercel') {
    const vercel = resolveVercelCredentials(env);
    return {
      provider,
      variableName: vercel.variableName,
      token: vercel.token,
      endpoint: 'https://api.vercel.com',
      configured: vercel.configured,
    };
  }

  return resolveServer4AgentCredentials(env);
}

export function buildVercelUserUrl(teamId: string): string {
  const url = new URL('https://api.vercel.com/v2/user');
  if (teamId) url.searchParams.set('teamId', teamId);
  return url.toString();
}

export interface VercelVerification {
  verified: boolean;
  detail: string;
}

/**
 * Proves the stored Vercel token against the read-only /v2/user endpoint.
 * Returns verified=false with a human-readable detail on any failure.
 */
export async function verifyVercelToken(
  token: string,
  teamId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VercelVerification> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(buildVercelUserUrl(teamId), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      cache: 'no-store',
    });

    if (!res.ok) {
      return {
        verified: false,
        detail: `Vercel API rejected the token with HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as {
      user?: { username?: string; email?: string };
    };
    const who =
      data.user?.username || data.user?.email || 'authenticated account';
    const scope = teamId ? ` (team ${teamId})` : '';
    return {
      verified: true,
      detail: `Vercel API token verified for ${who}${scope}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return {
      verified: false,
      detail: `Vercel API verification failed: ${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
