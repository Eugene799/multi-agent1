import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
for (const key of [
  'FORGEPILOT_APP_SECRETS_KEY',
  'FORGEPILOT_APP_SECRETS_KEY_OLD',
  'FORGEPILOT_APP_SECRETS_KEY_FALLBACK',
  'FORGEPILOT_TOKEN_KEY',
]) {
  delete process.env[key];
}

const {
  APP_SETTINGS_KEY_ENV,
  APP_SETTINGS_KEY_OLD_ENV,
  APP_SETTINGS_MAX_COUNT,
  AppSettingsError,
  appSettingKindProblem,
  appSettingNameProblem,
  appSettingValueProblem,
  decryptAppSettingValue,
  deleteAppSetting,
  encryptAppSettingValue,
  listAppSettings,
  publishedAppEnvToken,
  readAppSettingsForRuntime,
  resolveAppSettingsKey,
  rotateAppSettingsKey,
  saveAppSetting,
  verifyPublishedAppEnvToken,
  PUBLISHED_APP_ENV_TOKEN_HEADER,
} = await import('./app-settings');
const { all, run, transaction } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { createInitialProjects } = await import('./demo-fixtures');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { writePlatformState } = await import('./store');
const { deleteWorkspaceData } = await import('./account-data');
const {
  GET: listSettingsRoute,
  POST: saveSettingRoute,
  DELETE: removeSettingRoute,
} = await import('@/app/api/deploy/app-settings/route');
const { POST: appEnvRoute } = await import('@/app/api/deploy/app-env/route');
const { reissuePublishedWorkerAppEnvToken } = await import('./published-worker');
const { rotateAppSecrets } = await import('./app-secrets-rotation');

let dbDir = '';
let ownerId = '';
let ownerWorkspaceId = '';
let cookie = '';
let viewerWorkspaceId = '';
let viewerCookie = '';
let otherCookie = '';

const KEY = 'test-app-settings-key-1234567890';
const OTHER_KEY = 'another-app-settings-key-987654321';
const SECRET_VALUE = 'sk_live_route_secret_value';
const originalKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
const originalOldKey = process.env.FORGEPILOT_APP_SECRETS_KEY_OLD;

