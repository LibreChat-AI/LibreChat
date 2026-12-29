import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A chat that began in the browser goes on through the Responses API, or the other way round. The
 * model reads the earlier messages as it does when the whole chat is held in the browser: with
 * their text, files and quotes.
 */
const harness = setup({ replicated: true, labelled: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const timeout = 120_000;
const NOTES = 'The launch code word is tangerine.';
/** The app refuses requests that do not look like a browser's on its own routes. */
const BROWSER =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

function crc(data: Buffer): number {
  let value = ~0;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return ~value >>> 0;
}

/** A small grey picture. */
function png(size = 16): Uint8Array<ArrayBuffer> {
  const chunk = (kind: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(kind), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  const rows = Buffer.concat(
    Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(size, 99)])),
  );
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', head),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

async function upload(agent: string, name: string, type: string, data: BlobPart): Promise<Json> {
  const fields: Record<string, string> = {
    endpoint: 'agents',
    endpointType: '',
    file_id: randomUUID(),
    message_file: 'true',
    agent_id: agent,
    ...(type.startsWith('image/') && { width: '16', height: '16' }),
    ...(type === 'text/plain' && { tool_resource: 'context' }),
  };
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append('file', new Blob([data], { type }), name);
  const route = type.startsWith('image/') ? '/api/files/images' : '/api/files';
  const response = await fetch(`${harness.server.origin}${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${harness.owner.token}`, 'User-Agent': BROWSER },
    body: form,
  });
  const body = (await response.json()) as Json;
  assert.ok(response.ok, JSON.stringify(body));
  const keep = ['file_id', 'filepath', 'type', 'height', 'width'];
  return Object.fromEntries(Object.entries(body).filter(([key]) => keep.includes(key)));
}

/** The earlier messages of the last request: all but the instructions and the new question. */
function earlier(): Json[] {
  const messages = (harness.provider.attempts.at(-1)?.messages ?? []) as Json[];
  return messages.filter(({ role }) => role !== 'system' && role !== 'developer').slice(0, -1);
}

const cases: Record<string, { turn: (agent: string) => Promise<Json>; reads: RegExp }> = {
  'a text file': {
    turn: async (agent) => ({ files: [await upload(agent, 'notes.txt', 'text/plain', NOTES)] }),
    reads: /tangerine/,
  },
  'a picture': {
    turn: async (agent) => ({ files: [await upload(agent, 'grey.png', 'image/png', png())] }),
    reads: /data:image\/[a-z]+;base64/,
  },
  'a PDF': {
    turn: async (agent) => ({ files: [await upload(agent, 'page.pdf', 'application/pdf', PDF)] }),
    reads: /data:application\/pdf;base64/,
  },
  'a quote': {
    turn: async () => ({ quotes: ['Ships on the ninth of May'] }),
    reads: /ninth of May/,
  },
};

for (const [name, { turn, reads }] of Object.entries(cases)) {
  test(`${name} of an earlier message in the browser`, { timeout }, async () => {
    harness.provider.clear();
    const run = new Case(harness);
    const agent = await run.agent('main');
    run.script('main', { text: ['Read'] }, { text: ['API'] }, { text: ['Web'] });
    const first = await chat.run(chat.turn(agent, 'Look at this', await turn(agent)));
    const conversationId = first.started.conversation;
    assert.match(JSON.stringify(harness.provider.attempts.at(-1)?.messages), reads);
    const { reply } = await chat.last(conversationId);

    /* The API first: both go on from the same answer, and neither may read the other's. */
    const next = ask('responses', agent, 'And now?', { store: true, previous_response_id: reply });
    const { status, body } = await remote.post('responses', next);
    assert.equal(status, 200, JSON.stringify(body));
    const api = earlier();

    await chat.run(chat.turn(agent, 'And now?', { conversationId, parentMessageId: reply }));
    const web = earlier();
    assert.match(JSON.stringify(web), reads);
    assert.deepEqual(api, web);

    /* The conversation keeps what the person wrote, not what the model was sent for it. */
    const asked = await harness.store.db
      .collection('messages')
      .findOne({ conversationId, isCreatedByUser: true, text: 'Look at this' });
    assert.ok(asked, 'the first message is unchanged');
    assert.equal(at(asked, 'content') ?? null, null);
    assert.ok(text(body, 'id'));
  });
}

/** The part of an API request that names an uploaded file. */
const part = ({ file_id, type }: Json): Json => ({
  type: String(type).startsWith('image/') ? 'input_image' : 'input_file',
  file_id,
});
/** What stands for a file in a stored API question. */
const STAND_IN = /\[(Image|File: [^\]]*)\]/;

/** The text and the files of the only question so far. */
function question(): { words: string; files: unknown[] } {
  const [{ content }] = earlier();
  const parts =
    typeof content === 'string' ? [{ type: 'text', text: content }] : (content as Json[]);
  const texts = parts.filter(({ type }) => type === 'text').map((entry) => text(entry, 'text'));
  return {
    words: texts.join('\n'),
    files: parts.filter(({ type }) => type !== 'text'),
  };
}

