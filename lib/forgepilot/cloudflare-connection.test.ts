import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeCloudflareTokenCheckWarning,
  resolveCloudflareConnectControl,
} from './cloudflare-connection';
import { describeComposioCloudflareError } from './cloudflare-errors';

const composioConfigured = {
  configured: true,
  cloudflareAuthConfigured: true,
};
const usableAccount = { id: 'acct_1', name: 'Personal' };

test('a connected token with a usable account still shows Reconnect Cloudflare', () => {
  // A read-only token passes account lookup, so this is the state the member
  // sees when the Worker upload fails for missing edit permission.
  const control = resolveCloudflareConnectControl({
    ...composioConfigured,
    connected: true,
    accounts: [usableAccount],
  });

  assert.equal(control.visible, true);
  assert.equal(control.reconnect, true);
  assert.equal(control.actionNeeded, false);
  assert.equal(control.label, 'Reconnect Cloudflare');
  assert.equal(control.disabled, false);
});

test('the Worker upload error names the control shown beside a usable account', () => {
  const control = resolveCloudflareConnectControl({
    ...composioConfigured,
    connected: true,
    accounts: [usableAccount],
  });
  const detail = describeComposioCloudflareError(
    [{ message: 'No access to the specified resource.' }],
    403,
    'Worker upload'
  );

  assert.match(detail, new RegExp(`Click ${control.label} `));
});

test('a revoked token with no listed account keeps Reconnect Cloudflare visible and flags action', () => {
  const control = resolveCloudflareConnectControl({
    ...composioConfigured,
    connected: true,
    accounts: [],
  });

  assert.equal(control.visible, true);
  assert.equal(control.reconnect, true);
  assert.equal(control.actionNeeded, true);
  assert.equal(control.label, 'Reconnect Cloudflare');
  assert.equal(control.disabled, false);
});

test('no Cloudflare connection shows Connect Cloudflare', () => {
  const control = resolveCloudflareConnectControl({
    ...composioConfigured,
    connected: false,
    accounts: [],
  });

  assert.equal(control.visible, true);
  assert.equal(control.reconnect, false);
  assert.equal(control.actionNeeded, false);
  assert.equal(control.label, 'Connect Cloudflare');
  assert.equal(control.disabled, false);
});

test('a selected account whose token lacks a permission flags action needed before deploy', () => {
  const account = {
    id: 'acct_1',
    name: 'Personal',
    tokenCheck: {
      ok: false,
      missingPermissions: ['Workers Scripts: Edit'],
      tokenRejected: false,
      detail: 'The connected Cloudflare token is missing Workers Scripts: Edit. Click Reconnect Cloudflare and enter a new token that includes Workers Scripts: Edit and Account Settings: Read, then retry.',
    },
  };
  const control = resolveCloudflareConnectControl(
    { ...composioConfigured, connected: true, accounts: [account] },
    account
  );

  assert.equal(control.visible, true);
  assert.equal(control.reconnect, true);
  assert.equal(control.actionNeeded, true);
  assert.equal(control.label, 'Reconnect Cloudflare');
  assert.equal(control.disabled, false);
});

test('a selected account whose token passed the check stays ready', () => {
  const account = {
    id: 'acct_1',
    name: 'Personal',
    tokenCheck: { ok: true, missingPermissions: [], tokenRejected: false, detail: 'ok' },
  };
  const control = resolveCloudflareConnectControl(
    { ...composioConfigured, connected: true, accounts: [account] },
    account
  );

  assert.equal(control.actionNeeded, false);
  assert.equal(control.label, 'Reconnect Cloudflare');
});

test('the token check warning names the missing permission and the panel button', () => {
  const check = {
    ok: false,
    missingPermissions: ['Workers Scripts: Edit'],
    tokenRejected: false,
    detail: 'The connected Cloudflare token is missing Workers Scripts: Edit. Click Reconnect Cloudflare and enter a new token that includes Workers Scripts: Edit and Account Settings: Read, then retry.',
  };
  const control = resolveCloudflareConnectControl(
    { ...composioConfigured, connected: true, accounts: [{ id: 'acct_1', tokenCheck: check }] },
    { tokenCheck: check }
  );

  const warning = describeCloudflareTokenCheckWarning(check);
  assert.match(warning, /missing Workers Scripts: Edit/);
  assert.match(warning, new RegExp(`Click ${control.label} `));
  assert.match(warning, /Account Settings: Read/);
  assert.match(
    describeCloudflareTokenCheckWarning(check, 'Reconnect account'),
    /Click Reconnect account /
  );
  assert.equal(describeCloudflareTokenCheckWarning({ ...check, ok: true, missingPermissions: [] }), '');
  assert.match(
    describeCloudflareTokenCheckWarning({ ...check, missingPermissions: [], tokenRejected: true }),
    /rejected the connected API token/,
  );
});

test('missing server status hides the control and missing setup disables it', () => {
  assert.equal(resolveCloudflareConnectControl(undefined).visible, false);
  assert.equal(resolveCloudflareConnectControl(null).visible, false);

  const unconfigured = resolveCloudflareConnectControl({
    configured: true,
    cloudflareAuthConfigured: false,
    connected: true,
    accounts: [usableAccount],
  });
  assert.equal(unconfigured.visible, true);
  assert.equal(unconfigured.label, 'Reconnect Cloudflare');
  assert.equal(unconfigured.disabled, true);
});
