import path from 'node:path';
import { defineConfig } from '@playwright/test';

const required = [
  'BYOM_ACCEPTANCE_DIR',
  'BYOM_CODE_CLI',
  'E2E_BASE_URL',
  'PROVISIONING_BASE_URL',
  'PROVISIONING_READER_TOKEN',
  'PROVISIONING_SDK_REPO',
];
if (required.some((name) => !process.env[name])) {
  throw new Error('Run the pilot through PROVISIONING_PILOT=true node e2e/byom/run.mjs.');
}

export default defineConfig({
  testDir: '.',
  testMatch: 'pilot.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 300_000,
  reporter: 'list',
  outputDir: path.join(process.env.BYOM_ACCEPTANCE_DIR!, 'results'),
  use: {
    baseURL: process.env.E2E_BASE_URL,
    headless: true,
    /** Pairing codes, cookies, and reader credentials must not be recorded. */
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    ...(process.env.E2E_CHROMIUM_CHANNEL ? { channel: process.env.E2E_CHROMIUM_CHANNEL } : {}),
  },
});
