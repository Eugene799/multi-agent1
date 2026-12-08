import { CLOUDFLARE_API_BASE } from './deploy-credentials';
import { describeCloudflareError } from './cloudflare-errors';

// Browser Run bills the time a browser session stays open, not the request, so
// the call asks for the shortest keep-alive Cloudflare allows and closes the
// session itself as soon as the evidence is in.
const KEEP_ALIVE_MS = 10_000;
const SCRIPT_TIMEOUT_MS = 25_000;
const PAGE_LOAD_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 40_000;

/** What a browser saw after running the published app. */
export interface RenderedPreview {
  /** False when Browser Run was not reached or returned no page evidence. */
  ran: boolean;
  /** Why the check could not run; set only when `ran` is false. */
  reason?: string;
  /** Elements the app mounted inside `#root`. */
  rootElements: number;
  /** What `#root` says when it mounted nothing — the preview's own error text. */
  rootText: string;
  /**
   * Style rules that can reach one element rather than every one; the sheet's
   * universal resets are left out, so this is the sheet's page-facing rules.
   */
  rules: number;
  /** Of those, the rules that matched at least one element the app rendered. */
  matchedRules: number;
  /** Universal resets, counted apart because they match every page. */
  blanketRules: number;
}

export interface RenderCredentials {
  token: string;
  accountId: string;
}

/** What counting one stylesheet's rules against the page produced. */
export interface RuleEvidence {
  /** Page-facing rules: those that can reach one element, resets excluded. */
  rules: number;
  /** Of those, the rules that matched at least one element the app rendered. */
  matched: number;
  /** Universal resets, which say nothing about this page by matching it. */
  blanket: number;
}

interface StyleSheetLike {
  cssRules: ArrayLike<unknown>;
}

interface ElementQuery {
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

/**
 * True for one selector of a list that targets whatever the page holds: the
 * universal selector with optional pseudo-elements (`*`, `*::before`, `::after`)
 * and bare pseudo-classes such as `:root`. A reset built only from these
 * matches every page, used or not, so counting it as styling would overstate
 * how much of the sheet reaches what the app rendered. A selector this cannot
 * tell apart is treated as a reset, which can only make the count smaller.
 */
export function isBlanketSelector(part: string): boolean {
  const rest = part.replace(/::?[a-z-]+(?:\([^)]*\))?/gi, '');
  return rest === '' || rest === '*';
}

/**
 * Counts the stylesheet's page-facing rules and how many of them matched what
 * the app rendered, keeping universal resets out of both numbers. It runs
 * inside the browser, so the probe ships it as source: the function the tests
 * cover is the function the page executes.
 */
export function countRuleMatches(
  sheets: ArrayLike<StyleSheetLike>,
  root: ElementQuery | null
): RuleEvidence {
  const evidence: RuleEvidence = { rules: 0, matched: 0, blanket: 0 };
  for (let index = 0; index < sheets.length; index += 1) {
    const sheet = sheets[index];
    let list: ArrayLike<unknown> | undefined;
    try {
      list = sheet.cssRules;
    } catch (error) {
      // A sheet the browser refuses to expose cannot be counted either way.
      continue;
    }
    if (!list) continue;
    for (let ruleIndex = 0; ruleIndex < list.length; ruleIndex += 1) {
      const rule = list[ruleIndex] as { selectorText?: string; style?: unknown } | null;
      const selector = rule && rule.selectorText;
      if (!selector || !rule.style) continue;
      const parts = selector
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length > 0 && parts.every((part) => isBlanketSelector(part))) {
        evidence.blanket += 1;
        continue;
      }
      evidence.rules += 1;
      if (!root) continue;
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
 * stylesheet's page-facing rules match them. Both are read from the live DOM,
 * so they say something the served bytes cannot — that the script ran and the
 * CSS reached the elements it rendered.
 */
export function renderProbeCode(url: string): string {
  return `async ({ page }) => {
  await page.goto(${JSON.stringify(url)}, { waitUntil: 'load', timeout: ${PAGE_LOAD_TIMEOUT_MS} });
  // Playwright sends only this callback's source to the page, so the counting
  // is defined inside it, shipped as source: the page runs the functions the
  // tests cover, and nothing here depends on the script's outer scope.
  return await page.evaluate(() => {
    const isBlanketSelector = ${isBlanketSelector.toString()};
    const countRuleMatches = ${countRuleMatches.toString()};
    const root = document.getElementById('root');
    const elements = root ? root.querySelectorAll('*').length : 0;
    const text = root && root.textContent ? root.textContent.trim().slice(0, 200) : '';
    const counted = countRuleMatches(Array.from(document.styleSheets), root);
    return {
      elements,
      text,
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

function isEvidence(
  value: unknown
): value is {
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
    typeof record.rules === 'number' &&
    typeof record.matched === 'number' &&
    typeof record.blanket === 'number'
  );
}

/** Ends the session, so its browser time stops rather than idling to timeout. */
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
        cache: 'no-store',
      }
    );
  } catch {
    // The session ends at its keep-alive even when the close call fails, and a
    // cleanup call is not worth failing a publish that already has evidence.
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
  const endpoint = `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/browser-run/script?keep_alive=${KEEP_ALIVE_MS}`;

  let reply: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    reply = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        code: renderProbeCode(url),
        library: 'playwright',
        timeout: SCRIPT_TIMEOUT_MS,
      }),
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (error) {
    return unavailable(
      error instanceof Error
        ? `Browser Run was not reached: ${error.message}`
        : 'Browser Run was not reached.'
    );
  } finally {
    clearTimeout(timer);
  }

  const sessionId = reply.headers.get('cf-browser-session-id');
  const data = (await reply.json().catch(() => null)) as ScriptReply | null;

  let outcome: RenderedPreview;
  if (!reply.ok || !data?.success) {
    outcome = unavailable(
      `Browser Run refused the render: ${describeCloudflareError(data?.errors, reply.status)}`
    );
  } else if (!isEvidence(data.result)) {
    outcome = unavailable('Browser Run returned no page evidence.');
  } else {
    outcome = {
      ran: true,
      rootElements: data.result.elements,
      rootText: typeof data.result.text === 'string' ? data.result.text : '',
      rules: data.result.rules,
      matchedRules: data.result.matched,
      blanketRules: data.result.blanket,
    };
  }

  // Closed for every outcome, including a refused script: a session that ran
  // at all is already being billed.
  if (sessionId) await closeSession(credentials, sessionId, fetchImpl);
  return outcome;
}
