/**
 * Specs under `specs/mock/` that drive repository tooling (ESLint and its design rules, the
 * static-checks runner, the git hooks, the CI workflows, the built package bundles, the YAML
 * config loader) and open no page. They run from `playwright.config.tooling.ts`, in the
 * `e2e_tooling` job of `.github/workflows/playwright-mock.yml`, so the mock lanes, which start
 * the app for every shard, leave them out. Each group is one job of that matrix, and on a pull
 * request a group runs only when a file its specs read changed: the workflow's
 * `tooling_select` keeps one path filter per group, named after it.
 *
 * Two tooling specs stay in the mock lane: `dependency-scan` reads every source tree, so a
 * filter for it would match nearly every pull request, and `idp-role-audit` needs the MongoDB
 * the mock server provisions.
 */
export const groups = {
  /** The static-checks runner, the git hooks, the workflows and the package manifests. */
  inline: [
    'scenarios/suppression-inline.spec.ts',
    'scenarios/pre-push.spec.ts',
    'scenarios/typecheck.spec.ts',
    'scenarios/turbo-cache.spec.ts',
    'scenarios/ci-setup.spec.ts',
    'scenarios/shard-plan.spec.ts',
    'scenarios/docker-npm-audit.spec.ts',
    'scenarios/published-package-peers.spec.ts',
  ],
  /** ESLint's design rules over the client, the chat package and their bundles. */
  baseline: [
    'scenarios/suppression-baseline.spec.ts',
    'scenarios/unknown-classes.spec.ts',
    'scenarios/design-rule-enforcement.spec.ts',
    'scenarios/chat-package.spec.ts',
    'scenarios/client-bundle-freshness.spec.ts',
    'scenarios/clickhouse-pinned-pairs.spec.ts',
    'scenarios/vendor-chunk-paths.spec.ts',
  ],
  /** Theme resolution, the YAML config loader and the built backend packages. */
  theme: [
    'scenarios/theme-cache-pin.spec.ts',
    'scenarios/disabled-recipe.spec.ts',
    'scenarios/yaml-theme-fallback.spec.ts',
    'scenarios/admin-audit-integrations.spec.ts',
    'scenarios/log-email-masking.spec.ts',
  ],
} as const satisfies Record<string, readonly string[]>;

/** Every tooling spec, relative to `specs/mock/`. */
export const specs: readonly string[] = Object.values(groups).flat();
