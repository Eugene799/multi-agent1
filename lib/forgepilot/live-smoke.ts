/**
 * Repeatable live smoke evidence for a model-generated full-stack build.
 *
 * The probe runs in Cloudflare's browser against the published Worker. It
 * records the page's own API calls, checks the seeded rows the page reads,
 * submits the generated form, then reloads and fetches the row back in a new
 * request. The pure check lists let the CLI report every failed promise with
 * the observed status instead of only the first throw.
 */

export interface LiveSmokeApiCall {
  method: string;
  path: string;
  status: number;
}

export interface LiveSmokeEvidence {
  seededGetStatus: number;
  seededRowCount: number;
  seededTitles: string[];
  pageShowsSeed: boolean;
  postStatus: number;
  postHasTitle: boolean;
  createdRowId: number | null;
  reloadGetStatus: number;
  afterRowCount: number;
  persistedAfterReload: boolean;
  pageShowsCreated: boolean;
  apiCalls: LiveSmokeApiCall[];
  pageErrors: string[];
  error: string | null;
}

export interface LiveSmokeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** A browser script that drives the published page and returns smoke evidence. */
export function liveSmokeProbeCode(url: string, itemTitle: string): string {
  const base = url.replace(/\/+$/, '');
  return `async ({ page }) => {
  const base = ${JSON.stringify(base)};
  const itemTitle = ${JSON.stringify(itemTitle)};
  const apiUrl = base + '/api/items';
  const apiCalls = [];
  const pageErrors = [];
  const isApiResponse = (response) => {
    const url = response.url();
    return url === apiUrl || url.startsWith(apiUrl + '?');
  };
  page.on('response', (response) => {
    if (isApiResponse(response)) {
      apiCalls.push({
        method: response.request().method(),
        path: response.url().slice(base.length),
        status: response.status(),
      });
    }
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const result = {
    seededGetStatus: 0,
    seededRowCount: 0,
    seededTitles: [],
    pageShowsSeed: false,
    postStatus: 0,
    postHasTitle: false,
    createdRowId: null,
    reloadGetStatus: 0,
    afterRowCount: 0,
    persistedAfterReload: false,
    pageShowsCreated: false,
    apiCalls,
    pageErrors,
    error: null,
  };
  function rowsOf(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      for (const key of ['items', 'rows', 'data']) {
        if (Array.isArray(value[key])) return value[key];
      }
    }
    return [];
  }
  function titleOf(row) {
    if (!row || typeof row !== 'object') return '';
    const value = row.title !== undefined ? row.title : row.name !== undefined ? row.name : row.label;
    return value === undefined || value === null ? '' : String(value);
  }
  try {
    const firstGet = page.waitForResponse(
      (response) => isApiResponse(response) && response.request().method() === 'GET',
      { timeout: 20000 }
    );
    await page.goto(base + '/', { waitUntil: 'load', timeout: 20000 });
    const seededResponse = await firstGet;
    result.seededGetStatus = seededResponse.status();
    const seededBody = await seededResponse.json().catch(() => null);
    const seededRows = rowsOf(seededBody);
    result.seededRowCount = seededRows.length;
    result.seededTitles = seededRows.map(titleOf).filter(Boolean).slice(0, 5);
    if (result.seededTitles.length > 0) {
      await page.waitForFunction(
        (title) => document.body && document.body.innerText.includes(title),
        result.seededTitles[0],
        { timeout: 10000 }
      ).catch(() => undefined);
      const text = await page.locator('body').innerText();
      result.pageShowsSeed = result.seededTitles.some((title) => text.includes(title));
    }

    await page.locator('input[placeholder="Title"]').fill(itemTitle);
    await page.locator('input[placeholder="Author"]').fill('Smoke Author');
    const postWait = page.waitForResponse(
      (response) => isApiResponse(response) && response.request().method() === 'POST',
      { timeout: 20000 }
    );
    const submit = page.locator('button[type="submit"]');
    if ((await submit.count()) > 0) await submit.first().click();
    else await page.locator('button', { hasText: 'Add' }).first().click();
    const postResponse = await postWait;
    result.postStatus = postResponse.status();
    const created = await postResponse.json().catch(() => null);
    result.postHasTitle = JSON.stringify(created === null ? '' : created).includes(itemTitle);
    if (created && typeof created === 'object') {
      const id = created.id !== undefined ? created.id : created.item ? created.item.id : created.row ? created.row.id : null;
      if (typeof id === 'number') result.createdRowId = id;
    }

    await page.reload({ waitUntil: 'load', timeout: 20000 });
    const after = await page.evaluate(async () => {
      const response = await fetch('/api/items', { cache: 'no-store' });
      let body = null;
      try {
        body = await response.json();
      } catch (error) {
        body = null;
      }
      return { status: response.status, body };
    });
    result.reloadGetStatus = after.status;
    const afterRows = rowsOf(after.body);
    result.afterRowCount = afterRows.length;
    result.persistedAfterReload =
      afterRows.some((row) => JSON.stringify(row).includes(itemTitle)) ||
      JSON.stringify(after.body === null ? '' : after.body).includes(itemTitle);
    if (result.persistedAfterReload) {
      await page.waitForFunction(
        (title) => document.body && document.body.innerText.includes(title),
        itemTitle,
        { timeout: 10000 }
      ).catch(() => undefined);
      const text = await page.locator('body').innerText();
      result.pageShowsCreated = text.includes(itemTitle);
    }
  } catch (error) {
    result.error = error && error.message ? error.message : String(error);
  }
  return result;
}`;
}

