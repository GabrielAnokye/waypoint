import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  workers: 1, // Tests share the API's single isolated launcher.
  outputDir: 'test-results/api',
  use: { baseURL: 'http://127.0.0.1:3210' },
  webServer: {
    command: 'node scripts/api-test-server.mjs',
    url: 'http://127.0.0.1:3210/health',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
