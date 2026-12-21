import { cleanEnvValue, loadAccountEnvironment } from './account-email';
import { accountEmailClientIp } from './account-rate-limit';
import { logWarn } from './logger';
import { TURNSTILE_ACTIONS, type TurnstileAction } from './turnstile-actions';

export { TURNSTILE_ACTIONS, type TurnstileAction } from './turnstile-actions';

export const TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5_000;

const TURNSTILE_TEST_SECRET_KEYS = new Set([
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
]);

export type TurnstileCheckResult =
  | { ok: true }
  | {
      ok: false;
      status: number;
      code:
        | 'turnstile_required'
        | 'turnstile_failed'
        | 'turnstile_not_configured'
        | 'turnstile_unavailable';
      error: string;
    };

/** True when the request is served locally, where test and unset keys are allowed. */
function isLocalRequest(request: Request, nodeEnv: string | undefined): boolean {
  try {
    const hostname = new URL(request.url).hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    ) {
      return true;
    }
    return hostname === '0.0.0.0' && nodeEnv !== 'production';
  } catch {
    return false;
  }
}

/** The public site key, usable for the widget on the auth screen. */
export function turnstileSiteKey(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string {
  return cleanEnvValue(env.TURNSTILE_SITE_KEY) ?? cleanEnvValue(env.NEXT_PUBLIC_TURNSTILE_SITE_KEY) ?? '';
}

export interface TurnstileCheckInput {
  request: Request;
  token: unknown;
  action: TurnstileAction;
  env?: Record<string, string | undefined>;
  nodeEnv?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Validates a Turnstile token with Cloudflare before a route creates an account
 * or sends account email. Without a secret, local development, tests and local
 * previews skip the check while public production traffic is refused.
 */
export async function checkTurnstile(input: TurnstileCheckInput): Promise<TurnstileCheckResult> {
  const env = input.env ?? (await loadAccountEnvironment());
  const secret = cleanEnvValue(env.TURNSTILE_SECRET_KEY);
  const nodeEnv = input.nodeEnv ?? process.env.NODE_ENV;
  const local = isLocalRequest(input.request, nodeEnv);

  if (!secret) {
    if (nodeEnv === 'production' && !local) {
      logWarn('turnstile.not_configured', { action: input.action });
      return {
        ok: false,
        status: 503,
        code: 'turnstile_not_configured',
        error: 'Bot verification is not set up on this server yet. Please try again later.',
      };
    }
    return { ok: true };
  }

  if (TURNSTILE_TEST_SECRET_KEYS.has(secret) && !local) {
    logWarn('turnstile.test_secret_blocked', { action: input.action });
    return {
      ok: false,
      status: 503,
      code: 'turnstile_not_configured',
      error: 'Bot verification is not set up on this server yet. Please try again later.',
    };
  }

  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!token) {
    return {
      ok: false,
      status: 400,
      code: 'turnstile_required',
      error: 'Complete the bot check and try again.',
    };
  }
  if (token.length > 4096) {
    return {
      ok: false,
      status: 400,
      code: 'turnstile_failed',
      error: 'Bot check failed. Reload the page and try again.',
    };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMs = input.timeoutMs ?? TURNSTILE_TIMEOUT_MS;
  const fetchImpl = input.fetchImpl ?? fetch;
  const body = new URLSearchParams({ secret, response: token });
  const ip = accountEmailClientIp(input.request);
  if (ip !== 'local') body.set('remoteip', ip);

  const unavailable = (): TurnstileCheckResult => ({
    ok: false,
    status: 503,
    code: 'turnstile_unavailable',
    error: 'Could not complete the bot check. Please try again.',
  });

  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('the bot check timed out'));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

    const response = await Promise.race([
      fetchImpl(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: controller.signal,
      }),
      timedOut,
    ]);

    if (!response.ok) {
      logWarn('turnstile.verify_failed', {
        action: input.action,
        status: response.status,
      });
      return unavailable();
    }

    const raw = await Promise.race([response.text(), timedOut]);
    let result: { success?: unknown; action?: unknown; 'error-codes'?: unknown };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unavailable();
      result = parsed as { success?: unknown; action?: unknown; 'error-codes'?: unknown };
    } catch {
      logWarn('turnstile.invalid_response', { action: input.action });
      return unavailable();
    }

    if (result.success !== true) {
      const errors = Array.isArray(result['error-codes'])
        ? result['error-codes']
            .filter((code): code is string => typeof code === 'string')
            .slice(0, 5)
        : [];
      logWarn('turnstile.rejected', { action: input.action, errors });
      return {
        ok: false,
        status: 400,
        code: 'turnstile_failed',
        error: 'Bot check failed. Reload the page and try again.',
      };
    }

    if (result.action !== input.action) {
      logWarn('turnstile.action_mismatch', { action: input.action });
      return {
        ok: false,
        status: 400,
        code: 'turnstile_failed',
        error: 'Bot check failed. Reload the page and try again.',
      };
    }

    return { ok: true };
  } catch {
    logWarn('turnstile.verify_unavailable', {
      action: input.action,
      timeout: controller.signal.aborted,
    });
    return unavailable();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
