import yaml from 'js-yaml';
import { test } from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import {
  loadManifest,
  MANIFEST_PATH,
  parseManifest,
  readsRepository,
  SPEC_FILE,
} from './guard-specs.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const manifest = loadManifest();

/** The workspaces whose specs are scanned, and the workflow that runs each one's jest suite. */
const WORKSPACES = new Map([
  ['api', 'backend-review.yml'],
  ['packages/api', 'backend-review.yml'],
  ['packages/data-provider', 'backend-review.yml'],
  ['packages/data-schemas', 'backend-review.yml'],
  ['client', 'frontend-review.yml'],
  ['packages/client', 'frontend-review.yml'],
]);
const workflows = new Map(
  [...new Set(WORKSPACES.values())].map((file) => [
    file,
    yaml.load(readFileSync(join(repoRoot, '.github/workflows', file), 'utf8')),
  ]),
);

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', '.turbo']);

function specsUnder(directory) {
  return readdirSync(join(repoRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : specsUnder(path);
    return SPEC_FILE.test(entry.name) ? [path] : [];
  });
}

const workspaceOf = (spec) =>
  [...WORKSPACES.keys()].find((workspace) => spec.startsWith(`${workspace}/`));

/** GitHub's path filter, for the shapes these triggers use: exact paths and `dir/**`. */
const triggers = (pattern, path) =>
  pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : pattern === path;

test('every spec that reads the repository through fs is listed as a guard or exempt', () => {
  const listed = new Set([...Object.keys(manifest.guards), ...Object.keys(manifest.exempt)]);
  const unlisted = [...WORKSPACES.keys()]
    .flatMap(specsUnder)
    .filter((spec) => !listed.has(spec))
    .filter((spec) => readsRepository(readFileSync(join(repoRoot, spec), 'utf8')));
  assert.deepEqual(
    unlisted,
    [],
    `These specs read files with fs from a path anchored in the repository, so a change outside ` +
      `their workflow's path filters could break them unseen: ${unlisted.join(', ')}. ` +
      `Add each to "guards" in ` +
      `${MANIFEST_PATH} with the repository paths it reads, or to "exempt" with the reason it ` +
      `reads no tracked file.`,
  );
});

test('every listed spec exists, sits in a scanned workspace and reads paths that exist', () => {
  for (const spec of [...Object.keys(manifest.guards), ...Object.keys(manifest.exempt)]) {
    assert.ok(existsSync(join(repoRoot, spec)), `${spec} is listed but does not exist`);
    assert.ok(workspaceOf(spec), `${spec} is not in a workspace this test scans`);
  }
  for (const [spec, scans] of Object.entries(manifest.guards)) {
    for (const scan of scans) {
      const target = join(repoRoot, scan);
      assert.ok(existsSync(target), `${spec} lists ${scan}, which does not exist`);
      assert.equal(
        statSync(target).isDirectory(),
        scan.endsWith('/'),
        `${spec} lists ${scan}: a directory ends with a slash and a file does not`,
      );
    }
  }
});

test('a workflow runs whenever a path one of its guard specs reads changes', () => {
  for (const [spec, scans] of Object.entries(manifest.guards)) {
    const file = WORKSPACES.get(workspaceOf(spec));
    const workflow = workflows.get(file);
    for (const event of ['pull_request', 'push']) {
      const patterns = workflow.on[event].paths.filter((pattern) => !pattern.startsWith('!'));
      for (const scan of scans) {
        assert.ok(
          patterns.some((pattern) => triggers(pattern, scan)),
          `${spec} reads ${scan}, but ${file} does not run on ${event} when it changes; ` +
            `add it to that trigger's paths`,
        );
      }
    }
  }
});

test('the detector flags repository reads and ignores temp-only and import-only specs', () => {
  assert.ok(readsRepository("fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8')"));
  assert.ok(readsRepository('for (const e of readdirSync(join(process.cwd(), "src"))) {}'));
  assert.ok(readsRepository('await readFile(new URL("./a.css", import.meta.url))'));
  assert.ok(readsRepository("globSync('src/**/*.ts', { cwd: __dirname })"));
  assert.ok(!readsRepository("fs.readFileSync(path.join(os.tmpdir(), 'out.txt'))"));
  assert.ok(!readsRepository("const { run } = require(path.join(__dirname, 'run.js'))"));
  assert.ok(!readsRepository("jest.mock('fs'); expect(reader.readFile).toBeDefined()"));
});

test('a manifest is refused when a path could split, glob or leave the repository', () => {
  const guards = (entries) => JSON.stringify({ guards: entries });
  assert.throws(() => parseManifest('{}'));
  assert.throws(() => parseManifest(guards({ 'api/a b.spec.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ 'api/*.spec.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ 'api/$(id).spec.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ 'api/../a.spec.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ '/api/a.spec.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ 'api/a.js': ['api/'] })));
  assert.throws(() => parseManifest(guards({ 'api/a.spec.js': [] })));
  assert.throws(() => parseManifest(guards({ 'api/a.spec.js': ['api/ server/'] })));
  assert.throws(() => parseManifest(guards({ 'api/a.spec.js': 'api/' })));
  assert.throws(() =>
    parseManifest(
      JSON.stringify({ guards: { 'api/a.spec.js': ['api/'] }, exempt: { 'api/a.spec.js': 'x' } }),
    ),
  );
  assert.throws(() =>
    parseManifest(JSON.stringify({ guards: {}, exempt: { 'api/a.spec.js': '' } })),
  );
  assert.deepEqual(parseManifest(guards({ 'api/a.spec.js': ['api/', 'b.json'] })).guards, {
    'api/a.spec.js': ['api/', 'b.json'],
  });
});