function setKey(value: string | undefined) {
  if (value === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY;
  else process.env.FORGEPILOT_APP_SECRETS_KEY = value;
}

function setOldKey(value: string | undefined) {
  if (value === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY_OLD;
  else process.env.FORGEPILOT_APP_SECRETS_KEY_OLD = value;
}

async function saveProject(
  projectId: string,
  workspaceId: string = ownerWorkspaceId
) {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = {
    ...seed,
    id: projectId,
    name: `Settings ${projectId}`,
  };
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

function jsonRequest(url: string, body: unknown, sessionCookie?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

function deleteRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    method: 'DELETE',
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

async function rawRows(projectId: string) {
  return all<{
    name: string;
    kind: string;
    value_encrypted: string;
    created_by: string;
    updated_at: string;
  }>(
    `SELECT name, kind, value_encrypted, created_by, updated_at
       FROM project_app_settings WHERE project_id = ? ORDER BY name ASC`,
    [projectId]
  );
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-app-settings-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const owner = await createAccount({
    email: 'settings-owner@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Settings Owner',
  });
  ownerId = owner.id;
  ownerWorkspaceId = owner.workspaceId;
  cookie = `${sessionCookieName()}=${await createSession(owner.id)}`;

  const viewer = await createAccount({
    email: 'settings-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Settings Viewer',
  });
  viewerWorkspaceId = viewer.workspaceId;
  await run('UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?', [
    'viewer',
    viewer.workspaceId,
    viewer.id,
  ]);
  viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;

  const other = await createAccount({
    email: 'settings-other@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Settings Other',
  });
  otherCookie = `${sessionCookieName()}=${await createSession(other.id)}`;
  setKey(KEY);
  setOldKey(undefined);
});

after(async () => {
  setKey(originalKey);
  setOldKey(originalOldKey);
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('values use authenticated AES-256-GCM and reject tampering, wrong keys and swapped rows', () => {
  const context = {
    projectId: 'proj-encryption',
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret' as const,
  };
  const encrypted = encryptAppSettingValue(SECRET_VALUE, KEY, context);
  assert.match(encrypted, /^v1\./);
  assert.equal(encrypted.includes(SECRET_VALUE), false);
  assert.equal(decryptAppSettingValue(encrypted, KEY, context), SECRET_VALUE);
  assert.throws(() => decryptAppSettingValue(encrypted, OTHER_KEY, context));

  const parts = encrypted.split('.');
  const ciphertext = parts[3] ?? '';
  parts[3] = `${ciphertext[0] === 'A' ? 'B' : 'A'}${ciphertext.slice(1)}`;
  assert.throws(() => decryptAppSettingValue(parts.join('.'), KEY, context));
  assert.throws(() =>
    decryptAppSettingValue(encrypted, KEY, { ...context, name: 'OTHER_KEY' })
  );
  assert.throws(() =>
    decryptAppSettingValue(encrypted, KEY, { ...context, kind: 'setting' })
  );
  assert.throws(() =>
    decryptAppSettingValue(encrypted, KEY, { ...context, projectId: 'proj-other' })
  );

  const emptyContext = { ...context, kind: 'setting' as const };
  const empty = encryptAppSettingValue('', KEY, emptyContext);
  assert.equal(decryptAppSettingValue(empty, KEY, emptyContext), '');
});

test('the key resolution and input validation reject weak or unsafe entries', () => {
  assert.match(resolveAppSettingsKey({}).error ?? '', /FORGEPILOT_APP_SECRETS_KEY/);
  assert.match(
    resolveAppSettingsKey({ [APP_SETTINGS_KEY_ENV]: 'short' }).error ?? '',
    /at least 16 characters/
  );
  assert.equal(resolveAppSettingsKey({ [APP_SETTINGS_KEY_ENV]: 'MY_KEY' }).key, '');
  const valid = resolveAppSettingsKey({ [APP_SETTINGS_KEY_ENV]: KEY });
  assert.equal(valid.key, KEY);
  assert.equal(valid.oldKey, null);
  assert.equal(valid.oldKeyError, null);
  assert.equal(valid.error, null);
  const withOld = resolveAppSettingsKey({
    [APP_SETTINGS_KEY_ENV]: KEY,
    [APP_SETTINGS_KEY_OLD_ENV]: OTHER_KEY,
  });
  assert.equal(withOld.key, KEY);
  assert.equal(withOld.oldKey, OTHER_KEY);
  assert.equal(withOld.error, null);
  assert.equal(
    resolveAppSettingsKey({
      [APP_SETTINGS_KEY_ENV]: KEY,
      [APP_SETTINGS_KEY_OLD_ENV]: OTHER_KEY,
      FORGEPILOT_APP_SECRETS_KEY_FALLBACK: OTHER_KEY,
    }).oldKey,
    OTHER_KEY,
    'the fallback env alias is also accepted'
  );
  const weakOld = resolveAppSettingsKey({
    [APP_SETTINGS_KEY_ENV]: KEY,
    [APP_SETTINGS_KEY_OLD_ENV]: 'short',
  });
  assert.equal(
    weakOld.oldKey,
    null,
    'a weak old key is ignored instead of breaking the primary key'
  );
  assert.match(weakOld.oldKeyError ?? '', /at least 16 characters/);
  assert.equal(
    resolveAppSettingsKey({
      [APP_SETTINGS_KEY_ENV]: KEY,
      [APP_SETTINGS_KEY_OLD_ENV]: KEY,
    }).oldKey,
    null,
    'the same key is not kept as a duplicate fallback'
  );

  assert.equal(appSettingNameProblem('STRIPE_SECRET_KEY'), null);
  assert.equal(appSettingNameProblem('APP_NAME_2'), null);
  assert.match(appSettingNameProblem('') ?? '', /Enter a setting name/);
  assert.match(appSettingNameProblem('stripe_key') ?? '', /capital letters/);
  assert.match(appSettingNameProblem('STRIPE-KEY') ?? '', /capital letters/);
  assert.match(
    appSettingNameProblem('A'.repeat(65)) ?? '',
    /64 characters or fewer/
  );
  assert.match(
    appSettingNameProblem('NEXT_PUBLIC_API_URL') ?? '',
    /reach browser code/
  );
  assert.match(appSettingNameProblem('DATABASE_URL') ?? '', /reserved/);
  assert.match(appSettingNameProblem('FORGEPILOT_KEY') ?? '', /reserved/);
  assert.match(appSettingNameProblem('PATH') ?? '', /reserved/);

  assert.equal(appSettingKindProblem('setting'), null);
  assert.equal(appSettingKindProblem('secret'), null);
  assert.match(appSettingKindProblem('password') ?? '', /Choose Setting/);
  assert.equal(appSettingValueProblem('line1\nline2'), null);
  assert.match(appSettingValueProblem('bad\0value') ?? '', /null characters/);
  assert.match(
    appSettingValueProblem('x'.repeat(8193)) ?? '',
    /8,192 characters or fewer/
  );
  assert.match(appSettingValueProblem(12 as unknown as string) ?? '', /text/);
});

test('saving encrypts at rest, hides secrets from lists and keeps values across edits', async () => {
  const project = await saveProject('proj-settings-store');
  const now = '2026-12-22T10:00:00.000Z';
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'APP_NAME',
    kind: 'setting',
    value: 'Settle Portal',
    createdBy: ownerId,
    encryptionKey: KEY,
    now,
  });
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    value: SECRET_VALUE,
    createdBy: ownerId,
    encryptionKey: KEY,
    now,
  });

  const rows = await rawRows(project.id);
  assert.deepEqual(
    rows.map((row) => [row.name, row.kind]),
    [
      ['APP_NAME', 'setting'],
      ['STRIPE_SECRET_KEY', 'secret'],
    ]
  );
  for (const row of rows) {
    assert.match(row.value_encrypted, /^v1\./);
    assert.equal(row.value_encrypted.includes('Settle Portal'), false);
    assert.equal(row.value_encrypted.includes(SECRET_VALUE), false);
    assert.equal(row.created_by, ownerId);
  }

  const listed = await listAppSettings(ownerWorkspaceId, project.id, KEY);
  const setting = listed.find((item) => item.name === 'APP_NAME');
  const secret = listed.find((item) => item.name === 'STRIPE_SECRET_KEY');
  assert.equal(setting?.value, 'Settle Portal');
  assert.equal(setting?.unreadable, undefined);
  assert.ok(secret);
  assert.equal('value' in secret, false, 'a secret value is never listed');
  assert.equal(JSON.stringify(listed).includes(SECRET_VALUE), false);
  for (const key of [OTHER_KEY, null]) {
    const unreadableList = await listAppSettings(
      ownerWorkspaceId,
      project.id,
      key
    );
    for (const item of unreadableList) {
      assert.equal(
        item.unreadable,
        true,
        `${item.name} is marked unreadable when the key cannot decrypt it`
      );
      assert.equal('value' in item, false);
    }
  }
  assert.deepEqual(
    await listAppSettings('ws-other', project.id, KEY),
    [],
    'another workspace cannot list the project settings'
  );

  const keptCiphertext = rows.find((row) => row.name === 'STRIPE_SECRET_KEY')
    ?.value_encrypted;
  const later = '2026-12-22T10:05:00.000Z';
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    createdBy: ownerId,
    encryptionKey: KEY,
    now: later,
  });
  const afterKeep = await rawRows(project.id);
  const keptRow = afterKeep.find((row) => row.name === 'STRIPE_SECRET_KEY');
  assert.equal(
    keptRow?.value_encrypted,
    keptCiphertext,
    'an edit without a value keeps the saved ciphertext'
  );
  assert.equal(keptRow?.updated_at, later);
  const runtime = await readAppSettingsForRuntime(project.id, KEY);
  assert.deepEqual(runtime, {
    APP_NAME: 'Settle Portal',
    STRIPE_SECRET_KEY: SECRET_VALUE,
  });

  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    value: 'sk_live_replaced_secret',
    createdBy: ownerId,
    encryptionKey: KEY,
    now: later,
  });
  assert.equal(
    (await readAppSettingsForRuntime(project.id, KEY)).STRIPE_SECRET_KEY,
    'sk_live_replaced_secret'
  );

  // Changing kind without sending the value decrypts and re-encrypts with the
  // new kind in the authenticated context.
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'setting',
    createdBy: ownerId,
    encryptionKey: KEY,
    now: later,
  });
  const converted = await listAppSettings(ownerWorkspaceId, project.id, KEY);
  assert.equal(
    converted.find((item) => item.name === 'STRIPE_SECRET_KEY')?.value,
    'sk_live_replaced_secret'
  );

  // A different key cannot read the setting or convert it to a secret.
  const wrongKeyList = await listAppSettings(
    ownerWorkspaceId,
    project.id,
    OTHER_KEY
  );
  assert.equal(
    wrongKeyList.find((item) => item.name === 'APP_NAME')?.unreadable,
    true
  );
  assert.equal(
    wrongKeyList.find((item) => item.name === 'APP_NAME')?.value,
    undefined
  );
  for (const kind of ['secret', 'setting'] as const) {
    await assert.rejects(
      () =>
        saveAppSetting({
          workspaceId: ownerWorkspaceId,
          projectId: project.id,
          name: 'APP_NAME',
          kind,
          createdBy: ownerId,
          encryptionKey: OTHER_KEY,
        }),
      (error: unknown) =>
        error instanceof AppSettingsError &&
        error.code === 'settings_unreadable' &&
        error.status === 409
    );
  }

  assert.equal(
    await deleteAppSetting({
      workspaceId: ownerWorkspaceId,
      projectId: project.id,
      name: 'STRIPE_SECRET_KEY',
    }),
    true
  );
  assert.equal(
    await deleteAppSetting({
      workspaceId: ownerWorkspaceId,
      projectId: project.id,
      name: 'STRIPE_SECRET_KEY',
    }),
    false
  );
  assert.deepEqual(
    (await listAppSettings(ownerWorkspaceId, project.id, KEY)).map(
      (item) => item.name
    ),
    ['APP_NAME']
  );
});

