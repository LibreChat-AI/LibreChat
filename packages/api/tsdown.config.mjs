import path from 'node:path';
import { defineConfig } from 'tsdown';

// The same list as in `packages/data-schemas/tsdown.config.mjs`. The Docker build copies one
// package at a time, so they cannot share a file: change both.
const isMarkdownParserDependency = (id) =>
  /^(?:mdast-util-|micromark(?:-|$)|decode-named-character-reference$|devlop$|longest-streak$|unist-util-|zwitch$|character-(?:entities|reference)(?:-|$)|parse-entities$|stringify-entities$|is-(?:alphanumerical|alphabetical|decimal|hexadecimal)$|ccount$|markdown-table$|escape-string-regexp$)/.test(
    id,
  );

export default defineConfig({
  // The telemetry entry is a thin shim (`src/telemetry.ts`) rather than the
  // `src/telemetry/index.ts` barrel: oxc emits declarations flat into outDir keyed
  // by source basename, so two `index.ts` entries would collide (index.d.cts +
  // index2.d.cts). Distinct basenames yield stable `index.*` / `telemetry.*` output.
  entry: [
    'src/index.ts',
    'src/telemetry.ts',
    'src/credentials.ts',
    'src/program-service.ts',
    'src/cli.ts',
    'src/sdk.ts',
    'src/agents/files/edit-worker.ts',
    'src/auth/hash-worker.ts',
    'src/files/documents/spreadsheet-worker.ts',
    'src/files/documents/emf-worker.ts',
    'src/files/documents/emf-guard.ts',
    'src/exhibit/worker.ts',
    'src/files/pdf-parser.cts',
    'src/files/credentials/signing-worker.ts',
  ],
  format: ['cjs'],
  platform: 'node',
  dts: { oxc: true },
  outDir: 'dist',
  sourcemap: true,
  // Warn on module cycles at build time; CI enforces via config/circular-deps.mjs.
  checks: { circularDependency: true },
  // Externalize every third-party dependency (consumers provide the peers) and bundle
  // only first-party code: relative imports and the `~/*` tsconfig alias (-> src). The Markdown
  // parser is bundled too, because it is ESM-only and this package is CommonJS.
  // `neverBundle` is the 0.22 replacement for the deprecated `external` option.
  deps: {
    alwaysBundle: isMarkdownParserDependency,
    neverBundle: (id) =>
      !isMarkdownParserDependency(id) &&
      !id.startsWith('.') &&
      !id.startsWith('~') &&
      !path.isAbsolute(id),
    // The parser is bundled on purpose, so silence the "detected dependencies in bundle" hint.
    onlyBundle: false,
  },
});
