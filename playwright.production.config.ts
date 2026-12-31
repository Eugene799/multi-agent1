import { defineConfig, devices } from '@playwright/test';
import {
  resolveTestDbPath,
  resolveTestPort,
  testServerEnv,
} from './e2e/test-server';

const dbPath = resolveTestDbPath('production');
const port = resolveTestPort('production', 48_000, 'E2E_PROD_PORT');

export default defineConfig({
  testDir: './e2e',
  testMatch: /production-smoke\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  outputDir: 'test-results/production',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    // Run this after a production build (`next build`); the smoke test checks
    // that the app works in `next start`, not only in dev mode.
    command: `npm run start -- --hostname 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      ...testServerEnv(),
      FORGEPILOT_DB_PATH: dbPath,
    },
  },
});
