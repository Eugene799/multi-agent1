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

/** The runner may name a workspace; the single seeded workspace is the default. */
export function verifyWorkspace(request: Request): string {
  return request.headers.get('x-forgepilot-workspace') ?? LEGACY_WORKSPACE_ID;
}
