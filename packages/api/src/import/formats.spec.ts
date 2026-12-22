import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { conversationImportsSchema } from 'librechat-data-provider';
import { conversations, convertThread } from './formats';
import { InvalidExport, openExport } from './archive';

async function detect(value: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'conversation-format-'));
  const path = join(dir, 'conversations.json');
  try {
    await writeFile(path, JSON.stringify(value));
    const formats = [];
    const archive = await openExport({
      path,
      limits: conversationImportsSchema.parse({}),
      signal: new AbortController().signal,
    });
    try {
      for await (const row of conversations(archive)) {
        formats.push(row.format);
      }
    } finally {
      await archive.close();
    }
    return formats;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('identifies different exports with the same filename and rejects mixed or unknown content', async () => {
  const claude = { chat_messages: [{ sender: 'human', text: 'Hello' }] };
  const chatgpt = { mapping: { root: { message: null } } };
  expect(await detect([claude])).toEqual(['Claude']);
  expect(await detect([chatgpt])).toEqual(['ChatGPT']);
  expect(await detect({ conversations: [{ conversation: {}, responses: [] }] })).toEqual(['Grok']);
  await expect(detect([claude, chatgpt])).rejects.toThrow(InvalidExport);
  await expect(detect({ conversations: [{}] })).rejects.toThrow(InvalidExport);
});

it('preserves sibling replies across an empty Grok response and reads Extended JSON dates', () => {
  const { messages } = convertThread({
    format: 'Grok',
    data: {
      conversation: {},
      responses: [
        {
          response: {
            _id: 'p',
            sender: 'human',
            message: 'Hi',
            create_time: { $date: { $numberLong: '1700000000000' } },
          },
        },
        { response: { _id: 'skip', parent_response_id: 'p' } },
        { response: { _id: 'a', sender: 'ASSISTANT', message: 'Hi!', parent_response_id: 'skip' } },
        { response: { _id: 'b', sender: 'assistant', message: 'Hello', parent_response_id: 'p' } },
      ],
    },
  });
  const [prompt, first, second] = messages;
  expect(prompt.createdAt.getTime()).toBe(1700000000000);
  expect(first.isCreatedByUser).toBe(false);
  expect(first.parentMessageId).toBe(prompt.messageId);
  expect(second.parentMessageId).toBe(prompt.messageId);
});

it('uses Claude content blocks and explicit parents before linear fallback', () => {
  const { messages } = convertThread({
    format: 'Claude',
    data: {
      chat_messages: [
        { uuid: 'p', sender: 'human', text: 'Hi' },
        { uuid: 'a', sender: 'assistant', text: 'One' },
        {
          uuid: 'b',
          sender: 'assistant',
          parent_message_uuid: 'p',
          content: [{ type: 'text', text: 'Two' }],
        },
      ],
    },
  });
  expect(messages[2].text).toBe('Two');
  expect(messages[2].parentMessageId).toBe(messages[0].messageId);
});
