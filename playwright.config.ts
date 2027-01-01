import { defineConfig, devices } from '@playwright/test';
import {
  resolveTestDbPath,
  resolveTestPort,
  testServerEnv,
} from './e2e/test-server';

const dbPath = resolveTestDbPath('playwright');
const port = resolveTestPort('dev', 33_000, 'E2E_PORT');

export default defineConfig({
  testDir: './e2e',
  // The production smoke test runs against `next start` with its own config.
  testIgnore: /production-smoke\.spec\.ts/,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    // Failure traces stay on for small screens; the heavy saved-agent table
    // turns tracing off in its own spec file.
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: `npm run dev -- --hostname 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}`,
    // The port is fresh for each run, so never reuse a server that may run old code.
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      ...testServerEnv(),
      FORGEPILOT_DB_PATH: dbPath,
    },
  },
});
