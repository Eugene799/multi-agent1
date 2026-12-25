import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { all, isPostgres, run, transaction, type Db } from './db';

/**
 * Per-app settings and secret keys for generated apps. Every value is encrypted
 * with AES-256-GCM before it reaches the database. Published apps load the
 * decrypted values from the platform route only inside their server-side API
 * runtime, so browser assets never carry them and release artifacts contain
 * only a signed project token.
 */
export const APP_SETTINGS_KEY_ENV = 'FORGEPILOT_APP_SECRETS_KEY';
/** Previous key kept temporarily so old saved values and tokens still work during rotation. */
export const APP_SETTINGS_KEY_OLD_ENV = 'FORGEPILOT_APP_SECRETS_KEY_OLD';
const APP_SETTINGS_KEY_FALLBACK_ENV = 'FORGEPILOT_APP_SECRETS_KEY_FALLBACK';
export const APP_SETTINGS_MAX_COUNT = 50;
export const APP_SETTING_NAME_MAX_LENGTH = 64;
export const APP_SETTING_VALUE_MAX_LENGTH = 8192;
export const PUBLISHED_APP_ENV_HOST = 'platform.internal';
export const PUBLISHED_APP_ENV_ENDPOINT = `https://${PUBLISHED_APP_ENV_HOST}/api/deploy/app-env`;
export const PUBLISHED_APP_ENV_TOKEN_HEADER = 'x-forgepilot-app-env-token';

/**
 * The internal host is reachable only through the PLATFORM service binding. A
 * published Worker on the platform calls this host, so an unrelated public
 * host cannot redeem a token even if a release artifact leaks it.
 */
export function isPublishedAppEnvInternalRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname === PUBLISHED_APP_ENV_HOST;
  } catch {
    return false;
  }
}

/**
 * Published Workers deployed to a user's own Cloudflare account through
 * Composio have no PLATFORM service binding. They may call the env route on
 * the configured public APP_URL origin with the same project-scoped signed
 * token over HTTPS. Other public hosts stay refused.
 */
export function isPublishedAppEnvAllowedRequest(
  request: Request,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): boolean {
  if (isPublishedAppEnvInternalRequest(request)) return true;
  try {
    const requestUrl = new URL(request.url);
    const configured = (env.APP_URL || '').trim();
    if (!configured) return false;
    const appUrl = new URL(configured);
    const allowedAppUrl =
      appUrl.protocol === 'https:' ||
      (appUrl.protocol === 'http:' &&
        (appUrl.hostname === 'localhost' ||
          appUrl.hostname === '127.0.0.1' ||
          appUrl.hostname === '[::1]'));
    return allowedAppUrl && requestUrl.origin === appUrl.origin;
  } catch {
    return false;
  }
}

export type AppSettingKind = 'setting' | 'secret';

export interface AppSettingView {
  name: string;
  kind: AppSettingKind;
  /** Present only for non-secret settings that could be decrypted. */
  value?: string;
  /** True for a setting whose saved value cannot be read with the current key. */
  unreadable?: boolean;
  updatedAt: string;
}

export interface SavedAppSetting {
  name: string;
  kind: AppSettingKind;
  updatedAt: string;
}

export interface AppSettingsKeyResolution {
  key: string;
  /** Previous key allowed only for fallback decryption and token checks. */
  oldKey: string | null;
  /** Set when a previous key is present but too short to use. */
  oldKeyError: string | null;
  error: string | null;
}

export type AppSettingsErrorCode =
  | 'invalid_name'
  | 'invalid_kind'
  | 'invalid_value'
  | 'limit_reached'
  | 'settings_not_configured'
  | 'settings_unreadable';

export class AppSettingsError extends Error {
  readonly code: AppSettingsErrorCode;
  readonly status: number;

  constructor(message: string, code: AppSettingsErrorCode, status: number) {
    super(message);
    this.name = 'AppSettingsError';
    this.code = code;
    this.status = status;
  }
}