test('saving enforces the per-app count limit while allowing updates at the limit', async () => {
  const project = await saveProject('proj-settings-limit');
  for (let index = 0; index < APP_SETTINGS_MAX_COUNT; index += 1) {
    await saveAppSetting({
      workspaceId: ownerWorkspaceId,
      projectId: project.id,
      name: `SETTING_${index}`,
      kind: 'setting',
      value: `value-${index}`,
      createdBy: ownerId,
      encryptionKey: KEY,
    });
  }
  await assert.rejects(
    () =>
      saveAppSetting({
        workspaceId: ownerWorkspaceId,
        projectId: project.id,
        name: 'ONE_TOO_MANY',
        kind: 'setting',
        value: 'extra',
        createdBy: ownerId,
        encryptionKey: KEY,
      }),
    (error: unknown) =>
      error instanceof AppSettingsError && error.code === 'limit_reached'
  );
  const updated = await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'SETTING_0',
    kind: 'setting',
    value: 'updated-at-limit',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  assert.equal(updated.name, 'SETTING_0');
  assert.equal(
    (await readAppSettingsForRuntime(project.id, KEY)).SETTING_0,
    'updated-at-limit'
  );
});

test('deleting a project or workspace removes its saved settings', async () => {
  const project = await saveProject('proj-settings-cleanup');
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'CLEANUP_KEY',
    kind: 'secret',
    value: 'cleanup-secret',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  await writePlatformState(ownerWorkspaceId, {
    agents: INITIAL_AGENTS,
    projects: [],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
    removedProjectIds: [project.id],
  });
  assert.equal((await rawRows(project.id)).length, 0);

  const workspaceId = 'ws-settings-cleanup';
  await run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)', [
    workspaceId,
    'Settings cleanup workspace',
    new Date().toISOString(),
  ]);
  await saveAppSetting({
    workspaceId,
    projectId: 'proj-settings-workspace-cleanup',
    name: 'WORKSPACE_KEY',
    kind: 'secret',
    value: 'workspace-secret',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  await transaction(async (tx) => {
    await deleteWorkspaceData(tx, workspaceId);
  });
  assert.equal(
    (
      await all(
        'SELECT name FROM project_app_settings WHERE workspace_id = ?',
        [workspaceId]
      )
    ).length,
    0
  );
});

