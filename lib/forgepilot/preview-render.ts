import { CLOUDFLARE_API_BASE } from './deploy-credentials';
import { describeCloudflareError } from './cloudflare-errors';

// Browser Run bills the time a session stays open, not the request, so the call
// asks for the shortest keep-alive Cloudflare allows and closes the session
// itself as soon as the evidence is in.
const KEEP_ALIVE_MS = 10_000;
const SCRIPT_TIMEOUT_MS = 25_000;
const PAGE_LOAD_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 40_000;

/**
 * What a browser saw after running the published app. The styling counts are
 * evidence for the record, not a verdict: a page can be styled by inline styles
 * or by class names put together at runtime, so what the stylesheet matched says
 * how far its rules reached, not whether the page looks right.
 */
export interface RenderedPreview {
  /** False when Browser Run was not reached or returned no page evidence. */
  ran: boolean;
  /** Why the check could not run; set only when `ran` is false. */
  reason?: string;
  /** Elements the app mounted inside `#root`. */
  rootElements: number;
  /** What `#root` says when it mounted nothing — the preview's own error text. */
  rootText: string;
  /** Page-facing style rules the browser read; universal resets excluded. */
  rules: number;
  /** Of those, the rules that matched at least one rendered element. */
  matchedRules: number;
  /** Universal resets, which match every page and so count for nothing. */
  blanketRules: number;
}

export interface RenderCredentials {
  token: string;
  accountId: string;
}

export type BrowserScriptResult =
  | { ok: true; result: unknown }
  | { ok: false; reason: string };

interface RuleEvidence {
  rules: number;
  matched: number;
  blanket: number;
}

interface StyleSheetLike {
  cssRules: ArrayLike<unknown>;
}

interface ElementQuery {
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

/**
 * Counts the stylesheet's page-facing rules and how many reached what the app
 * rendered. Universal resets are counted apart: `*`, `*::before` and `:root`
 * match any page, used or not, so counting them would overstate how much of the
 * sheet styles the app. A selector this cannot tell apart is treated as a
 * reset, which can only make the count smaller.
 *
 * It runs inside the page, so the probe ships it as source: the tests cover the
 * function the browser executes, and it has to stay self-contained.
 */
export function countRuleMatches(
  sheets: ArrayLike<StyleSheetLike>,
  root: ElementQuery
): RuleEvidence {
  const isBlanket = (selector: string): boolean => {
    const rest = selector.replace(/::?[a-z-]+(?:\([^)]*\))?/gi, '');
    return rest === '' || rest === '*';
  };
  const evidence: RuleEvidence = { rules: 0, matched: 0, blanket: 0 };
  for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
    let list: ArrayLike<unknown>;
    try {
      list = sheets[sheetIndex].cssRules;
    } catch (error) {
      // A sheet the browser refuses to expose cannot be counted either way.
      continue;
    }
    for (let ruleIndex = 0; ruleIndex < list.length; ruleIndex += 1) {
      const rule = list[ruleIndex] as { selectorText?: string } | null;
      // At-rules carry no selector of their own, so they are not style rules.
      const selector = rule && rule.selectorText;
      if (!selector) continue;
      if (selector.split(',').every((part) => isBlanket(part.trim()))) {
        evidence.blanket += 1;
        continue;
      }
      evidence.rules += 1;
      try {
        if (root.querySelectorAll(selector).length > 0) evidence.matched += 1;
      } catch (error) {
        // A selector the browser rejects proves nothing about the page.
      }
    }
  }
  return evidence;
}

/**
 * A Cloudflare Playwright script. It loads the published page, then asks the
 * browser what it built: the elements inside `#root` and how many of the
 * stylesheet's page-facing rules match them. Both are read from the live DOM, so
 * they say something the served bytes cannot — that the script ran and the CSS
 * reached the elements it rendered.
 */
