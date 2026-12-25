import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export type GithubEnv = Record<string, string | undefined>;

export const GITHUB_OAUTH_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_OAUTH_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_STATE_COOKIE = 'fp_github_oauth_state';
export const GITHUB_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const GITHUB_DEFAULT_SCOPE = 'repo';

export type GithubReturnTab = 'integrations' | 'deployment';

export interface GithubOAuthConfig {
  clientId: string;
  clientSecret: string;
  tokenSecret: string;
  scope: string;
}

export interface GithubOAuthState {
  nonce: string;
  userId: string;
  workspaceId: string;
  returnTo: GithubReturnTab;
  expiresAt: number;
}

export interface GithubTokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scopes: string[];
}

export interface GithubUser {
  id: string;
  login: string;
}

export class GithubOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubOAuthError';
  }
}

export async function getGithubEnvironment(): Promise<GithubEnv> {
  try {
    const context = await getCloudflareContext({ async: true });
    return { ...process.env, ...context.env } as GithubEnv;
  } catch {
    return process.env;
  }
}

function cleanValue(value: string | undefined): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^MY_/i.test(trimmed)) return '';
  if (/^your[-_ ]/i.test(trimmed)) return '';
  if (/^placeholder/i.test(trimmed)) return '';
  return trimmed;
}

function firstValue(env: GithubEnv, names: string[]): string {
  for (const name of names) {
    const value = cleanValue(env[name]);
    if (value) return value;
  }
  return '';
}

export function resolveGithubOAuthConfig(
  env: GithubEnv = process.env
): GithubOAuthConfig | null {
  // Reuse the live GitHub OAuth app. The first names are the preferred ones;
  // the shorter names are the common GitHub OAuth app defaults.
  const clientId = firstValue(env, ['GITHUB_OAUTH_CLIENT_ID', 'GITHUB_CLIENT_ID']);
  const clientSecret = firstValue(env, [
    'GITHUB_OAUTH_CLIENT_SECRET',
    'GITHUB_CLIENT_SECRET',
  ]);
  if (!clientId || !clientSecret) return null;

  const rawKey = cleanValue(env.FORGEPILOT_TOKEN_KEY);
  // If no separate key is set, derive one from the OAuth client secret. That
  // keeps the existing live connection working without another required secret.
  const tokenSecret = rawKey || `github-oauth-client-secret:${clientSecret}`;
  const scopeRaw = cleanValue(env.GITHUB_OAUTH_SCOPE);
  const scope = scopeRaw || GITHUB_DEFAULT_SCOPE;
  return { clientId, clientSecret, tokenSecret, scope };
}

function isValidPublicUrl(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
  );
}

function cleanUrl(value: string | undefined): URL | null {
  const raw = cleanValue(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return isValidPublicUrl(url) ? url : null;
  } catch {
    return null;
  }
}

