import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledgerDetail } from './deploy-ledger';

test('a verified preview shows its live URL and verification time', () => {
  assert.deepEqual(
    ledgerDetail({
      url: 'https://multi-agent1-preview-proj-sla-portal.acme-team.workers.dev',
      verifiedAt: '2026-12-06T11:46:58.474Z',
    }),
    {
      url: 'https://multi-agent1-preview-proj-sla-portal.acme-team.workers.dev',
      verifiedAtLabel: 'Verified 2026-12-06 11:46:58 UTC',
    }
  );
});

test('a record without a URL or verification shows neither', () => {
  assert.deepEqual(ledgerDetail({}), { url: undefined, verifiedAtLabel: undefined });
});

test('a value that is not a usable URL or date is left out, not shown broken', () => {
  assert.deepEqual(
    ledgerDetail({ url: 'not-a-url', verifiedAt: 'not-a-date' }),
    { url: undefined, verifiedAtLabel: undefined }
  );
  assert.deepEqual(
    ledgerDetail({ url: 'javascript:alert(1)' }),
    { url: undefined, verifiedAtLabel: undefined },
    'only an https URL is rendered as a link'
  );
});
