/**
 * Runs the locize download steps the way the translation workflow does, merge and then validate,
 * against locale trees written to a scratch directory.
 *
 *   node --test scripts/locize.test.mts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { TestContext } from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MERGE = join(ROOT, 'scripts/merge-locize-download.mjs');
const VALIDATE = join(ROOT, 'scripts/validate-locize-download.mjs');

type Locale = Record<string, string>;
type Tree = Record<string, Locale>;
type Fixture = { base: string; current: string };

const ENGLISH: Locale = {
  com_ui_copy: 'Copy',
  com_ui_files_one: '{{count}} file',
  com_ui_files_other: '{{count}} files',
};

const format = (values: Locale): string => `${JSON.stringify(values, null, 2)}\n`;

function write(dir: string, tree: Tree): void {
  for (const [language, values] of Object.entries(tree)) {
    mkdirSync(join(dir, language), { recursive: true });
    writeFileSync(join(dir, language, 'translation.json'), format(values));
  }
}

/** A repository baseline and a locize download, removed when the test ends. */
function fixture(t: TestContext, baseline: Tree, download: Tree): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'locize-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { base: join(dir, 'base'), current: join(dir, 'current') };
  write(paths.base, baseline);
  write(paths.current, download);
  return paths;
}

function run(
  script: string,
  { base, current }: Fixture,
): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [script, '--base-dir', base, '--current-dir', current],
    {
      encoding: 'utf8',
    },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const downloaded = ({ current }: Fixture, language: string): string =>
  readFileSync(join(current, language, 'translation.json'), 'utf8');

test('drops keys English removed from the download and does not restore them', (t) => {
  const paths = fixture(
    t,
    {
      en: ENGLISH,
      de: { com_ui_copy: 'Kopieren', com_ui_gone: 'Weg', com_ui_files_one: '{{count}} Datei' },
      fr: { com_ui_copy: 'Copier', com_ui_gone: 'Parti' },
    },
    {
      en: ENGLISH,
      de: { com_ui_copy: 'Kopie', com_ui_gone: 'Weg', com_ui_stale: 'Alt' },
      fr: {},
    },
  );

  const merged = run(MERGE, paths);
  assert.equal(merged.status, 0, merged.output);
  assert.match(
    merged.output,
    /Preserved 2 .* dropped 3 key\(s\) English no longer has across 2 file/,
  );
  assert.equal(
    downloaded(paths, 'de'),
    format({ com_ui_copy: 'Kopie', com_ui_files_one: '{{count}} Datei' }),
  );
  assert.equal(downloaded(paths, 'fr'), format({ com_ui_copy: 'Copier' }));

  const validated = run(VALIDATE, paths);
  assert.equal(validated.status, 0, validated.output);
});

test('keeps the plural forms and bare base key a language uses for a family English has', (t) => {
  const polish = {
    com_ui_copy: 'Kopiuj',
    com_ui_files: 'Pliki',
    com_ui_files_one: '{{count}} plik',
    com_ui_files_few: '{{count}} pliki',
    com_ui_files_many: '{{count}} plików',
    com_ui_files_other: '{{count}} pliku',
  };
  const arabic = { com_ui_files_zero: 'لا ملفات', com_ui_files_two: 'ملفان' };
  const paths = fixture(
    t,
    { en: ENGLISH, pl: polish, ar: arabic },
    { en: ENGLISH, pl: polish, ar: arabic },
  );

  const merged = run(MERGE, paths);
  assert.equal(merged.status, 0, merged.output);
  assert.match(merged.output, /dropped 0 key\(s\)/);
  assert.equal(downloaded(paths, 'pl'), format(polish));
  assert.equal(downloaded(paths, 'ar'), format(arabic));

  const validated = run(VALIDATE, paths);
  assert.equal(validated.status, 0, validated.output);
});

test('still rejects a download that deletes a key English has, or a locale file', (t) => {
  const paths = fixture(
    t,
    {
      en: ENGLISH,
      de: { com_ui_copy: 'Kopieren', com_ui_files_few: '{{count}} Dateien', com_ui_gone: 'Weg' },
      fr: { com_ui_copy: 'Copier' },
    },
    { en: ENGLISH, de: {} },
  );

  const validated = run(VALIDATE, paths);
  assert.equal(validated.status, 1, validated.output);
  assert.match(validated.output, /de\/translation\.json: deleted key com_ui_copy$/m);
  assert.match(validated.output, /de\/translation\.json: deleted key com_ui_files_few$/m);
  assert.match(validated.output, /deleted file fr\/translation\.json$/m);
  assert.doesNotMatch(validated.output, /com_ui_gone/);
});

test('rejects a download that still carries a key English removed', (t) => {
  const paths = fixture(
    t,
    { en: ENGLISH, de: { com_ui_copy: 'Kopieren' } },
    { en: ENGLISH, de: { com_ui_copy: 'Kopieren', com_ui_stale: 'Alt' } },
  );

  const validated = run(VALIDATE, paths);
  assert.equal(validated.status, 1, validated.output);
  assert.match(validated.output, /de\/translation\.json: kept key com_ui_stale, which English/);
});

test('drops nothing and allows no deletion when English is empty', (t) => {
  const paths = fixture(
    t,
    { en: {}, de: { com_ui_copy: 'Kopieren', com_ui_gone: 'Weg' } },
    { en: {}, de: { com_ui_copy: 'Kopieren' } },
  );

  const merged = run(MERGE, paths);
  assert.equal(merged.status, 0, merged.output);
  assert.equal(downloaded(paths, 'de'), format({ com_ui_copy: 'Kopieren', com_ui_gone: 'Weg' }));

  write(paths.current, { de: { com_ui_copy: 'Kopieren' } });
  const validated = run(VALIDATE, paths);
  assert.equal(validated.status, 1, validated.output);
  assert.match(validated.output, /de\/translation\.json: deleted key com_ui_gone$/m);
});
