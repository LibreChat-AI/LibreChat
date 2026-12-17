import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: ['host.spec.ts', 'embed.spec.ts', 'clickhouse/card.spec.ts'],
  workers: 1,
  use: { locale: 'fr-FR', colorScheme: 'light', baseURL: 'http://127.0.0.1:4178' },
  webServer: {
    command: 'node server.mjs',
    url: 'http://127.0.0.1:4178',
  },
});