test('management routes encrypt saves, hide secrets and enforce workspace access', async () => {
  const project = await saveProject('proj-settings-routes');
  const base = 'http://localhost/api/deploy/app-settings';
  const listUrl = `${base}?projectId=${encodeURIComponent(project.id)}`;

  const anonymous = await listSettingsRoute(getRequest(listUrl));
  assert.equal(anonymous.status, 401);

  const savedSecretResponse = await saveSettingRoute(
    jsonRequest(
      base,
      {
        projectId: project.id,
        name: 'STRIPE_SECRET_KEY',
        kind: 'secret',
        value: SECRET_VALUE,
      },
      cookie
    )
  );
  assert.equal(savedSecretResponse.status, 200);
  const savedSecretBody = (await savedSecretResponse.json()) as {
    ok: boolean;
    setting: { name: string; kind: string; updatedAt: string };
    message: string;
  };
  assert.equal(savedSecretBody.ok, true);
  assert.deepEqual(savedSecretBody.setting, {
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    updatedAt: savedSecretBody.setting.updatedAt,
  });
  assert.match(savedSecretBody.message, /process\.env\.STRIPE_SECRET_KEY/);
  assert.equal(JSON.stringify(savedSecretBody).includes(SECRET_VALUE), false);

  const savedSettingResponse = await saveSettingRoute(
    jsonRequest(
      base,
      {
        projectId: project.id,
        name: 'APP_NAME',
        kind: 'setting',
        value: 'Settle Portal',
      },
      cookie
    )
  );
  assert.equal(savedSettingResponse.status, 200);

  const rows = await rawRows(project.id);
  const secretRow = rows.find((row) => row.name === 'STRIPE_SECRET_KEY');
  assert.equal(secretRow?.kind, 'secret');
  assert.equal(secretRow?.value_encrypted.includes(SECRET_VALUE), false);
  assert.match(secretRow?.value_encrypted ?? '', /^v1\./);

  const listed = await listSettingsRoute(getRequest(listUrl, cookie));
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as {
    configured: boolean;
    settings: Array<{ name: string; kind: string; value?: string }>;
  };
  assert.equal(listBody.configured, true);
  assert.deepEqual(
    listBody.settings.map((item) => item.name),
    ['APP_NAME', 'STRIPE_SECRET_KEY']
  );
  assert.equal(
    listBody.settings.find((item) => item.name === 'APP_NAME')?.value,
    'Settle Portal'
  );
  const listedSecret = listBody.settings.find(
    (item) => item.name === 'STRIPE_SECRET_KEY'
  );
  assert.ok(listedSecret);
  assert.equal('value' in listedSecret, false);
  assert.equal(JSON.stringify(listBody).includes(SECRET_VALUE), false);

  const audits = await all<{ detail: string }>(
    'SELECT detail FROM audit_log WHERE workspace_id = ? AND action = ? ORDER BY id ASC',
    [ownerWorkspaceId, 'deploy.app_setting_saved']
  );
  assert.equal(audits.length, 2);
  assert.equal(audits.some((row) => row.detail.includes(SECRET_VALUE)), false);

  // A blank edit keeps the saved secret instead of erasing it.
  const keepSecret = await saveSettingRoute(
    jsonRequest(
      base,
      { projectId: project.id, name: 'STRIPE_SECRET_KEY', kind: 'secret' },
      cookie
    )
  );
  assert.equal(keepSecret.status, 200);
  assert.equal(
    (await readAppSettingsForRuntime(project.id, KEY)).STRIPE_SECRET_KEY,
    SECRET_VALUE
  );

  const viewerProject = await saveProject(
    'proj-settings-viewer',
    viewerWorkspaceId
  );
  const viewerList = await listSettingsRoute(
    getRequest(
      `${base}?projectId=${encodeURIComponent(viewerProject.id)}`,
      viewerCookie
    )
  );
  assert.equal(viewerList.status, 200);
  assert.deepEqual(
    ((await viewerList.json()) as { settings: unknown[] }).settings,
    []
  );
  const viewerSave = await saveSettingRoute(
    jsonRequest(
      base,
      {
        projectId: viewerProject.id,
        name: 'VIEWER_KEY',
        kind: 'secret',
        value: 'nope',
      },
      viewerCookie
    )
  );
  assert.equal(viewerSave.status, 403);
  const viewerDelete = await removeSettingRoute(
    deleteRequest(
      `${base}?projectId=${encodeURIComponent(viewerProject.id)}&name=VIEWER_KEY`,
      viewerCookie
    )
  );
  assert.equal(viewerDelete.status, 403);

  const crossWorkspace = await saveSettingRoute(
    jsonRequest(
      base,
      {
        projectId: project.id,
        name: 'CROSS_WORKSPACE',
        kind: 'setting',
        value: 'nope',
      },
      otherCookie
    )
  );
  assert.equal(crossWorkspace.status, 404);

  const removed = await removeSettingRoute(
    deleteRequest(
      `${base}?projectId=${encodeURIComponent(project.id)}&name=STRIPE_SECRET_KEY`,
      cookie
    )
  );
  assert.equal(removed.status, 200);
  const removedBody = (await removed.json()) as { deleted: boolean };
  assert.equal(removedBody.deleted, true);
  const removedAgain = await removeSettingRoute(
    deleteRequest(
      `${base}?projectId=${encodeURIComponent(project.id)}&name=STRIPE_SECRET_KEY`,
      cookie
    )
  );
  assert.equal(removedAgain.status, 200);
  assert.equal(((await removedAgain.json()) as { deleted: boolean }).deleted, false);
});

