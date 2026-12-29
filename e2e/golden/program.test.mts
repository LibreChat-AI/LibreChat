import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { MODELS, PROVIDER } from './config.mts';
import { golden, setup } from './harness.mts';
import { Case } from './harness.mts';
import { Browser } from './browser.mts';
import { HOSTED, SERVED } from './server.mts';
import { at, text } from './json.mts';
import { DAILY } from './daily.mts';
import { Chat } from './chat.mts';

/**
 * MCP servers that are programs. They run in the process that executes runs, whoever needs them:
 * `npm run e2e:golden:host` runs the same cases with that process beside the one that serves the
 * app, which then starts no program at all. `service.test.mts` runs them with the program service.
 */
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-programs-'));
const log = path.join(folder, 'started');
const harness = setup({ programs: log, signIn: true });
const { client, server } = harness;
const chat = new Chat(harness);
const browser = new Browser(harness);
after(() => fs.rmSync(folder, { recursive: true, force: true }));

interface Started {
  name: string;
  pid: number;
  parent: number;
  given: string;
}

/** Every start of a program, first to last. */
function started(name?: string): Started[] {
  if (!fs.existsSync(log)) return [];
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  const all: Started[] = lines.map((line) => JSON.parse(line));
  return name ? all.filter((one) => one.name === name) : all;
}

