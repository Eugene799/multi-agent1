/**
 * Versions the sandbox installs without a lookup. A saved build can name a
 * version npm cannot resolve (an old build pinned `typescript@5.7.0`, which was
 * never published), and then `npm install` stops before tsc or the next build
 * can start. These are the versions a new build gets, so they are the ones the
 * sandbox runs with.
 */
export const SANDBOX_DEPENDENCY_VERSIONS: Record<
  'dependencies' | 'devDependencies',
  Record<string, string>
> = {
  dependencies: {
    next: '^15.4.9',
    react: '^19.2.1',
    'react-dom': '^19.2.1',
  },
  devDependencies: {
    '@types/node': '^20',
    '@types/react': '^19',
    '@types/react-dom': '^19',
    typescript: '^5.9.3',
    // 4.0.0 fails `next build` with "Missing field `negated` on
    // ScannerOptions.sources", and a newer 4.x may move again, so both are exact.
    tailwindcss: '4.1.11',
    '@tailwindcss/postcss': '4.1.11',
  },
};

/**
 * The manifest with the pinned versions in it. Every other declared package
 * keeps the version it named, and a section that is missing is written with the
 * pinned packages only, the same shape a build gets.
 */
export function pinManifestVersions(manifest: Record<string, unknown>): {
  manifest: Record<string, unknown>;
  changed: boolean;
} {
  const pin = (key: 'dependencies' | 'devDependencies') => {
    const declared = manifest[key];
    const next: Record<string, string> =
      typeof declared === 'object' && declared !== null
        ? { ...(declared as Record<string, string>) }
        : {};
    for (const [name, version] of Object.entries(SANDBOX_DEPENDENCY_VERSIONS[key])) {
      next[name] = version;
    }
    return next;
  };

  const dependencies = pin('dependencies');
  const devDependencies = pin('devDependencies');
  const changed =
    JSON.stringify([manifest.dependencies, manifest.devDependencies]) !==
    JSON.stringify([dependencies, devDependencies]);

  return { manifest: { ...manifest, dependencies, devDependencies }, changed };
}
