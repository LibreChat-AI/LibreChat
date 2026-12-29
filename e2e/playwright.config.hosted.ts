import path from 'path';
import { defineConfig } from '@playwright/test';
import { bridgeUrl, controlUrl } from './setup/hosted';
import mockConfig from './playwright.config.mock';

const rootPath = path.resolve(__dirname, '..');
const servers = [mockConfig.webServer ?? []].flat();
const app = servers.pop();
if (!app) {
  throw new Error('The mock config starts no app server');
}

/**
 * The mock app with agent runs in a process of their own. The specs stop and start both processes,
 * so they run one after the other on one worker, and a failed test is not tried again.
 */
export default defineConfig({
  ...mockConfig,
  testDir: 'specs/hosted/',
  retries: 0,
  workers: 1,
  projects: mockConfig.projects?.slice(0, 1).map(({ name, use }) => ({ name, use })),
  webServer: [
    ...servers,
    {
      command: `node ${path.resolve(__dirname, 'setup/fake-code-bridge.js')}`,
      cwd: rootPath,
      url: `${bridgeUrl}/health`,
      stdout: 'pipe',
      timeout: 60_000,
      reuseExistingServer: false,
    },
    {
      ...app,
      command: `node ${path.resolve(__dirname, 'setup/start-server-hosted.js')}`,
      url: `${controlUrl}/`,
      /** Two servers and the logins, one after the other where one needs the other. */
      timeout: 300_000,
    },
  ],
});