export function renderProbeCode(url: string): string {
  return `async ({ page }) => {
  await page.goto(${JSON.stringify(url)}, { waitUntil: 'load', timeout: ${PAGE_LOAD_TIMEOUT_MS} });
  // Playwright sends only this callback's source to the page, so the counting
  // is defined inside it as source: the page runs the function the tests cover
  // and cannot see this script's scope.
  return await page.evaluate(() => {
    const countRuleMatches = ${countRuleMatches.toString()};
    const root = document.getElementById('root');
    if (!root) return { elements: 0, text: '', rules: 0, matched: 0, blanket: 0 };
    const counted = countRuleMatches(Array.from(document.styleSheets), root);
    return {
      elements: root.querySelectorAll('*').length,
      text: root.textContent ? root.textContent.trim().slice(0, 200) : '',
      rules: counted.rules,
      matched: counted.matched,
      blanket: counted.blanket,
    };
  });
}`;
}

interface ScriptReply {
  success?: boolean;
  result?: unknown;
  errors?: Array<{ code?: number; message?: string }>;
}

function unavailable(reason: string): RenderedPreview {
  return {
    ran: false,
    reason,
    rootElements: 0,
    rootText: '',
    rules: 0,
    matchedRules: 0,
    blanketRules: 0,
  };
}

function isEvidence(value: unknown): value is {
  elements: number;
  text: string;
  rules: number;
  matched: number;
  blanket: number;
} {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.elements === 'number' &&
    typeof record.text === 'string' &&
    typeof record.rules === 'number' &&
    typeof record.matched === 'number' &&
    typeof record.blanket === 'number'
  );
}

/**
 * Ends the session, so its browser time stops rather than idling to timeout.
 * Browser Run does not close a session itself once the script has started, and
 * closing from inside the script fails the run instead.
 */
async function closeSession(
  credentials: RenderCredentials,
  sessionId: string,
  fetchImpl: typeof fetch
): Promise<void> {
  try {
    await fetchImpl(
      `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/browser-run/devtools/browser/${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${credentials.token}` },
      }
    );
  } catch {
    // The session ends at its keep-alive even when the close call fails, and a
    // cleanup call is not worth failing a publish that already has evidence.
  }
}

/**
 * Runs one Playwright script in Cloudflare's browser and closes the session.
 * A transport failure, a refusal or a missing result is returned as a reason,
 * never thrown, so callers can report a check that did not run.
 */
export async function runBrowserScript(
  code: string,
  credentials: RenderCredentials,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserScriptResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  let reply: Response | null = null;
  try {
    reply = await fetchImpl(
      `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/browser-run/script?keep_alive=${KEEP_ALIVE_MS}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code,
          library: 'playwright',
          timeout: SCRIPT_TIMEOUT_MS,
        }),
        signal: controller.signal,
      }
    );
    const data = (await reply.json().catch(() => null)) as ScriptReply | null;
    if (!reply.ok || !data?.success) {
      return {
        ok: false,
        reason: `Browser Run refused the script: ${describeCloudflareError(data?.errors, reply.status)}`,
      };
    }
    if (data.result === undefined) {
      return { ok: false, reason: 'Browser Run returned no result.' };
    }
    return { ok: true, result: data.result };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error
          ? `Browser Run was not reached: ${error.message}`
          : 'Browser Run was not reached.',
    };
  } finally {
    clearTimeout(timer);
    // Closed for any outcome that acquired a browser, a refused script included.
    const sessionId = reply?.headers.get('cf-browser-session-id');
    if (sessionId) await closeSession(credentials, sessionId, fetchImpl);
  }
}

/**
 * Renders the published page in Cloudflare's browser and reports what the DOM
 * ended up holding. Any failure to reach the browser is reported as `ran:
 * false` with a reason: verification then keeps the evidence the bytes gave it
 * and says the rendered check did not run, instead of implying it passed.
 */
export async function verifyRenderedPreview(
  url: string,
  credentials: RenderCredentials,
  fetchImpl: typeof fetch = fetch
): Promise<RenderedPreview> {
  const run = await runBrowserScript(renderProbeCode(url), credentials, fetchImpl);
  if (!run.ok) return unavailable(run.reason);
  if (!isEvidence(run.result)) {
    return unavailable('Browser Run returned no page evidence.');
  }
  return {
    ran: true,
    rootElements: run.result.elements,
    rootText: run.result.text,
    rules: run.result.rules,
    matchedRules: run.result.matched,
    blanketRules: run.result.blanket,
  };
}
