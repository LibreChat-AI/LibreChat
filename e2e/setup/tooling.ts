/**
 * Specs under `specs/mock/` that drive repository tooling (ESLint and its design rules, the
 * static-checks runner, the built package bundles, the YAML config loader) and open no page.
 * They run from `playwright.config.tooling.ts`, in the `e2e_tooling` job of
 * `.github/workflows/playwright-mock.yml`, so the mock lanes, which start the app for every
 * shard, leave them out. Each group is one job of that matrix: the two suppression specs take
 * about three minutes each, so they run beside the others instead of after them.
 */
export const groups = {
  inline: ['scenarios/suppression-inline.spec.ts'],
  baseline: ['scenarios/suppression-baseline.spec.ts', 'scenarios/unknown-classes.spec.ts'],
  theme: [
    'scenarios/theme-cache-pin.spec.ts',
    'scenarios/disabled-recipe.spec.ts',
    'scenarios/yaml-theme-fallback.spec.ts',
  ],
} as const satisfies Record<string, readonly string[]>;

/** Every tooling spec, relative to `specs/mock/`. */
export const specs: readonly string[] = Object.values(groups).flat();
