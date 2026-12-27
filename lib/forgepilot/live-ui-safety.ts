import {
  LIVE_UI_AGENT_ERROR_MESSAGE,
  LIVE_UI_USER,
  buildLiveUiWorkspace,
} from './live-ui-check';

/**
 * Security-critical browser route rules for the optional live UI check.
 * scripts/live-ui-check.ts asks these rules before it lets any request leave
 * the browser, and uses evaluateLiveUiSafety for the final safety verdict.
 */

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type LiveUiRouteDecision =
  | { kind: 'mock'; status: number; body: unknown; label: string; write: boolean }
  | { kind: 'drop'; status: number; reason: string }
  | { kind: 'block'; status: number; reason: string; write: boolean }
  | { kind: 'allow' };

function mockResponse(
  status: number,
  body: unknown,
  label: string,
  write: boolean
): LiveUiRouteDecision {
  return { kind: 'mock', status, body, label, write };
}

/**
 * Decides what the browser does with a request. Only read requests can pass
 * through to the site; every API call or write request is answered or stopped
 * in the browser.
 */
export function decideLiveUiRoute(
  method: string,
  url: URL,
  baseOrigin: string
): LiveUiRouteDecision {
  const upper = method.toUpperCase();
  const read = READ_METHODS.has(upper);

  if (url.origin === baseOrigin) {
    // Cloudflare Web Analytics posts its page-view beacon to /cdn-cgi/rum.
    // Drop it in the browser so the check sends no telemetry to production.
    if (url.pathname === '/cdn-cgi/rum') {
      return { kind: 'drop', status: 204, reason: `${upper} /cdn-cgi/rum telemetry beacon` };
    }
    if (url.pathname === '/api/auth/me' && upper === 'GET') {
      return mockResponse(401, { error: 'Not signed in.' }, 'GET /api/auth/me', false);
    }
    if (url.pathname === '/api/auth/login' && upper === 'POST') {
      return mockResponse(200, { user: LIVE_UI_USER }, 'POST /api/auth/login', true);
    }
    if (url.pathname === '/api/projects' && upper === 'GET') {
      return mockResponse(200, buildLiveUiWorkspace(), 'GET /api/projects', false);
    }
    if (url.pathname === '/api/projects' && upper === 'POST') {
      return mockResponse(200, { ok: true, updatedAt: '2026-01-01T00:00:00.000Z' }, 'POST /api/projects', true);
    }
    if (url.pathname === '/api/agents/execute' && upper === 'POST') {
      return mockResponse(
        503,
        { error: { message: LIVE_UI_AGENT_ERROR_MESSAGE } },
        'POST /api/agents/execute',
        true
      );
    }
    if (url.pathname.startsWith('/api/')) {
      return {
        kind: 'block',
        status: read ? 404 : 403,
        write: !read,
        reason: `${upper} ${url.pathname} is not mocked`,
      };
    }
    if (read) return { kind: 'allow' };
    return {
      kind: 'block',
      status: 403,
      write: true,
      reason: `${upper} ${url.pathname} is not a read request`,
    };
  }

  if (read) return { kind: 'allow' };
  return {
    kind: 'block',
    status: 403,
    write: true,
    reason: `${upper} ${url.origin}${url.pathname} is not a read request`,
  };
}

export interface LiveUiNetworkAudit {
  mockedWrites: number;
  agentExecuteMocks: number;
  blockedReads: string[];
  blockedWrites: string[];
  droppedTelemetry: string[];
  blockedWebSockets: string[];
}

export interface LiveUiSafetyVerdict {
  ok: boolean;
  detail: string;
}

/** One fake sign-in plus one mocked agent failure per Agents notice. */
export const REQUIRED_AGENT_EXECUTE_MOCKS = 2;
export const REQUIRED_MOCKED_WRITES = 1 + REQUIRED_AGENT_EXECUTE_MOCKS;

/** Turns the route audit into the PASS/FAIL verdict for the safety check. */
export function evaluateLiveUiSafety(audit: LiveUiNetworkAudit): LiveUiSafetyVerdict {
  const blockedWrites = [...new Set(audit.blockedWrites)];
  if (blockedWrites.length > 0) {
    return {
      ok: false,
      detail: `Unexpected write request(s) were stopped in the browser: ${blockedWrites.join('; ')}`,
    };
  }
  if (
    audit.mockedWrites < REQUIRED_MOCKED_WRITES ||
    audit.agentExecuteMocks < REQUIRED_AGENT_EXECUTE_MOCKS
  ) {
    return {
      ok: false,
      detail: `Expected browser-only writes were not observed (mocked writes: ${audit.mockedWrites}, agent execute mocks: ${audit.agentExecuteMocks}).`,
    };
  }

  const blockedReads = [...new Set(audit.blockedReads)];
  const droppedTelemetry = [...new Set(audit.droppedTelemetry)];
  const blockedWebSockets = [...new Set(audit.blockedWebSockets)];
  const notes: string[] = [];
  if (blockedReads.length > 0) {
    notes.push(`${blockedReads.length} unmocked API read(s) were blocked in the browser.`);
  }
  if (droppedTelemetry.length > 0) {
    notes.push(`Dropped ${droppedTelemetry.length} telemetry beacon request(s) in the browser.`);
  }
  if (blockedWebSockets.length > 0) {
    notes.push(`Blocked ${blockedWebSockets.length} WebSocket connection(s) in the browser.`);
  }
  return {
    ok: true,
    detail:
      `${audit.mockedWrites} write request(s) were answered by browser mocks; ` +
      `0 write requests left the browser.${notes.length > 0 ? ` ${notes.join(' ')}` : ''}`,
  };
}
