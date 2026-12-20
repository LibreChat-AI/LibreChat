import { defineConfig, devices } from '@playwright/test';

/** What keeps an artifact inside its frame is browser behavior, so each engine has to show it. */
export default defineConfig({
  testDir: './exhibit',
  outputDir: './exhibit/.test-results',
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: 'line',
  use: { headless: true, trace: 'off' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