/** Turns browser evidence into named pass/fail checks. */
export function liveSmokeChecks(
  evidence: LiveSmokeEvidence,
  itemTitle: string
): LiveSmokeCheck[] {
  const calls = evidence.apiCalls ?? [];
  const getCalls = calls.filter(
    (call) => call.method === 'GET' && call.path.startsWith('/api/items') && call.status === 200
  );
  const postCalls = calls.filter(
    (call) =>
      call.method === 'POST' &&
      call.path.startsWith('/api/items') &&
      call.status >= 200 &&
      call.status < 300
  );
  const checks: LiveSmokeCheck[] = [
    {
      name: 'published page calls its API on Cloudflare',
      ok: getCalls.length > 0 && postCalls.length > 0,
      detail:
        calls.map((call) => `${call.method} ${call.path} -> ${call.status}`).join(', ') ||
        'no /api/items request was observed',
    },
    {
      name: 'page reads seeded rows from the database',
      ok:
        evidence.seededGetStatus === 200 &&
        evidence.seededRowCount >= 2 &&
        evidence.seededTitles.length > 0 &&
        evidence.pageShowsSeed,
      detail: `GET ${evidence.seededGetStatus}; ${evidence.seededRowCount} row(s); page shows seed: ${evidence.pageShowsSeed}; titles: ${evidence.seededTitles.join(', ') || 'none'}`,
    },
    {
      name: 'page writes one row through its form',
      ok:
        evidence.postStatus >= 200 &&
        evidence.postStatus < 300 &&
        evidence.postHasTitle,
      detail: `POST ${evidence.postStatus}; response contains "${itemTitle}": ${evidence.postHasTitle}; id: ${evidence.createdRowId ?? 'unknown'}`,
    },
    {
      name: 'a new request reads the written row back',
      ok:
        evidence.reloadGetStatus === 200 &&
        evidence.persistedAfterReload &&
        evidence.pageShowsCreated,
      detail: `reload GET ${evidence.reloadGetStatus}; ${evidence.afterRowCount} row(s); persisted: ${evidence.persistedAfterReload}; page shows it: ${evidence.pageShowsCreated}`,
    },
    {
      name: 'published page has no browser errors',
      ok: evidence.pageErrors.length === 0,
      detail: evidence.pageErrors.join('; ') || 'none',
    },
  ];
  if (evidence.error) {
    checks.push({
      name: 'browser smoke script completed',
      ok: false,
      detail: evidence.error,
    });
  }
  return checks;
}