test('settings routes reject unsafe names, bad kinds, bad values and unknown projects', async () => {
  const project = await saveProject('proj-settings-validation');
  const base = 'http://localhost/api/deploy/app-settings';
  const cases: Array<{ body: unknown; status: number; code: string }> = [
    {
      body: { projectId: project.id, name: 'stripe_key', kind: 'setting', value: 'x' },
      status: 400,
      code: 'invalid_name',
    },
    {
      body: {
        projectId: project.id,
        name: 'NEXT_PUBLIC_API_KEY',
        kind: 'setting',
        value: 'x',
      },
      status: 400,
      code: 'invalid_name',
    },
    {
      body: { projectId: project.id, name: 'DATABASE_URL', kind: 'setting', value: 'x' },
      status: 400,
      code: 'invalid_name',
    },
    {
      body: { projectId: project.id, name: 'APP_KEY', kind: 'password', value: 'x' },
      status: 400,
      code: 'invalid_kind',
    },
    {
      body: {
        projectId: project.id,
        name: 'APP_KEY',
        kind: 'setting',
        value: 'bad\0value',
      },
      status: 400,
      code: 'invalid_value',
    },
    {
      body: { projectId: project.id, name: 'APP_KEY', kind: 'setting' },
      status: 400,
      code: 'invalid_value',
    },
    {
      body: {
        projectId: project.id,
        name: 'APP_KEY',
        kind: 'setting',
        value: 'x'.repeat(8193),
      },
      status: 400,
      code: 'invalid_value',
    },
    {
      body: { projectId: '', name: 'APP_KEY', kind: 'setting', value: 'x' },
      status: 400,
      code: 'invalid_project',
    },
    {
      body: { projectId: 'proj-settings-missing', name: 'APP_KEY', kind: 'setting', value: 'x' },
      status: 404,
      code: 'project_not_found',
    },
  ];
  for (const entry of cases) {
    const response = await saveSettingRoute(
      jsonRequest(base, entry.body, cookie)
    );
    assert.equal(response.status, entry.status);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, entry.code);
  }

  const badJson = await saveSettingRoute(
    new Request(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: '{',
    })
  );
  assert.equal(badJson.status, 400);

  const badDelete = await removeSettingRoute(
    deleteRequest(
      `${base}?projectId=${encodeURIComponent(project.id)}&name=lowercase`,
      cookie
    )
  );
  assert.equal(badDelete.status, 400);
});

test('settings stay locked without the encryption key, while removal still works', async () => {
  const project = await saveProject('proj-settings-locked');
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'APP_NAME',
    kind: 'setting',
    value: 'Locked App',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  const base = 'http://localhost/api/deploy/app-settings';
  setKey(undefined);
  try {
    const listed = await listSettingsRoute(
      getRequest(`${base}?projectId=${encodeURIComponent(project.id)}`, cookie)
    );
    assert.equal(listed.status, 200);
    const listBody = (await listed.json()) as {
      configured: boolean;
      configError?: string;
      settings: Array<{ name: string; value?: string; unreadable?: boolean }>;
    };
    assert.equal(listBody.configured, false);
    assert.match(listBody.configError ?? '', /FORGEPILOT_APP_SECRETS_KEY/);
    assert.equal(listBody.settings[0]?.unreadable, true);
    assert.equal('value' in (listBody.settings[0] ?? {}), false);

    const save = await saveSettingRoute(
      jsonRequest(
        base,
        {
          projectId: project.id,
          name: 'OTHER_SETTING',
          kind: 'setting',
          value: 'x',
        },
        cookie
      )
    );
    assert.equal(save.status, 503);
    const saveBody = (await save.json()) as { code?: string; error?: string };
    assert.equal(saveBody.code, 'settings_not_configured');
    assert.match(saveBody.error ?? '', /FORGEPILOT_APP_SECRETS_KEY/);

    const removed = await removeSettingRoute(
      deleteRequest(
        `${base}?projectId=${encodeURIComponent(project.id)}&name=APP_NAME`,
        cookie
      )
    );
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { deleted: boolean }).deleted, true);
  } finally {
    setKey(KEY);
  }
});

