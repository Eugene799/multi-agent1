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

test('task ranking ignores filler words and keeps focused actions first', () => {
  const tools = [
    tool(
      'GITHUB_CREATE_A_PULL_REQUEST_REVIEW',
      'Create a review for a pull request',
      'Create a review on a pull request in a repository'
    ),
    tool(
      'GITHUB_LIST_REPOSITORY_STACKS',
      'List repository stacks',
      'List repository stacks for the current project'
    ),
    tool(
      'GITHUB_CREATE_A_PULL_REQUEST',
      'Create a pull request',
      'Create a new pull request in a repository'
    ),
    tool(
      'GITHUB_LIST_LABELS_FOR_ISSUES_IN_MILESTONE',
      'List labels for issues in a milestone',
      'List labels for issues in a milestone of a repository'
    ),
    tool('GITHUB_LIST_REPOSITORY_ISSUES', 'List repository issues', 'List open issues in a repository'),
    tool(
      'GITHUB_ADD_ASSIGNEES_TO_ISSUE',
      'Add assignees to an issue',
      'Adds assignees to an issue in a repository'
    ),
    tool('GITHUB_ADD_LABELS_TO_ISSUE', 'Add labels to an issue', 'Adds labels to an issue'),
    tool(
      'GITHUB_CREATE_AN_ISSUE_COMMENT',
      'Create an issue comment',
      'Add a comment to an issue in a repository'
    ),
    tool(
      'GITHUB_FIND_REPOSITORIES',
      'Find repositories',
      'Search GitHub repositories by keywords and topics'
    ),
    tool(
      'GITHUB_LIST_GITHUB_ACTIONS_CACHES_FOR_A_REPOSITORY',
      'List GitHub Actions caches for a repository',
      'List GitHub Actions caches for a repository'
    ),
    tool(
      'GITHUB_LIST_REPOSITORIES',
      'List repositories',
      'List repositories for the authenticated user'
    ),
  ];

  const first = (task: string) => selectComposioToolsForTask(tools, task, { limit: 1 })[0]?.slug;
  assert.equal(first('Create a pull request for the current project'), 'GITHUB_CREATE_A_PULL_REQUEST');
  assert.equal(first('List open issues in a repository'), 'GITHUB_LIST_REPOSITORY_ISSUES');
  assert.equal(first('Add a comment to an issue'), 'GITHUB_CREATE_AN_ISSUE_COMMENT');
  assert.equal(first('List my GitHub repositories'), 'GITHUB_LIST_REPOSITORIES');
});

test('task ranking handles version suffixes and update synonyms', () => {
  const tools = [
    tool(
      'VERCEL_CREATE_ACCESS_GROUP_PROJECT',
      'Create an access group project',
      'Create an access group project'
    ),
    tool(
      'VERCEL_CREATE_PROJECT2',
      'Create Vercel Project (v2)',
      'Create a new Vercel project with settings such as environment variables and framework selection'
    ),
    tool(
      'VERCEL_DELETE_ACCESS_GROUP_PROJECT',
      'Delete an access group project',
      'Delete an access group project'
    ),
    tool(
      'VERCEL_DELETE_PROJECT',
      'Delete Vercel Project (v2)',
      'Tool to delete a Vercel project by ID or name'
    ),
    tool(
      'VERCEL_UPDATE_FLAG_SETTINGS',
      'Update project flag settings',
      'Update project flag settings. Update feature flag settings for a project'
    ),
    tool(
      'VERCEL_UPDATE_PROJECT2',
      'Update Vercel Project (v2)',
      'Tool to update an existing Vercel project configuration. Use when you need to modify project settings such as framework and build commands'
    ),
    tool(
      'VERCEL_UPDATE_PROJECT_DOMAIN',
      'Update Project Domain',
      'Tool to update a project domain in Vercel. Use when you need to modify domain settings'
    ),
  ];

  const first = (task: string) => selectComposioToolsForTask(tools, task, { limit: 1 })[0]?.slug;
  assert.equal(first('Create a project'), 'VERCEL_CREATE_PROJECT2');
  assert.equal(first('Update project settings'), 'VERCEL_UPDATE_PROJECT2');
  assert.equal(first('Delete a project'), 'VERCEL_DELETE_PROJECT');
});

