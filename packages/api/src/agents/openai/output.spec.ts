import type { Response } from 'express';
import type { OpenAIResponseContext } from './types';
import { createChatCompletionOutput, handleChatStorageError } from './output';
import { ChatStorageError } from './stored';

type Storage = Parameters<typeof createChatCompletionOutput>[0]['storage'];

const base = { requestId: 'chatcmpl-result', created: 10, model: 'agent' };
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

function session(streaming: boolean, store: boolean, context: OpenAIResponseContext = base) {
  const writer = {
    headersSent: streaming,
    write: jest.fn(() => true),
    end: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };
  const storage = {
    reserveChatPublication: jest.fn(async () => null),
    renewChatPublication: jest.fn(),
    acknowledgeChatPublication: jest.fn(),
    reconcileChatPublication: jest.fn(),
    saveMessage: jest.fn<Promise<unknown>, Parameters<Storage['saveMessage']>>(),
    saveConvo: jest.fn(),
  };
  const res = writer as unknown as Response;
  const output = createChatCompletionOutput({
    request: { store, model: context.model, messages: [{ role: 'user', content: 'input' }] },
    req: { user: { id: 'owner' } },
    context,
    conversationId: 'conversation',
    streaming,
    signal: new AbortController().signal,
    writer: res,
    storage,
  });
  output.text('visible');
  output.reasoning('summary');
  return { writer, res, storage, output };
}

it('hands the stream the MCP servers its first chunk already named', () => {
  const mcp = [{ agentId: 'agent', server: 'warehouse', status: 'mcp_unavailable' as const }];
  expect(session(true, false, { ...base, mcp }).output.tracker?.namedMCP).toBe(mcp);
});

it.each([false, true])(
  'preserves stateless output without a storage write (streaming %s)',
  async (streaming) => {
    const { output, storage, writer } = session(streaming, false);
    const completion = await output.complete(usage, 'stop');
    expect(storage.reserveChatPublication).not.toHaveBeenCalled();
    if (streaming) {
      expect(completion).toBeUndefined();
      expect(writer.write).toHaveBeenCalledTimes(2);
      expect(writer.write.mock.calls.flat().join('')).toContain('summary');
    } else {
      expect(completion?.choices[0].message).toEqual({
        role: 'assistant',
        content: 'visible',
        reasoning: 'summary',
      });
      expect(completion?.usage).toEqual(usage);
      expect(writer.write).not.toHaveBeenCalled();
    }
  },
);

it('says why an answer ended early', async () => {
  const completion = await session(false, false).output.complete(usage, 'length');
  expect(completion?.choices[0].finish_reason).toBe('length');
});

it.each([false, true])(
  'does not acknowledge an unavailable storage reservation (streaming %s)',
  async (streaming) => {
    const { output, storage, writer, res } = session(streaming, true);
    const failure = await output.complete(usage, 'stop').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatStorageError);
    expect(storage.reserveChatPublication).toHaveBeenCalledWith(
      'owner',
      'conversation',
      false,
      1,
      {},
    );
    expect(storage.saveConvo).not.toHaveBeenCalled();
    expect(storage.acknowledgeChatPublication).not.toHaveBeenCalled();
    const fallback = jest.fn();
    handleChatStorageError(failure, res, fallback);
    expect(fallback).not.toHaveBeenCalled();
    if (streaming) {
      expect(writer.write).toHaveBeenLastCalledWith(
        expect.stringContaining('"code":"chat_storage_unavailable"'),
      );
      expect(writer.end).toHaveBeenCalledTimes(1);
    } else {
      expect(writer.status).toHaveBeenCalledWith(503);
      expect(writer.json).toHaveBeenCalledWith({
        error: expect.objectContaining({ code: 'chat_storage_unavailable' }),
      });
    }
    handleChatStorageError(new Error('provider failure'), res, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
  },
);

it('has no question to store for a completion that is not stored', () => {
  expect(session(true, false).output.ask).toBeUndefined();
});

it.each([
  ['stored', undefined],
  ['left to the end of the run', new Error('no database')],
])('tells open pages of a run whose question was %s', async (_outcome, failure) => {
  const { output, storage } = session(true, true);
  const tracked: Promise<unknown>[] = [];
  const execution = {
    signal: new AbortController().signal,
    track: <T>(write: Promise<T>) => {
      tracked.push(write);
      return write;
    },
    openAnswer: jest.fn(),
    announceChat: jest.fn(async () => {}),
  };
  const held = { target: 'chat', token: 'ticket', fresh: true, messageRefs: ['row'] };
  storage.reserveChatPublication.mockResolvedValue(held as never);
  storage.renewChatPublication.mockResolvedValue(true);
  storage.saveMessage.mockImplementation(async (_context, fields) => ({ ...fields, _id: 'row' }));
  storage.saveConvo.mockResolvedValue({ conversationId: 'conversation' });
  if (failure) storage.saveMessage.mockRejectedValue(failure);
  const messages = [{ role: 'user' as const, content: 'input' }];
  output.ask?.(execution, messages);
  output.ask?.(execution, messages);
  await Promise.all(tracked);
  expect(tracked).toHaveLength(1);
  expect(storage.reserveChatPublication).toHaveBeenCalledTimes(1);
  expect(execution.announceChat).toHaveBeenCalledTimes(1);
});
