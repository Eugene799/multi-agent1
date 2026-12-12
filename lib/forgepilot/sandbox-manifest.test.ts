import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pinManifestVersions, SANDBOX_DEPENDENCY_VERSIONS } from './sandbox-manifest';

// An old saved build pinned a version npm cannot resolve, and the install then
// stopped before tsc or the next build could run. The install step repairs the
// manifest first, so the run measures the code and not a missing package.

test('a version npm cannot resolve is replaced before the install', () => {
  const { manifest, changed } = pinManifestVersions({
    name: 'app',
    devDependencies: { typescript: '5.7.0' },
  });

  assert.equal(changed, true);
  const dev = manifest.devDependencies as Record<string, string>;
  assert.equal(dev.typescript, '^5.9.3');
  assert.equal(manifest.name, 'app', 'the rest of the manifest is kept');
});

test('a package the sandbox does not pin keeps its own version', () => {
  const { manifest } = pinManifestVersions({
    dependencies: { 'lucide-react': '^0.500.0' },
  });

  const deps = manifest.dependencies as Record<string, string>;
  assert.equal(deps['lucide-react'], '^0.500.0');
  assert.equal(deps.next, '^15.4.9', 'the packages the build needs are added');
});

test('a manifest that already holds the pinned versions is not changed', () => {
  const pinned = {
    dependencies: { ...SANDBOX_DEPENDENCY_VERSIONS.dependencies },
    devDependencies: { ...SANDBOX_DEPENDENCY_VERSIONS.devDependencies },
  };

  assert.equal(pinManifestVersions(pinned).changed, false);
});
