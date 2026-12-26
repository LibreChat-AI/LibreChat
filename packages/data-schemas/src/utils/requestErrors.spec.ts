import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { shortenRequestErrors, shortenStoredErrors } from './requestErrors';
import { redactFormat, redactMessage } from '~/config/parsers';
import { createSharedLinkModel } from '~/models/sharedLink';
import { createMessageMethods } from '~/methods/message';
import { createMessageModel } from '~/models/message';
import { createShareMethods } from '~/methods/share';

const VALUE = 'made-up-value';
const plain = `Headers.append: "${VALUE}\nline" is an invalid header value.`;

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

describe('a stored request error', () => {
  const instance = new mongoose.Mongoose();
  const Message = createMessageModel(instance);
  const Share = createSharedLinkModel(instance);
  const { getMessages, getMessagesByCursor, getMessagesForSubagentThreadView } =
    createMessageMethods(instance);
  const { getSharedMessages } = createShareMethods(instance);
  let database: MongoMemoryServer;

  beforeAll(async () => {
    database = await MongoMemoryServer.create();
    await instance.connect(database.getUri());
  });
  afterAll(async () => {
    await instance.disconnect();
    await database.stop();
  });

  const part = (value: object) => ({ error: false, text: '', content: [value] });
  const stored = {
    'the text of a failed message': { error: true, text: plain },
    'an error part': part({
      type: 'error',
      error: `The request failed.\n${JSON.stringify({ message: plain })}`,
    }),
    'a plain error part': part({ type: 'error', error: plain }),
    'a sub-agent result': part({
      type: 'tool_call',
      tool_call: { output: `Subagent error: ${plain}` },
    }),
    'a nested sub-agent transcript': part({
      type: 'tool_call',
      tool_call: { subagent_content: [{ type: 'text', text: plain }] },
    }),
    'an unfinished error': part({ type: 'error', error: `Headers.append: "${VALUE}` }),
    'an unfinished error inside a payload': part({
      type: 'error',
      error: JSON.stringify({ message: `Headers.append: "${VALUE}` }),
    }),
    'an address': part({
      type: 'error',
      error: `Request cannot be constructed from a URL that includes credentials: http://${VALUE}@host/v1`,
    }),
  };

  /** Stores one message and reads it back. */
  async function read(fields: object) {
    await Promise.all([Message.deleteMany({}), Share.deleteMany({})]);
    const [row] = await Message.create([
      {
        messageId: 'm1',
        conversationId: 'convo',
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        user: 'owner',
        isCreatedByUser: false,
        ...fields,
      },
    ]);
    await Share.create({
      shareId: 'share',
      conversationId: 'convo',
      user: 'owner',
      messages: [row._id],
    });

    return Promise.all([
      getMessages({ conversationId: 'convo', user: 'owner' }),
      getSharedMessages('share'),
    ]).then((reads) => reads.map((result) => JSON.stringify(result)));
  }

  it.each(Object.entries(stored))('reads back in the short form: %s', async (_name, fields) => {
    for (const result of await read(fields)) {
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain(VALUE);
    }
  });

  it.each([
    ['a person', { isCreatedByUser: true, text: plain, content: [{ type: 'text', text: plain }] }],
    ['a model', { text: plain, content: [{ type: 'text', text: plain }] }],
  ])('stays as written when %s wrote it', async (_name, fields) => {
    for (const result of await read(fields)) {
      expect(result).not.toContain('[REDACTED]');
      expect(result).toContain(VALUE);
    }
  });

  const opening = 'const message = `Headers.append: "${value}"`;\nconst rest = 1;';

  it.each([
    [
      'the arguments and output of a tool call',
      part({
        type: 'tool_call',
        tool_call: { args: JSON.stringify({ pattern: 'Headers.append: "x' }), output: opening },
      }),
    ],
    [
      'an answer streamed before a failure',
      {
        error: true,
        text: opening,
        content: [
          { type: 'text', text: opening },
          { type: 'error', error: 'The request failed.' },
        ],
      },
    ],
  ])('keeps text that only starts like the error, in %s', async (_name, fields) => {
    for (const result of await read(fields)) {
      expect(result).not.toContain('[REDACTED]');
      expect(result).toContain('const rest = 1;');
    }
  });

  it('reads back short where no query hook runs', async () => {
    await read({
      error: true,
      text: plain,
      subagentTranscript: {
        taskId: 'task',
        mode: 'append',
        messagesJson: JSON.stringify([{ content: plain }]),
      },
    });
    const filter = { conversationId: 'convo', user: 'owner' };

    const page = await getMessagesByCursor(filter, { maxBytes: 100_000 });
    const view = await getMessagesForSubagentThreadView({
      ...filter,
      limit: 10,
      textCodePointLimit: 10_000,
    });

    for (const result of [page.messages, view].map((rows) => JSON.stringify(rows))) {
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain(VALUE);
    }
  });

  it('keeps the rest of the message, in the log as well', () => {
    const short = 'Headers.append: "[REDACTED]" is an invalid header value.';
    expect(redactMessage(plain)).toBe(short);
    expect(shortenRequestErrors(`${plain}\nconst rest = 1;`)).toBe(`${short}\nconst rest = 1;`);
  });

  it.each([
    ['error', 'in its short form', false],
    ['debug', 'as written', true],
  ])('logs an unfinished error line at %s level %s', (level, _form, kept) => {
    const message = `Headers.append: "${VALUE}`;
    const record = redactFormat().transform({ level, message });
    expect(JSON.stringify(record).includes(VALUE)).toBe(kept);
  });

  it('reads a long run of backslashes quickly', () => {
    const text = `Headers.append: "${'\\'.repeat(32_000)}`;
    const started = performance.now();
    shortenRequestErrors(text);
    shortenStoredErrors({ error: true, text });
    expect(performance.now() - started).toBeLessThan(250);
  });
});