for (const [name, { turn, reads }] of Object.entries(cases)) {
  if (name === 'a quote') continue;
  test(`${name} of an earlier API message, in the browser`, { timeout }, async () => {
    const seen: Record<string, unknown> = {};
    for (const begun of ['web', 'API']) {
      harness.provider.clear();
      const run = new Case(harness);
      const agent = await run.agent('main');
      run.script('main', { text: ['Read'] }, { text: ['Web'] });
      const files = (await turn(agent)).files as Json[];
      let last: Json;
      if (begun === 'web') {
        const { started } = await chat.run(chat.turn(agent, 'Look at this', { files }));
        const { conversation } = started;
        last = {
          conversationId: conversation,
          parentMessageId: (await chat.last(conversation)).reply,
        };
      } else {
        const content = [{ type: 'input_text', text: 'Look at this' }, ...files.map(part)];
        const sent = { model: agent, store: true, input: [{ role: 'user', content }] };
        const { status, body } = await remote.post('responses', sent);
        assert.equal(status, 200, JSON.stringify(body));
        const messageId = text(body, 'id');
        const row = await harness.store.db.collection('messages').findOne({ messageId });
        last = { conversationId: text(row, 'conversationId'), parentMessageId: messageId };
      }
      await chat.run(chat.turn(agent, 'And now?', last));
      assert.match(JSON.stringify(earlier()), reads);
      seen[begun] = question();
    }
    assert.match(JSON.stringify(seen.API), /Look at this/);
    assert.deepEqual(seen.API, seen.web);
  });

  test(
    `${name} of an earlier API message that was deleted, in the browser`,
    { timeout },
    async () => {
      harness.provider.clear();
      const run = new Case(harness);
      const agent = await run.agent('main');
      run.script('main', { text: ['Read'] }, { text: ['Web'] });
      const [file] = (await turn(agent)).files as Json[];
      const content = [{ type: 'input_text', text: 'Look at this' }, part(file)];
      const sent = { model: agent, store: true, input: [{ role: 'user', content }] };
      const { status, body } = await remote.post('responses', sent);
      assert.equal(status, 200, JSON.stringify(body));
      const messageId = text(body, 'id');
      const row = await harness.store.db.collection('messages').findOne({ messageId });
      const { file_id, filepath } = file;
      await harness.client.expect('/api/files', {
        token: harness.owner.token,
        method: 'DELETE',
        body: { files: [{ file_id, filepath }] },
      });
      const conversationId = text(row, 'conversationId');
      await chat.run(chat.turn(agent, 'And now?', { conversationId, parentMessageId: messageId }));
      assert.doesNotMatch(JSON.stringify(earlier()), reads);
      assert.match(question().words, STAND_IN);
    },
  );
}

/** The hints that the model was given with its one request for a summary. */
function hints(): string {
  const found = harness.provider.attempts.flatMap(
    ({ messages }) =>
      text(messages.at(-1) as Json, 'content').match(
        /<compaction-semantic-index>[^]*<\/compaction-semantic-index>/,
      ) ?? [],
  );
  assert.equal(found.length, 1, 'one summary, with hints');
  return found[0];
}

test('a summary of it knows what each tool call was for', { timeout }, async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', {
    tools: ['echo_mcp_plain'],
    tool_options: { echo_mcp_plain: { describe_intent: true } },
  });
  const call = { value: 'May', intent: 'Look up the sales of May' };
  run.script(
    'main',
    { text: ['One'] },
    { tools: [{ name: 'echo_mcp_plain', args: call }] },
    { text: ['Two'] },
    { text: ['Three'] },
  );
  const questions = [`Costs? ${'More words. '.repeat(1000)}`, 'Sales?', 'Staff?'];
  let conversationId: string | undefined;
  let reply: string | undefined;
  for (const question of questions) {
    const extra = conversationId && { conversationId, parentMessageId: reply };
    const { started } = await chat.run(chat.turn(agent, question, extra || {}));
    conversationId = started.conversation;
    ({ reply } = await chat.last(conversationId));
  }
  await run.change(agent, { model_parameters: { maxContextTokens: 2800 } });
  const turns = [{ text: ['A summary'] }, { text: ['Done'] }];

  harness.provider.clear();
  run.script('main', ...turns);
  const next = ask('responses', agent, 'And now?', { store: true, previous_response_id: reply });
  const { status, body } = await remote.post('responses', next);
  assert.equal(status, 200, JSON.stringify(body));
  const api = hints();
  assert.match(api, /Look up the sales of May/);

  harness.provider.clear();
  run.script('main', ...turns);
  await chat.run(chat.turn(agent, 'And now?', { conversationId, parentMessageId: reply }));
  assert.equal(api, hints());
});