function isAlive({ pid }: Started): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`${what}:\n${server.tail()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The process that every program has to be started by. */
const runner = () => {
  const { service, host, web } = server.pids;
  if (SERVED) return service;
  return HOSTED ? host : web;
};
const lists = async (name: string) => {
  const { token } = harness.owner;
  return JSON.stringify(await client.expect('/api/mcp/tools', { token })).includes(
    `echo_mcp_${name}`,
  );
};

/** What the person presses to connect to a server. */
const connect = async (name: string, token: string) =>
  at(
    await (await browser.open(`/api/mcp/${name}/reinitialize`, { token, method: 'POST' })).json(),
    'success',
  );

test('the tools of a program are listed, whichever process was up first', async () => {
  await until('the shared program is not listed', () => lists('shared'));
  await until('the shared program does not run', () => started('shared').some(isAlive));
});

golden(
  harness,
  'program/chat',
  async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_shared'] });
    const call = { name: 'echo_mcp_shared', args: { value: 'one' } };
    run.script('main', { tools: [call] }, { text: ['Done'] });
    const { seen } = await chat.run(chat.turn(agent, 'Use the tool'));
    return seen;
  },
  { done: () => chat.idle() },
);

test('a program gets the value its person saved, and their account', async () => {
  const { token } = harness.owner;
  const body = {
    pluginKey: 'mcp_personal',
    action: 'install',
    auth: { GOLDEN_VALUE: 'a saved value' },
  };
  const saved = await client.request('/api/user/plugins', { method: 'POST', token, body });
  assert.equal(saved.status, 200);
  assert.equal(await connect('personal', token), true, server.tail());
  assert.equal(started('personal').at(-1)?.given, 'a saved value golden@example.com');
});

test('a program gets the sign-in token its settings name, the same as in a run', async () => {
  const session = await browser.signIn();
  assert.equal(await connect('tokened', session), true, server.tail());
  const { given } = started('tokened').at(-1) ?? {};
  assert.match(given ?? '', /^golden-access-/);

  const tool = 'echo_mcp_tokened';
  const made = await browser.open('/api/agents', {
    token: session,
    body: {
      name: 'Golden main',
      provider: PROVIDER,
      model: MODELS.main,
      model_parameters: {},
      tools: [tool],
    },
  });
  harness.provider.clear();
  const run = new Case(harness);
  run.script('main', { tools: [{ name: tool, args: { value: 'one' } }] }, { text: ['Done'] });
  const sent = await browser.open('/api/agents/chat/agents', {
    token: session,
    body: chat.turn(text(await made.json(), 'id'), 'Use the tool'),
  });
  assert.equal(sent.status, 200);
  await until('the run did not end', () => harness.provider.left().length === 0);
  assert.match(JSON.stringify(harness.provider.attempts.at(-1)?.messages), /echo: one/);
  /* Whoever has no sign-in at the provider gets the settings as they are written. */
  const tokens = started('tokened').map((one) => one.given);
  assert.deepEqual([...new Set(tokens.filter((one) => !one.startsWith('{{')))], [given]);
  assert.ok(!fs.readFileSync(server.log, 'utf8').includes(given ?? ''), 'the token was printed');
});

test('a sign-in token that only the web process names is not passed on', async () => {
  const session = await browser.signIn();
  /* The service gets the finished settings of whoever asks, so there is nothing to compare. */
  const isCompared = HOSTED && !SERVED;
  assert.equal(await connect('split', session), !isCompared);
  const given = started('split').map((one) => one.given);
  if (!isCompared) return assert.match(given.at(-1) ?? '', /^golden-access-/);
  assert.deepEqual(given, []);
  assert.match(fs.readFileSync(server.log, 'utf8'), /"split" is not running: .*different settings/);
});

test('a scheduled run uses the program of its owner', async () => {
  const { token } = harness.owner;
  const tool = 'echo_mcp_personal';
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: [tool] });
  run.script('main', { tools: [{ name: tool, args: { value: 'on time' } }] }, { text: ['Done'] });
  const created = await client.expect('/api/schedules', {
    token,
    body: {
      name: 'Golden schedule',
      prompt: 'What is new?',
      agent_id: agent,
      cadence: DAILY,
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: 'golden-program',
    },
  });
  const path = `/api/schedules/${text(created, 'id')}`;
  await client.expect(`${path}/run`, { token, body: {} });
  let status: unknown;
  await until('the schedule did not run', async () => {
    status = at(await client.expect(path, { token }), 'lastRun', 'status');
    return status !== undefined && status !== 'started';
  });
  await client.request(path, { token, method: 'DELETE' });
  assert.match(JSON.stringify(harness.provider.attempts.at(-1)?.messages), /echo: on time/);
});

test('a stopped run leaves no program behind', async () => {
  const tool = 'echo_mcp_turned';
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: [tool] });
  run.script('main', { tools: [{ name: tool, args: { value: 'wait' } }] });
  const turn = await chat.start(chat.turn(agent, 'Use the tool'));
  const own = () => started('turned').filter(({ given }) => given === turn.conversation);
  await until('its program did not start', () => own().some(isAlive));
  assert.equal((await chat.stop(turn)).status, 200);
  await until('a program outlived its run', () => !own().some(isAlive));
  await harness.store.settled(() => chat.idle());
});

test('the process that serves the app has started none of them', () => {
  assert.deepEqual([...new Set(started().map((one) => one.parent))], [runner()]);
});

/** What the model is told when it uses the shared program. */
async function useShared(): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['echo_mcp_shared'] });
  const call = { name: 'echo_mcp_shared', args: { value: 'again' } };
  run.script('main', { tools: [call] }, { text: ['Done'] });
  await chat.run(chat.turn(agent, 'Use the tool'));
  return JSON.stringify(harness.provider.attempts.at(-1)?.messages);
}

if (HOSTED || SERVED) {
  test('programs end with the process that ran them, and come back with it', async () => {
    const before = started('shared').length;
    await (SERVED ? server.killService() : server.killHost());
    await until('a program outlived its host', () => !started().some(isAlive));
    assert.equal((await client.send('/readyz')).status, 200);
    if (SERVED) {
      /* A host starts the shared ones as it starts. The service waits for the next use. */
      assert.match(await useShared(), /the program service could not be reached/);
      await server.startService();
      assert.match(await useShared(), /echo: again/);
    } else {
      await server.startHost();
    }
    await until('the shared program did not come back', async () => {
      await lists('shared');
      return started('shared').slice(before).some(isAlive);
    });
  });

  test('programs end when the process that serves the app is gone', async () => {
    const { token } = harness.owner;
    assert.equal(await connect('personal', token), true);
    const last = started('personal').at(-1);
    assert.ok(last && isAlive(last));
    await server.killWeb();
    await until('a program outlived the web process', () => !isAlive(last));
  });
}
