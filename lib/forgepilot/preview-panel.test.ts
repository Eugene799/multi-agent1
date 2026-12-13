import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canDeletePreview,
  describeDeleteResult,
  parsePreviewList,
} from './preview-panel';

const PREVIEW = 'multi-agent1-preview-proj-demo';

test('the panel offers only Workers this platform published', () => {
  const state = parsePreviewList({
    workers: [PREVIEW, 'multi-agent1', 'operator-hand-made'],
  });

  assert.deepEqual(state, { kind: 'ready', workers: [PREVIEW] });
});

test('a failed list reports the route message instead of an empty list', () => {
  const state = parsePreviewList({
    error: 'Cloudflare rejected the request: Invalid API Token',
  });

  assert.equal(state.kind, 'error');
  assert.match(
    state.kind === 'error' ? state.message : '',
    /Invalid API Token/
  );
});

test('an unreadable reply falls back to a readable message', () => {
  for (const payload of [null, undefined, {}, { workers: 'nope' }]) {
    const state = parsePreviewList(payload);
    assert.equal(state.kind, 'error');
  }
});

test('a member with the write role may delete a listed preview', () => {
  const state = parsePreviewList({ workers: [PREVIEW] });

  assert.equal(canDeletePreview(state, PREVIEW, 'member', null), true);
  assert.equal(canDeletePreview(state, PREVIEW, 'admin', null), true);
  assert.equal(canDeletePreview(state, PREVIEW, 'owner', null), true);
});

test('a read-only viewer is never offered a delete', () => {
  const state = parsePreviewList({ workers: [PREVIEW] });

  assert.equal(canDeletePreview(state, PREVIEW, 'viewer', null), false);
});

test('a delete the route audited is reported as a logged success', () => {
  const notice = describeDeleteResult({
    deleted: true,
    workerName: PREVIEW,
    message: `Cloudflare deleted the preview Worker "${PREVIEW}".`,
    auditRecorded: true,
  });

  assert.equal(notice.tone, 'ok');
  assert.match(notice.message, /deleted/);
  assert.match(notice.message, /audit trail/);
});

test('a delete without its audit entry is not presented as a clean success', () => {
  const notice = describeDeleteResult({
    deleted: true,
    workerName: PREVIEW,
    message: `Cloudflare deleted the preview Worker "${PREVIEW}".`,
    auditRecorded: false,
  });

  assert.equal(notice.tone, 'warn');
  assert.match(notice.message, /audit entry could not be written/);
});

test('a refused delete shows the route error, never a success', () => {
  const notice = describeDeleteResult({
    error: 'Cloudflare rejected the request: Invalid API Token',
    code: 'cloudflare_delete_failed',
  });

  assert.equal(notice.tone, 'error');
  assert.match(notice.message, /Invalid API Token/);
  assert.equal(describeDeleteResult(null).tone, 'error');
});

test('a name outside the list, or one already pending, is not deletable', () => {
  const state = parsePreviewList({ workers: [PREVIEW] });

  assert.equal(canDeletePreview(state, 'multi-agent1', 'owner', null), false);
  assert.equal(canDeletePreview(state, PREVIEW, 'owner', PREVIEW), false);
  assert.equal(canDeletePreview({ kind: 'loading' }, PREVIEW, 'owner', null), false);
  assert.equal(
    canDeletePreview({ kind: 'error', message: 'x' }, PREVIEW, 'owner', null),
    false
  );
});
