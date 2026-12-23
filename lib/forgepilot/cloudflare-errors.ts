export interface CloudflareApiError {
  code?: number;
  message?: string;
}

/**
 * Cloudflare's error messages name the symptom, not the fix. The codes met on
 * this path each have one obvious next step, so the deploy surfaces the step
 * next to the message instead of leaving a bare "Invalid API Token" that sends
 * the operator looking at the wrong thing.
 */
const GUIDANCE: Record<number, string> = {
  1000:
    'Cloudflare did not accept this token at this endpoint. An account-owned token (cfat_…) is only accepted at /accounts/{id}/tokens/verify, so check CLOUDFLARE_ACCOUNT_ID matches the token\'s account, then reissue the token with Workers Scripts: Edit if it is revoked.',
  10000:
    'Cloudflare could not authenticate the request at all. Store the token secret itself (not its id) as CLOUDFLARE_API_TOKEN, and make sure it is scoped to the account in CLOUDFLARE_ACCOUNT_ID.',
  10007:
    'This account has no workers.dev subdomain yet, so a published Worker has no address. Register one under Cloudflare → Workers & Pages → Your subdomain, then retry.',
  10032:
    'Cloudflare has no workers.dev subdomain registered for this account. Create one under Cloudflare → Workers & Pages → Your subdomain, then retry.',
  10031:
    'That workers.dev subdomain is unavailable. Choose a different one under Cloudflare → Workers & Pages → Your subdomain, then retry.',
  9109:
    'The token is missing a permission this call needs. Add Workers Scripts: Edit (and Account Settings: Read) to the token, then retry. Custom web addresses also need Zone: Read, Zone: Edit and SSL and Certificates: Read. CNAME web addresses also need DNS: Edit, Workers Routes: Edit and SSL and Certificates: Edit.',
  100116:
    'This web address is already attached to another Worker. Disconnect it there first, or use another address.',
  1049:
    'Cloudflare did not accept this as a registered domain. Enter the root domain you own, such as example.com, then retry.',
  1061:
    'This domain already exists on a Cloudflare account. Move it to this account first, or use a domain that is not on another account.',
  1099:
    'Cloudflare did not accept this as a registered domain. Enter the root domain you own, such as example.com, not a subdomain.',
};

export function cloudflareErrorGuidance(code: number | undefined): string | undefined {
  return code === undefined ? undefined : GUIDANCE[code];
}

/**
 * The message plus its next step, so a failure says what to change. Falls back
 * to the HTTP status when Cloudflare sent no message at all.
 */
export function describeCloudflareError(
  errors: CloudflareApiError[] | undefined,
  status: number
): string {
  const first = errors?.[0];
  const message = first?.message || `HTTP ${status}`;
  const guidance = cloudflareErrorGuidance(first?.code);
  return guidance ? `${message} ${guidance}` : message;
}

export type CloudflareAuthIssue = 'invalid_token' | 'missing_permission' | null;

/**
 * Tells a rejected token apart from a valid token that lacks a permission.
 * Cloudflare uses code 9109 for both, so the message decides between them.
 */
export function classifyCloudflareAuthIssue(
  errors: CloudflareApiError[] | undefined,
  status: number
): CloudflareAuthIssue {
  const first = errors?.[0];
  const message = (first?.message ?? '').toLowerCase();
  if (/invalid (api )?token|invalid access token|authentication error|unauthenticated/.test(message)) {
    return 'invalid_token';
  }
  if (/unauthori[sz]ed|no access|permission|forbidden/.test(message)) {
    return 'missing_permission';
  }
  if (first?.code === 1000 || first?.code === 10000 || status === 401) return 'invalid_token';
  if (first?.code === 9109 || status === 403) return 'missing_permission';
  return null;
}

const COMPOSIO_RECONNECT_GUIDANCE =
  'Click Reconnect Cloudflare and enter a new token that includes Workers Scripts: Edit and Account Settings: Read, then retry.';

/**
 * Explains an account-connected Cloudflare token failure in member terms.
 * The member fixes this by reconnecting, so the guidance names that step and
 * never tells them to change server environment variables.
 */
export function describeComposioCloudflareError(
  errors: CloudflareApiError[] | undefined,
  status: number,
  requestLabel: string
): string {
  const first = errors?.[0];
  const message = first?.message?.trim() || '';
  const detail = message || `HTTP ${status}`;
  const issue = classifyCloudflareAuthIssue(errors, status);
  if (issue === 'invalid_token') {
    return `Cloudflare rejected the connected API token during ${requestLabel}: ${detail}. The token may be revoked or expired. ${COMPOSIO_RECONNECT_GUIDANCE}`;
  }
  if (issue === 'missing_permission') {
    const said = message
      ? ` Cloudflare said: ${message} (HTTP ${status}).`
      : ` (HTTP ${status}).`;
    return `Cloudflare rejected the ${requestLabel} because the connected API token lacks a needed permission. ${COMPOSIO_RECONNECT_GUIDANCE}${said}`;
  }
  return describeCloudflareError(errors, status);
}
