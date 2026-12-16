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

const ENTRIES = ['completions-json', 'completions-stream', 'responses-json', 'responses-stream'];

const KNOWN: Difference[] = [
  {
    says: '/responses does not pass the parent message to MCP headers, and loses the server',
    holds: () =>
      ['json', 'stream'].every(
        (mode) =>
          at(recording(`completions-${mode}/mcp-parent-header`), 'mcp', 0, 'tool') === 'echo' &&
          size(recording(`responses-${mode}/mcp-parent-header`), 'mcp') === 0,
      ),
  },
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
    says: "neither API route offers the model an agent's own subagents, only its teams",
    holds: () =>
      ENTRIES.every(
        (entry) =>
          size(recording(`${entry}/subagent`), 'provider', 0, 'tools') === 0 &&
          at(recording(`${entry}/subagent-graph`), 'provider', 0, 'tools', 0) === 'subagent',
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