test('the app-env route releases decrypted values only to the signed project runtime', async () => {
  const project = await saveProject('proj-settings-runtime');
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'APP_NAME',
    kind: 'setting',
    value: 'Runtime App',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    value: SECRET_VALUE,
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  assert.equal(
    verifyPublishedAppEnvToken(project.id, publishedAppEnvToken(project.id, KEY), KEY),
    true
  );
  assert.equal(
    verifyPublishedAppEnvToken(project.id, publishedAppEnvToken('proj-other', KEY), KEY),
    false
  );

  const callEnv = (
    projectId: string,
    tokenValue?: string,
    rawBody?: string,
    origin = 'https://platform.internal'
  ): Request =>
    new Request(`${origin}/api/deploy/app-env`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(tokenValue ? { [PUBLISHED_APP_ENV_TOKEN_HEADER]: tokenValue } : {}),
      },
      body: rawBody ?? JSON.stringify({ projectId }),
    });

  const token = publishedAppEnvToken(project.id, KEY);
  const ok = await appEnvRoute(callEnv(project.id, token));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), {
    ok: true,
    env: {
      APP_NAME: 'Runtime App',
      STRIPE_SECRET_KEY: SECRET_VALUE,
    },
  });

  // A leaked token is useless from a public host: only the PLATFORM service
  // binding's internal host reaches the decrypted value, unless APP_URL names
  // the origin explicitly.
  const savedAppUrl = process.env.APP_URL;
  delete process.env.APP_URL;
  try {
    for (const origin of [
      'https://preview.example.workers.dev',
      'https://network-x-ai.win',
      'http://localhost:3000',
    ]) {
      const publicCall = await appEnvRoute(callEnv(project.id, token, undefined, origin));
      assert.equal(publicCall.status, 403);
      assert.equal(
        JSON.stringify(await publicCall.json()).includes(SECRET_VALUE),
        false
      );
    }
  } finally {
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }

  assert.equal((await appEnvRoute(callEnv(project.id))).status, 401);
  assert.equal(
    (await appEnvRoute(callEnv(project.id, publishedAppEnvToken('proj-other', KEY))))
      .status,
    401
  );
  assert.equal(
    (await appEnvRoute(callEnv(project.id, `${token}0`))).status,
    401
  );
  const emptyProjectId = 'proj.settings:empty';
  const emptyProject = await appEnvRoute(
    callEnv(emptyProjectId, publishedAppEnvToken(emptyProjectId, KEY))
  );
  assert.equal(emptyProject.status, 200);
  assert.deepEqual(await emptyProject.json(), { ok: true, env: {} });
  for (const badProjectId of ['', 'bad\nproject', 'p'.repeat(101)]) {
    assert.equal(
      (await appEnvRoute(callEnv(badProjectId, token))).status,
      400
    );
  }
  assert.equal(
    (await appEnvRoute(callEnv(project.id, token, '{'))).status,
    400
  );

  setKey(undefined);
  try {
    const locked = await appEnvRoute(callEnv(project.id, token));
    assert.equal(locked.status, 503);
    const lockedBody = (await locked.json()) as { error?: string };
    assert.match(lockedBody.error ?? '', /FORGEPILOT_APP_SECRETS_KEY/);
  } finally {
    setKey(KEY);
  }

  setKey(OTHER_KEY);
  try {
    const unreadable = await appEnvRoute(
      callEnv(project.id, publishedAppEnvToken(project.id, OTHER_KEY))
    );
    assert.equal(unreadable.status, 500);
    const unreadableBody = (await unreadable.json()) as { error?: string };
    assert.match(unreadableBody.error ?? '', /could not be decrypted/);
    assert.equal(JSON.stringify(unreadableBody).includes(SECRET_VALUE), false);
  } finally {
    setKey(KEY);
  }
});

test('the app-env route also allows the configured public APP_URL origin for Composio-hosted Workers', async () => {
  const project = await saveProject('proj-settings-public-runtime');
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'PUBLIC_SETTING',
    kind: 'setting',
    value: 'Public Runtime',
    createdBy: ownerId,
    encryptionKey: KEY,
  });
  const savedAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://network-x-ai.win';
  try {
    const token = publishedAppEnvToken(project.id, KEY);
    const call = (origin: string, tokenValue = token): Request =>
      new Request(`${origin}/api/deploy/app-env`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PUBLISHED_APP_ENV_TOKEN_HEADER]: tokenValue,
        },
        body: JSON.stringify({ projectId: project.id }),
      });

    const ok = await appEnvRoute(call('https://network-x-ai.win'));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      ok: true,
      env: { PUBLIC_SETTING: 'Public Runtime' },
    });

    assert.equal((await appEnvRoute(call('https://other.example'))).status, 403);
    assert.equal(
      (await appEnvRoute(call('https://network-x-ai.win', `${token}0`))).status,
      401
    );
  } finally {
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }
});

