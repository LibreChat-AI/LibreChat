import assert from 'node:assert/strict';
import { test } from 'node:test';
import OpenAI, { APIError } from 'openai';
import type { Route } from './remote.mts';
import { Case, setup } from './harness.mts';
import { ROUTES } from './remote.mts';

/**
 * OpenAI's own client, with its defaults, repeats a request that failed on the server. A run that
 * has already used its tools must not run again because its model wrote nothing in the end.
 */
const harness = setup();
const TOOL = 'echo_mcp_plain';

async function call(route: Route, model: string, stream: boolean): Promise<void> {
  const { key } = harness.owner;
  const client = new OpenAI({ apiKey: key, baseURL: `${harness.server.origin}/api/agents/v1` });
  const content = 'Look it up';
  if (route === 'completions') {
    const messages = [{ role: 'user' as const, content }];
    if (!stream) await client.chat.completions.create({ model, messages });
    else for await (const _ of await client.chat.completions.create({ model, messages, stream }));
  } else if (!stream) await client.responses.create({ model, input: content });
  else for await (const _ of await client.responses.create({ model, input: content, stream }));
}

for (const route of ROUTES) {
  for (const stream of [false, true]) {
    const mode = stream ? 'streamed' : 'plain';
    test(`${route}, ${mode}: a run without an answer is not repeated`, async () => {
      harness.provider.clear();
      const run = new Case(harness);
      const agent = await run.agent('main', { tools: [TOOL] });
      const round = [
        { tools: [{ name: TOOL, args: { value: 'one' } }] },
        { finish: 'MALFORMED_FUNCTION_CALL' },
      ];
      run.script('main', ...round, ...round, ...round);
      const sent = harness.provider.attempts.length;
      const failure = await call(route, agent, stream).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!stream) {
        assert.ok(failure instanceof APIError, String(failure));
        assert.equal(failure.status, 502);
        assert.equal(failure.code, 'model_tool_call_failed');
      }
      assert.equal(
        harness.provider.attempts.length - sent,
        2,
        'one tool call and one empty answer',
      );
    });
  }
}