type Env = Record<string, string | undefined>;

function cleanEnvValue(value: string | undefined): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^MY_/i.test(trimmed)) return '';
  if (/^your[-_ ]/i.test(trimmed)) return '';
  if (/^placeholder/i.test(trimmed)) return '';
  return trimmed;
}

export async function getAppSettingsEnvironment(): Promise<Env> {
  try {
    const context = await getCloudflareContext({ async: true });
    return { ...process.env, ...(context.env as Env) };
  } catch {
    return process.env;
  }
}

export function resolveAppSettingsKey(
  env: Env = process.env
): AppSettingsKeyResolution {
  const raw = cleanEnvValue(env[APP_SETTINGS_KEY_ENV]);
  const rawOld =
    cleanEnvValue(env[APP_SETTINGS_KEY_OLD_ENV]) ||
    cleanEnvValue(env[APP_SETTINGS_KEY_FALLBACK_ENV]);
  let oldKey: string | null = null;
  let oldKeyError: string | null = null;
  if (rawOld) {
    if (rawOld.length < 16) {
      oldKeyError = `${APP_SETTINGS_KEY_OLD_ENV} must have at least 16 characters when set. Correct the previous key or remove it.`;
    } else if (rawOld !== raw) {
      oldKey = rawOld;
    }
  }
  if (!raw) {
    return {
      key: '',
      oldKey,
      oldKeyError,
      error: `${APP_SETTINGS_KEY_ENV} is not set. Set it as a Worker secret to save and read app settings and secret keys.`,
    };
  }
  if (raw.length < 16) {
    return {
      key: '',
      oldKey,
      oldKeyError,
      error: `${APP_SETTINGS_KEY_ENV} must have at least 16 characters. Set a longer random value as a Worker secret.`,
    };
  }
  return { key: raw, oldKey, oldKeyError, error: null };
}

export async function resolveAppSettingsKeyAsync(): Promise<AppSettingsKeyResolution> {
  return resolveAppSettingsKey(await getAppSettingsEnvironment());
}

const RESERVED_APP_SETTING_NAMES = new Set([
  'DATABASE_URL',
  'PLATFORM',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'HOME',
  'PWD',
  'TMP',
  'TEMP',
  'TMPDIR',
  'PORT',
  'HOST',
  'HOSTNAME',
  'TZ',
]);

const RESERVED_APP_SETTING_PREFIXES = [
  'FORGEPILOT_',
  'CLOUDFLARE_',
  'CF_',
  'NODE_',
  '__',
];

/** Returns a user-facing problem with a setting name, or null when it is valid. */
export function appSettingNameProblem(rawName: string): string | null {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) {
    return 'Enter a setting name, for example STRIPE_SECRET_KEY.';
  }
  if (name.length > APP_SETTING_NAME_MAX_LENGTH) {
    return `Keep each setting name at ${APP_SETTING_NAME_MAX_LENGTH} characters or fewer.`;
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    return 'Use capital letters, digits and underscores only, and start with a letter, for example STRIPE_SECRET_KEY.';
  }
  if (name.startsWith('NEXT_PUBLIC_')) {
    return 'Names that start with NEXT_PUBLIC_ can reach browser code. Choose another name; app settings and secret keys stay on the server.';
  }
  if (
    RESERVED_APP_SETTING_NAMES.has(name) ||
    RESERVED_APP_SETTING_PREFIXES.some((prefix) => name.startsWith(prefix))
  ) {
    return `${name} is reserved by the platform. Choose another name.`;
  }
  return null;
}

export function appSettingKindProblem(rawKind: unknown): string | null {
  if (rawKind === 'setting' || rawKind === 'secret') return null;
  return 'Choose Setting for a non-secret value or Secret key for an API key or password.';
}

