/**
 * Server-side provider checks for the BYOK keys a Founding 100 subscriber
 * submits with a claim.
 *
 * A claim calls `verifyFoundingKeys` before it reserves a slot, so a mistyped
 * or unavailable key never uses the subscriber's only free app. The check
 * logic mirrors `verifyProviderKey` in the generated app's
 * `src/lib/integrations/providers.ts` (see `founding-provider-code.ts`), and
 * the tests compare both sides for every integration key.
 *
 * Only a short status and detail leave this module. Key values, authorization
 * headers and raw provider responses never do.
 */
export type ProviderCheckStatus =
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

export interface ByokKeyFailure {
  /** The key the provider check ran against. */
  envVar: string;
  /** Every submitted key checked in the same provider request. */
  envVars: string[];
  label: string;
  status: ProviderCheckStatus;
  detail: string;
}

export interface ByokKeyCheckResult {
  ok: boolean;
  failures: ByokKeyFailure[];
}

const CHECK_TIMEOUT_MS = 8000;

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
 * works. This mirrors the generated app's `verifyProviderKey`.
 */
export async function verifyByokKey(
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

interface ProviderGroup {
  envVar: string;
  label: string;
  envVars: readonly string[];
}

// Keys that belong to one provider are tested together with one request.
const PROVIDER_GROUP_LIST: readonly ProviderGroup[] = [
  {
    envVar: 'SHOPIFY_ACCESS_TOKEN',
    label: 'Shopify',
    envVars: ['SHOPIFY_ACCESS_TOKEN', 'SHOPIFY_STORE_DOMAIN'],
  },
  {
    envVar: 'TWILIO_ACCOUNT_SID',
    label: 'Twilio',
    envVars: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_TO_NUMBER'],
  },
  {
    envVar: 'ZENDESK_API_KEY',
    label: 'Zendesk',
    envVars: ['ZENDESK_SUBDOMAIN', 'ZENDESK_EMAIL', 'ZENDESK_API_KEY'],
  },
  {
    envVar: 'QUICKBOOKS_ACCESS_TOKEN',
    label: 'QuickBooks',
    envVars: ['QUICKBOOKS_REALM_ID', 'QUICKBOOKS_ACCESS_TOKEN'],
  },
  {
    envVar: 'XERO_CLIENT_ID',
    label: 'Xero',
    envVars: ['XERO_CLIENT_ID', 'XERO_CLIENT_SECRET'],
  },
  {
    envVar: 'CLOUDINARY_API_KEY',
    label: 'Cloudinary',
    envVars: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  },
  {
    envVar: 'ALGOLIA_ADMIN_KEY',
    label: 'Algolia',
    envVars: ['ALGOLIA_APPLICATION_ID', 'ALGOLIA_ADMIN_KEY'],
  },
];

const PROVIDER_GROUPS: Readonly<Record<string, ProviderGroup>> = Object.fromEntries(
  PROVIDER_GROUP_LIST.flatMap((group) =>
    group.envVars.map((envVar): [string, ProviderGroup] => [envVar, group])
  )
);

/**
 * Checks every integration an app declares with its provider. Multi-key
 * providers (Twilio, Cloudinary and others) make one request for the whole
 * group. Every failure leaves the slot untouched.
 */
export async function verifyFoundingKeys(
  integrations: readonly { envVar: string; label: string }[],
  keys: Readonly<Record<string, string>>
): Promise<ByokKeyCheckResult> {
  const pending = new Map<
    string,
    {
      envVar: string;
      label: string;
      envVars: string[];
    }
  >();

  for (const integration of integrations) {
    const group = PROVIDER_GROUPS[integration.envVar];
    const groupId = group ? group.envVars.join(',') : integration.envVar;
    const existing = pending.get(groupId);
    if (existing) {
      if (!existing.envVars.includes(integration.envVar)) {
        existing.envVars.push(integration.envVar);
      }
      continue;
    }
    pending.set(groupId, {
      envVar: group?.envVar ?? integration.envVar,
      label: group?.label ?? integration.label,
      envVars: [integration.envVar],
    });
  }

  const results = await Promise.all(
    Array.from(pending.values()).map(async (item) => {
      let check: ProviderCheckResult;
      try {
        const value = (keys[item.envVar] ?? '').trim();
        check = await verifyByokKey(item.envVar, value, keys);
      } catch {
        check = {
          ok: false,
          status: 'unverified',
          detail: 'The key could not be checked.',
        };
      }
      return { ...item, ...check };
    })
  );

  const failures = results
    .filter((result) => !result.ok)
    .map((result) => ({
      envVar: result.envVar,
      envVars: result.envVars,
      label: result.label,
      status: result.status,
      detail: result.detail,
    }));

  return { ok: failures.length === 0, failures };
}

/**
 * Builds the user-facing error for a failed key check. It never includes a
 * key value, and it always says that no slot was used.
 */
export function byokCheckFailureMessage(failures: readonly ByokKeyFailure[]): string {
  const details = failures.map((failure) => `${failure.label}: ${failure.detail}`).join(' ');
  const rejected = failures.some(
    (failure) => failure.status === 'rejected' || failure.status === 'missing'
  );
  const unconfirmed = failures.some(
    (failure) => failure.status === 'unverified' || failure.status === 'unreachable'
  );
  const keyWord = failures.length === 1 ? 'the key' : 'the keys';
  const nextStep =
    rejected && unconfirmed
      ? `Fix ${keyWord} that failed, or try again in a moment.`
      : rejected
        ? `Fix ${keyWord} and try again.`
        : keyWord === 'the key'
          ? 'Check the key value, or try again in a moment.'
          : 'Check the key values, or try again in a moment.';
  return `Founding 100 key check failed. ${details} ${nextStep} No free app slot was used.`;
}
