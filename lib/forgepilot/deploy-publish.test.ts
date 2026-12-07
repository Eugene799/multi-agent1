import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEmptyStylesheet } from './deploy-publish';

test('a stylesheet with no bytes is empty', () => {
  assert.equal(isEmptyStylesheet(''), true);
});

test('whitespace alone is still an empty stylesheet', () => {
  assert.equal(isEmptyStylesheet('  \n\t\n'), true);
});

test('comments alone style nothing, so the sheet counts as empty', () => {
  assert.equal(isEmptyStylesheet('/* built by forgepilot */\n'), true);
});

test('any rule at all means the sheet is not empty', () => {
  assert.equal(isEmptyStylesheet('body { margin: 0; }'), false);
  assert.equal(
    isEmptyStylesheet('/* reset */\n*, *::before { box-sizing: border-box; }'),
    false,
    'a comment in front of a rule is not an empty sheet'
  );
});