export function appSettingValueProblem(rawValue: unknown): string | null {
  if (typeof rawValue !== 'string') return 'The value must be text.';
  if (rawValue.includes('\0')) return 'Values cannot contain null characters.';
  if (rawValue.length > APP_SETTING_VALUE_MAX_LENGTH) {
    return 'Keep each value at 8,192 characters or fewer.';
  }
  return null;
}

function normalizeKind(raw: unknown): AppSettingKind {
  return raw === 'secret' ? 'secret' : 'setting';
}

export interface SettingEncryptionContext {
  projectId: string;
  name: string;
  kind: AppSettingKind;
}

function appSettingKeyMaterial(encryptionSecret: string): Buffer {
  return createHash('sha256')
    .update('forgepilot:app-settings:v1\0')
    .update(encryptionSecret)
    .digest();
}

function appSettingAad(context: SettingEncryptionContext): Buffer {
  return Buffer.from(
    `forgepilot:app-settings:v1\0${context.projectId}\0${context.name}\0${context.kind}`,
    'utf8'
  );
}

/**
 * AES-256-GCM with a random 96-bit IV. The project id, name and kind are bound
 * as additional authenticated data, so ciphertext copied to another setting
 * or converted between Setting and Secret key fails authentication.
 */
export function encryptAppSettingValue(
  value: string,
  encryptionSecret: string,
  context: SettingEncryptionContext
): string {
  if (!encryptionSecret) throw new Error('An encryption key is required.');
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    appSettingKeyMaterial(encryptionSecret),
    iv
  );
  cipher.setAAD(appSettingAad(context));
  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return `v1.${iv.toString('base64url')}.${cipher
    .getAuthTag()
    .toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptAppSettingValue(
  payload: string,
  encryptionSecret: string,
  context: SettingEncryptionContext
): string {
  if (!encryptionSecret) throw new Error('An encryption key is required.');
  const parts = String(payload || '').split('.');
  const [version, ivRaw, tagRaw, ciphertextRaw] = parts;
  if (
    parts.length !== 4 ||
    version !== 'v1' ||
    !ivRaw ||
    !tagRaw ||
    ciphertextRaw === undefined
  ) {
    throw new Error('Unsupported encrypted app setting format.');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    appSettingKeyMaterial(encryptionSecret),
    Buffer.from(ivRaw, 'base64url')
  );
  decipher.setAAD(appSettingAad(context));
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextRaw, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export interface AppSettingDecryptResult {
  value: string;
  usedFallback: boolean;
}

/**
 * Decrypts with the current key first and, while a rotation is in progress,
 * retries with the previous key. New writes still use the current key only.
 */
export function decryptAppSettingValueWithFallback(
  payload: string,
  encryptionKey: string,
  context: SettingEncryptionContext,
  fallbackEncryptionKey?: string | null
): AppSettingDecryptResult {
  try {
    return {
      value: decryptAppSettingValue(payload, encryptionKey, context),
      usedFallback: false,
    };
  } catch (primaryError) {
    if (!fallbackEncryptionKey || fallbackEncryptionKey === encryptionKey) {
      throw primaryError;
    }
    try {
      return {
        value: decryptAppSettingValue(
          payload,
          fallbackEncryptionKey,
          context
        ),
        usedFallback: true,
      };
    } catch {
      throw primaryError;
    }
  }
}

/** Signs one project's server-side environment token with the settings key. */
export function publishedAppEnvToken(
  projectId: string,
  encryptionSecret: string
): string {
  return createHmac('sha256', encryptionSecret)
    .update(`forgepilot-published-app-env\0${projectId}`)
    .digest('hex');
}

function tokenMatches(
  projectId: string,
  token: string,
  encryptionSecret: string
): boolean {
  const expected = Buffer.from(
    publishedAppEnvToken(projectId, encryptionSecret),
    'utf8'
  );
  const given = Buffer.from(token, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Checks a project token against the current key, then the previous fallback
 * key while a rotation is in progress. New tokens are always signed with the
 * current key only.
 */
export function verifyPublishedAppEnvToken(
  projectId: string,
  token: string,
  encryptionSecret: string,
  fallbackEncryptionSecret?: string | null
): boolean {
  if (!projectId || !token || !encryptionSecret) return false;
  if (tokenMatches(projectId, token, encryptionSecret)) return true;
  if (
    !fallbackEncryptionSecret ||
    fallbackEncryptionSecret === encryptionSecret
  ) {
    return false;
  }
  return tokenMatches(projectId, token, fallbackEncryptionSecret);
}

interface AppSettingRow {
  name: string;
  kind: string;
  value_encrypted: string;
  updated_at: string;
}

/**
 * Lists one app's settings for the management panel. Secret key values are
 * never returned; they are decrypted only to confirm the current key can still
 * read them. Any value that fails authentication is marked unreadable instead
 * of breaking the whole list.
 */
export async function listAppSettings(
  workspaceId: string,
  projectId: string,
  encryptionKey: string | null,
  fallbackEncryptionKey: string | null = null
): Promise<AppSettingView[]> {
  const rows = await all<AppSettingRow>(
    `SELECT name, kind, value_encrypted, updated_at
       FROM project_app_settings
      WHERE workspace_id = ? AND project_id = ?
      ORDER BY name ASC`,
    [workspaceId, projectId]
  );
  return rows.map((row) => {
    const name = String(row.name);
    const kind = normalizeKind(row.kind);
    const base = {
      name,
      kind,
      updatedAt: String(row.updated_at),
    };
    if (!encryptionKey) return { ...base, unreadable: true };
    try {
      const { value } = decryptAppSettingValueWithFallback(
        String(row.value_encrypted),
        encryptionKey,
        { projectId, name, kind },
        fallbackEncryptionKey
      );
      return kind === 'secret' ? base : { ...base, value };
    } catch {
      return { ...base, unreadable: true };
    }
  });
}

/**
 * Decrypts every value for one published app's server runtime. Any unreadable
 * row fails closed with a clear error instead of handing the app partial
 * settings that would fail later in an unexpected place.
 */
export async function readAppSettingsForRuntime(
  projectId: string,
  encryptionKey: string,
  fallbackEncryptionKey: string | null = null
): Promise<Record<string, string>> {
  const rows = await all<{
    name: string;
    kind: string;
    value_encrypted: string;
  }>(
    `SELECT name, kind, value_encrypted
       FROM project_app_settings
      WHERE project_id = ?
      ORDER BY name ASC`,
    [projectId]
  );
  const env: Record<string, string> = {};
  for (const row of rows) {
    const name = String(row.name);
    const kind = normalizeKind(row.kind);
    try {
      env[name] = decryptAppSettingValueWithFallback(
        String(row.value_encrypted),
        encryptionKey,
        { projectId, name, kind },
        fallbackEncryptionKey
      ).value;
    } catch {
      throw new AppSettingsError(
        `${name} could not be decrypted with the current ${APP_SETTINGS_KEY_ENV} or the previous fallback key. Save its value again, or restore the previous key.`,
        'settings_unreadable',
        500
      );
    }
  }
  return env;
}

export interface SaveAppSettingInput {
  workspaceId: string;
  projectId: string;
  name: string;
  kind: string;
  /** Omitted on an edit keeps the saved value, including a hidden secret. */
  value?: string;
  createdBy: string;
  encryptionKey: string;
  /** Previous key used to read an existing value while a rotation is in progress. */
  fallbackEncryptionKey?: string | null;
  now?: string;
}

/**
 * Adds or updates one setting. A blank value on an existing entry keeps the
 * saved ciphertext, so a secret can be renamed between kinds or saved again
 * without sending the value back to the browser. Values are encrypted before
 * the write, and the count check is serialized per app in Postgres.
 */
export async function saveAppSetting(
  input: SaveAppSettingInput
): Promise<SavedAppSetting> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const kindProblem = appSettingKindProblem(input.kind);
  if (kindProblem) {
    throw new AppSettingsError(kindProblem, 'invalid_kind', 400);
  }
  const kind = input.kind as AppSettingKind;
  const nameProblem = appSettingNameProblem(name);
  if (nameProblem) {
    throw new AppSettingsError(nameProblem, 'invalid_name', 400);
  }
  if (input.value !== undefined) {
    const valueProblem = appSettingValueProblem(input.value);
    if (valueProblem) {
      throw new AppSettingsError(valueProblem, 'invalid_value', 400);
    }
  }
  if (!input.encryptionKey) {
    throw new AppSettingsError(
      `${APP_SETTINGS_KEY_ENV} is not configured. Set it as a Worker secret to save app settings.`,
      'settings_not_configured',
      503
    );
  }

  const now = input.now ?? new Date().toISOString();
  return transaction(async (tx) => {
    if (await isPostgres()) {
      await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
        `app-settings:${input.workspaceId}:${input.projectId}`,
      ]);
    }
    const existingRows = await tx.all<{
      kind: string;
      value_encrypted: string;
    }>(
      `SELECT kind, value_encrypted FROM project_app_settings
        WHERE workspace_id = ? AND project_id = ? AND name = ?`,
      [input.workspaceId, input.projectId, name]
    );
    const existing = existingRows[0];
    let encrypted: string;
    if (input.value !== undefined) {
      encrypted = encryptAppSettingValue(input.value, input.encryptionKey, {
        projectId: input.projectId,
        name,
        kind,
      });
    } else if (existing) {
      const previousKind = normalizeKind(existing.kind);
      let previousValue: string;
      let usedFallback = false;
      try {
        const decrypted = decryptAppSettingValueWithFallback(
          String(existing.value_encrypted),
          input.encryptionKey,
          { projectId: input.projectId, name, kind: previousKind },
          input.fallbackEncryptionKey
        );
        previousValue = decrypted.value;
        usedFallback = decrypted.usedFallback;
      } catch {
        throw new AppSettingsError(
          `The saved value for ${name} cannot be read with the current ${APP_SETTINGS_KEY_ENV}. Enter a new value to replace it.`,
          'settings_unreadable',
          409
        );
      }
      encrypted =
        previousKind === kind && !usedFallback
          ? String(existing.value_encrypted)
          : encryptAppSettingValue(previousValue, input.encryptionKey, {
              projectId: input.projectId,
              name,
              kind,
            });
    } else {
      throw new AppSettingsError(`Enter a value for ${name}.`, 'invalid_value', 400);
    }

    if (existing) {
      await tx.run(
        `UPDATE project_app_settings
            SET kind = ?, value_encrypted = ?, updated_at = ?
          WHERE workspace_id = ? AND project_id = ? AND name = ?`,
        [kind, encrypted, now, input.workspaceId, input.projectId, name]
      );
    } else {
      const countRows = await tx.all<{ count: number | string }>(
        `SELECT COUNT(*) AS count FROM project_app_settings
          WHERE workspace_id = ? AND project_id = ?`,
        [input.workspaceId, input.projectId]
      );
      if (Number(countRows[0]?.count ?? 0) >= APP_SETTINGS_MAX_COUNT) {
        throw new AppSettingsError(
          `An app can keep up to ${APP_SETTINGS_MAX_COUNT} settings and secret keys. Remove one before adding another.`,
          'limit_reached',
          400
        );
      }
      await tx.run(
        `INSERT INTO project_app_settings
           (workspace_id, project_id, name, kind, value_encrypted,
            created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.workspaceId,
          input.projectId,
          name,
          kind,
          encrypted,
          input.createdBy,
          now,
          now,
        ]
      );
    }
    return { name, kind, updatedAt: now };
  });
}