export function resolveGithubAppOrigin(env: GithubEnv, requestUrl: string): string {
  const configured = cleanUrl(env.APP_URL);
  if (configured) return configured.origin;
  try {
    return new URL(requestUrl).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

export function resolveGithubCallbackUrl(
  env: GithubEnv,
  requestUrl: string
): string {
  const explicit = cleanUrl(env.GITHUB_OAUTH_CALLBACK_URL);
  if (explicit) return explicit.toString();
  return new URL('/api/github/oauth/callback', resolveGithubAppOrigin(env, requestUrl)).toString();
}

function tokenKey(tokenSecret: string): Buffer {
  return createHash('sha256')
    .update('forgepilot:github-token:v1\0')
    .update(tokenSecret)
    .digest();
}

export function encryptGithubSecret(value: string, tokenSecret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(tokenSecret), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptGithubSecret(payload: string, tokenSecret: string): string {
  const [version, ivRaw, tagRaw, ciphertextRaw] = payload.split('.');
  if (version !== 'v1' || !ivRaw || !tagRaw || !ciphertextRaw) {
    throw new Error('Unsupported encrypted token format.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    tokenKey(tokenSecret),
    Buffer.from(ivRaw, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextRaw, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

function stateSignature(encoded: string, tokenSecret: string): Buffer {
  return createHmac('sha256', tokenKey(tokenSecret)).update(encoded).digest();
}

export function createGithubOAuthState(
  params: {
    userId: string;
    workspaceId: string;
    returnTo: GithubReturnTab;
  },
  tokenSecret: string,
  now: number = Date.now()
): string {
  const payload: GithubOAuthState = {
    nonce: randomBytes(18).toString('base64url'),
    userId: params.userId,
    workspaceId: params.workspaceId,
    returnTo: params.returnTo === 'deployment' ? 'deployment' : 'integrations',
    expiresAt: now + GITHUB_OAUTH_STATE_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${stateSignature(encoded, tokenSecret).toString('base64url')}`;
}

export function verifyGithubOAuthState(
  state: string,
  tokenSecret: string,
  expected: { userId: string; workspaceId: string },
  now: number = Date.now()
): GithubOAuthState | null {
  const [encoded, signature, extra] = state.split('.');
  if (!encoded || !signature || extra) return null;
  const expectedSig = stateSignature(encoded, tokenSecret);
  let received: Buffer;
  try {
    received = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (received.length !== expectedSig.length || !timingSafeEqual(received, expectedSig)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<GithubOAuthState>;
    if (
      typeof parsed.nonce !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.workspaceId !== 'string' ||
      (parsed.returnTo !== 'integrations' && parsed.returnTo !== 'deployment') ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt <= now ||
      parsed.userId !== expected.userId ||
      parsed.workspaceId !== expected.workspaceId
    ) {
      return null;
    }
    return parsed as GithubOAuthState;
  } catch {
    return null;
  }
}

export function equalGithubState(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export function buildGithubAuthorizeUrl(
  config: GithubOAuthConfig,
  redirectUri: string,
  state: string
): string {
  const url = new URL(GITHUB_OAUTH_AUTHORIZE_URL);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', config.scope);
  url.searchParams.set('state', state);
  return url.toString();
}

export function githubApiHeaders(token: string, hasBody = false): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ForgePilot',
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

function parseScopes(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseTokenResponse(
  body: Record<string, unknown>,
  now: number = Date.now()
): GithubTokenResponse {
  if (typeof body.error === 'string') {
    const detail =
      typeof body.error_description === 'string' ? body.error_description : body.error;
    throw new GithubOAuthError(`GitHub sign-in failed: ${detail}`);
  }
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  if (!accessToken) {
    throw new GithubOAuthError('GitHub did not return an access token.');
  }
  const refreshToken =
    typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined;
  const expiresIn = Number(body.expires_in);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(now + expiresIn * 1000).toISOString()
      : undefined;
  return {
    accessToken,
    refreshToken,
    expiresAt,
    scopes: parseScopes(body.scope),
  };
}

async function postTokenRequest(
  params: Record<string, string>,
  fetchImpl: typeof fetch,
  now: number = Date.now()
): Promise<GithubTokenResponse> {
  const body = new URLSearchParams(params);
  let response: Response;
  try {
    response = await fetchImpl(GITHUB_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'ForgePilot',
      },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new GithubOAuthError('Could not reach GitHub. Check the connection and try again.');
  }
  const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const message =
      typeof parsed?.error_description === 'string'
        ? parsed.error_description
        : `GitHub token exchange failed (HTTP ${response.status}).`;
    throw new GithubOAuthError(message);
  }
  return parseTokenResponse(parsed ?? {}, now);
}

export async function exchangeGithubCode(params: {
  config: GithubOAuthConfig;
  code: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<GithubTokenResponse> {
  return postTokenRequest(
    {
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
    },
    params.fetchImpl ?? fetch,
    params.now
  );
}

export async function refreshGithubAccessToken(params: {
  config: GithubOAuthConfig;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GithubTokenResponse> {
  return postTokenRequest(
    {
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: params.refreshToken,
    },
    params.fetchImpl ?? fetch
  );
}

export async function fetchGithubUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<GithubUser> {
  let response: Response;
  try {
    response = await fetchImpl(`${GITHUB_API_BASE}/user`, {
      headers: githubApiHeaders(accessToken),
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new GithubOAuthError('Could not reach GitHub to read your profile.');
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new GithubOAuthError(
      response.status === 401
        ? 'GitHub rejected the returned access token.'
        : `GitHub profile read failed (HTTP ${response.status}).`
    );
  }
  const id = body?.id;
  const login = body?.login;
  if ((typeof id !== 'number' && typeof id !== 'string') || typeof login !== 'string' || !login) {
    throw new GithubOAuthError('GitHub returned an incomplete user profile.');
  }
  return {
    id: String(id),
    login,
  };
}

/**
 * Best-effort token revoke. A failed revoke at GitHub never blocks removing the
 * local encrypted copy.
 */
export async function revokeGithubToken(params: {
  accessToken: string;
  config: GithubOAuthConfig;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const credentials = Buffer.from(
      `${params.config.clientId}:${params.config.clientSecret}`,
      'utf8'
    ).toString('base64');
    const response = await fetchImpl(
      `${GITHUB_API_BASE}/applications/${encodeURIComponent(params.config.clientId)}/token`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Basic ${credentials}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ForgePilot',
        },
        body: JSON.stringify({ access_token: params.accessToken }),
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
      }
    );
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}
