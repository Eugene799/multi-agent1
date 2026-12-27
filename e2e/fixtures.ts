import type { BuildProject } from '../lib/forgepilot/types';
import { buildFixtureProject } from '../lib/forgepilot/fixture-project';

export const TEST_PROJECT_NAME = 'Playwright Test Project';

// The page includes one deliberate unsafe HTML sink. The static security scan
// must report it as exposed instead of claiming the project is clean.
const PAGE_TSX = `'use client';

import { useEffect, useState } from 'react';

export default function Page({ html }: { html: string }) {
  const [status, setStatus] = useState('loading');

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/health', { signal: controller.signal });
        const data = (await response.json()) as { status?: string };
        setStatus(data.status ?? 'unknown');
      } catch (error) {
        void error;
        setStatus('error');
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  return (
    <main>
      <h1>Playwright Test Project</h1>
      <div dangerouslySetInnerHTML={{ __html: html }} />
      <p>{status}</p>
    </main>
  );
}
`;

export function buildTestProject(): BuildProject {
  return buildFixtureProject({
    id: 'proj-playwright-test',
    name: TEST_PROJECT_NAME,
    prompt:
      'Test project for the Playwright UI checks. Its files contain one unsafe HTML sink for the Advanced labs security scan.',
    packageName: 'playwright-test-project',
    tableName: 'playwright_checks',
    pageTsx: PAGE_TSX,
  });
}
