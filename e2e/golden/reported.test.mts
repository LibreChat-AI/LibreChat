import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ask, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { REPORTED } from './config.mts';
import { BROWSER } from './client.mts';
import { at, parse, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * What the log tells an operator about a filter in `audit`: for each way content comes in, the
 * rule, the source and how often, with the request's id. The content itself is never in the log.
 */
const harness = setup({ reported: true });
const remote = new Remote(harness);
const chat = new Chat(harness);

const { address, rule: ruleId, label } = REPORTED;
const FOUND = `Write to ${address}`;

/** Runs `act` and returns the lines the server printed until every run was over and saved. */
async function printed(act: () => Promise<unknown>, enough: RegExp): Promise<string[]> {
  const start = fs.statSync(harness.server.log).size;
  await act();
  await harness.store.settled(() => chat.idle());
  const deadline = Date.now() + 10_000;
  for (;;) {
    const log = fs.readFileSync(harness.server.log).subarray(start).toString('utf8');
    if (enough.test(log) || Date.now() > deadline) {
      assert.ok(!log.includes(address), `the address is in the log:\n${log}`);
      return log.replace(/\u001b\[\d+m/g, '').split('\n');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The sources and fields that were reported. Each report names the rule and the request. */
async function reports(act: () => Promise<unknown>): Promise<string[]> {
  const lines = await printed(act, /Audit-only finding .*\n/);
  const found = lines.flatMap((line) => {
    const [, finding, context] = /Audit-only finding (\{.*?\}) (\{.*\})/.exec(line) ?? [];
    if (!finding) return [];
    const report = parse(finding);
    assert.equal(at(report, 'action'), 'audit');
    assert.equal(at(report, 'ruleId'), ruleId);
    assert.equal(at(report, 'label'), label);
    assert.equal(at(report, 'occurrences'), 1);
    assert.match(text(parse(context), 'request_id'), /\S/);
    return [`${text(report, 'source')} ${text(report, 'field')}`];
  });
  return [...new Set(found)].sort();
}

const agentWith = (tools: string[] = []) => new Case(harness).agent('main', { tools });
const script = (...turns: Parameters<Case['script']>[1][]) =>
  new Case(harness).script('main', ...turns);

test('a chat message', async () => {
  const agent = await agentWith();
  script({ text: ['Fine'] });
  assert.deepEqual(await reports(() => chat.run(chat.turn(agent, FOUND))), ['message text']);
});

test('what a chat sends to a tool and gets back', async () => {
  const agent = await agentWith(['echo_mcp_plain']);
  script({ tools: [{ name: 'echo_mcp_plain', args: { value: address } }] }, { text: ['Fine'] });
  assert.deepEqual(await reports(() => chat.run(chat.turn(agent, 'Look it up'))), [
    'tool_argument arguments',
    'tool_argument output',
  ]);
});

test('a file, when it is uploaded and when a chat uses it', async () => {
  const agent = await agentWith();
  const fields = {
    endpoint: 'agents',
    endpointType: '',
    file_id: randomUUID(),
    message_file: 'true',
    agent_id: agent,
    tool_resource: 'context',
  };
  let file: unknown;
  const upload = async () => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append('file', new Blob([FOUND], { type: 'text/plain' }), 'notes.txt');
    const response = await fetch(`${harness.server.origin}/api/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${harness.owner.token}`, 'User-Agent': BROWSER },
      body: form,
    });
    file = await response.json();
    assert.ok(response.ok, JSON.stringify(file));
  };
  assert.deepEqual(await reports(upload), ['file content', 'file extracted_text']);

  script({ text: ['Fine'] });
  const files = [
    { file_id: text(file, 'file_id'), filepath: text(file, 'filepath'), type: 'text/plain' },
  ];
  const use = () => chat.run(chat.turn(agent, 'Read it', { files }));
  assert.deepEqual(await reports(use), ['file content', 'message text']);
});

for (const route of ROUTES) {
  test(`a message to ${route}`, async () => {
    const agent = await agentWith();
    script({ text: ['Fine'] });
    const post = () => remote.post(route, ask(route, agent, FOUND));
    assert.deepEqual(await reports(post), ['message text']);
  });
}

test('the prompt of a schedule', async () => {
  const agent = await agentWith();
  const { token } = harness.owner;
  const created = await harness.client.expect('/api/schedules', {
    token,
    body: {
      name: 'Golden schedule',
      prompt: FOUND,
      agent_id: agent,
      cadence: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: 'golden-reported',
    },
  });
  const path = `/api/schedules/${text(created, 'id')}`;
  script({ text: ['Fine'] });
  const run = async () => {
    await harness.client.expect(`${path}/run`, { token, body: {} });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = at(await harness.client.expect(path, { token }), 'lastRun', 'status');
      if (status !== undefined && status !== 'started') return;
      if (Date.now() > deadline) throw new Error('The schedule did not run');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  assert.deepEqual(await reports(run), ['message text']);
});

test('a chat that fails leaves its status and its request, not what the provider said', async () => {
  const agent = await agentWith();
  script({ refuse: { status: 400, message: `No, ${address}` } });
  const lines = await printed(() => chat.run(chat.turn(agent, 'Hi')), /\[protected\].*\n/);
  const failed = lines.filter((line) => line.includes('[protected] Request error'));
  assert.ok(failed.length > 0, lines.join('\n'));
  assert.ok(
    failed.some((line) => /\{"status":400\} \{"request_id":"\S+"\}$/.test(line.trim())),
    failed.join('\n'),
  );
});
