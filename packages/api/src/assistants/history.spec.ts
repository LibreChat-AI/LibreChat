import { Constants, FileSources } from 'librechat-data-provider';
import {
  assistantHistoryFiles,
  assistantThreadMessages,
  initializeAssistantHistory,
  startAssistantHistory,
  assistantReplay,
  prepareAssistantHistory,
  resolveAssistantThread,
} from './history';

import { ContentTraversalLimitError } from '../protection/adapters/nested';

const lifecycle = { closed: () => false, discard: jest.fn() };
const user = { id: 'owner', tenantId: 'tenant' };
const input = {
  user,
  parentMessageId: 'answer',
  conversationId: 'chat',
  reset: 'edited',
  legacy: false,
};

describe('Assistants history after deleting a message', () => {
  it('passes ordinary turns through without reading history or writing a tip', async () => {
    const update = jest.fn();
    const deps = { getMessages: jest.fn(), getFiles: jest.fn() };
    const current = { role: 'user', content: 'current' };
    const request = {
      conversationId: 'chat',
      requestedConversation: 'chat',
      parentMessageId: 'answer',
      user: 'owner',
      thread: 'original',
    };
    const history = await prepareAssistantHistory(request, update);
    expect(history.thread).toBe('original');
    const replay = await assistantThreadMessages(
      'assistants',
      2,
      { ...input, reset: history.replay },
      deps,
    );
    expect(replay).toEqual([]);
    const messages = [...replay, current];
    expect(assistantHistoryFiles({ file_ids: ['existing'] })).toEqual(['existing']);
    const init = jest.fn().mockResolvedValue({ thread_id: 'original' });
    const params = {
      openai: {},
      thread_id: history.thread,
      body: { messages, metadata: { user: 'owner', conversationId: 'chat' } },
    };
    await initializeAssistantHistory(init, params, lifecycle);
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0][0]).toBe(params);
    await history.finish('next', 'original');
    expect(update).not.toHaveBeenCalled();
    expect(deps.getFiles).not.toHaveBeenCalled();
    expect(deps.getMessages).not.toHaveBeenCalled();
  });

  it('reserves before creating a replacement thread and leaves the old thread alone on failure', async () => {
    const initialize = jest.fn();
    const reserve = jest.fn().mockRejectedValue(new Error('balance'));
    await expect(startAssistantHistory('edited', initialize, reserve)).rejects.toThrow('balance');
    expect(initialize).not.toHaveBeenCalled();
  });

  it('propagates a replay rejection to the existing controller preflight boundary', async () => {
    const rejection = new ContentTraversalLimitError();
    await expect(
      assistantThreadMessages('assistants', 2, input, {
        getMessages: jest.fn().mockRejectedValue(rejection),
        getFiles: jest.fn(),
      }),
    ).rejects.toBe(rejection);
  });

  it('preserves the missing-thread failure on an ordinary existing conversation', async () => {
    const missing = jest.fn();
    await expect(
      prepareAssistantHistory(
        {
          user: 'owner',
          conversationId: 'chat',
          requestedConversation: 'chat',
          parentMessageId: 'reply',
        },
        jest.fn(),
        missing,
      ),
    ).rejects.toThrow('Missing thread_id');
    expect(missing).toHaveBeenCalledTimes(1);
  });

  it('cleans up a new thread if an empty surviving path disconnects during creation', async () => {
    const init = jest.fn().mockResolvedValue({ thread_id: 'new' });
    const discard = jest.fn().mockResolvedValue(undefined);
    const closed = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    await expect(
      initializeAssistantHistory(
        init,
        {
          openai: {},
          body: { messages: ['current'], metadata: { user: 'owner', conversationId: 'chat' } },
        },
        { replay: 'edited', closed, discard },
      ),
    ).rejects.toThrow('Request closed');
    expect(discard).toHaveBeenCalledWith('new');
  });

  it('appends long rebuilt paths to the same thread in order', async () => {
    const messages = Array.from({ length: 40 }, (_, index) => String(index));
    const init = jest.fn().mockResolvedValue({ thread_id: 'rebuilt' });
    await initializeAssistantHistory(
      init,
      {
        openai: {},
        body: { messages, metadata: { user: 'owner', conversationId: 'chat' } },
      },
      lifecycle,
    );
    expect(init.mock.calls.map(([params]) => params.body.messages)).toEqual(
      messages.map((message) => [message]),
    );
    expect(init.mock.calls.map(([params]) => params.thread_id)).toEqual([
      undefined,
      ...messages.slice(1).map(() => 'rebuilt'),
    ]);
  });

  it('discards only the new thread if replay stops after creation', async () => {
    const init = jest.fn().mockResolvedValue({ thread_id: 'partial' });
    const closed = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const discard = jest.fn().mockResolvedValue(undefined);
    await expect(
      initializeAssistantHistory(
        init,
        {
          openai: {},
          body: {
            messages: ['first', 'second'],
            metadata: { user: 'owner', conversationId: 'chat' },
          },
        },
        { closed, discard },
      ),
    ).rejects.toThrow('Request closed');
    expect(init).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith('partial');
  });

  it.each([true, false])(
    'rebuilds the surviving branch with scoped files (legacy %s)',
    async (legacy) => {
      const getMessages = jest.fn().mockResolvedValue([
        {
          messageId: 'root',
          parentMessageId: Constants.NO_PARENT,
          isCreatedByUser: true,
          text: 'survived',
          files: [{ file_id: 'file1' }, { file_id: 'foreign' }],
        },
        { messageId: 'alternate', parentMessageId: 'root', text: 'other regeneration' },
        { messageId: 'answer', parentMessageId: 'root', text: 'selected reply' },
      ]);
      const getFiles = jest
        .fn()
        .mockResolvedValue([{ file_id: 'file1', source: FileSources.openai }]);
      const history = await assistantReplay({ ...input, legacy }, { getMessages, getFiles });
      expect(getMessages.mock.calls[0][0]).toEqual({ user: 'owner', conversationId: 'chat' });
      expect(getFiles.mock.calls[0][0]).toMatchObject({ user: 'owner', tenantId: 'tenant' });
      expect(history).toEqual([
        {
          role: 'user',
          content: 'survived',
          metadata: { messageId: 'root' },
          ...(legacy
            ? { file_ids: ['file1'] }
            : { attachments: [{ file_id: 'file1', tools: [{ type: 'code_interpreter' }] }] }),
        },
        { role: 'assistant', content: 'selected reply', metadata: { messageId: 'answer' } },
      ]);
    },
  );

  it('keeps assistant-authored prose distinct from an edited or user-authored turn', async () => {
    const getMessages = jest.fn();
    const deps = {
      getMessages,
      getFiles: jest.fn(),
      config: {
        filters: {
          messages: {
            pii: {
              fields: ['text'] as ['text'],
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
            },
          },
        },
      },
    };
    const row = {
      messageId: 'answer',
      parentMessageId: Constants.NO_PARENT,
      text: 'PRIVATE-VALUE',
      isCreatedByUser: false,
    };
    getMessages.mockResolvedValue([row]);
    await expect(assistantReplay(input, deps)).resolves.toHaveLength(1);
    getMessages.mockResolvedValue([{ ...row, isUserSubmitted: true }]);
    await expect(assistantReplay(input, deps)).rejects.toThrow('private value');
    getMessages.mockResolvedValue([{ ...row, isCreatedByUser: true }]);
    await expect(assistantReplay(input, deps)).rejects.toThrow('private value');
  });

  it('replays an owned image as a vision input and skips interrupted replies', async () => {
    const getMessages = jest.fn().mockResolvedValue([
      {
        messageId: 'root',
        parentMessageId: Constants.NO_PARENT,
        text: 'photo',
        isCreatedByUser: true,
        files: [{ file_id: 'image' }],
      },
      { messageId: 'answer', parentMessageId: 'root', text: 'partial', unfinished: true },
    ]);
    const getFiles = jest
      .fn()
      .mockResolvedValue([{ file_id: 'image', type: 'image/png', source: FileSources.openai }]);
    const history = await assistantReplay(input, { getMessages, getFiles });
    expect(history).toHaveLength(1);
    expect(history[0].content).toEqual([
      { type: 'text', text: 'photo' },
      { type: 'image_file', image_file: { file_id: 'image' } },
    ]);
  });

  it('reuses the rebuilt thread for its next turn and starts a fresh thread on a sibling', async () => {
    const request = {
      user: 'owner',
      conversationId: 'chat',
      requestedConversation: 'chat',
      parentMessageId: 'old-parent',
      thread: 'old-thread',
      epoch: 'edited',
    };
    const update = jest.fn().mockResolvedValue(true);
    const first = await prepareAssistantHistory(request, update);
    expect(first.thread).toBeUndefined();
    expect(first.replay).toBe('edited');
    await first.finish('new-answer', 'new-thread');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'publish',
        epoch: 'edited',
        messageId: 'new-answer',
        thread: 'new-thread',
      }),
    );
    const branch = {
      ...request,
      parentMessageId: 'new-answer',
      thread: 'new-thread',
      tip: { messageId: 'new-answer', thread: 'new-thread' },
    };
    const next = await prepareAssistantHistory(branch, update);
    expect(next.thread).toBe('new-thread');
    expect(next.replay).toBeUndefined();
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'claim',
        epoch: 'edited',
        messageId: 'new-answer',
        thread: 'new-thread',
      }),
    );
    expect(
      (await prepareAssistantHistory({ ...branch, parentMessageId: 'sibling' }, update)).thread,
    ).toBeUndefined();
    update.mockResolvedValue(false);
    expect((await prepareAssistantHistory(branch, update)).thread).toBeUndefined();
  });

  it('starts an empty surviving path without consulting the old provider thread', async () => {
    const deps = { getMessages: jest.fn(), getFiles: jest.fn() };
    expect(resolveAssistantThread('chat', input.reset, 'old-thread')).toBeUndefined();
    expect(resolveAssistantThread('chat', undefined, 'live-thread')).toBe('live-thread');
    await expect(
      assistantReplay({ ...input, parentMessageId: String(Constants.NO_PARENT) }, deps),
    ).resolves.toEqual([]);
    await expect(assistantReplay({ ...input, reset: undefined }, deps)).resolves.toEqual([]);
    expect(deps.getMessages).not.toHaveBeenCalled();
  });

  it.each(['missing', 'answer'])(
    'rejects an incomplete or cyclic path ending at %s',
    async (parentMessageId) => {
      const getMessages = jest
        .fn()
        .mockResolvedValue([{ messageId: 'answer', parentMessageId, text: 'partial' }]);
      await expect(assistantReplay(input, { getMessages, getFiles: jest.fn() })).rejects.toThrow(
        'incomplete',
      );
    },
  );

  it('fails when a selected non-root parent has disappeared', async () => {
    await expect(
      assistantReplay(input, { getMessages: jest.fn().mockResolvedValue([]), getFiles: jest.fn() }),
    ).rejects.toThrow('selected branch');
  });
});
