import test from 'node:test';
import assert from 'node:assert/strict';
import { inferBuildFormFromPrompt } from './build-prompt-autofill';

test('autofills title, SaaS template, advanced profile, and concurrency from a pasted prompt', () => {
  assert.deepEqual(inferBuildFormFromPrompt(
    'Build a multi-tenant SaaS project management platform with SSO, team workspaces, and audit logs.',
  ), {
    name: 'Multi-Tenant SaaS Project Management Platform',
    projectType: 'saas-starter',
    profile: 'advanced',
    concurrency: 12,
  });
});

test('recognizes content sites and uses the quick profile for a small build', () => {
  assert.deepEqual(inferBuildFormFromPrompt('Create a neighborhood gardening blog.'), {
    name: 'Neighborhood Gardening Blog',
    projectType: 'blog-content-site',
    profile: 'quick',
    concurrency: 6,
  });
});

test('recognizes operations systems and recommends a standard profile when data is involved', () => {
  const result = inferBuildFormFromPrompt('Create a procurement dashboard with a PostgreSQL database and vendor records.');
  assert.equal(result.projectType, 'business-ops-dashboard');
  assert.equal(result.profile, 'standard');
  assert.equal(result.concurrency, 8);
});
