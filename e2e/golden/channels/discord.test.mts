import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Case, setup } from '../harness.mts';
import { DISCORD_TOKEN, freePort } from '../server.mts';
import { at, text } from '../json.mts';
import { Chat } from '../chat.mts';

const ROOT = path.join(import.meta.dirname, '../../..');
const harness = setup({ discord: true, bounded: true, replicated: true, redis: true });
const commands = { status: '11', link: '12', ask: '13' };
let place = 100;

async function connect(...tools: string[]) {
  harness.provider.clear();
  harness.mcp.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools });
  run.script(
    'main',
    { tools: tools.map((name) => ({ name, args: { value: 'one' } })) },
    { text: ['Done'] },
  );
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const applicationId = String(place++);
  const guildId = String(place++);
  const channelId = String(place++);
  const member = String(place++);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const seeded = spawnSync(
    process.execPath,
    [
      path.join(import.meta.dirname, 'seed.cjs'),
      JSON.stringify({
        applicationId,
        guildId,
        channelId,
        member,
        commands,
        publicKey: raw,
        owner: harness.owner.id,
        agent,
      }),
    ],
    { env: harness.server.env, encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(seeded.status, 0, seeded.stderr + seeded.stdout);

  const sent: string[] = [];
  const discord = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      sent.push(`${request.method} ${request.url} ${body}`);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ id: '99', flags: 64, content: '' }));
    });
  });
  await new Promise<void>((resolve) => discord.listen(0, '127.0.0.1', resolve));
  const port = await freePort();
  let log = '';
  const children = [
    spawn(process.execPath, [path.join(ROOT, 'packages/channel-gateway/dist/main.cjs')], {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        LISTEN_HOST: '127.0.0.1',
        CHANNEL_PROVIDER: 'discord',
        DISCORD_SERVICE_TOKEN: DISCORD_TOKEN,
        LIBRECHAT_INTERNAL_URL: harness.server.origin,
      },
    }),
    spawn(
      process.execPath,
      [
        '--require',
        path.join(import.meta.dirname, 'fetch.cjs'),
        path.join(ROOT, 'api/server/discord-worker.js'),
      ],
      {
        cwd: String(harness.server.env.GOLDEN_HOME),
        env: {
          ...harness.server.env,
          AGENT_TRIGGERS_SELF_URL: harness.server.origin,
          GOLDEN_DISCORD: `http://127.0.0.1:${(discord.address() as AddressInfo).port}`,
        },
      },
    ),
  ];
  for (const { stdout, stderr } of children)
    for (const stream of [stdout, stderr]) stream.on('data', (chunk) => (log += chunk));

  const until = async <T,>(what: string, find: () => Promise<T | undefined>): Promise<T> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = await find();
      if (found !== undefined) return found;
      if (Date.now() > deadline)
        throw new Error(`No ${what}:\n${log}\n${sent.join('\n')}\n${harness.server.tail?.()}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await until('gateway', async () => (log.includes('channel_gateway_started') ? true : undefined));

  let serial = 0n;
  const ask = async (words: string, { user = member, key = privateKey } = {}) => {
    const id = String(((BigInt(Date.now()) - 1420070400000n) << 22n) | ++serial);
    const body = JSON.stringify({
      application_id: applicationId,
      id,
      type: 2,
      guild_id: guildId,
      channel_id: channelId,
      member: { user: { id: user } },
      token: `golden-${id}`,
      data: {
        id: commands.ask,
        type: 1,
        name: 'ask',
        options: [{ name: 'prompt', type: 3, value: words }],
      },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await fetch(`http://127.0.0.1:${port}/discord/${applicationId}/interactions`, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'x-signature-timestamp': timestamp,
        'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), key).toString('hex'),
      },
    });
    return { status: response.status, body: await response.text() };
  };
  const chats = () =>
    harness.store.db.collection('conversations').find({ agent_id: agent }).toArray();
  const said = (words: string) =>
    until(`answer "${words}"`, async () => sent.find((one) => one.includes(words)));
  const stop = async () => {
    await Promise.all(
      children.map((child) => {
        const ended = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGKILL');
        return child.exitCode === null && child.signalCode === null ? ended : undefined;
      }),
    );
    discord.closeAllConnections();
    await new Promise((resolve) => discord.close(resolve));
  };
  return { ask, said, sent, stop, until, chats, agent };
}
const calls = () => harness.mcp.toolCalls().length;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a tool asked for in Discord runs once the person approves it in the app', async (t) => {
  const { ask, said, stop, until, chats, agent } = await connect('guarded_mcp_plain');
  t.after(stop);

  const forged = generateKeyPairSync('ed25519').privateKey;
  assert.equal((await ask('Use the tool', { key: forged })).status, 401);
  const accepted = await ask('Use the tool');
  assert.equal(accepted.status, 200, accepted.body);

  const chat = new Chat(harness, harness.client);
  const { conversation, body } = await until('question', async () => {
    for (const { conversationId } of await chats()) {
      const { body } = await chat.status(conversationId);
      if (at(body, 'pendingAction') != null) return { conversation: conversationId, body };
    }
    return undefined;
  });
  assert.equal((await chats()).length, 1);
  await pause(1500);
  assert.equal(calls(), 0);

  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: conversation,
    generationCreatedAt: Number(at(body, 'createdAt')),
    actionId: text(body, 'pendingAction', 'actionId'),
    decisions: [
      {
        tool_call_id: text(body, 'pendingAction', 'payload', 'action_requests', 0, 'tool_call_id'),
        decision: 'approve',
      },
    ],
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await said('Done');
  assert.equal(calls(), 1);
});

test('a tool that a rule denies does not run in Discord', async (t) => {
  const { ask, said, stop } = await connect('echo_mcp_parented');
  t.after(stop);
  await ask('Use the tool');
  await said('Done');
  assert.equal(calls(), 0);
});

test('nothing runs for a person in Discord who has not linked an account', async (t) => {
  const { ask, stop, until, sent, chats } = await connect('echo_mcp_plain');
  t.after(stop);
  await ask('Use the tool', { user: '999999' });
  await until('reply', async () => sent[0]);
  await pause(1000);
  assert.equal(calls(), 0);
  assert.equal((await chats()).length, 0);
});
