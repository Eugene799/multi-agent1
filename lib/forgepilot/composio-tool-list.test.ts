import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSIO_TOOL_LIST_LIMIT,
  normalizeComposioTools,
  searchComposioTools,
} from './composio-tool-list';

function tool(slug: string, name: string, description = '') {
  return { slug, name, description };
}

test('normalizeComposioTools keeps valid tools and fills missing names', () => {
  const tools = normalizeComposioTools([
    { slug: ' GITHUB_GET_ME ', name: ' Get me ', description: ' Get user ' },
    { slug: 'GITHUB_LIST_REPOS', name: '', description: null },
    { slug: '   ', name: 'No slug' },
    null,
    'bad',
    { name: 'Missing slug' },
  ]);

  assert.deepEqual(tools, [
    { slug: 'GITHUB_GET_ME', name: 'Get me', description: 'Get user' },
    { slug: 'GITHUB_LIST_REPOS', name: 'GITHUB_LIST_REPOS', description: '' },
  ]);
  assert.deepEqual(normalizeComposioTools(undefined), []);
  assert.deepEqual(normalizeComposioTools({ slug: 'not-an-array' }), []);
});

test('searchComposioTools matches name, slug, and description in any case', () => {
  const tools = [
    tool('GITHUB_CREATE_A_PULL_REQUEST', 'Create a pull request', 'Open a pull request'),
    tool('GITHUB_LIST_PULL_REQUESTS', 'List pull requests', 'List pull requests for a repository'),
    tool('GITHUB_LIST_REPOSITORY_ISSUES', 'List repository issues', 'List issues in a repository'),
  ];

  assert.deepEqual(
    searchComposioTools(tools, 'pull request').matching.map((item) => item.slug),
    ['GITHUB_CREATE_A_PULL_REQUEST', 'GITHUB_LIST_PULL_REQUESTS']
  );
  assert.deepEqual(
    searchComposioTools(tools, 'REPOSITORY_ISSUES').matching.map((item) => item.slug),
    ['GITHUB_LIST_REPOSITORY_ISSUES']
  );
  assert.deepEqual(
    searchComposioTools(tools, 'for a repository').matching.map((item) => item.slug),
    ['GITHUB_LIST_PULL_REQUESTS']
  );
  assert.deepEqual(searchComposioTools(tools, '  ').matching, tools);
  assert.deepEqual(searchComposioTools(tools, 'no-such-tool'), { matching: [], visible: [] });
});

test('searchComposioTools shows at most eight matching tools at a time', () => {
  const tools = Array.from({ length: COMPOSIO_TOOL_LIST_LIMIT + 4 }, (_, index) =>
    tool(`TOOL_${index}`, `Tool ${index}`, 'Shared description')
  );

  const all = searchComposioTools(tools, '');
  assert.equal(all.matching.length, 12);
  assert.equal(all.visible.length, COMPOSIO_TOOL_LIST_LIMIT);
  assert.equal(all.visible[0]?.slug, 'TOOL_0');
  assert.equal(all.visible[COMPOSIO_TOOL_LIST_LIMIT - 1]?.slug, 'TOOL_7');

  const matching = searchComposioTools(tools, 'shared');
  assert.equal(matching.matching.length, 12);
  assert.equal(matching.visible.length, COMPOSIO_TOOL_LIST_LIMIT);

  const one = searchComposioTools(tools, 'TOOL_9');
  assert.deepEqual(one.matching.map((item) => item.slug), ['TOOL_9']);
  assert.deepEqual(one.visible.map((item) => item.slug), ['TOOL_9']);
});
