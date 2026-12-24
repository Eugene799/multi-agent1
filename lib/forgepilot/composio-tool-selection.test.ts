import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPOSIO_SUGGEST_TOOL_LIMIT, selectComposioToolsForTask } from './composio-tool-selection';

function tool(slug: string, name: string, description = '') {
  return { slug, name, description, inputParameters: { type: 'object' } };
}

test('task ranking keeps only matching tools and puts the best action first', () => {
  const tools = [
    tool('GITHUB_DELETE_REPOSITORY', 'Delete repository', 'Delete a repository'),
    tool('GITHUB_LIST_REPOSITORIES', 'List repositories', 'List repositories for a user'),
    tool('GITHUB_CREATE_A_PULL_REQUEST', 'Create a pull request', 'Open a pull request'),
    tool('GITHUB_GET_ISSUE', 'Get issue', 'Get one issue'),
  ];

  const picked = selectComposioToolsForTask(tools, 'Create a pull request for the current project');
  assert.deepEqual(picked.map((item) => item.slug), ['GITHUB_CREATE_A_PULL_REQUEST']);
});

test('task ranking matches action synonyms, plurals and short forms', () => {
  const tools = [
    tool('VERCEL_CREATE_PROJECT', 'Create project'),
    tool('VERCEL_DELETE_PROJECT', 'Delete project'),
    tool('VERCEL_GET_PROJECTS', 'Get projects', 'List all projects'),
  ];

  const picked = selectComposioToolsForTask(tools, 'show my vercel projects', { limit: 1 });
  assert.deepEqual(picked.map((item) => item.slug), ['VERCEL_GET_PROJECTS']);

  const repo = tool('GITHUB_LIST_REPOSITORIES', 'List repositories');
  const pr = tool('GITHUB_CREATE_A_PULL_REQUEST', 'Create a pull request');
  const deletePr = tool('GITHUB_DELETE_A_PULL_REQUEST', 'Delete a pull request');
  assert.deepEqual(
    selectComposioToolsForTask([repo, pr, deletePr], 'delete pr', { limit: 1 }).map((item) => item.slug),
    ['GITHUB_DELETE_A_PULL_REQUEST']
  );
  assert.deepEqual(
    selectComposioToolsForTask([pr, repo], 'list repos', { limit: 1 }).map((item) => item.slug),
    ['GITHUB_LIST_REPOSITORIES']
  );
});

test('task ranking keeps "open" from picking create tools inside a list request', () => {
  const tools = [
    tool('GITHUB_CREATE_A_PULL_REQUEST', 'Create a pull request', 'Create a new pull request in a repository'),
    tool('GITHUB_LIST_PULL_REQUESTS', 'List pull requests', 'List pull requests in a repository'),
    tool('GITHUB_DELETE_A_PULL_REQUEST', 'Delete a pull request', 'Delete a pull request'),
    tool('GITHUB_CREATE_AN_ISSUE', 'Create an issue', 'Create a new issue in a repository'),
    tool('GITHUB_LIST_ISSUES', 'List issues', 'List issues in a repository'),
  ];

  assert.equal(
    selectComposioToolsForTask(tools, 'show open pull requests')[0]?.slug,
    'GITHUB_LIST_PULL_REQUESTS'
  );
  assert.equal(
    selectComposioToolsForTask(tools, 'list open issues')[0]?.slug,
    'GITHUB_LIST_ISSUES'
  );
  assert.equal(
    selectComposioToolsForTask(tools, 'open a pull request')[0]?.slug,
    'GITHUB_CREATE_A_PULL_REQUEST'
  );
});

test('task ranking picks the matching write action for deploy and delete tasks', () => {
  const tools = [
    tool('VERCEL_LIST_DEPLOYMENTS', 'List deployments', 'List deployments for a project'),
    tool('VERCEL_GET_PROJECTS', 'Get projects', 'List projects for the account'),
    tool('VERCEL_CREATE_PROJECT', 'Create project', 'Create a new project'),
    tool('VERCEL_CREATE_DEPLOYMENT', 'Create deployment', 'Create a new deployment for the project'),
    tool('VERCEL_DELETE_DEPLOYMENT', 'Delete deployment', 'Delete a deployment'),
  ];

  assert.equal(
    selectComposioToolsForTask(tools, 'deploy the project')[0]?.slug,
    'VERCEL_CREATE_DEPLOYMENT'
  );
  assert.equal(
    selectComposioToolsForTask(tools, 'list deployments')[0]?.slug,
    'VERCEL_LIST_DEPLOYMENTS'
  );
  assert.equal(
    selectComposioToolsForTask(tools, 'cancel a deployment')[0]?.slug,
    'VERCEL_DELETE_DEPLOYMENT'
  );

  const repos = [
    tool('GITHUB_LIST_REPOSITORIES', 'List repositories', 'List repositories for the user'),
    tool('GITHUB_CREATE_REPOSITORY', 'Create repository', 'Create a new repository'),
    tool('GITHUB_DELETE_REPOSITORY', 'Delete repository', 'Delete a repository'),
  ];
  assert.equal(
    selectComposioToolsForTask(repos, 'erase repo')[0]?.slug,
    'GITHUB_DELETE_REPOSITORY'
  );
});

test('task ranking caps large catalogs and falls back to a bounded list', () => {
  const tools = Array.from({ length: 45 }, (_, index) =>
    tool(`GITHUB_LIST_ITEM_${index}`, `List item ${index}`, 'List items')
  );

  const matched = selectComposioToolsForTask(tools, 'list items');
  assert.equal(matched.length, COMPOSIO_SUGGEST_TOOL_LIMIT);
  assert.deepEqual(
    matched.map((item) => item.slug),
    tools.slice(0, COMPOSIO_SUGGEST_TOOL_LIMIT).map((item) => item.slug)
  );

  const fallback = selectComposioToolsForTask(tools, '!!!');
  assert.equal(fallback.length, COMPOSIO_SUGGEST_TOOL_LIMIT);
  assert.deepEqual(
    fallback.map((item) => item.slug),
    tools.slice(0, COMPOSIO_SUGGEST_TOOL_LIMIT).map((item) => item.slug)
  );
  assert.equal(selectComposioToolsForTask(tools, 'list items', { limit: 5 }).length, 5);
  assert.deepEqual(selectComposioToolsForTask([], 'list items'), []);
});
