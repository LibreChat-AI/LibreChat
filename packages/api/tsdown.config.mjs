import path from 'node:path';
import { defineConfig } from 'tsdown';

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
  // only first-party code: relative imports and the `~/*` tsconfig alias (-> src).
  // `neverBundle` is the 0.22 replacement for the deprecated `external` option.
  deps: {
    neverBundle: (id) => !id.startsWith('.') && !id.startsWith('~') && !path.isAbsolute(id),
  },
});
