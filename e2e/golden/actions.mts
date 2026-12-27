import assert from 'node:assert/strict';
import type { Harness } from './harness.mts';
import type { Remote } from './remote.mts';
import type { Chat } from './chat.mts';
import { ask, ROUTES } from './remote.mts';
import { STOCK } from './provider.mts';
import { at, text } from './json.mts';

/** Runs an agent to the end of one turn through each of the ways in. */
export function createWays(
  harness: Harness,
  chat: Chat,
  remote: Remote,
): Record<string, (agent: string) => Promise<void>> {
  return {
    'web chat': async (agent) => {
      await chat.run(chat.turn(agent, 'Hi'));
      await harness.store.settled(() => chat.idle());
    },
    ...Object.fromEntries(
      ROUTES.map((route) => [
        route,
        async (agent: string) => {
          const reply = await remote.post(route, ask(route, agent, 'Hi'));
          assert.equal(reply.status, 200, JSON.stringify(reply.body));
        },
      ]),
    ),
    background: async (agent) => {
      const reply = await remote.post(
        'responses',
        ask('responses', agent, 'Hi', { background: true }),
      );
      const done = await remote.poll(text(reply.body, 'id'));
      assert.equal(at(done.body, 'status'), 'completed', JSON.stringify(done.body));
    },
  };
}

interface Stock {
  /** The functions of the action. The first reads the stock; nothing answers the others. */
  names?: string[];
  /** Saves the domain without its port, so that it is short enough to be kept readable. */
  short?: boolean;
}

/** Gives an agent an action that reads the stock. */
export async function addStock(
  harness: Harness,
  agent: string,
  signIn: Record<string, unknown>,
  { names = ['readStock'], short = false }: Stock = {},
): Promise<{ tools: string[]; id: string }> {
  const { token } = harness.owner;
  const { origin, protocol, hostname } = new URL(
    text(harness.server.config, 'endpoints', 'custom', 0, 'baseURL'),
  );
  const operation = {
    summary: 'Reads the stock',
    parameters: [{ name: 'item', in: 'query', required: true, schema: { type: 'string' } }],
    responses: { 200: { description: 'The stock' } },
  };
  const saved = await harness.client.expect(`/api/agents/actions/${agent}`, {
    token,
    body: {
      functions: names.map((name) => ({
        type: 'function',
        function: {
          name,
          description: 'Reads the stock',
          parameters: { type: 'object', properties: { item: { type: 'string' } } },
        },
      })),
      metadata: {
        ...signIn,
        domain: short ? `${protocol}//${hostname}` : origin,
        raw_spec: JSON.stringify({
          openapi: '3.0.0',
          info: { title: 'Stock', version: '1' },
          servers: [{ url: origin }],
          paths: Object.fromEntries(
            names.map((name, index) => [
              index === 0 ? STOCK : `${STOCK}/${name}`,
              { get: { ...operation, operationId: name } },
            ]),
          ),
        }),
      },
    },
  });
  return {
    tools: names.map((_, index) => text(saved, 0, 'tools', index)),
    id: text(saved, 1, 'action_id'),
  };
}