export interface SaveNewAppSettingsInput {
  workspaceId: string;
  projectId: string;
  createdBy: string;
  encryptionKey: string;
  /** Secret name to plaintext value. Every entry is saved as a `secret`. */
  secrets: Record<string, string>;
  now?: string;
}

/**
 * Saves a complete set of secret keys for a new app inside the caller's
 * transaction. Any invalid key or failed insert throws, so the caller's
 * transaction rolls back the app project and the claim together.
 */
export async function saveNewAppSettingsInTransaction(
  tx: Db,
  input: SaveNewAppSettingsInput
): Promise<SavedAppSetting[]> {
  if (!input.encryptionKey) {
    throw new AppSettingsError(
      `${APP_SETTINGS_KEY_ENV} is not configured. Set it as a Worker secret to save app settings.`,
      'settings_not_configured',
      503
    );
  }
  const now = input.now ?? new Date().toISOString();
  const entries = Object.entries(input.secrets);
  if (entries.length > APP_SETTINGS_MAX_COUNT) {
    throw new AppSettingsError(
      `An app can keep up to ${APP_SETTINGS_MAX_COUNT} settings and secret keys. Remove one before adding another.`,
      'limit_reached',
      400
    );
  }
  const prepared = entries.map(([rawName, rawValue]) => {
    const name = rawName.trim();
    const nameProblem = appSettingNameProblem(name);
    if (nameProblem) {
      throw new AppSettingsError(nameProblem, 'invalid_name', 400);
    }
    const valueProblem = appSettingValueProblem(rawValue);
    if (valueProblem) {
      throw new AppSettingsError(valueProblem, 'invalid_value', 400);
    }
    return {
      name,
      encrypted: encryptAppSettingValue(rawValue, input.encryptionKey, {
        projectId: input.projectId,
        name,
        kind: 'secret',
      }),
    };
  });
  const existingRows = await tx.all<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM project_app_settings
      WHERE workspace_id = ? AND project_id = ?`,
    [input.workspaceId, input.projectId]
  );
  if (Number(existingRows[0]?.count ?? 0) + prepared.length > APP_SETTINGS_MAX_COUNT) {
    throw new AppSettingsError(
      `An app can keep up to ${APP_SETTINGS_MAX_COUNT} settings and secret keys. Remove one before adding another.`,
      'limit_reached',
      400
    );
  }
  for (const entry of prepared) {
    await tx.run(
      `INSERT INTO project_app_settings
         (workspace_id, project_id, name, kind, value_encrypted,
          created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.workspaceId,
        input.projectId,
        entry.name,
        'secret',
        entry.encrypted,
        input.createdBy,
        now,
        now,
      ]
    );
  }
  return prepared.map((entry) => ({ name: entry.name, kind: 'secret', updatedAt: now }));
}

