import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from './json.mts';

/**
 * Where the entry points differ today for no good reason. Each line holds while the difference
 * does. A change that removes one fails here: delete the line and refresh the recordings.
 */
interface Difference {
  says: string;
  holds: () => boolean;
}

const KNOWN: Difference[] = [
  {
    says: 'a streamed /responses run that fails ends without an event that says so',
    holds: () =>
      ['error-before-first-token', 'error-after-first-token'].every((name) => {
        const completions = JSON.stringify(recording(`completions-stream/${name}`));
        const responses = JSON.stringify(recording(`responses-stream/${name}`));
        return completions.includes('Error: ') && !responses.includes('response.failed');
      }),
  },
  {
    says: 'a stopped chat turn is charged an estimate, a run left by its API caller nothing',
    holds: () =>
      size(recording('chat/stop'), 'stored', 'usage') === 2 &&
      ['completions', 'responses'].every(
        (route) => size(recording(`${route}-stream/caller-leaves`), 'stored', 'usage') === 0,
      ),
  },
];

function recording(name: string): unknown {
  return JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, 'recordings', `${name}.json`), 'utf8'),
  );
}

function size(value: unknown, ...keys: (string | number)[]): number {
  const found = at(value, ...keys);
  return Array.isArray(found) ? found.length : -1;
}

for (const { says, holds } of KNOWN) {
  test(`known difference: ${says}`, () => {
    assert.ok(holds(), 'This difference is gone. Delete its line from known.test.mts.');
  });
}
