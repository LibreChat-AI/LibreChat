import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Json } from './json.mts';
import { ask, pdfs, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { HOSTED } from './server.mts';
import { createWays } from './ways.mts';
import { BROWSER } from './client.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A plugin (`plugins/reader`) reads each message where it comes in. What it refuses is stored
 * nowhere, starts no answer and is not asked of a model, whatever way it came. It gets the text as
 * the content rules leave it, and its program runs only in the process that executes runs.
 */
const harness = setup({ plugins: true, redacted: true, granted: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const ways = createWays(harness);

const timeout = 120_000;
const REFUSED = 'FORBIDDEN word';
const BROKEN = 'BROKEN word';
const REASON = 'Not a word about that.';
const ADDRESS = 'ada.lovelace@example.org';

interface Read {
  prompt: string;
  ancestors: number[];
}

/** Everything the plugin's program was given. */
function reads(): Read[] {
  const root = harness.server.pluginData;
  const names = fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }) : [];
  return names
    .map(String)
    .filter((name) => name.endsWith('read.jsonl'))
    .flatMap((name) => fs.readFileSync(path.join(root, name), 'utf8').trim().split('\n'))
    .map((line) => {
      const { input, ancestors } = JSON.parse(line);
      const prompt = at(JSON.parse(input), 'prompt');
      assert.ok(typeof prompt === 'string', 'the program always gets a text, which may be empty');
      return { prompt, ancestors };
    });
}

const rows = (name: string) => harness.store.db.collection(name).find().toArray();

/** Fails where the words are in a stored row of the chats, or were sent to a model. */
async function assertGone(words: string): Promise<void> {
  const names = ['messages', 'conversations', 'memoryentries', 'agentqueuedturns'];
  for (const name of names) {
    assert.ok(!JSON.stringify(await rows(name)).includes(words), `${words} is in ${name}`);
  }
  assert.ok(!JSON.stringify(harness.provider.attempts).includes(words), 'a model was asked');
}

const agentThatSays = (...answers: string[]) => {
  harness.provider.clear();
  const current = new Case(harness);
  current.script('main', ...answers.map((answer) => ({ text: [answer] })));
  return current.agent('main');
};

/** Every process that has executed runs. A test may start another one. */
const runners = new Set<number>();

afterEach(() => {
  const { web, host } = harness.server.pids;
  const runner = HOSTED ? host : web;
  if (runner !== undefined) runners.add(runner);
  for (const { ancestors } of reads()) {
    if (ancestors.length === 0) continue;
    assert.ok(
      ancestors.some((id) => runners.has(id)),
      'started where runs execute',
    );
    assert.ok(!HOSTED || !ancestors.includes(web ?? -1), 'not started by the web process');
  }
});

for (const [name, way] of Object.entries(ways)) {
  test(`${name}: a refused message starts nothing`, { timeout }, async () => {
    const agent = await agentThatSays();
    const before = reads().length;
    /* Some ways say no at once, others start a run that fails. */
    await way
      .start(agent, REFUSED)
      .then((begun) => begun.ends())
      .catch(() => undefined);
    await harness.store.settled(() => chat.idle());
    assert.ok(reads().length > before, 'the plugin was asked');
    await assertGone(REFUSED);
  });
}

for (const [name, way] of Object.entries(ways)) {
  test(`${name}: a plugin reads what the content rules leave`, { timeout }, async () => {
    const agent = await agentThatSays('Fine');
    const before = reads().length;
    await way
      .start(agent, `Write to ${ADDRESS}`)
      .then((begun) => begun.ends())
      .catch(() => undefined);
    await harness.store.settled(() => chat.idle());
    assert.ok(!JSON.stringify(reads()).includes(ADDRESS), 'the plugin read the original');
    /* Where the rules block instead of replacing, nothing is sent and there is nothing to read. */
    const sent = harness.provider.attempts.length > 0;
    assert.ok(!sent || reads().length > before, 'sent although the plugin did not read it');
  });
}

for (const [route, words, code] of [
  ['web', REFUSED, 'plugin_refused'],
  ['web', BROKEN, 'plugin_check_failed'],
  ['completions', REFUSED, 'plugin_refused'],
  ['completions', BROKEN, 'plugin_check_failed'],
  ['responses', REFUSED, 'plugin_refused'],
  ['responses', BROKEN, 'plugin_check_failed'],
] as const) {
  test(`${route} says why: ${code}`, { timeout }, async () => {
    const agent = await agentThatSays();
    const web = route === 'web';
    const { status, body } = web
      ? (await chat.start(chat.turn(agent, words))).reply
      : await remote.post(route, ask(route, agent, words));
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(web ? at(body, 'code') : at(body, 'error', 'code'), code);
    const said = web ? text(body, 'message') : text(body, 'error', 'message');
    assert.match(said, /"Message reader"/);
    assert.equal(said.includes(REASON), words === REFUSED);
    if (web) assert.equal(at(body, 'canSend'), words === BROKEN ? true : undefined);
  });
}

test('a response in the background ends with the reason', { timeout }, async () => {
  const agent = await agentThatSays();
  const body = ask('responses', agent, REFUSED, { background: true, store: true });
  const accepted = await remote.post('responses', body);
  assert.equal(accepted.status, 202);
  const ended = await remote.poll(text(accepted.body, 'id'));
  assert.equal(at(ended.body, 'status'), 'failed');
  assert.equal(at(ended.body, 'error', 'code'), 'plugin_refused');
  assert.match(text(ended.body, 'error', 'message'), new RegExp(REASON));
});

test('the sender sends a message although its check failed', { timeout }, async () => {
  const agent = await agentThatSays('Fine');
  const refused = await chat.start(chat.turn(agent, REFUSED, { sendUnchecked: true }));
  assert.equal(at(refused.reply.body, 'code'), 'plugin_refused');
  await assertGone(REFUSED);
  await chat.run(chat.turn(agent, BROKEN, { sendUnchecked: true }));
  await harness.store.settled(() => chat.idle());
  assert.ok(JSON.stringify(await rows('messages')).includes(BROKEN));
});

test(
  'what a plugin adds reaches the model and is not the text of the person',
  { timeout },
  async () => {
    const agent = await agentThatSays('Fine');
    const { started } = await chat.run(chat.turn(agent, 'NOTED word'));
    await harness.store.settled(() => chat.idle());
    assert.match(JSON.stringify(harness.provider.attempts), /It ships on Friday\./);
    const messages = await rows('messages');
    const own = messages.find(
      (row) => row.conversationId === started.conversation && row.isCreatedByUser,
    );
    assert.equal(own?.text, 'NOTED word');
    assert.deepEqual(own?.pluginContext, [
      { plugin: 'Message reader', text: 'It ships on Friday.' },
    ]);
  },
);

/** Marks a turn that carries new words as one that goes on with an answer or changes one. */
const MARKS: Record<string, Json> = {
  'goes on': { isContinued: true },
  'goes on with a change': { isContinued: true, editedContent: '' },
  'has no change': { editedContent: '' },
  'has zero as its change': { editedContent: 0 },
};

for (const [name, mark] of Object.entries(MARKS)) {
  test(`new words are read in a turn that ${name}`, { timeout }, async () => {
    const agent = await agentThatSays('Fine', 'Fine');
    const first = await chat.start(chat.turn(agent, REFUSED, mark));
    assert.equal(at(first.reply.body, 'code'), 'plugin_refused', JSON.stringify(first.reply));
    const { started } = await chat.run(chat.turn(agent, 'Hello'));
    await harness.store.settled(() => chat.idle());
    const own = (await rows('messages')).find(
      (row) => row.conversationId === started.conversation && row.isCreatedByUser,
    );
    const later = await chat.start(
      chat.turn(agent, REFUSED, {
        ...mark,
        isRegenerate: true,
        overrideUserMessageId: undefined,
        overrideParentMessageId: own?.messageId,
        conversationId: started.conversation,
      }),
    );
    assert.equal(at(later.reply.body, 'code'), 'plugin_refused', JSON.stringify(later.reply));
    await assertGone(REFUSED);
  });
}

test('the text beside a changed answer is used nowhere', { timeout }, async () => {
  const agent = await agentThatSays('Fine', 'Fine');
  const editedContent = { index: 0, type: 'text', text: 'Green' };
  const { started } = await chat.run(chat.turn(agent, 'Hello'));
  await harness.store.settled(() => chat.idle());
  const stored = await rows('messages');
  const own = stored.find(
    (row) => row.conversationId === started.conversation && row.isCreatedByUser,
  );
  const answer = stored.find((row) => row.parentMessageId === own?.messageId);
  const before = reads().length;
  const places: Json[] = [
    /* An answer that is stored, and one that is not. */
    { conversationId: started.conversation, responseMessageId: answer?.messageId },
    { conversationId: started.conversation, responseMessageId: randomUUID() },
    {},
  ];
  for (const isContinued of [false, true]) {
    for (const place of places) {
      const parentMessageId = place.conversationId ? own?.messageId : undefined;
      await chat
        .run(
          chat.turn(agent, REFUSED, {
            ...place,
            isContinued,
            editedContent,
            overrideUserMessageId: undefined,
            ...(parentMessageId && { parentMessageId, overrideParentMessageId: parentMessageId }),
          }),
        )
        .catch(() => undefined);
      await harness.store.settled(() => chat.idle());
      await assertGone(REFUSED);
    }
  }
  assert.equal(reads().length, before, 'read although no text of a person came in');
});

test("a change to an answer never changes a person's message", { timeout }, async () => {
  const agent = await agentThatSays('Fine', 'Fine');
  const { started } = await chat.run(chat.turn(agent, 'Hello'));
  await harness.store.settled(() => chat.idle());
  const { conversation: conversationId } = started;
  const own = (await rows('messages')).find(
    (row) => row.conversationId === conversationId && row.isCreatedByUser,
  );
  const { _id, ...copy } = own ?? {};
  const responseMessageId = randomUUID();
  const saved = await harness.client.send(`/api/messages/${conversationId}`, {
    token: harness.owner.token,
    body: {
      ...copy,
      messageId: responseMessageId,
      parentMessageId: own?.messageId,
      content: [{ type: 'text', text: 'Hello again' }],
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  for (const isContinued of [false, true]) {
    await chat
      .run(
        chat.turn(agent, 'Hello', {
          isContinued,
          conversationId,
          responseMessageId,
          overrideUserMessageId: undefined,
          overrideParentMessageId: own?.messageId,
          editedContent: { index: 0, type: 'text', text: REFUSED },
        }),
      )
      .catch(() => undefined);
    await harness.store.settled(() => chat.idle());
    await assertGone(REFUSED);
  }
});

test('a plugin reads quotes as a model does', { timeout }, async () => {
  const agent = await agentThatSays('Fine');
  const refused = await chat.start(chat.turn(agent, 'Why?', { quotes: [REFUSED] }));
  assert.equal(at(refused.reply.body, 'code'), 'plugin_refused', JSON.stringify(refused.reply));
  await assertGone(REFUSED);
  await chat.run(chat.turn(agent, 'Why?', { quotes: ['It is late'] }));
  await harness.store.settled(() => chat.idle());
  assert.equal(reads().at(-1)?.prompt, '> It is late\n\nWhy?');
});

/** What a person can send without a word, by the route it takes. */
const wordless: Record<string, (agent: string) => Promise<unknown>> = {
  web: async (agent) => {
    const form = new FormData();
    const fields = { endpoint: 'agents', file_id: randomUUID(), message_file: 'true' };
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('agent_id', agent);
    form.append('tool_resource', 'context');
    form.append('file', new Blob(['The sky is green.'], { type: 'text/plain' }), 'notes.txt');
    const response = await fetch(`${harness.server.origin}/api/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${harness.owner.token}`, 'User-Agent': BROWSER },
      body: form,
    });
    const { file_id, filepath, type } = (await response.json()) as Json;
    assert.ok(response.ok);
    return chat.run(chat.turn(agent, '', { files: [{ file_id, filepath, type }] }));
  },
  completions: (model) =>
    remote.post('completions', { model, messages: [pdfs('completions', { page: 1 })] }),
  responses: (model) =>
    remote.post('responses', { model, input: [pdfs('responses', { page: 1 })] }),
  saved: async (agent) => {
    const { started } = await chat.run(chat.turn(agent, 'Hello'));
    await harness.store.settled(() => chat.idle());
    const own = (await rows('messages')).find(
      (row) => row.conversationId === started.conversation && row.isCreatedByUser,
    );
    const { _id, ...copy } = own ?? {};
    return harness.client.send(`/api/messages/${started.conversation}`, {
      token: harness.owner.token,
      body: { ...copy, messageId: randomUUID(), text: '' },
    });
  },
};

/** What a plugin reads then. The Responses API puts the name of a file in the text. */
const WORDLESS: Record<string, string[]> = {
  responses: ['[File: page.pdf]'],
  saved: ['Hello', ''],
};

for (const [name, send] of Object.entries(wordless)) {
  test(`${name}: a message without text is read too`, { timeout }, async () => {
    const agent = await agentThatSays('Fine', 'Fine');
    const before = reads().length;
    await send(agent);
    await harness.store.settled(() => chat.idle());
    const prompts = reads().slice(before);
    assert.deepEqual(
      prompts.map(({ prompt }) => prompt),
      WORDLESS[name] ?? [''],
    );
  });
}

test('the plugin reads the text as the content rules leave it', { timeout }, async () => {
  const agent = await agentThatSays('Fine');
  await chat.run(chat.turn(agent, `Write to ${ADDRESS}`));
  await harness.store.settled(() => chat.idle());
  const prompts = reads().map(({ prompt }) => prompt);
  assert.match(prompts.at(-1) ?? '', /^Write to \[EMAIL_1_/);
  assert.ok(!prompts.join('\n').includes(ADDRESS));
});

test('a message for a running answer, and one for after it', { timeout }, async () => {
  const run = new Case(harness);
  harness.provider.clear();
  harness.mcp.clear();
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  const call = { name: 'echo_mcp_plain', args: { value: 'one' } };
  run.script('main', { tools: [call] }, { text: ['Done'] });
  const started = await chat.start(chat.turn(agent, 'Use the tool'));
  const stream = await chat.follow(started);
  harness.mcp.holdTool = new Gate();
  await harness.timeline.reached('mcp', 'plain echo');
  const place = {
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
  };
  const steer = (words: string, extra: Json = {}) =>
    chat.post('/api/agents/chat/steer', {
      ...place,
      clientSteerId: randomUUID(),
      text: words,
      ...extra,
    });
  const queue = (words: string, extra: Json = {}) =>
    chat.post('/api/agents/chat/queued-turns/v2', {
      ...place,
      parentMessageId: text(started.reply.body, 'responseMessageId'),
      clientRequestId: randomUUID(),
      text: words,
      ...extra,
    });
  try {
    for (const send of [steer, queue]) {
      for (const reply of [await send(REFUSED), await send('Why?', { quotes: [REFUSED] })]) {
        const { status, body } = reply;
        assert.equal(status, 400, JSON.stringify(body));
        assert.equal(at(body, 'code'), 'plugin_refused');
        assert.equal(at(body, 'reason'), REASON);
      }
    }
    const failed = await steer(BROKEN);
    assert.equal(at(failed.body, 'canSend'), true, JSON.stringify(failed.body));
    const sent = await steer(BROKEN, { sendUnchecked: true });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
  } finally {
    harness.mcp.holdTool.open();
  }
  await stream.ended;
  await harness.store.settled(() => chat.idle());
  await assertGone(REFUSED);
});

test('edit and save, and a message saved without a run', { timeout }, async () => {
  const agent = await agentThatSays('Fine');
  const { started } = await chat.run(chat.turn(agent, 'Hello'));
  await harness.store.settled(() => chat.idle());
  const { conversation } = started;
  const messages = await rows('messages');
  const own = messages.find((row) => row.conversationId === conversation && row.isCreatedByUser);
  const { token } = harness.owner;
  const place = `/api/messages/${conversation}`;
  const edit = (words: string, extra: Json = {}) =>
    harness.client.send(`${place}/${own?.messageId}`, {
      token,
      method: 'PUT',
      body: { text: words, model: 'gpt-4o', ...extra },
    });
  const edited = await edit(REFUSED);
  assert.equal(edited.status, 400, JSON.stringify(edited.body));
  assert.equal(at(edited.body, 'code'), 'plugin_refused');
  const { _id, ...copy } = own ?? {};
  const body = { ...copy, messageId: `${own?.messageId}-2`, text: REFUSED };
  const saved = await harness.client.send(place, { token, body });
  assert.equal(saved.status, 400, JSON.stringify(saved.body));
  const quoted = { ...body, text: '', quotes: [REFUSED] };
  const savedQuote = await harness.client.send(place, { token, body: quoted });
  assert.equal(savedQuote.status, 400, JSON.stringify(savedQuote.body));
  await assertGone(REFUSED);
  const quotes = ['It is late'];
  const kept = { ...body, text: 'Why?', quotes };
  assert.equal((await harness.client.send(place, { token, body: kept })).status, 201);
  assert.equal(reads().at(-1)?.prompt, '> It is late\n\nWhy?');
  const again = await harness.client.send(`${place}/${kept.messageId}`, {
    token,
    method: 'PUT',
    body: { text: 'And now?', model: 'gpt-4o' },
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(reads().at(-1)?.prompt, '> It is late\n\nAnd now?');
  assert.equal((await edit(BROKEN)).status, 400);
  assert.equal((await edit(BROKEN, { sendUnchecked: true })).status, 200);
});

/** Last, because it leaves the agent host without the plugin. */
test(
  'an agent host without the plugin lets nothing through',
  { timeout, skip: !HOSTED },
  async () => {
    const agent = await agentThatSays();
    await harness.server.killHost();
    await harness.server.startHost(false, { DEPLOYMENT_PLUGIN_HOOKS: 'false' });
    const before = reads().length;
    const { reply } = await chat.start(chat.turn(agent, 'Hello there'));
    assert.equal(reply.status, 400, JSON.stringify(reply.body));
    assert.equal(at(reply.body, 'code'), 'plugin_check_failed');
    assert.equal(at(reply.body, 'canSend'), true);
    assert.equal(reads().length, before);
    await assertGone('Hello there');
    for (const [name, way] of Object.entries(ways)) {
      const words = `Hello by ${name}`;
      await way
        .start(agent, words)
        .then((begun) => begun.ends())
        .catch(() => undefined);
      await harness.store.settled(() => chat.idle());
      await assertGone(words);
    }
  },
);
