import type { GeneratedProjectFile } from './types';

/**
 * Versions the sandbox installs without a lookup. A plan can name a version npm
 * cannot resolve (`typescript@5.7.0`, which was never published), and then
 * `npm install` stops before tsc or the next build can start. A save pins these
 * versions before it stores a build, and the runner pins them again for the
 * builds that were stored before that.
 */
/** The package and its types are pinned together: one needs the other. */
export const PG_VERSION = '^8.14.0';
export const PG_TYPES_VERSION = '^8.11.10';

/** A file that imports `pg`, so a plan uses the package even if it forgot it. */
const PG_IMPORT = /(?:from|import|require)\s*\(?\s*['"]pg['"]/;

/** True when any file imports `pg`. */
export function planUsesPg(files: GeneratedProjectFile[]): boolean {
  return files.some((entry) => PG_IMPORT.test(entry.content));
}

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

function pinnedSections(
  manifest: Record<string, unknown>,
  usesPg: boolean
): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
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
  // A plan that uses `pg` needs the package and its types: an import without
  // the package fails the build, and the package without types fails tsc. Both
  // follow from the one fact that the plan uses `pg`.
  if (usesPg || dependencies.pg !== undefined) {
    dependencies.pg = PG_VERSION;
    devDependencies['@types/pg'] = PG_TYPES_VERSION;
  }
  return { dependencies, devDependencies };
}

/**
 * The manifest with the pinned versions in it. Every other declared package
 * keeps the version it named, and a section that is missing is written with the
 * pinned packages only, the same shape a build gets.
 */
export function pinManifestVersions(
  manifest: Record<string, unknown>,
  usesPg = false
): {
  manifest: Record<string, unknown>;
  changed: boolean;
} {
  const { dependencies, devDependencies } = pinnedSections(manifest, usesPg);
  const changed =
    JSON.stringify([manifest.dependencies, manifest.devDependencies]) !==
    JSON.stringify([dependencies, devDependencies]);

  return { manifest: { ...manifest, dependencies, devDependencies }, changed };
}

/**
 * The text of a package.json with the pinned versions in it, or null when the
 * text is not a JSON object. A caller leaves a null result alone, so the install
 * reports the broken file itself.
 */
export function pinManifestContent(
  content: string,
  usesPg = false
): {
  content: string;
  changed: boolean;
} | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return null;

  const pinned = pinManifestVersions(manifest as Record<string, unknown>, usesPg);
  if (!pinned.changed) return { content, changed: false };
  return { content: `${JSON.stringify(pinned.manifest, null, 2)}\n`, changed: true };
}

/**
 * The files with the pinned versions in their package.json. A save writes the
 * result, so a stored build never keeps a version npm cannot resolve. The size
 * follows the text it now holds; the rest of the record is left as it is.
 */
export function pinFilesManifest(files: GeneratedProjectFile[]): {
  files: GeneratedProjectFile[];
  changed: boolean;
} {
  const file = files.find((entry) => entry.path === 'package.json');
  if (!file) return { files, changed: false };

  const pinned = pinManifestContent(file.content, planUsesPg(files));
  if (!pinned?.changed) return { files, changed: false };

  return {
    files: files.map((entry) =>
      entry.path === 'package.json'
        ? {
            ...entry,
            content: pinned.content,
            sizeBytes: new TextEncoder().encode(pinned.content).length,
          }
        : entry
    ),
    changed: true,
  };
}