test('the previous key works as a fallback for saved values and app tokens', async () => {
  const project = await saveProject('proj-settings-fallback');
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'APP_NAME',
    kind: 'setting',
    value: 'Fallback App',
    createdBy: ownerId,
    encryptionKey: OTHER_KEY,
  });
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'STRIPE_SECRET_KEY',
    kind: 'secret',
    value: SECRET_VALUE,
    createdBy: ownerId,
    encryptionKey: OTHER_KEY,
  });

  const oldToken = publishedAppEnvToken(project.id, OTHER_KEY);
  const newToken = publishedAppEnvToken(project.id, KEY);
  assert.equal(
    verifyPublishedAppEnvToken(project.id, oldToken, KEY, OTHER_KEY),
    true
  );
  assert.equal(
    verifyPublishedAppEnvToken(project.id, oldToken, KEY),
    false,
    'the old token is refused without the fallback key'
  );
  assert.equal(
    verifyPublishedAppEnvToken(project.id, newToken, KEY, OTHER_KEY),
    true
  );
  assert.equal(
    verifyPublishedAppEnvToken(project.id, `${oldToken}0`, KEY, OTHER_KEY),
    false
  );

  const primaryOnly = await listAppSettings(ownerWorkspaceId, project.id, KEY);
  assert.equal(
    primaryOnly.find((item) => item.name === 'APP_NAME')?.unreadable,
    true
  );
  const withFallback = await listAppSettings(
    ownerWorkspaceId,
    project.id,
    KEY,
    OTHER_KEY
  );
  assert.equal(
    withFallback.find((item) => item.name === 'APP_NAME')?.value,
    'Fallback App'
  );
  assert.equal(
    withFallback.find((item) => item.name === 'STRIPE_SECRET_KEY')?.unreadable,
    undefined
  );
  assert.deepEqual(
    await readAppSettingsForRuntime(project.id, KEY, OTHER_KEY),
    { APP_NAME: 'Fallback App', STRIPE_SECRET_KEY: SECRET_VALUE }
  );
  await assert.rejects(
    () => readAppSettingsForRuntime(project.id, KEY),
    (error: unknown) =>
      error instanceof AppSettingsError &&
      error.code === 'settings_unreadable'
  );

  const envCall = (tokenValue: string): Request =>
    new Request('https://platform.internal/api/deploy/app-env', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PUBLISHED_APP_ENV_TOKEN_HEADER]: tokenValue,
      },
      body: JSON.stringify({ projectId: project.id }),
    });
  const settingsBase = 'http://localhost/api/deploy/app-settings';
  const listUrl = `${settingsBase}?projectId=${encodeURIComponent(project.id)}`;

  setKey(KEY);
  setOldKey(OTHER_KEY);
  try {
    const listed = await listSettingsRoute(getRequest(listUrl, cookie));
    assert.equal(listed.status, 200);
    const listBody = (await listed.json()) as {
      settings: Array<{ name: string; value?: string; unreadable?: boolean }>;
    };
    assert.equal(
      listBody.settings.find((item) => item.name === 'APP_NAME')?.value,
      'Fallback App'
    );

    // While the fallback is set, an edit without a new value decrypts the old
    // value and stores it again with the new primary key.
    const beforeEdit = await rawRows(project.id);
    for (const name of ['APP_NAME', 'STRIPE_SECRET_KEY']) {
      const edit = await saveSettingRoute(
        jsonRequest(
          settingsBase,
          {
            projectId: project.id,
            name,
            kind: name === 'STRIPE_SECRET_KEY' ? 'secret' : 'setting',
          },
          cookie
        )
      );
      assert.equal(edit.status, 200);
      const beforeRow = beforeEdit.find((row) => row.name === name);
      const afterRow = (await rawRows(project.id)).find(
        (row) => row.name === name
      );
      assert.notEqual(afterRow?.value_encrypted, beforeRow?.value_encrypted);
      assert.equal(afterRow?.created_by, beforeRow?.created_by);
    }
    assert.deepEqual(await readAppSettingsForRuntime(project.id, KEY), {
      APP_NAME: 'Fallback App',
      STRIPE_SECRET_KEY: SECRET_VALUE,
    });

    const oldTokenCall = await appEnvRoute(envCall(oldToken));
    assert.equal(oldTokenCall.status, 200);
    assert.deepEqual(await oldTokenCall.json(), {
      ok: true,
      env: { APP_NAME: 'Fallback App', STRIPE_SECRET_KEY: SECRET_VALUE },
    });
    const newTokenCall = await appEnvRoute(envCall(newToken));
    assert.equal(newTokenCall.status, 200);
    assert.deepEqual(await newTokenCall.json(), {
      ok: true,
      env: { APP_NAME: 'Fallback App', STRIPE_SECRET_KEY: SECRET_VALUE },
    });
  } finally {
    setOldKey(undefined);
    setKey(KEY);
  }

  assert.equal(
    (await appEnvRoute(envCall(oldToken))).status,
    401,
    'the old token stops working after the fallback key is removed'
  );
  const afterRemoval = await appEnvRoute(envCall(newToken));
  assert.equal(afterRemoval.status, 200);
});

