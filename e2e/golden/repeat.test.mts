import assert from 'node:assert/strict';
import { test } from 'node:test';
import OpenAI, { APIError } from 'openai';
import type { Route } from './remote.mts';
import type { Turn } from './provider.mts';
import { Case, setup } from './harness.mts';
import { ROUTES } from './remote.mts';

/**
 * OpenAI's own client, with its defaults, repeats a request that failed on the server. A run that
 * has already used its tools must not run again, however it fails.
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

const lookUp = { tools: [{ name: TOOL, args: { value: 'one' } }] };
const silent = { finish: 'MALFORMED_FUNCTION_CALL' };
/** The one status that OpenAI's client repeats and the server's own model client doesn't. */
const down = { refuse: { status: 409, message: 'The provider is down' } };

/** Plays the same turns for each request, and returns what the caller got and how often the
 *  provider was asked. */
async function play(route: Route, stream: boolean, turns: Turn[]) {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: [TOOL] });
  run.script('main', ...turns, ...turns, ...turns);
  const failure = await call(route, agent, stream).then(
    () => undefined,
    (error: unknown) => error,
  );
  return { failure, asked: harness.provider.attempts.length };
}

function assertStatus(failure: unknown, status: number, code?: string): void {
  assert.ok(failure instanceof APIError, String(failure));
  assert.equal(failure.status, status);
  if (code) assert.equal(failure.code, code);
}

for (const route of ROUTES) {
  test(`${route}: a run without an answer is not repeated`, async () => {
    const { failure, asked } = await play(route, false, [lookUp, silent]);
    assertStatus(failure, 502, 'model_tool_call_failed');
    assert.equal(asked, 2, 'one tool call and one empty answer');
  });

  test(`${route}: a run that fails after it used a tool is not repeated`, async () => {
    const { failure, asked } = await play(route, false, [lookUp, down]);
    assertStatus(failure, 409);
    assert.equal(asked, 2, 'one tool call and one refusal');
  });

  test(`${route}: a run that the provider refuses at once may be repeated`, async () => {
    const { failure, asked } = await play(route, false, [down]);
    assertStatus(failure, 409);
    assert.equal(asked, 3, 'the client tries twice more');
  });

  test(`${route}: a stream that ends without an answer is not repeated`, async () => {
    const { asked } = await play(route, true, [lookUp, silent]);
    assert.equal(asked, 2, 'one tool call and one empty answer');
  });
}
