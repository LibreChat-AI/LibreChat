import fs from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ask, PATHS, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { until } from './ways.mts';
import { at } from './json.mts';

/**
 * How much of an API run's answer is kept for a page that opens its chat. With 0 nothing is kept,
 * and the log says nothing about it. Past any other limit one line says so. Either way the page
 * gets no text, but the end, and the answer is stored.
 */
const PROTOCOL = { 'X-LibreChat-Generation-Protocol': '2' };
const WARNING = 'The answer is too long to be kept';

for (const { liveChars, warnings } of [
  { liveChars: 0, warnings: 0 },
  { liveChars: 10, warnings: 1 },
]) {
  const harness = setup({ replicated: true, liveChars });
  const own = () => ({ token: harness.owner.token });
  const said = () => fs.readFileSync(harness.server.log, 'utf8').split(WARNING).length - 1;

  for (const route of ROUTES) {
    const name = `${route}, ${liveChars} characters: an open chat gets only the end of the answer`;
    test(name, { timeout: 120_000 }, async () => {
      harness.provider.clear();
      const before = said();
      const wait = new Gate();
      const run = new Case(harness);
      run.script(
        'main',
        {
          text: ['Before ', 'the tool.'],
          tools: [{ name: 'echo_mcp_plain', args: { value: '1' } }],
        },
        { wait, text: ['After ', 'the tool.'] },
      );
      const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
      const body = ask(route, agent, `Capped at ${liveChars}`, { store: true });
      const ended = harness.client.expect(PATHS[route], { token: harness.owner.key, body });
      try {
        const [conversation, [id]] = await until('the chat', async () => {
          const reply = await harness.client.expect('/api/agents/chat/active', own());
          return Object.entries(Object(at(reply, 'answering')) as Record<string, string[]>)[0];
        });
        /** The model is asked again only after the first text and the tool. */
        await until(
          'the tool result',
          async () => harness.provider.attempts.length > 1 || undefined,
        );
        const page = await harness.client.stream(
          `/api/agents/chat/stream/${id}?generationProtocolVersion=2&resume=true`,
          { ...own(), headers: PROTOCOL },
        );
        wait.open();
        await ended;
        await page.ended;
        const sent = JSON.stringify(page.frames);
        assert.ok(!sent.includes('the tool.') && !sent.includes('on_run_step'), sent);
        assert.equal(at(page.frames.at(-1)?.data, 'final'), true, sent);
        const stored = (await harness.client.expect(
          `/api/messages/${conversation}`,
          own(),
        )) as Json;
        assert.ok(JSON.stringify(stored).includes('After the tool.'));
        assert.equal(said() - before, warnings, harness.server.tail());
      } finally {
        wait.open();
        await ended;
      }
    });
  }
}
