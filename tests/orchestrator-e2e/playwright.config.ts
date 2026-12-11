import { defineConfig, devices } from '@playwright/test';

/**
 * The admin console's orchestrator network against a RUNNING isolated stack.
 * Nothing here starts servers or fakes an API:
 *
 *   admin  E2E_ADMIN_URL (default http://127.0.0.1:3101), with ADMIN_API_URL
 *   api    on :4100, whose DATABASE_URL is an isolated Postgres. Never the
 *          owner's dev stack on :3001/:4000.
 *
 * The operator account is a throwaway created with
 * `npm run operator:create -w @tradew/database` on that isolated database;
 * pass it as E2E_OPERATOR_EMAIL / E2E_OPERATOR_PASSWORD.
 *
 * PLAYWRIGHT_CHROMIUM_PATH may point at an already-installed Chromium.
 */
export default defineConfig({
  testDir: './specs',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_ADMIN_URL || 'http://127.0.0.1:3101',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1600, height: 1000 },
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {},
  },
});
