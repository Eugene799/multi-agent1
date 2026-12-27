/**
 * Source for the generated server-only provider file (`src/lib/integrations/providers.ts`).
 *
 * The Test keys button uses `verifyProviderKey` to check a saved key. The main
 * action uses `runProviderAction` to make a real provider request for every
 * integration: creating records, sending messages or email, writing drafts,
 * geocoding, searching, uploading assets and indexing documents. Every key is
 * read on the server only. Responses never include a key value.
 */
export function providerHelpersFile(): string {
  return String.raw`export type ProviderCheckStatus =
  | 'connected'
  | 'rejected'
  | 'unverified'
  | 'unreachable'
  | 'missing';

export interface ProviderCheckResult {
  ok: boolean;
  status: ProviderCheckStatus;
  detail: string;
}

const CHECK_TIMEOUT_MS = 8000;
const ACTION_TIMEOUT_MS = 12000;

async function checkHttp(url: string, init: RequestInit = {}): Promise<ProviderCheckResult> {
  try {
    const response = await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.ok) {
      return { ok: true, status: 'connected', detail: 'Provider accepted the key.' };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: 'rejected', detail: 'Provider rejected the key.' };
    }
    return {
      ok: false,
      status: 'unverified',
      detail: 'Provider returned HTTP ' + String(response.status) + '.',
    };
  } catch {
    return {
      ok: false,
      status: 'unreachable',
      detail: 'Could not reach the provider from this server.',
    };
  }
}

async function checkJson(
  url: string,
  init: RequestInit = {},
  accept: (data: Record<string, unknown>) => boolean
): Promise<ProviderCheckResult> {
  try {
    const response = await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: 'rejected', detail: 'Provider rejected the key.' };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: 'unverified',
        detail: 'Provider returned HTTP ' + String(response.status) + '.',
      };
    }
    const parsed: unknown = await response.json().catch(() => null);
    if (!parsed || typeof parsed !== 'object') {
      return {
        ok: false,
        status: 'unverified',
        detail: 'Provider returned an unexpected response.',
      };
    }
    if (accept(parsed as Record<string, unknown>)) {
      return { ok: true, status: 'connected', detail: 'Provider accepted the key.' };
    }
    return { ok: false, status: 'rejected', detail: 'Provider rejected the key.' };
  } catch {
    return {
      ok: false,
      status: 'unreachable',
      detail: 'Could not reach the provider from this server.',
    };
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const parsed: unknown = JSON.parse(atob(padded));
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isAlnum(value: string): boolean {
  return (
    value.length > 0 &&
    value
      .split('')
      .every(
        (char) =>
          (char >= 'a' && char <= 'z') ||
          (char >= 'A' && char <= 'Z') ||
          (char >= '0' && char <= '9')
      )
  );
}

function isSlug(value: string): boolean {
  return (
    value.length > 0 &&
    value
      .split('')
      .every(
        (char) =>
          (char >= 'a' && char <= 'z') ||
          (char >= '0' && char <= '9') ||
          char === '-' ||
          char === '_'
      )
  );
}

function missingCompanion(detail: string): ProviderCheckResult {
  return { ok: false, status: 'missing', detail };
}

function shopifyHost(keys: Readonly<Record<string, string>>): { host: string; valid: boolean } {
  const raw = (keys.SHOPIFY_STORE_DOMAIN ?? '').trim();
  let host = raw;
  if (host.startsWith('https://')) host = host.slice(8);
  else if (host.startsWith('http://')) host = host.slice(7);
  while (host.endsWith('/')) host = host.slice(0, -1);
  host = host.toLowerCase();
  const labels = host.split('.');
  const valid =
    labels.length === 3 &&
    labels[0].length > 0 &&
    labels[1] === 'myshopify' &&
    labels[2] === 'com' &&
    labels[0].split('').every((char) =>
      (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-'
    );
  return { host, valid };
}

async function checkTwilio(keys: Readonly<Record<string, string>>): Promise<ProviderCheckResult> {
  const sid = (keys.TWILIO_ACCOUNT_SID ?? '').trim();
  const token = (keys.TWILIO_AUTH_TOKEN ?? '').trim();
  const from = (keys.TWILIO_FROM_NUMBER ?? '').trim();
  const to = (keys.TWILIO_TO_NUMBER ?? '').trim();
  if (!sid || !token || !from || !to) {
    return missingCompanion('Add the Twilio account SID, auth token, sender number and recipient number.');
  }
  if (!sid.startsWith('AC') || !isAlnum(sid)) {
    return { ok: false, status: 'rejected', detail: 'Twilio account SID must start with AC.' };
  }
  if (!/^\+[1-9]\d{7,14}$/.test(from) || !/^\+[1-9]\d{7,14}$/.test(to)) {
    return {
      ok: false,
      status: 'rejected',
      detail: 'Twilio sender and recipient numbers must use E.164 format, for example +15551234567.',
    };
  }
  return checkHttp('https://api.twilio.com/2010-04-01/Accounts/' + sid + '.json', {
    headers: { Authorization: 'Basic ' + btoa(sid + ':' + token) },
  });
}

async function checkZendesk(keys: Readonly<Record<string, string>>): Promise<ProviderCheckResult> {
  const subdomain = (keys.ZENDESK_SUBDOMAIN ?? '').trim().toLowerCase();
  const email = (keys.ZENDESK_EMAIL ?? '').trim();
  const token = (keys.ZENDESK_API_KEY ?? '').trim();
  if (!subdomain || !email || !token) {
    return missingCompanion('Add the Zendesk subdomain, agent email and API token.');
  }
  if (!isSlug(subdomain)) {
    return { ok: false, status: 'rejected', detail: 'Zendesk subdomain must use letters, numbers and hyphens.' };
  }
  return checkHttp('https://' + subdomain + '.zendesk.com/api/v2/users/me.json', {
    headers: { Authorization: 'Basic ' + btoa(email + '/token:' + token) },
  });
}

async function checkQuickBooks(keys: Readonly<Record<string, string>>): Promise<ProviderCheckResult> {
  const realm = (keys.QUICKBOOKS_REALM_ID ?? '').trim();
  const token = (keys.QUICKBOOKS_ACCESS_TOKEN ?? '').trim();
  if (!realm || !token) return missingCompanion('Add the QuickBooks company ID and access token.');
  if (!isAlnum(realm)) {
    return { ok: false, status: 'rejected', detail: 'QuickBooks company ID must use letters and numbers.' };
  }
  return checkHttp('https://quickbooks.api.intuit.com/v3/company/' + realm + '/companyinfo/' + realm, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
  });
}

async function checkCloudinary(keys: Readonly<Record<string, string>>): Promise<ProviderCheckResult> {
  const cloud = (keys.CLOUDINARY_CLOUD_NAME ?? '').trim().toLowerCase();
  const apiKey = (keys.CLOUDINARY_API_KEY ?? '').trim();
  const apiSecret = (keys.CLOUDINARY_API_SECRET ?? '').trim();
  if (!cloud || !apiKey || !apiSecret) {
    return missingCompanion('Add the Cloudinary cloud name, API key and API secret.');
  }
  if (!isSlug(cloud)) {
    return { ok: false, status: 'rejected', detail: 'Cloudinary cloud name must use letters, numbers and hyphens.' };
  }
  return checkHttp('https://api.cloudinary.com/v1_1/' + cloud + '/resources/image?max_results=1', {
    headers: { Authorization: 'Basic ' + btoa(apiKey + ':' + apiSecret) },
  });
}

async function checkAlgolia(keys: Readonly<Record<string, string>>): Promise<ProviderCheckResult> {
  const appId = (keys.ALGOLIA_APPLICATION_ID ?? '').trim();
  const adminKey = (keys.ALGOLIA_ADMIN_KEY ?? '').trim();
  if (!appId || !adminKey) return missingCompanion('Add the Algolia application ID and admin key.');
  if (!isAlnum(appId)) {
    return { ok: false, status: 'rejected', detail: 'Algolia application ID must use letters and numbers.' };
  }
  return checkHttp('https://' + appId.toLowerCase() + '-dsn.algolia.net/1/indexes', {
    headers: { 'X-Algolia-Application-Id': appId, 'X-Algolia-API-Key': adminKey },
  });
}

async function checkSupabase(key: string): Promise<ProviderCheckResult> {
  const payload = decodeJwtPayload(key);
  if (!payload || payload.role !== 'service_role') {
    return { ok: false, status: 'rejected', detail: 'Key is not a Supabase service role token.' };
  }
  if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
    return { ok: false, status: 'rejected', detail: 'Supabase token is expired.' };
  }
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  if (!ref || !isAlnum(ref)) {
    return { ok: false, status: 'rejected', detail: 'Supabase service role token has no project ref.' };
  }
  return checkHttp('https://' + ref + '.supabase.co/rest/v1/', {
    headers: { apikey: key, Authorization: 'Bearer ' + key },
  });
}

async function checkCalCom(key: string): Promise<ProviderCheckResult> {
  return checkHttp('https://api.cal.com/v2/me', {
    headers: { Authorization: 'Bearer ' + key, 'cal-api-version': '2024-08-13' },
  });
}

async function checkPostHog(key: string): Promise<ProviderCheckResult> {
  return checkHttp('https://us.posthog.com/api/projects/', {
    headers: { Authorization: 'Bearer ' + key },
  });
}

/**
 * Uses the subscriber's own key to ask the provider whether the connection
 * works. Only a short status and detail return to the browser; the key value,
 * authorization header and raw provider response never leave this module.
 */
export async function verifyProviderKey(
  envVar: string,
  value: string,
  keys: Readonly<Record<string, string>>
): Promise<ProviderCheckResult> {
  const key = value.trim();
  if (!key) {
    return { ok: false, status: 'missing', detail: 'Key is not set on this server.' };
  }

  switch (envVar) {
    case 'OPENAI_API_KEY':
      return checkHttp('https://api.openai.com/v1/models', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'ANTHROPIC_API_KEY':
      return checkHttp('https://api.anthropic.com/v1/models?limit=1', {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      });
    case 'STRIPE_SECRET_KEY':
      return checkHttp('https://api.stripe.com/v1/balance', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'RESEND_API_KEY':
      return checkHttp('https://api.resend.com/domains', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'SLACK_BOT_TOKEN':
      return checkJson(
        'https://slack.com/api/auth.test',
        { method: 'POST', headers: { Authorization: 'Bearer ' + key } },
        (data) => data.ok === true
      );
    case 'NOTION_API_KEY':
      return checkHttp('https://api.notion.com/v1/users/me', {
        headers: { Authorization: 'Bearer ' + key, 'Notion-Version': '2022-06-28' },
      });
    case 'AIRTABLE_API_KEY':
      return checkHttp('https://api.airtable.com/v0/meta/bases?limit=1', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'GOOGLE_MAPS_API_KEY':
      return checkJson(
        'https://maps.googleapis.com/maps/api/geocode/json?address=London&key=' +
          encodeURIComponent(key),
        {},
        (data) => data.status === 'OK'
      );
    case 'GITHUB_TOKEN':
      return checkHttp('https://api.github.com/user', {
        headers: {
          Authorization: 'Bearer ' + key,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ForgePilot-Founding-100',
        },
      });
    case 'SHOPIFY_ACCESS_TOKEN':
    case 'SHOPIFY_STORE_DOMAIN': {
      const token = (keys.SHOPIFY_ACCESS_TOKEN ?? '').trim();
      const { host, valid } = shopifyHost(keys);
      if (!token || !host) {
        return {
          ok: false,
          status: 'unverified',
          detail: 'Add both Shopify values to test this connection.',
        };
      }
      if (!valid) {
        return {
          ok: false,
          status: 'rejected',
          detail: 'Shopify store domain must be a myshopify.com host.',
        };
      }
      return checkHttp('https://' + host + '/admin/api/2026-10/shop.json', {
        headers: { 'X-Shopify-Access-Token': token },
      });
    }
    case 'TWILIO_ACCOUNT_SID':
    case 'TWILIO_AUTH_TOKEN':
    case 'TWILIO_FROM_NUMBER':
    case 'TWILIO_TO_NUMBER':
      return checkTwilio(keys);
    case 'HUBSPOT_API_KEY':
      return checkHttp('https://api.hubapi.com/account-info/v3/details', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'ZENDESK_SUBDOMAIN':
    case 'ZENDESK_EMAIL':
    case 'ZENDESK_API_KEY':
      return checkZendesk(keys);
    case 'QUICKBOOKS_REALM_ID':
    case 'QUICKBOOKS_ACCESS_TOKEN':
      return checkQuickBooks(keys);
    case 'XERO_CLIENT_ID':
    case 'XERO_CLIENT_SECRET': {
      const id = (keys.XERO_CLIENT_ID ?? '').trim();
      const secret = (keys.XERO_CLIENT_SECRET ?? '').trim();
      if (!id || !secret) {
        return {
          ok: false,
          status: 'unverified',
          detail: 'Add both Xero keys to test this connection.',
        };
      }
      return checkHttp('https://identity.xero.com/connect/token', {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + btoa(id + ':' + secret),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials&scope=accounting.contacts',
      });
    }
    case 'OPENWEATHER_API_KEY':
      return checkHttp(
        'https://api.openweathermap.org/data/2.5/weather?q=London&appid=' +
          encodeURIComponent(key)
      );
    case 'TAVILY_API_KEY':
      return checkHttp('https://api.tavily.com/usage', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'DEEPGRAM_API_KEY':
      return checkHttp('https://api.deepgram.com/v1/projects', {
        headers: { Authorization: 'Token ' + key },
      });
    case 'ELEVENLABS_API_KEY':
      return checkHttp('https://api.elevenlabs.io/v1/user', {
        headers: { 'xi-api-key': key },
      });
    case 'CAL_COM_API_KEY':
      return checkCalCom(key);
    case 'DISCORD_BOT_TOKEN':
      return checkHttp('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: 'Bot ' + key },
      });
    case 'CLOUDINARY_CLOUD_NAME':
    case 'CLOUDINARY_API_KEY':
    case 'CLOUDINARY_API_SECRET':
      return checkCloudinary(keys);
    case 'ALGOLIA_APPLICATION_ID':
    case 'ALGOLIA_ADMIN_KEY':
      return checkAlgolia(keys);
    case 'POSTHOG_API_KEY':
      return checkPostHog(key);
    case 'LINEAR_API_KEY':
      return checkJson(
        'https://api.linear.app/graphql',
        {
          method: 'POST',
          headers: { Authorization: key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ viewer { id } }' }),
        },
        (data) => data.errors === undefined && data.data !== undefined
      );
    case 'VERCEL_TOKEN':
      return checkHttp('https://api.vercel.com/v2/user', {
        headers: { Authorization: 'Bearer ' + key },
      });
    case 'SUPABASE_SERVICE_ROLE_KEY':
      return checkSupabase(key);
    case 'MAILCHIMP_API_KEY': {
      const match = /^(.+)-([a-z]{2,4}[0-9]*)$/i.exec(key);
      if (!match) {
        return {
          ok: false,
          status: 'rejected',
          detail: 'Mailchimp key must end with its data-center suffix.',
        };
      }
      const dataCenter = match[2].toLowerCase();
      return checkHttp('https://' + dataCenter + '.api.mailchimp.com/3.0/ping', {
        headers: { Authorization: 'Basic ' + btoa('founding:' + key) },
      });
    }
    default:
      return {
        ok: false,
        status: 'unverified',
        detail: 'No automatic test is available for this key. It is read on the server only.',
      };
  }
}

export interface ProviderActionContext {
  appName: string;
  action: string;
  brief: string;
  tone: string;
  format: string;
  sourceTitle: string;
  sourceDetail: string;
  title: string;
  detail: string;
  value: string;
  labels?: {
    brief?: string;
    tone?: string;
    format?: string;
    title?: string;
    detail?: string;
    value?: string;
  };
}

export interface ProviderActionOutcome extends ProviderCheckResult {
  output?: string;
}

interface ProviderResponse extends ProviderCheckResult {
  statusCode: number;
  data: unknown;
  bytes: number;
}

async function requestProvider(
  url: string,
  init: RequestInit = {},
  binary = false
): Promise<ProviderResponse> {
  try {
    const response = await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
    });
    const statusCode = response.status;
    if (!response.ok) {
      const rejected = statusCode === 401 || statusCode === 403;
      const errorText = await response.text().catch(() => '');
      let errorData: unknown = null;
      if (errorText.length > 0) {
        try {
          errorData = JSON.parse(errorText);
        } catch {
          errorData = null;
        }
      }
      return {
        ok: false,
        status: rejected ? 'rejected' : 'unverified',
        detail: rejected ? 'Provider rejected the key.' : 'Provider returned HTTP ' + String(statusCode) + '.',
        statusCode,
        data: errorData,
        bytes: 0,
      };
    }
    if (binary) {
      const buffer = await response.arrayBuffer().catch(() => new ArrayBuffer(0));
      return {
        ok: true,
        status: 'connected',
        detail: 'Provider completed the action.',
        statusCode,
        data: null,
        bytes: buffer.byteLength,
      };
    }
    const text = await response.text().catch(() => '');
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return {
      ok: true,
      status: 'connected',
      detail: 'Provider completed the action.',
      statusCode,
      data,
      bytes: 0,
    };
  } catch {
    return {
      ok: false,
      status: 'unreachable',
      detail: 'Could not reach the provider from this server.',
      statusCode: 0,
      data: null,
      bytes: 0,
    };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map((item) => asRecord(item)) : [];
}

function listOf(value: unknown, ...keys: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return asList(value);
  const record = asRecord(value);
  for (const key of keys) {
    if (Array.isArray(record[key])) return asList(record[key]);
  }
  return [];
}

function textOf(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function cleanText(value: string, max: number): string {
  const single = value.split(/\s+/).join(' ').trim();
  if (single.length <= max) return single;
  return single.slice(0, Math.max(0, max - 3)) + '...';
}

function slugOf(value: string): string {
  const slug = value
    .toLowerCase()
    .split('')
    .map((char) =>
      (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') ? char : '-'
    )
    .join('')
    .split('-')
    .filter((part) => part.length > 0)
    .join('-');
  return slug.slice(0, 40) || 'founding-100';
}

function asciiOnly(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code >= 32 && code <= 126 ? value.charAt(index) : ' ';
  }
  return result;
}

function escapeHtml(value: string): string {
  return value
    .split('&')
    .join('&amp;')
    .split('<')
    .join('&lt;')
    .split('>')
    .join('&gt;')
    .split('"')
    .join('&quot;')
    .split("'")
    .join('&#39;');
}

function extractEmail(value: string): string {
  const match = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(value);
  return match ? match[0] : '';
}

function workText(context: ProviderActionContext): string {
  const subject = context.title || context.brief || context.sourceTitle || context.appName;
  const extra = context.detail || context.sourceDetail || context.value || context.format;
  return cleanText(subject + (extra ? ' - ' + extra : '') + ' (' + context.action + ')', 900);
}

function actionPrompt(context: ProviderActionContext): string {
  const subject = context.brief || context.title || context.appName;
  const extra = context.detail || context.sourceDetail || context.format;
  return (
    'App: ' + context.appName +
    '. Main action: ' + context.action +
    '. Item: ' + subject +
    (extra ? '. Detail: ' + extra : '') +
    (context.tone ? '. Tone: ' + context.tone : '') +
    '. Write practical output for this item in at most two short sentences.'
  );
}

const LOCATION_LABEL_HINT = /(location|area|city|address|place|destination|stop|route|neighbor|region|zip|postal|venue|property|listing|weather|where|trip)/i;
const PLACE_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'this',
  'that',
  'my',
  'our',
  'your',
  'their',
  'some',
  'any',
  'all',
  'local',
  'weather',
  'today',
  'tomorrow',
  'tonight',
]);

function placeMatches(value: string): string[] {
  const clean = cleanText(value, 160);
  const found: string[] = [];
  const capital = /\b(?:in|near|around|at|to)\s+([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,2})/g;
  let match = capital.exec(clean);
  while (match !== null) {
    found.push(match[1]);
    match = capital.exec(clean);
  }
  const lower = /\b(?:in|near|around|at|to)\s+([a-z][a-z.'-]*)/i.exec(clean);
  if (lower && !PLACE_STOPWORDS.has(lower[1].toLowerCase())) found.push(lower[1]);
  return found;
}

function locationQueries(context: ProviderActionContext, maxWords: number): string[] {
  const labels = context.labels ?? {};
  const entries: Array<{ label: string; value: string; primary: boolean }> = [];
  if (context.brief) entries.push({ label: labels.brief ?? '', value: context.brief, primary: true });
  if (context.tone) entries.push({ label: labels.tone ?? '', value: context.tone, primary: false });
  if (context.format) entries.push({ label: labels.format ?? '', value: context.format, primary: false });
  if (context.title && context.title !== context.brief) {
    entries.push({ label: labels.title ?? '', value: context.title, primary: true });
  }
  if (context.detail && context.detail !== context.sourceDetail) {
    entries.push({ label: labels.detail ?? '', value: context.detail, primary: false });
  }
  if (context.sourceDetail) entries.push({ label: '', value: context.sourceDetail, primary: false });
  if (context.value && context.value !== context.format) {
    entries.push({ label: labels.value ?? '', value: context.value, primary: false });
  }
  const hinted = entries.filter((entry) => LOCATION_LABEL_HINT.test(entry.label));
  const rest = entries.filter((entry) => !LOCATION_LABEL_HINT.test(entry.label));
  const ordered = [
    ...hinted,
    ...rest.filter((entry) => entry.primary),
    ...rest.filter((entry) => !entry.primary),
  ];
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const entry of ordered) {
    const clean = cleanText(entry.value, 180);
    if (!clean) continue;
    const candidates: string[] = [];
    if (clean.split(' ').length <= maxWords) candidates.push(clean);
    for (const place of placeMatches(clean)) candidates.push(place);
    for (const candidate of candidates) {
      const text = cleanText(candidate, 120);
      const key = text.toLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      queries.push(text);
    }
  }
  return queries.slice(0, 6);
}

function connected(detail: string, output?: string): ProviderActionOutcome {
  return output === undefined
    ? { ok: true, status: 'connected', detail }
    : { ok: true, status: 'connected', detail, output };
}

function failed(detail: string, status: ProviderCheckStatus = 'unverified'): ProviderActionOutcome {
  return { ok: false, status, detail };
}

function failureFrom(response: ProviderResponse): ProviderActionOutcome {
  return { ok: false, status: response.status, detail: response.detail };
}

function providerErrorMessage(data: unknown, fallback: string): string {
  const record = asRecord(data);
  const direct =
    textOf(record.error) || textOf(record.message) || textOf(record.detail) || textOf(record.title);
  if (direct) return cleanText(direct, 140);
  const errorRecord = asRecord(record.error);
  const nested = textOf(errorRecord.message) || textOf(errorRecord.code);
  if (nested) return cleanText(nested, 140);
  const errors = asList(record.errors);
  if (errors.length > 0) {
    const message = textOf(errors[0].message) || textOf(errors[0].detail);
    if (message) return cleanText(message, 140);
  }
  return fallback;
}

function apiFailure(provider: string, data: unknown, fallback: string): ProviderActionOutcome {
  return failed(provider + ' did not complete the action: ' + providerErrorMessage(data, fallback) + '.');
}

async function workOpenAi(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const request = await requestProvider('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'You write concise practical output for a business app. Return at most two short sentences.' },
        { role: 'user', content: actionPrompt(context) },
      ],
      max_tokens: 120,
    }),
  });
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  const choices = asList(data.choices);
  const message = asRecord(choices[0] ? choices[0].message : null);
  const output = textOf(message.content).trim().slice(0, 800);
  if (!output) return failed('OpenAI returned an empty draft.');
  return connected('OpenAI wrote: ' + cleanText(output, 160), output);
}

async function workAnthropic(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const request = await requestProvider('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 160,
      messages: [{ role: 'user', content: actionPrompt(context) }],
    }),
  });
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  let output = '';
  for (const item of asList(data.content)) {
    if (textOf(item.type) !== 'text') continue;
    const text = textOf(item.text).trim();
    if (text.length > 0) {
      output = text.slice(0, 800);
      break;
    }
  }
  if (!output) return failed('Anthropic returned an empty draft.');
  return connected('Anthropic wrote: ' + cleanText(output, 160), output);
}

async function workStripe(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const form = new URLSearchParams();
  form.set('name', (context.title || context.brief || context.appName).slice(0, 120));
  form.set(
    'description',
    [context.action, context.value, context.detail].filter((item) => item.length > 0).join(' - ').slice(0, 350)
  );
  const request = await requestProvider('https://api.stripe.com/v1/customers', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!request.ok) return failureFrom(request);
  const customerId = textOf(asRecord(request.data).id);
  return connected(
    customerId
      ? 'Stripe customer ' + customerId + ' created for this record.'
      : 'Stripe accepted this record as a customer.'
  );
}

async function workResend(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const requestedRecipient = extractEmail(context.detail + ' ' + context.value);
  const subject = cleanText(context.appName + ' ' + context.action + ': ' + (context.title || context.brief || context.appName), 150);
  const text = actionPrompt(context).slice(0, 1500);
  const send = async (to: string): Promise<ProviderResponse> =>
    requestProvider('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Founding 100 <onboarding@resend.dev>',
        to: [to],
        subject,
        text,
      }),
    });
  let recipient = requestedRecipient || 'delivered@resend.dev';
  let testInbox = false;
  let request = await send(recipient);
  if (!request.ok && requestedRecipient && request.statusCode === 403) {
    const reason = providerErrorMessage(request.data, '').toLowerCase();
    if (reason.includes('testing emails') || reason.includes('own email address') || reason.includes('verify a domain')) {
      recipient = 'delivered@resend.dev';
      testInbox = true;
      request = await send(recipient);
    }
  }
  if (!request.ok) return failureFrom(request);
  const emailId = textOf(asRecord(request.data).id);
  const inboxNote = testInbox ? ' (test inbox; verify a sender domain for external mail)' : '';
  return connected(
    emailId
      ? 'Resend sent email ' + emailId + ' to ' + recipient + inboxNote + '.'
      : 'Resend sent the action email to ' + recipient + inboxNote + '.'
  );
}

function slackErrorOutcome(data: unknown): ProviderActionOutcome | null {
  const record = asRecord(data);
  if (record.ok === true) return null;
  const error = textOf(record.error) || 'unknown error';
  const authError =
    error === 'invalid_auth' ||
    error === 'not_authed' ||
    error === 'token_revoked' ||
    error === 'account_inactive';
  return failed('Slack did not complete the action: ' + cleanText(error, 100) + '.', authError ? 'rejected' : 'unverified');
}

async function workSlack(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json; charset=utf-8' };
  const list = await requestProvider(
    'https://slack.com/api/conversations.list?exclude_archived=true&limit=50&types=public_channel,private_channel',
    { headers: { Authorization: 'Bearer ' + key } }
  );
  if (!list.ok) return failureFrom(list);
  const listFailure = slackErrorOutcome(list.data);
  if (listFailure) return listFailure;
  const channels = listOf(list.data, 'channels');
  const channel = channels.find((item) => item.is_member === true) ?? channels[0];
  const channelId = channel ? textOf(channel.id) : '';
  if (!channelId) {
    return failed('Slack key works but no channel is available. Add the app to a Slack channel.');
  }
  if (channel && channel.is_member !== true) {
    await requestProvider('https://slack.com/api/conversations.join', {
      method: 'POST',
      headers,
      body: JSON.stringify({ channel: channelId }),
    });
  }
  const post = await requestProvider('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers,
    body: JSON.stringify({ channel: channelId, text: workText(context) }),
  });
  if (!post.ok) return failureFrom(post);
  const postFailure = slackErrorOutcome(post.data);
  if (postFailure) return postFailure;
  const channelName = channel ? textOf(channel.name) : '';
  return connected('Slack posted the update in #' + (channelName || channelId) + '.');
}

async function workNotion(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = {
    Authorization: 'Bearer ' + key,
    'Notion-Version': '2022-06-28',
    'Content-Type': 'application/json',
  };
  const search = await requestProvider('https://api.notion.com/v1/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({ filter: { property: 'object', value: 'page' }, page_size: 5 }),
  });
  if (!search.ok) return failureFrom(search);
  const pages = listOf(search.data, 'results');
  const parentId = pages.length > 0 ? textOf(pages[0].id) : '';
  if (!parentId) {
    return connected('Notion searched this workspace for the item; no shared page was available to create a page.');
  }
  const title = cleanText(context.title || context.brief || context.appName, 100);
  const create = await requestProvider('https://api.notion.com/v1/pages', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      parent: { page_id: parentId },
      properties: { title: { title: [{ type: 'text', text: { content: title } }] } },
      children: [
        {
          object: 'block',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', text: { content: actionPrompt(context).slice(0, 1800) } }] },
        },
      ],
    }),
  });
  if (!create.ok) return failureFrom(create);
  const created = asRecord(create.data);
  const pageId = textOf(created.id);
  const url = textOf(created.url);
  return connected(
    'Notion created page ' + (pageId || 'for this record') + (url ? ' (' + url + ')' : '') + '.'
  );
}

async function workAirtable(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: 'Bearer ' + key };
  const basesRequest = await requestProvider('https://api.airtable.com/v0/meta/bases?limit=10', { headers });
  if (!basesRequest.ok) return failureFrom(basesRequest);
  const bases = listOf(basesRequest.data, 'bases');
  const baseId = bases.length > 0 ? textOf(bases[0].id) : '';
  if (!baseId) {
    return failed('Airtable key works but no base is available for a new record.');
  }
  const tablesRequest = await requestProvider(
    'https://api.airtable.com/v0/meta/bases/' + encodeURIComponent(baseId) + '/tables',
    { headers }
  );
  if (!tablesRequest.ok) return failureFrom(tablesRequest);
  const tables = listOf(tablesRequest.data, 'tables');
  const table = tables[0];
  const tableId = table ? textOf(table.id) : '';
  const tableName = table ? textOf(table.name) : '';
  if (!tableId && !tableName) {
    return failed('Airtable base has no table for a new record.');
  }
  const fields = table ? asList(table.fields) : [];
  const primaryId = table ? textOf(table.primaryFieldId) : '';
  const primaryField = fields.find((field) => textOf(field.id) === primaryId) ?? fields[0];
  const primaryName = primaryField ? textOf(primaryField.name, 'Name') : 'Name';
  const values: Record<string, string> = {};
  values[primaryName] = cleanText(context.title || context.brief || context.appName, 240);
  const create = await requestProvider(
    'https://api.airtable.com/v0/' + encodeURIComponent(baseId) + '/' + encodeURIComponent(tableId || tableName),
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: values }),
    }
  );
  if (!create.ok) return failureFrom(create);
  const recordId = textOf(asRecord(create.data).id);
  return connected(
    'Airtable created record ' + (recordId || 'for this item') + ' in ' + (tableName || tableId) + '.'
  );
}

async function workGoogleMaps(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const queries = locationQueries(context, 8);
  if (queries.length === 0) queries.push(cleanText(context.appName, 80));
  let lastStatus = 'ZERO_RESULTS';
  for (const query of queries) {
    const request = await requestProvider(
      'https://maps.googleapis.com/maps/api/geocode/json?address=' +
        encodeURIComponent(query) +
        '&key=' +
        encodeURIComponent(key)
    );
    if (!request.ok) return failureFrom(request);
    const data = asRecord(request.data);
    const status = textOf(data.status);
    if (status === 'OK') {
      const first = asList(data.results)[0];
      const address = first ? textOf(first.formatted_address) : '';
      return connected(
        address ? 'Google Maps found ' + address + ' for this item.' : 'Google Maps geocoded this item.'
      );
    }
    lastStatus = status || 'an unexpected response';
    if (status !== 'ZERO_RESULTS' && status !== 'NOT_FOUND') break;
  }
  return failed('Google Maps returned ' + lastStatus + ' for this item.');
}

async function workGithub(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = {
    Authorization: 'Bearer ' + key,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ForgePilot-Founding-100',
    'Content-Type': 'application/json',
  };
  const reposRequest = await requestProvider(
    'https://api.github.com/user/repos?sort=updated&per_page=1&affiliation=owner,collaborator,organization_member',
    { headers }
  );
  if (!reposRequest.ok) return failureFrom(reposRequest);
  const repo = listOf(reposRequest.data)[0];
  const fullName = repo ? textOf(repo.full_name) : '';
  if (fullName) {
    const issueRequest = await requestProvider('https://api.github.com/repos/' + fullName + '/issues', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: cleanText(context.title || context.brief || context.appName, 120),
        body: actionPrompt(context).slice(0, 2000),
      }),
    });
    if (!issueRequest.ok) return failureFrom(issueRequest);
    const issue = asRecord(issueRequest.data);
    const number = textOf(issue.number);
    const url = textOf(issue.html_url);
    return connected(
      'GitHub created issue ' + (number ? '#' + number : '') + ' in ' + fullName + (url ? ' (' + url + ')' : '') + '.'
    );
  }
  const gistRequest = await requestProvider('https://api.github.com/gists', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      description: cleanText(context.appName + ' - ' + context.action, 180),
      public: false,
      files: { 'founding-record.md': { content: workText(context) } },
    }),
  });
  if (!gistRequest.ok) return failureFrom(gistRequest);
  const gistId = textOf(asRecord(gistRequest.data).id);
  return connected('GitHub saved a private gist ' + (gistId || 'for this record') + '.');
}

async function workShopify(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const token = (keys.SHOPIFY_ACCESS_TOKEN ?? '').trim();
  const { host, valid } = shopifyHost(keys);
  if (!token || !host) return failed('Add both Shopify values to run this action.', 'missing');
  if (!valid) return failed('Shopify store domain must be a myshopify.com host.', 'rejected');
  const request = await requestProvider('https://' + host + '/admin/api/2026-10/customers.json', {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customer: {
        first_name: cleanText(context.title || context.brief || context.appName, 50),
        last_name: 'Founding 100',
        note: workText(context),
        tags: 'founding-100',
      },
    }),
  });
  if (!request.ok) return failureFrom(request);
  const customer = asRecord(asRecord(request.data).customer);
  const customerId = textOf(customer.id);
  return connected('Shopify created customer ' + (customerId || 'for this record') + ' in ' + host + '.');
}

async function workTwilio(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const sid = (keys.TWILIO_ACCOUNT_SID ?? '').trim();
  const token = (keys.TWILIO_AUTH_TOKEN ?? '').trim();
  const from = (keys.TWILIO_FROM_NUMBER ?? '').trim();
  const to = (keys.TWILIO_TO_NUMBER ?? '').trim();
  if (!sid || !token || !from || !to) {
    return failed('Add the Twilio account SID, auth token, sender number and recipient number.', 'missing');
  }
  if (!sid.startsWith('AC') || !isAlnum(sid)) {
    return failed('Twilio account SID must start with AC.', 'rejected');
  }
  const form = new URLSearchParams();
  form.set('From', from);
  form.set('To', to);
  form.set('Body', workText(context).slice(0, 300));
  const request = await requestProvider('https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(sid + ':' + token),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  const messageSid = textOf(data.sid);
  const status = textOf(data.status);
  return connected(
    'Twilio sent SMS ' + (messageSid ? messageSid + ' ' : '') + 'to ' + to + (status ? ' (' + status + ')' : '') + '.'
  );
}

async function workHubspot(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const email = extractEmail(context.detail + ' ' + context.value);
  let url = 'https://api.hubapi.com/crm/v3/objects/companies';
  let properties: Record<string, string>;
  if (email) {
    url = 'https://api.hubapi.com/crm/v3/objects/contacts';
    properties = { email, firstname: cleanText(context.title || context.brief || context.appName, 80) };
  } else {
    properties = {
      name: cleanText(context.title || context.brief || context.appName, 100),
      description: actionPrompt(context).slice(0, 1000),
    };
  }
  const request = await requestProvider(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ properties }),
  });
  if (!request.ok) return failureFrom(request);
  const recordId = textOf(asRecord(request.data).id);
  return connected(
    'HubSpot created ' + (email ? 'contact' : 'company') + ' record ' + (recordId || 'for this item') + '.'
  );
}

async function workZendesk(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const subdomain = (keys.ZENDESK_SUBDOMAIN ?? '').trim().toLowerCase();
  const email = (keys.ZENDESK_EMAIL ?? '').trim();
  const token = (keys.ZENDESK_API_KEY ?? '').trim();
  if (!subdomain || !email || !token) {
    return failed('Add the Zendesk subdomain, agent email and API token.', 'missing');
  }
  if (!isSlug(subdomain)) return failed('Zendesk subdomain must use letters, numbers and hyphens.', 'rejected');
  const request = await requestProvider('https://' + subdomain + '.zendesk.com/api/v2/tickets.json', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(email + '/token:' + token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ticket: {
        subject: cleanText(context.title || context.brief || context.appName, 150),
        comment: { body: actionPrompt(context).slice(0, 2000) },
        requester: { name: context.appName, email },
      },
    }),
  });
  if (!request.ok) return failureFrom(request);
  const ticket = asRecord(asRecord(request.data).ticket);
  const ticketId = textOf(ticket.id);
  return connected('Zendesk created ticket ' + (ticketId ? '#' + ticketId : 'for this item') + '.');
}

async function workQuickBooks(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const realm = (keys.QUICKBOOKS_REALM_ID ?? '').trim();
  const token = (keys.QUICKBOOKS_ACCESS_TOKEN ?? '').trim();
  if (!realm || !token) return failed('Add the QuickBooks company ID and access token.', 'missing');
  if (!isAlnum(realm)) return failed('QuickBooks company ID must use letters and numbers.', 'rejected');
  const request = await requestProvider(
    'https://quickbooks.api.intuit.com/v3/company/' + realm + '/customer?minorversion=70',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        DisplayName: cleanText(context.title || context.brief || context.appName, 100),
        Notes: actionPrompt(context).slice(0, 500),
      }),
    }
  );
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  if (data.Fault !== undefined) return apiFailure('QuickBooks', data, 'customer was not created');
  const customer = asRecord(data.Customer);
  const customerId = textOf(customer.Id);
  return connected('QuickBooks created customer ' + (customerId || 'for this record') + '.');
}

async function workXero(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const id = (keys.XERO_CLIENT_ID ?? '').trim();
  const secret = (keys.XERO_CLIENT_SECRET ?? '').trim();
  if (!id || !secret) return failed('Add both Xero keys to run this action.', 'missing');
  const tokenRequest = await requestProvider('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(id + ':' + secret),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=accounting.contacts',
  });
  if (!tokenRequest.ok) return failureFrom(tokenRequest);
  const accessToken = textOf(asRecord(tokenRequest.data).access_token);
  if (!accessToken) {
    return failed('Xero did not return an access token. Check the accounting.contacts scope for this app.');
  }
  const connectionsRequest = await requestProvider('https://api.xero.com/connections', {
    headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
  });
  if (!connectionsRequest.ok) return failureFrom(connectionsRequest);
  const connection = listOf(connectionsRequest.data)[0];
  const tenantId = connection ? textOf(connection.tenantId) : '';
  if (!tenantId) return failed('Xero key works but no connected organisation is available.');
  const createRequest = await requestProvider('https://api.xero.com/api.xro/2.0/Contacts', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Xero-tenant-id': tenantId,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      Name: cleanText(context.title || context.brief || context.appName, 255),
      ContactStatus: 'ACTIVE',
    }),
  });
  if (!createRequest.ok) return failureFrom(createRequest);
  const contact = asList(asRecord(createRequest.data).Contacts)[0];
  const contactId = contact ? textOf(contact.ContactID) : '';
  return connected('Xero created contact ' + (contactId || 'for this record') + '.');
}

async function workOpenWeather(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const queries = locationQueries(context, 4);
  if (queries.length === 0) queries.push(cleanText(context.appName, 60));
  for (const city of queries) {
    const request = await requestProvider(
      'https://api.openweathermap.org/data/2.5/weather?q=' +
        encodeURIComponent(city) +
        '&appid=' +
        encodeURIComponent(key) +
        '&units=metric'
    );
    if (!request.ok) {
      if (request.statusCode === 400 || request.statusCode === 404) continue;
      return failureFrom(request);
    }
    const data = asRecord(request.data);
    const condition = asRecord(asList(data.weather)[0]);
    const main = asRecord(data.main);
    const description = textOf(condition.description, 'current weather');
    const temperature = textOf(main.temp);
    const place = textOf(data.name, city);
    return connected(
      'OpenWeather reports ' + description + (temperature ? ', ' + temperature + ' C' : '') + ' for ' + place + '.'
    );
  }
  return failed('OpenWeather could not find a city for this item. Add a city name to the item.');
}

async function workTavily(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const query = cleanText(
    (context.brief || context.title || context.appName) + (context.detail ? ' ' + context.detail : ''),
    400
  );
  const request = await requestProvider('https://api.tavily.com/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, max_results: 3, search_depth: 'basic' }),
  });
  if (!request.ok) return failureFrom(request);
  const results = listOf(request.data, 'results');
  const top = results[0];
  if (!top) return connected('Tavily searched for this item and found no results.');
  const title = cleanText(textOf(top.title, 'Top result'), 100);
  const url = textOf(top.url);
  return connected('Tavily found ' + results.length + ' results; top result: ' + title + (url ? ' (' + url + ')' : '') + '.');
}

async function workDeepgram(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const request = await requestProvider(
    'https://api.deepgram.com/v1/speak?model=aura-2-thalia-en',
    {
      method: 'POST',
      headers: { Authorization: 'Token ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: workText(context).slice(0, 1500) }),
    },
    true
  );
  if (!request.ok) return failureFrom(request);
  if (request.bytes <= 0) return failed('Deepgram returned no audio for this item.');
  return connected('Deepgram generated a ' + String(request.bytes) + '-byte speech clip for this item.');
}

async function workElevenLabs(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const request = await requestProvider(
    'https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM?output_format=mp3_44100_128',
    {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text: workText(context).slice(0, 1500),
        model_id: 'eleven_multilingual_v2',
      }),
    },
    true
  );
  if (!request.ok) return failureFrom(request);
  if (request.bytes <= 0) return failed('ElevenLabs returned no audio for this item.');
  return connected('ElevenLabs generated a ' + String(request.bytes) + '-byte voice clip for this item.');
}

function firstCalSlot(value: unknown): string {
  const root = asRecord(value);
  const slots = root.data !== undefined ? root.data : root;
  if (Array.isArray(slots)) {
    const first = slots[0];
    if (typeof first === 'string') return first;
    if (Array.isArray(first) && first.length > 0) {
      const slot = first[0];
      if (typeof slot === 'string') return slot;
      const record = asRecord(slot);
      return textOf(record.start) || textOf(record.time);
    }
    const record = asRecord(first);
    return textOf(record.start) || textOf(record.time);
  }
  const days = asRecord(slots);
  for (const key of Object.keys(days)) {
    const items = days[key];
    if (!Array.isArray(items) || items.length === 0) continue;
    const first = items[0];
    if (typeof first === 'string') return first;
    const record = asRecord(first);
    const start = textOf(record.start) || textOf(record.time);
    if (start) return start;
  }
  return '';
}

async function workCalCom(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const eventRequest = await requestProvider('https://api.cal.com/v2/event-types', {
    headers: { Authorization: 'Bearer ' + key, 'cal-api-version': '2026-06-12' },
  });
  if (!eventRequest.ok) return failureFrom(eventRequest);
  const eventPayload = asRecord(eventRequest.data);
  if (textOf(eventPayload.status) === 'error') {
    return apiFailure('Cal.com', eventPayload, 'event types were not returned');
  }
  const eventType = listOf(eventPayload.data)[0] ?? listOf(eventPayload, 'eventTypes')[0];
  const eventTypeId = eventType ? textOf(eventType.id) : '';
  if (!eventTypeId) {
    return failed('Cal.com key works but no event type is available for availability.');
  }
  const start = new Date();
  const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
  const slotsRequest = await requestProvider(
    'https://api.cal.com/v2/slots?eventTypeId=' +
      encodeURIComponent(eventTypeId) +
      '&start=' +
      start.toISOString().slice(0, 10) +
      '&end=' +
      end.toISOString().slice(0, 10) +
      '&timeZone=UTC',
    { headers: { Authorization: 'Bearer ' + key, 'cal-api-version': '2024-09-04' } }
  );
  if (!slotsRequest.ok) return failureFrom(slotsRequest);
  if (textOf(asRecord(slotsRequest.data).status) === 'error') {
    return apiFailure('Cal.com', slotsRequest.data, 'slots were not returned');
  }
  const slot = firstCalSlot(slotsRequest.data);
  const eventTitle = eventType ? textOf(eventType.title, 'the event type') : 'the event type';
  const item = cleanText(context.title || context.brief || context.appName, 80);
  return connected(
    slot
      ? 'Cal.com found the next available slot at ' + slot + ' for ' + eventTitle + ' (' + item + ').'
      : 'Cal.com checked availability for ' + eventTitle + '; no open slot in the next 7 days for ' + item + '.'
  );
}

async function workDiscord(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: 'Bot ' + key, 'Content-Type': 'application/json' };
  const guildsRequest = await requestProvider('https://discord.com/api/v10/users/@me/guilds', { headers });
  if (!guildsRequest.ok) return failureFrom(guildsRequest);
  const guild = listOf(guildsRequest.data)[0];
  const guildId = guild ? textOf(guild.id) : '';
  if (!guildId) return failed('Discord bot is not in a server that has a text channel.');
  const channelsRequest = await requestProvider(
    'https://discord.com/api/v10/guilds/' + encodeURIComponent(guildId) + '/channels',
    { headers }
  );
  if (!channelsRequest.ok) return failureFrom(channelsRequest);
  const channels = listOf(channelsRequest.data);
  const channel = channels.find((item) => item.type === 0) ?? channels.find((item) => item.type === 5);
  const channelId = channel ? textOf(channel.id) : '';
  if (!channelId) return failed('Discord server has no text channel for this message.');
  const post = await requestProvider(
    'https://discord.com/api/v10/channels/' + encodeURIComponent(channelId) + '/messages',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: workText(context).slice(0, 1900) }),
    }
  );
  if (!post.ok) return failureFrom(post);
  const messageId = textOf(asRecord(post.data).id);
  const channelName = channel ? textOf(channel.name) : '';
  return connected('Discord posted message ' + (messageId || 'for this item') + ' in #' + (channelName || channelId) + '.');
}

async function workCloudinary(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const cloud = (keys.CLOUDINARY_CLOUD_NAME ?? '').trim().toLowerCase();
  const apiKey = (keys.CLOUDINARY_API_KEY ?? '').trim();
  const apiSecret = (keys.CLOUDINARY_API_SECRET ?? '').trim();
  if (!cloud || !apiKey || !apiSecret) {
    return failed('Add the Cloudinary cloud name, API key and API secret.', 'missing');
  }
  if (!isSlug(cloud)) return failed('Cloudinary cloud name must use letters, numbers and hyphens.', 'rejected');
  const title = cleanText(context.title || context.brief || context.appName, 60);
  const subtitle = cleanText(workText(context), 110);
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">' +
    '<rect width="1200" height="630" fill="#0f172a"/>' +
    '<text x="60" y="290" fill="#ffffff" font-family="Arial" font-size="50">' + escapeHtml(title) + '</text>' +
    '<text x="60" y="360" fill="#cbd5e1" font-family="Arial" font-size="26">' + escapeHtml(subtitle) + '</text>' +
    '<text x="60" y="540" fill="#94a3b8" font-family="Arial" font-size="24">' + escapeHtml(cleanText(context.appName, 60)) + '</text>' +
    '</svg>';
  const form = new URLSearchParams();
  form.set('file', 'data:image/svg+xml;base64,' + btoa(asciiOnly(svg)));
  form.set('public_id', 'founding-100/' + slugOf(context.appName) + '/' + Date.now().toString(36));
  const request = await requestProvider(
    'https://api.cloudinary.com/v1_1/' + cloud + '/image/upload',
    {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + btoa(apiKey + ':' + apiSecret),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    }
  );
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  const publicId = textOf(data.public_id);
  const url = textOf(data.secure_url);
  return connected(
    'Cloudinary uploaded image ' + (publicId || 'for this record') + (url ? ' (' + url + ')' : '') + '.'
  );
}

async function workAlgolia(keys: Readonly<Record<string, string>>, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const appId = (keys.ALGOLIA_APPLICATION_ID ?? '').trim();
  const adminKey = (keys.ALGOLIA_ADMIN_KEY ?? '').trim();
  if (!appId || !adminKey) return failed('Add the Algolia application ID and admin key.', 'missing');
  if (!isAlnum(appId)) return failed('Algolia application ID must use letters and numbers.', 'rejected');
  const indexName = 'founding_' + slugOf(context.appName).split('-').join('_');
  const objectId = 'rec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const record = {
    objectID: objectId,
    title: cleanText(context.title || context.brief || context.appName, 240),
    detail: cleanText(context.detail || context.sourceDetail, 800),
    value: cleanText(context.value || context.format, 120),
    app: context.appName,
    action: context.action,
    createdAt: new Date().toISOString(),
  };
  const request = await requestProvider(
    'https://' + appId.toLowerCase() + '-dsn.algolia.net/1/indexes/' + encodeURIComponent(indexName) + '/' + encodeURIComponent(objectId),
    {
      method: 'PUT',
      headers: {
        'X-Algolia-Application-Id': appId,
        'X-Algolia-API-Key': adminKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(record),
    }
  );
  if (!request.ok) return failureFrom(request);
  return connected('Algolia indexed record ' + objectId + ' in ' + indexName + '.');
}

async function workPostHog(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const projectsRequest = await requestProvider('https://us.posthog.com/api/projects/', { headers });
  if (!projectsRequest.ok) return failureFrom(projectsRequest);
  const projects = listOf(projectsRequest.data, 'results');
  const project = projects[0];
  const projectId = project ? textOf(project.id) : '';
  if (!projectId) return failed('PostHog key works but no project is available for an annotation.');
  const request = await requestProvider(
    'https://us.posthog.com/api/projects/' + encodeURIComponent(projectId) + '/annotations/',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        content: cleanText(context.appName + ': ' + context.action + ' - ' + (context.title || context.brief || context.appName), 200),
        date_marker: new Date().toISOString(),
        scope: 'project',
      }),
    }
  );
  if (!request.ok) return failureFrom(request);
  const annotationId = textOf(asRecord(request.data).id);
  return connected('PostHog created annotation ' + (annotationId || 'for this record') + ' in project ' + projectId + '.');
}

async function workLinear(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const headers = { Authorization: key, 'Content-Type': 'application/json' };
  const teamRequest = await requestProvider('https://api.linear.app/graphql', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: '{ teams { nodes { id name key } } }' }),
  });
  if (!teamRequest.ok) return failureFrom(teamRequest);
  const teamRoot = asRecord(teamRequest.data);
  if (asList(teamRoot.errors).length > 0) return apiFailure('Linear', teamRoot, 'team lookup failed');
  const teams = listOf(asRecord(asRecord(teamRoot.data).teams), 'nodes');
  const team = teams[0];
  const teamId = team ? textOf(team.id) : '';
  if (!teamId) return failed('Linear key works but no team is available for a new issue.');
  const mutation = await requestProvider('https://api.linear.app/graphql', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query: 'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url } } }',
      variables: {
        input: {
          teamId,
          title: cleanText(context.title || context.brief || context.appName, 120),
          description: actionPrompt(context).slice(0, 1500),
        },
      },
    }),
  });
  if (!mutation.ok) return failureFrom(mutation);
  const mutationRoot = asRecord(mutation.data);
  if (asList(mutationRoot.errors).length > 0) return apiFailure('Linear', mutationRoot, 'issue was not created');
  const issueCreate = asRecord(asRecord(mutationRoot.data).issueCreate);
  const issue = asRecord(issueCreate.issue);
  const identifier = textOf(issue.identifier) || textOf(issue.id);
  if (issueCreate.success === false || !identifier) {
    return failed('Linear did not create an issue for this item.');
  }
  const url = textOf(issue.url);
  return connected('Linear created issue ' + identifier + (url ? ' (' + url + ')' : '') + '.');
}

async function workVercel(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const title = cleanText(context.title || context.brief || context.appName, 120);
  const text = cleanText(workText(context), 500);
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title></head>' +
    '<body style="font-family:Arial,sans-serif;padding:40px"><h1>' + escapeHtml(title) + '</h1>' +
    '<p>' + escapeHtml(text) + '</p><p>' + escapeHtml(context.appName + ' - ' + context.action) + '</p></body></html>';
  const request = await requestProvider('https://api.vercel.com/v13/deployments', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'founding-100-' + slugOf(context.appName),
      files: [{ file: 'index.html', data: btoa(asciiOnly(html)), encoding: 'base64' }],
      projectSettings: { framework: null },
    }),
  });
  if (!request.ok) return failureFrom(request);
  const data = asRecord(request.data);
  const deploymentId = textOf(data.id);
  const url = textOf(data.url);
  return connected(
    'Vercel started deployment ' + (deploymentId || 'for this record') + (url ? ' at https://' + url : '') + '.'
  );
}

async function workSupabase(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const payload = decodeJwtPayload(key);
  if (!payload || payload.role !== 'service_role') {
    return failed('Key is not a Supabase service role token.', 'rejected');
  }
  if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) {
    return failed('Supabase token is expired.', 'rejected');
  }
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  if (!ref || !isAlnum(ref)) {
    return failed('Supabase service role token has no project ref.', 'rejected');
  }
  const base = 'https://' + ref + '.supabase.co';
  const bucket = 'founding-100';
  const authHeaders = { apikey: key, Authorization: 'Bearer ' + key };
  const ensure = await requestProvider(base + '/storage/v1/bucket', {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: bucket, name: bucket, public: false }),
  });
  if (!ensure.ok && ensure.statusCode !== 400 && ensure.statusCode !== 409) {
    return failureFrom(ensure);
  }
  const objectId = 'rec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const objectPath = slugOf(context.appName) + '/' + objectId + '.json';
  const record = {
    app: context.appName,
    action: context.action,
    title: cleanText(context.title || context.brief || context.appName, 240),
    detail: cleanText(context.detail || context.sourceDetail, 1000),
    value: cleanText(context.value || context.format, 160),
    createdAt: new Date().toISOString(),
  };
  const upload = await requestProvider(base + '/storage/v1/object/' + bucket + '/' + objectPath, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'x-upsert': 'true' },
    body: JSON.stringify(record),
  });
  if (!upload.ok) return failureFrom(upload);
  return connected('Supabase stored this record at ' + bucket + '/' + objectPath + '.');
}

async function workMailchimp(key: string, context: ProviderActionContext): Promise<ProviderActionOutcome> {
  const match = /^(.+)-([a-z]{2,4}[0-9]*)$/i.exec(key);
  if (!match) {
    return failed('Mailchimp key must end with its data-center suffix.', 'rejected');
  }
  const dataCenter = match[2].toLowerCase();
  const name = cleanText(context.title || context.brief || context.appName, 100);
  const html =
    '<div style="font-family:Arial,sans-serif"><h1>' + escapeHtml(name) + '</h1>' +
    '<p>' + escapeHtml(cleanText(actionPrompt(context), 1500)) + '</p></div>';
  const request = await requestProvider('https://' + dataCenter + '.api.mailchimp.com/3.0/templates', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa('founding:' + key), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, html }),
  });
  if (!request.ok) return failureFrom(request);
  const templateId = textOf(asRecord(request.data).id);
  return connected('Mailchimp created newsletter template ' + (templateId || 'for this record') + '.');
}

const COMPANION_ENV: Record<string, string> = {
  SHOPIFY_STORE_DOMAIN: 'SHOPIFY_ACCESS_TOKEN',
  TWILIO_ACCOUNT_SID: 'TWILIO_AUTH_TOKEN',
  TWILIO_FROM_NUMBER: 'TWILIO_AUTH_TOKEN',
  TWILIO_TO_NUMBER: 'TWILIO_AUTH_TOKEN',
  ZENDESK_SUBDOMAIN: 'ZENDESK_API_KEY',
  ZENDESK_EMAIL: 'ZENDESK_API_KEY',
  QUICKBOOKS_REALM_ID: 'QUICKBOOKS_ACCESS_TOKEN',
  XERO_CLIENT_SECRET: 'XERO_CLIENT_ID',
  CLOUDINARY_CLOUD_NAME: 'CLOUDINARY_API_SECRET',
  CLOUDINARY_API_KEY: 'CLOUDINARY_API_SECRET',
  ALGOLIA_APPLICATION_ID: 'ALGOLIA_ADMIN_KEY',
};

/**
 * Runs the app's main server action with the subscriber's own keys. Every
 * provider makes a real request for the item: AI keys write the draft,
 * Stripe creates a customer, Resend sends an email, Slack and Discord post
 * messages, and the other keys create or update their provider resources.
 * Companion settings (store domain, account SID, cloud name and so on) are
 * used by their provider's single request. Any failed key stops the action.
 */
export async function runProviderAction(
  envVar: string,
  value: string,
  keys: Readonly<Record<string, string>>,
  context: ProviderActionContext
): Promise<ProviderActionOutcome> {
  const key = value.trim();
  if (!key) {
    return { ok: false, status: 'missing', detail: 'Key is not set on this server.' };
  }

  const companion = COMPANION_ENV[envVar];
  if (companion) {
    return connected('Used with ' + companion + ' for this action.');
  }

  switch (envVar) {
    case 'OPENAI_API_KEY':
      return workOpenAi(key, context);
    case 'ANTHROPIC_API_KEY':
      return workAnthropic(key, context);
    case 'STRIPE_SECRET_KEY':
      return workStripe(key, context);
    case 'RESEND_API_KEY':
      return workResend(key, context);
    case 'SLACK_BOT_TOKEN':
      return workSlack(key, context);
    case 'NOTION_API_KEY':
      return workNotion(key, context);
    case 'AIRTABLE_API_KEY':
      return workAirtable(key, context);
    case 'GOOGLE_MAPS_API_KEY':
      return workGoogleMaps(key, context);
    case 'GITHUB_TOKEN':
      return workGithub(key, context);
    case 'SHOPIFY_ACCESS_TOKEN':
      return workShopify(keys, context);
    case 'TWILIO_AUTH_TOKEN':
      return workTwilio(keys, context);
    case 'HUBSPOT_API_KEY':
      return workHubspot(key, context);
    case 'ZENDESK_API_KEY':
      return workZendesk(keys, context);
    case 'QUICKBOOKS_ACCESS_TOKEN':
      return workQuickBooks(keys, context);
    case 'XERO_CLIENT_ID':
      return workXero(keys, context);
    case 'OPENWEATHER_API_KEY':
      return workOpenWeather(key, context);
    case 'TAVILY_API_KEY':
      return workTavily(key, context);
    case 'DEEPGRAM_API_KEY':
      return workDeepgram(key, context);
    case 'ELEVENLABS_API_KEY':
      return workElevenLabs(key, context);
    case 'CAL_COM_API_KEY':
      return workCalCom(key, context);
    case 'DISCORD_BOT_TOKEN':
      return workDiscord(key, context);
    case 'CLOUDINARY_API_SECRET':
      return workCloudinary(keys, context);
    case 'ALGOLIA_ADMIN_KEY':
      return workAlgolia(keys, context);
    case 'POSTHOG_API_KEY':
      return workPostHog(key, context);
    case 'LINEAR_API_KEY':
      return workLinear(key, context);
    case 'VERCEL_TOKEN':
      return workVercel(key, context);
    case 'SUPABASE_SERVICE_ROLE_KEY':
      return workSupabase(key, context);
    case 'MAILCHIMP_API_KEY':
      return workMailchimp(key, context);
    default:
      return failed('No provider action is available for this key.');
  }
}
`;
}
