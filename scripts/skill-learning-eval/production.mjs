// Production's own edit_file argument parsing (normalizeEditArgs in
// packages/api/src/agents/edits.ts) and matcher (applyTextEdits in
// packages/api/src/agents/files/matching.ts), loaded from source so the eval edits skills exactly
// as the write handler does. The files are transpiled with the repo's TypeScript into
// node_modules/.cache, where their package imports resolve, then imported.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostFileEditLimitsSchema } from 'librechat-data-provider';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ts = createRequire(import.meta.url)('typescript');
const cache = path.join(root, 'node_modules/.cache/skill-learning-eval');

async function load(file) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const out = path.join(cache, `${path.basename(file, '.ts')}.mjs`);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(out, outputText);
  return import(pathToFileURL(out).href);
}

export const { FILE_CHANGE_TITLE, normalizeEditArgs } = await load(
  'packages/api/src/agents/edits.ts',
);
export const { applyTextEdits } = await load('packages/api/src/agents/files/matching.ts');

/** The limits the host edit processor applies by default (processing.ts). */
export const limits = { ...hostFileEditLimitsSchema.parse({}), maxOutputBytes: 10 * 1024 * 1024 };
