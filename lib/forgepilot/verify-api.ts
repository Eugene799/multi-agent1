import { LEGACY_WORKSPACE_ID } from './db';

export type VerifyAuthState = 'ok' | 'missing' | 'denied';

/**
 * The CI runner authenticates with a bearer token that is a Worker secret.
 * `missing` means the secret is not set, which is a setup problem, not a bad
 * password, so the route can explain it.
 */
export function verifyAuth(request: Request): VerifyAuthState {
  const token = process.env.FORGEPILOT_VERIFY_TOKEN?.trim();
  if (!token) return 'missing';
  return (request.headers.get('authorization') ?? '') === `Bearer ${token}` ? 'ok' : 'denied';
}

/** One run verifies a few builds, so a slow install cannot pass the job limit. */
export const DEFAULT_VERIFY_LIMIT = 3;
export const MAX_VERIFY_LIMIT = 10;

/** The runner may ask for fewer or more builds, within reason. */
export function verifyLimit(request: Request): number {
  const raw = new URL(request.url).searchParams.get('limit');
  const value = raw === null ? DEFAULT_VERIFY_LIMIT : Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return DEFAULT_VERIFY_LIMIT;
  return Math.min(Math.max(value, 1), MAX_VERIFY_LIMIT);
}

/** The runner may name a workspace; the single seeded workspace is the default. */
export function verifyWorkspace(request: Request): string {
  return request.headers.get('x-forgepilot-workspace') ?? LEGACY_WORKSPACE_ID;
}
