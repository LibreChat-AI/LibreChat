import path from 'path';
import { defineConfig } from '@playwright/test';
import { groups, specs } from './setup/tooling';

/**
 * The tooling specs (`setup/tooling.ts`): they spawn ESLint, the static-checks runner, the git
 * hooks, jest over a copied bundle and node probes against the built packages, and request no
 * fixture, so this config starts no server and signs nobody in. They read the data-provider,
 * data-schemas, api, client and chat packages' `dist`, so build those first, then run
 * `npx playwright test --config=e2e/playwright.config.tooling.ts`.
 *
 * `E2E_TOOLING_GROUP` selects one group, as each CI job does; without it every tooling spec
 * runs. One project: `inOneProject()` skips any project after the first. One worker: specs
 * write probe files into `client/src/` and `packages/client/`, and one rebuilds package
 * bundles the others read.
 */
const group = process.env.E2E_TOOLING_GROUP;
if (group && !Object.hasOwn(groups, group)) {
  throw new Error(
    `Unknown E2E_TOOLING_GROUP "${group}"; expected one of ${Object.keys(groups).join(', ')}`,
  );
}
const selected: readonly string[] = group ? groups[group as keyof typeof groups] : specs;
const testDir = path.resolve(__dirname, 'specs/mock');
const escape = (file: string) => file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const reportPath = path.resolve(__dirname, 'playwright-report', `tooling-${group ?? 'all'}`);

export default defineConfig({
  testDir,
  testMatch: selected.map((file) => new RegExp(`^${escape(path.join(testDir, file))}$`)),
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  /** No browser runs, so a retry adds no trace or video; it would only repeat minutes of
   *  subprocess work. A failure reproduces with the same command locally. */
  retries: 0,
  reporter: process.env.CI
    ? [['line'], ['json', { outputFile: path.join(reportPath, 'results.json') }]]
    : [['list']],
  outputDir: path.resolve(__dirname, 'specs/.test-results', `tooling-${group ?? 'all'}`),
});
