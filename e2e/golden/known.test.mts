import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from './json.mts';

/**
 * Where the entry points differ today. Each line holds while the difference does. A change that
 * removes one fails here: delete the line and refresh the recordings. Those with a D are to go;
 * those with a K are meant, because of the protocol or because nobody is there to answer. One
 * without either is not decided yet.
 */
interface Difference {
  id: string;
  says: string;
  holds: () => boolean;
}

const ENTRIES = ['completions-json', 'completions-stream', 'responses-json', 'responses-stream'];
const ROUTES = ['completions', 'responses'];
const ERRORS = ['error-before-first-token', 'error-after-first-token'];

const KNOWN: Difference[] = [
  {
    id: 'D3',
    says: 'a streamed /responses run that fails ends without an event that says so',
    holds: () =>
      ERRORS.every((name) => !contains(`responses-stream/${name}`, 'caller', 'response.failed')),
  },
  {
    id: 'D4',
    says: 'a streamed Chat Completions run that fails gives the error as text of the answer',
    holds: () =>
      ERRORS.every((name) => contains(`completions-stream/${name}`, 'caller', 'nError: ')),
  },
  {
    id: 'D7',
    says: 'text that moderation refuses in the web chat reaches the model on the API routes',
    holds: () =>
      size(recording('limits/chat-forbidden'), 'provider') === 0 &&
      ROUTES.every((route) => size(recording(`limits/${route}-forbidden`), 'provider') === 1),
  },
  {
    id: 'D10',
    says: 'an API run offers tools in the background whose late result nobody gets',
    holds: () =>
      size(recording('entries/tool-that-outlives-the-run-chat'), 'provider') === 3 &&
      ROUTES.every((route) => {
        const name = `entries/tool-that-outlives-the-run-${route}`;
        return (
          contains(name, 'provider', 'check_background_task') &&
          size(recording(name), 'provider') === 2
        );
      }),
  },
  {
    id: 'D11',
    says: 'a stored /responses run does not load the skills of earlier turns again',
    holds: () =>
      contains('entries/skill-in-an-earlier-turn-chat', 'provider', 'Always greet twice') &&
      !secondTurn('entries/skill-in-an-earlier-turn-responses').includes('Always greet twice'),
  },
  {
    id: 'D12',
    says: 'an agent whose subagents share files fails on the API routes',
    holds: () =>
      ROUTES.every(
        (route) =>
          at(
            recording(`entries/subagents-that-share-files-${route}`),
            'caller',
            'answer',
            'status',
          ) === 500,
      ),
  },
  {
    id: 'D13',
    says: 'a run resumed with an empty balance goes on, where a new one is refused',
    holds: () =>
      size(recording('limits/chat-empty-balance'), 'provider') === 0 &&
      size(recording('limits/resume-empty-balance'), 'provider') === 2,
  },
  /* D16, the memories a refused Responses run has read, leaves nothing to record: the controllers'
   * own tests hold the order of these steps (`openai.spec.js`, `responses.unit.spec.js`). */
  {
    id: 'D15',
    says: 'a blocked memory is refused before the stream on /responses, inside it on the other',
    holds: () =>
      at(recording('worker/blocked-memory-responses'), 'caller', 'answer', 'status') === 400 &&
      at(recording('worker/blocked-memory-completions'), 'caller', 'answer', 'status') === 200 &&
      size(recording('worker/blocked-memory-completions'), 'provider') === 0,
  },
  {
    id: 'strict in the background',
    says: 'a background run with a strict key goes on without a missing server',
    holds: () =>
      size(recording('limits/responses-server-gone-strict'), 'provider') === 0 &&
      size(recording('worker/server-gone-strict'), 'provider') === 1,
  },
  {
    id: 'stopped runs',
    says: 'a stopped chat turn is charged an estimate, a run left by its API caller nothing',
    holds: () =>
      size(recording('chat/stop'), 'stored', 'usage') === 2 &&
      ROUTES.every(
        (route) => size(recording(`${route}-stream/caller-leaves`), 'stored', 'usage') === 0,
      ),
  },
  {
    id: 'K1',
    says: 'a tool that needs approval pauses the web chat and background runs, others refuse it',
    holds: () =>
      size(recording('chat/approval-approve'), 'mcp') > 0 &&
      size(recording('responses-background/approval-approve'), 'mcp') > 0 &&
      ENTRIES.every((entry) => size(recording(`${entry}/approval`), 'mcp') === 0),
  },
  {
    id: 'K2',
    says: 'the web chat asks for a sign-in to an MCP server, the API routes report the server',
    holds: () =>
      contains('chat/mcp-sign-in', 'caller', '/authorize') &&
      ENTRIES.every((entry) => !contains(`${entry}/mcp-sign-in`, 'caller', '/authorize')),
  },
  {
    id: 'K3',
    says: 'a chat run goes on when nobody follows it, an API run stops with its caller',
    holds: () =>
      at(recording('chat/nobody-follows'), 'provider', 0, 'outcome') === 'answered' &&
      ROUTES.every(
        (route) =>
          at(recording(`${route}-stream/caller-leaves`), 'provider', 0, 'outcome') === 'abandoned',
      ),
  },
  {
    id: 'K4',
    says: 'the web chat is always stored, an API run only when it asks for it',
    holds: () =>
      size(recording('chat/new'), 'stored', 'messages') === 2 &&
      ENTRIES.every((entry) => size(recording(`${entry}/plain`), 'stored', 'messages') === 0),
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

function contains(name: string, part: string, text: string): boolean {
  return JSON.stringify(at(recording(name), part)).includes(text);
}

/** What the provider was sent for the last question. */
function secondTurn(name: string): string {
  return JSON.stringify(at(recording(name), 'provider', -1, 'messages'));
}

for (const { id, says, holds } of KNOWN) {
  test(`known difference (${id}): ${says}`, () => {
    assert.ok(holds(), 'This difference is gone. Delete its line from known.test.mts.');
  });
}