test('key rotation re-encrypts saved values with the new key and reports unreadable rows', async () => {
  const project = await saveProject('proj-settings-rotate');
  const brokenProject = await saveProject('proj-settings-rotate-broken');
  const now = '2026-12-22T10:00:00.000Z';
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'OLD_SETTING',
    kind: 'setting',
    value: 'Old setting value',
    createdBy: ownerId,
    encryptionKey: OTHER_KEY,
    now,
  });
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'OLD_SECRET',
    kind: 'secret',
    value: SECRET_VALUE,
    createdBy: ownerId,
    encryptionKey: OTHER_KEY,
    now,
  });
  await saveAppSetting({
    workspaceId: ownerWorkspaceId,
    projectId: project.id,
    name: 'CURRENT_SETTING',
    kind: 'setting',
    value: 'Current setting value',
    createdBy: ownerId,
    encryptionKey: KEY,
    now,
  });
  await run(
    `INSERT INTO project_app_settings
       (workspace_id, project_id, name, kind, value_encrypted,
        created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'setting', ?, ?, ?, ?)`,
    [
      ownerWorkspaceId,
      brokenProject.id,
      'BROKEN_SETTING',
      'v1.broken.broken.broken',
      ownerId,
      now,
      now,
    ]
  );

  const before = await rawRows(project.id);
  const [{ count: totalBefore }] = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM project_app_settings'
  );
  const scannedTotal = Number(totalBefore);
  const rotated = await rotateAppSettingsKey({
    encryptionKey: KEY,
    oldEncryptionKey: OTHER_KEY,
  });
  assert.equal(rotated.scanned, scannedTotal);
  assert.ok(rotated.reencrypted >= 2);
  assert.ok(rotated.alreadyCurrent >= 1);
  assert.equal(rotated.unreadable.length, 1);
  assert.deepEqual(rotated.unreadable[0], {
    workspaceId: ownerWorkspaceId,
    projectId: brokenProject.id,
    name: 'BROKEN_SETTING',
    kind: 'setting',
  });

  const after = await rawRows(project.id);
  for (const [name, kind] of [
    ['OLD_SETTING', 'setting'],
    ['OLD_SECRET', 'secret'],
  ] as const) {
    const oldRow = before.find((row) => row.name === name);
    const newRow = after.find((row) => row.name === name);
    assert.ok(oldRow && newRow);
    assert.notEqual(newRow.value_encrypted, oldRow.value_encrypted);
    assert.equal(newRow.updated_at, now, 'rotation keeps the row timestamp');
    assert.equal(newRow.created_by, ownerId, 'rotation keeps row ownership');
    assert.throws(() =>
      decryptAppSettingValue(newRow.value_encrypted, OTHER_KEY, {
        projectId: project.id,
        name,
        kind,
      })
    );
    assert.equal(
      decryptAppSettingValue(newRow.value_encrypted, KEY, {
        projectId: project.id,
        name,
        kind,
      }),
      name === 'OLD_SECRET' ? SECRET_VALUE : 'Old setting value'
    );
  }
  assert.equal(
    after.find((row) => row.name === 'CURRENT_SETTING')?.value_encrypted,
    before.find((row) => row.name === 'CURRENT_SETTING')?.value_encrypted,
    'a value already encrypted with the new key is not rewritten'
  );
  assert.deepEqual(await readAppSettingsForRuntime(project.id, KEY), {
    CURRENT_SETTING: 'Current setting value',
    OLD_SECRET: SECRET_VALUE,
    OLD_SETTING: 'Old setting value',
  });
  const [broken] = await all<{ value_encrypted: string }>(
    'SELECT value_encrypted FROM project_app_settings WHERE project_id = ?',
    [brokenProject.id]
  );
  assert.equal(broken?.value_encrypted, 'v1.broken.broken.broken');

  const again = await rotateAppSettingsKey({
    encryptionKey: KEY,
    oldEncryptionKey: OTHER_KEY,
  });
  assert.equal(again.scanned, scannedTotal);
  assert.equal(again.reencrypted, 0);
  assert.equal(again.alreadyCurrent, scannedTotal - 1);
  assert.equal(again.unreadable.length, 1);

  const envRotation = await rotateAppSecrets({
    env: {
      [APP_SETTINGS_KEY_ENV]: KEY,
      [APP_SETTINGS_KEY_OLD_ENV]: OTHER_KEY,
    },
  });
  assert.equal(envRotation.ok, false, 'an unreadable row keeps the rotation incomplete');
  assert.equal(envRotation.settings.scanned, scannedTotal);
  assert.equal(envRotation.settings.unreadable.length, 1);
  assert.equal(envRotation.releaseTokens?.scanned, 0);
});

test('stored Worker modules reissue only their app environment token', () => {
  const oldToken = publishedAppEnvToken('proj-worker-token', OTHER_KEY);
  const newToken = publishedAppEnvToken('proj-worker-token', KEY);
  const config = {
    projectId: 'proj-worker-token',
    token: oldToken,
    endpoint: 'https://platform.internal/api/deploy/app-env',
    host: 'platform.internal',
    tokenHeader: PUBLISHED_APP_ENV_TOKEN_HEADER,
  };
  const workerModule =
    `const API_ROUTES = [];\n` +
    `const APP_ENV_CONFIG = ${JSON.stringify(config)};\n` +
    `const PLATFORM_ORIGIN = null;`;
  const reissued = reissuePublishedWorkerAppEnvToken(
    workerModule,
    'proj-worker-token',
    newToken
  );
  assert.equal(reissued.changed, true);
  assert.equal(reissued.hasAppEnvConfig, true);
  assert.ok(
    reissued.module.includes(
      `const APP_ENV_CONFIG = ${JSON.stringify({ ...config, token: newToken })};`
    )
  );
  assert.equal(reissued.module.includes(oldToken), false);

  assert.deepEqual(
    reissuePublishedWorkerAppEnvToken(
      reissued.module,
      'proj-worker-token',
      newToken
    ),
    { module: reissued.module, changed: false, hasAppEnvConfig: true }
  );
  const plain = 'const API_ROUTES = [];\nconst APP_ENV_CONFIG = null;';
  assert.deepEqual(
    reissuePublishedWorkerAppEnvToken(plain, 'proj-worker-token', newToken),
    { module: plain, changed: false, hasAppEnvConfig: false }
  );
  assert.throws(
    () =>
      reissuePublishedWorkerAppEnvToken(
        'const APP_ENV_CONFIG = {oops};\n',
        'proj-worker-token',
        newToken
      ),
    /unreadable APP_ENV_CONFIG/
  );
  assert.throws(
    () =>
      reissuePublishedWorkerAppEnvToken(
        'const API_ROUTES = [];\nconst APP_ENV_CONFIG = broken;\n',
        'proj-worker-token',
        newToken
      ),
    /unreadable APP_ENV_CONFIG/
  );
  assert.throws(
    () =>
      reissuePublishedWorkerAppEnvToken(
        workerModule,
        'other-project',
        newToken
      ),
    /another project/
  );
});
