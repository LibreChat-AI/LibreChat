import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { HOSTED } from './server.mts';

/**
 * With `agentPlugins.requireGuards`, LibreChat runs agents only with every guard that its plugins
 * declare. Where another process executes runs, it needs the same plugins.
 */
const harness = setup({ plugins: true, guarded: true });
const remote = new Remote(harness);

const timeout = 120_000;
const DIFFERS = 'The web process has other plugins or hooks than this process';

async function post(words: string) {
  harness.provider.clear();
  const current = new Case(harness);
  current.script('main', { text: ['Done'] });
  const agent = await current.agent('main');
  const reply = await remote.post('completions', ask('completions', agent, words));
  return { reply, asked: JSON.stringify(harness.provider.attempts).includes(words) };
}

test('runs start while both processes have the same plugins', { timeout }, async () => {
  const { reply, asked } = await post('Same plugins');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.ok(asked);
  assert.ok(!harness.server.tail(Infinity).includes(DIFFERS));
});

test('no run starts in an agent host that lacks a plugin', { timeout, skip: !HOSTED }, async () => {
  const none = path.join(harness.server.pluginData, 'none');
  fs.mkdirSync(none, { recursive: true });
  await harness.server.killHost();
  await harness.server.startHost(false, { DEPLOYMENT_PLUGINS_DIR: none });
  const { reply, asked } = await post('Other plugins');
  assert.equal(reply.status, 503, JSON.stringify(reply.body));
  assert.ok(!asked, 'the run started');
  await harness.server.said(DIFFERS);

  await harness.server.killHost();
  await harness.server.startHost();
  const again = await post('Same plugins again');
  assert.equal(again.reply.status, 200, JSON.stringify(again.reply.body));
});

test('an agent host whose hooks are off does not start', { timeout, skip: !HOSTED }, async () => {
  await harness.server.killHost();
  await assert.rejects(
    harness.server.startHost(false, { DEPLOYMENT_PLUGIN_HOOKS: 'false' }),
    /agentPlugins\.requireGuards is set/,
  );
});