test('task ranking maps verbs to matching deployment and project actions', () => {
  const tools = [
    tool(
      'VERCEL_CREATE_NEW_DEPLOYMENT',
      'Create new deployment',
      'Tool to create a new deployment. Use when you need to deploy files or a Git commit to a Vercel project'
    ),
    tool(
      'VERCEL_CREATE_PROJECT2',
      'Create Vercel Project (v2)',
      'Create a new Vercel project with settings such as environment variables and framework selection'
    ),
    tool(
      'VERCEL_UPDATE_PROJECT2',
      'Update Vercel Project (v2)',
      'Tool to update an existing Vercel project configuration, including deployment protection settings'
    ),
    tool(
      'VERCEL_CANCEL_DEPLOYMENT',
      'Cancel a deployment',
      'Cancel a deployment that is currently in progress'
    ),
    tool(
      'VERCEL_DELETE_DEPLOYMENT',
      'Delete Deployment (V2)',
      'Delete a Vercel deployment by ID or select it by deployment URL'
    ),
    tool(
      'VERCEL_REQUEST_PROMOTE',
      'Promote Deployment to Production',
      'Tool to promote a deployment to production by pointing production domains to the deployment'
    ),
    tool(
      'VERCEL_REQUEST_ROLLBACK',
      'Point production traffic to a previous production deployment by ID',
      'Point production traffic to a previous production deployment by ID. Allows users to rollback to a deployment'
    ),
    tool(
      'VERCEL_RESTART_PROJECT_DAEMON_INSTANCE',
      'Force restart a project daemon instance',
      'Force restart a project daemon instance. Restart a running production daemon instance'
    ),
    tool(
      'VERCEL_UPDATE_DEPLOYMENT_CHECK_RUN',
      'Update a check run',
      'Update a check run for a deployment'
    ),
    tool(
      'VERCEL_GET_DEPLOYMENT_EVENTS2',
      'Get Deployment Events',
      'Retrieve events and build logs for a Vercel deployment to monitor deployment progress, filtered by HTTP status'
    ),
    tool(
      'VERCEL_GET_DEPLOYMENT',
      'Get Deployment by ID or URL',
      'Tool to get a deployment by ID or URL. Use when you need detailed information about a deployment'
    ),
    tool(
      'VERCEL_LIST_DEPLOYMENT_CHECKS',
      'List Deployment Checks',
      'List deployment checks for a deployment'
    ),
    tool(
      'VERCEL_GET_DEPLOYMENTS',
      'Get Deployments',
      'List deployments for the authenticated user'
    ),
  ];

  const first = (task: string) => selectComposioToolsForTask(tools, task, { limit: 1 })[0]?.slug;
  assert.equal(first('Deploy the project'), 'VERCEL_CREATE_NEW_DEPLOYMENT');
  assert.equal(first('Promote a deployment'), 'VERCEL_REQUEST_PROMOTE');
  assert.equal(first('Rollback a deployment'), 'VERCEL_REQUEST_ROLLBACK');
  assert.equal(first('Restart a project'), 'VERCEL_RESTART_PROJECT_DAEMON_INSTANCE');
  assert.equal(first('Restart a deployment'), 'VERCEL_RESTART_PROJECT_DAEMON_INSTANCE');
  assert.equal(first('List deployments'), 'VERCEL_GET_DEPLOYMENTS');
  assert.equal(first('Check deployment status'), 'VERCEL_GET_DEPLOYMENT_EVENTS2');
});

test('task ranking prefers the matching singular or plural tool form', () => {
  const tools = [
    tool(
      'GITHUB_GET_PULL_REQUESTS',
      'Get Pull Requests',
      'Get details for pull requests in a repository'
    ),
    tool('GITHUB_GET_A_PULL_REQUEST', 'Get a pull request', 'Get a pull request by number'),
    tool(
      'GITHUB_LIST_COMMIT_COMMENTS_FOR_A_REPOSITORY',
      'List commit comments for a repository',
      'List commit comments for a repository'
    ),
    tool('GITHUB_LIST_COMMITS', 'List commits', 'List commits in a repository'),
    tool(
      'GITHUB_CREATE_REPOSITORY',
      'Create repository',
      'Creates a new repository for the authenticated user'
    ),
    tool(
      'GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS',
      'Create or update file contents',
      'Creates or updates a file in a GitHub repository with a commit message and supplied content'
    ),
  ];

  const first = (task: string) => selectComposioToolsForTask(tools, task, { limit: 1 })[0]?.slug;
  assert.equal(first('Get details for a pull request'), 'GITHUB_GET_A_PULL_REQUEST');
  assert.equal(first('List commits in a repository'), 'GITHUB_LIST_COMMITS');
  assert.equal(first('Upload a file to a repository'), 'GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS');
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