export interface RotateAppSettingsKeyInput {
  /** New primary key. Defaults to the key resolved from the environment. */
  encryptionKey?: string;
  /** Previous fallback key. Defaults to the old key resolved from the environment. */
  oldEncryptionKey?: string | null;
}

export interface UnreadableAppSetting {
  workspaceId: string;
  projectId: string;
  name: string;
  kind: AppSettingKind;
}

export interface RotateAppSettingsKeyResult {
  scanned: number;
  reencrypted: number;
  alreadyCurrent: number;
  unreadable: UnreadableAppSetting[];
}

interface RotationRow {
  workspace_id: string;
  project_id: string;
  name: string;
  kind: string;
  value_encrypted: string;
}

/**
 * Re-encrypts every saved app value that still uses the previous key with the
 * new primary key in one transaction. Values already readable with the new key
 * are left unchanged, so the operation is idempotent. Values readable with
 * neither key are left untouched and reported instead of being lost. Row
 * timestamps and ownership are preserved.
 */
export async function rotateAppSettingsKey(
  input: RotateAppSettingsKeyInput = {}
): Promise<RotateAppSettingsKeyResult> {
  let encryptionKey = input.encryptionKey;
  let oldEncryptionKey = input.oldEncryptionKey;
  if (!encryptionKey || oldEncryptionKey === undefined) {
    const resolved = await resolveAppSettingsKeyAsync();
    if (!encryptionKey) {
      if (resolved.error) {
        throw new AppSettingsError(
          resolved.error,
          'settings_not_configured',
          503
        );
      }
      encryptionKey = resolved.key;
    }
    if (oldEncryptionKey === undefined) {
      if (resolved.oldKeyError) {
        throw new AppSettingsError(
          resolved.oldKeyError,
          'settings_not_configured',
          503
        );
      }
      oldEncryptionKey = resolved.oldKey;
    }
  }
  if (!encryptionKey) {
    throw new AppSettingsError(
      `${APP_SETTINGS_KEY_ENV} is not configured. Set it as a Worker secret to rotate app settings.`,
      'settings_not_configured',
      503
    );
  }
  const primaryKey = encryptionKey;
  const fallbackKey =
    oldEncryptionKey && oldEncryptionKey !== primaryKey
      ? oldEncryptionKey
      : null;
  const unreadable: UnreadableAppSetting[] = [];
  let scanned = 0;
  let reencrypted = 0;
  let alreadyCurrent = 0;

  await transaction(async (tx) => {
    if (await isPostgres()) {
      // Lock every app scope in the same order writers lock one scope, so a
      // concurrent save cannot slip between the read and the ciphertext update.
      const scopes = await tx.all<{ workspace_id: string; project_id: string }>(
        `SELECT DISTINCT workspace_id, project_id FROM project_app_settings
          ORDER BY workspace_id ASC, project_id ASC`
      );
      for (const scope of scopes) {
        await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
          `app-settings:${scope.workspace_id}:${scope.project_id}`,
        ]);
      }
    }
    const rows = await tx.all<RotationRow>(
      `SELECT workspace_id, project_id, name, kind, value_encrypted
         FROM project_app_settings
        ORDER BY workspace_id ASC, project_id ASC, name ASC`
    );
    scanned = rows.length;
    for (const row of rows) {
      const projectId = String(row.project_id);
      const name = String(row.name);
      const kind = normalizeKind(row.kind);
      const context = { projectId, name, kind };
      const payload = String(row.value_encrypted);
      try {
        decryptAppSettingValue(payload, primaryKey, context);
        alreadyCurrent += 1;
        continue;
      } catch {
        // Try the previous key below before reporting the row as unreadable.
      }
      let fallbackValue: string | null = null;
      if (fallbackKey) {
        try {
          fallbackValue = decryptAppSettingValue(
            payload,
            fallbackKey,
            context
          );
        } catch {
          fallbackValue = null;
        }
      }
      if (fallbackValue === null) {
        unreadable.push({
          workspaceId: String(row.workspace_id),
          projectId,
          name,
          kind,
        });
        continue;
      }
      const next = encryptAppSettingValue(fallbackValue, primaryKey, context);
      await tx.run(
        `UPDATE project_app_settings
            SET value_encrypted = ?
          WHERE workspace_id = ? AND project_id = ? AND name = ?
            AND value_encrypted = ?`,
        [next, row.workspace_id, row.project_id, row.name, payload]
      );
      reencrypted += 1;
    }
  });

  return { scanned, reencrypted, alreadyCurrent, unreadable };
}

/** Removes one saved setting; returns false when it was already absent. */
export async function deleteAppSetting(input: {
  workspaceId: string;
  projectId: string;
  name: string;
}): Promise<boolean> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) return false;
  const existing = await all<{ name: string }>(
    `SELECT name FROM project_app_settings
      WHERE workspace_id = ? AND project_id = ? AND name = ?`,
    [input.workspaceId, input.projectId, name]
  );
  if (existing.length === 0) return false;
  await run(
    `DELETE FROM project_app_settings
      WHERE workspace_id = ? AND project_id = ? AND name = ?`,
    [input.workspaceId, input.projectId, name]
  );
  return true;
}
