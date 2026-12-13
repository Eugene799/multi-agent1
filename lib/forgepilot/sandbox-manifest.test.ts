import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  pinFilesManifest,
  pinManifestContent,
  pinManifestVersions,
  SANDBOX_DEPENDENCY_VERSIONS,
} from './sandbox-manifest';
import type { GeneratedProjectFile } from './types';

// A build pinned a version npm cannot resolve, and the install then stopped
// before tsc or the next build could run. A save pins the versions, and the
// runner pins them again for the builds that were stored before that.

function file(
  path: string,
  content: string,
  language: GeneratedProjectFile['language'] = 'typescript'
): GeneratedProjectFile {
  return {
    path,
    language,
    ownerAgentId: 'agent-1' as GeneratedProjectFile['ownerAgentId'],
    content,
    sizeBytes: content.length,
    version: 1,
    lastModifiedAt: '2026-12-12T00:00:00.000Z',
    secretScanClean: true,
    patches: [],
  };
}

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

test('the files a save writes carry the pinned versions', () => {
  const files: GeneratedProjectFile[] = [
    file('src/app/page.tsx', 'export default function Page() { return null; }', 'tsx'),
    file(
      'package.json',
      JSON.stringify({ name: 'app', devDependencies: { typescript: '5.7.0' } }, null, 2),
      'json'
    ),
  ];

  const pinned = pinFilesManifest(files);

  assert.equal(pinned.changed, true);
  const manifestFile = pinned.files.find((file) => file.path === 'package.json');
  const manifest = JSON.parse(manifestFile?.content ?? '');
  assert.equal(manifest.devDependencies.typescript, '^5.9.3');
  assert.equal(
    manifestFile?.sizeBytes,
    manifestFile?.content.length,
    'the recorded size follows the text it now holds'
  );
  assert.equal(
    pinned.files.find((file) => file.path === 'src/app/page.tsx')?.content,
    files[0].content,
    'the other files are kept as they are'
  );
});

test('the runner reads the same pinned text the save writes', () => {
  const pinned = pinManifestContent('{"name":"app","devDependencies":{"typescript":"5.7.0"}}');

  assert.equal(pinned?.changed, true);
  const manifest = JSON.parse(pinned?.content ?? '{}');
  assert.equal(manifest.devDependencies.typescript, '^5.9.3');
  assert.equal(pinManifestContent('{"name":'), null, 'text that is not JSON has no pin');
  assert.equal(pinManifestContent('[1, 2]'), null, 'a list is not a manifest');
});

test('a package.json that is not JSON is left for the install to report', () => {
  const files: GeneratedProjectFile[] = [file('package.json', '{"name":', 'json')];

  const pinned = pinFilesManifest(files);

  assert.equal(pinned.changed, false);
  assert.equal(pinned.files[0].content, '{"name":');
});

test('a plan that imports pg is saved with the package and its types', () => {
  const files: GeneratedProjectFile[] = [
    file('src/app/api/items/route.ts', 'const { Client } = await import("pg");', 'typescript'),
    // The plan imports pg but never declares it, so the save declares it.
    file('package.json', JSON.stringify({ name: 'app' }), 'json'),
  ];

  const pinned = pinFilesManifest(files);
  const manifest = JSON.parse(pinned.files.find((entry) => entry.path === 'package.json')?.content ?? '{}');

  assert.equal(manifest.dependencies.pg, '^8.14.0', 'the package the plan imports is declared');
  assert.equal(manifest.devDependencies['@types/pg'], '^8.11.10', 'and its types are declared');
});

test('a plan that declares pg without its types gets both pinned', () => {
  const files: GeneratedProjectFile[] = [
    file(
      'package.json',
      JSON.stringify({ name: 'app', dependencies: { pg: '7.0.0' } }),
      'json'
    ),
  ];

  const pinned = pinFilesManifest(files);
  const manifest = JSON.parse(pinned.files.find((entry) => entry.path === 'package.json')?.content ?? '{}');

  assert.equal(manifest.dependencies.pg, '^8.14.0', 'the package is the one the sandbox runs');
  assert.equal(manifest.devDependencies['@types/pg'], '^8.11.10');
});

test('a plan that does not use pg gets no pg types', () => {
  const files: GeneratedProjectFile[] = [
    file('src/app/page.tsx', 'export default function Page() { return null; }', 'tsx'),
    file('package.json', JSON.stringify({ name: 'app' }), 'json'),
  ];

  const pinned = pinFilesManifest(files);
  const manifest = JSON.parse(pinned.files.find((entry) => entry.path === 'package.json')?.content ?? '{}');

  assert.equal(manifest.devDependencies['@types/pg'], undefined);
  assert.equal(manifest.dependencies.pg, undefined, 'no pg package either');
});

test('a plan with no package.json is left alone', () => {
  const files: GeneratedProjectFile[] = [file('src/app/page.tsx', 'x', 'tsx')];

  assert.equal(pinFilesManifest(files).changed, false);
});
