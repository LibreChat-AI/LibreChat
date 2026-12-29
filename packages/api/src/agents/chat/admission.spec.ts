import { ContentTypes } from 'librechat-data-provider';
import type { SubmissionChecker } from '~/agents/hooks/submission';
import type { SessionStart } from '~/agents/hooks/source';
import type { NotedMessage } from '~/agents/hooks/start';
import type { ChatTurnOrigin } from './origin';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { admitChatTurn, pluginNoteFields } from './admission';
import { setPluginHookSource } from '~/agents/hooks/source';
import { restoreChatTurnOrigin } from './origin';
import { readChatTurnState } from './state';

const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>();
const turn = { text: 'hello', conversationId: 'chat-1', isNew: false };
const claimSessionStart = jest.fn(async () => false);
const addPluginNotes = jest.fn(async () => true);
const saveStartNotes = jest.fn(async () => {});
const deps = { claimSessionStart, saveStartNotes, addPluginNotes };
const startSession = jest.fn(async ({ isDue }: SessionStart) =>
  (await isDue()) ? [{ plugin: 's', text: 'start' }] : [],
);

function request(origin?: Partial<ChatTurnOrigin>, body: Record<string, unknown> = {}) {
  const req = { body, user: { id: 'user-1' } };
  if (origin) {
    restoreChatTurnOrigin(req, { kind: 'user', ...origin } as ChatTurnOrigin);
  }
  return req;
}

beforeEach(() => {
  jest.clearAllMocks();
  checker.mockReset();
  checker.mockResolvedValue({ ok: true, context: [{ plugin: 'a', text: 'note' }] });
  setPluginHookSource({
    hasHooks: () => true,
    register: () => 0,
    checkSubmission: checker,
    submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
  });
});
afterEach(() => setPluginHookSource(undefined));

describe('admitChatTurn', () => {
  it('keeps what plugins added for the run', async () => {
    const req = request();
    await admitChatTurn(req, turn, deps);
    expect(readChatTurnState(req).pluginContext).toEqual([{ plugin: 'a', text: 'note' }]);
    expect(await pluginNoteFields(req)).toEqual({
      pluginContext: [{ plugin: 'a', text: 'note' }],
    });
    expect(await pluginNoteFields(req, { isEdited: true })).toEqual({});
    expect(await pluginNoteFields(req, { isCompaction: true })).toEqual({});
    expect(await pluginNoteFields(request())).toEqual({});
  });

  it('throws what the sender is told', async () => {
    checker.mockResolvedValue({ ok: false, code: 'prompt_refused', plugin: 'a', reason: 'no' });
    const refused = admitChatTurn(request(), turn, deps);
    await expect(refused).rejects.toBeInstanceOf(SubmissionRefusedError);
    await expect(refused).rejects.toMatchObject({ status: 400, body: { reason: 'no' } });
  });

  it.each(['schedule', 'event', 'queued'] as const)(
    'asks for a message of the kind %s, where nobody can choose to send it anyway',
    async (kind) => {
      await admitChatTurn(request({ kind }, { sendUnchecked: true }), turn, deps);
      expect(checker.mock.calls[0][0]).toMatchObject({ canAsk: false, sendUnchecked: false });
    },
  );

  it('passes on that a person chose to send', async () => {
    await admitChatTurn(request(undefined, { sendUnchecked: true }), turn, deps);
    expect(checker.mock.calls[0][0]).toMatchObject({ canAsk: true, sendUnchecked: true });
  });

  it.each([
    ['the report of a background task', { kind: 'event', delivery: { agentCompletion: {} } }],
    ['another try of a schedule', { kind: 'schedule', schedule: { retryConversationId: 'c' } }],
  ])('does not ask for %s', async (_, origin) => {
    await admitChatTurn(request(origin as unknown as ChatTurnOrigin), turn, deps);
    expect(checker).not.toHaveBeenCalled();
  });

  it.each([
    ['a chat that is made shorter', { compact: true }],
    ['an answer that was changed', { editedContent: { index: 0, type: 'text', text: 'Hi' } }],
  ])('does not ask for %s', async (_, body) => {
    await admitChatTurn(request(undefined, body), turn, deps);
    expect(checker).not.toHaveBeenCalled();
  });

  it.each([
    ['goes on with an answer', { isContinued: true }],
    ['has an empty change', { isContinued: true, editedContent: '' }],
    ['has zero as its change', { editedContent: 0 }],
  ])('asks for the message of a turn that %s', async (_, body) => {
    await admitChatTurn(request(undefined, body), turn, deps);
    expect(checker.mock.calls[0][0]).toMatchObject({ prompt: 'hello' });
  });

  it('shows the quotes in front of the text, as the model gets them', async () => {
    await admitChatTurn(request(undefined, { quotes: ['one', ' '] }), turn, deps);
    expect(checker.mock.calls[0][0]).toMatchObject({ prompt: '> one\n\nhello' });
  });

  it('asks for a message without text too', async () => {
    await admitChatTurn(request(), { ...turn, text: '' }, deps);
    expect(checker.mock.calls[0][0]).toMatchObject({ prompt: '' });
  });

  it('does not ask again for a message read when it was queued', async () => {
    const pluginContext = [{ plugin: 'b', text: 'from the queue' }];
    const req = request({ kind: 'queued', delivery: { pluginContext } } as never);
    await admitChatTurn(req, turn, deps);
    expect(checker).not.toHaveBeenCalled();
    expect(readChatTurnState(req).pluginContext).toEqual(pluginContext);
  });

  it('asks again where only the sender says that it was read', async () => {
    await admitChatTurn(
      request({ kind: 'user', delivery: { pluginContext: [] } } as never),
      turn,
      deps,
    );
    expect(checker).toHaveBeenCalledTimes(1);
  });

  describe('tells plugins that a chat starts', () => {
    const start = { plugin: 's', text: 'start', isStart: true };
    const note = { plugin: 'a', text: 'note' };

    beforeEach(() => {
      setPluginHookSource({
        hasHooks: () => true,
        register: () => 0,
        checkSubmission: checker,
        submissionPlugins: () => ({ limitMs: 5_000, unanswered: [], onGuardFailure: undefined }),
        startSession,
        startsSessions: () => true,
      });
    });

    it('with its first message, and asks no database', async () => {
      const req = request();
      await admitChatTurn(req, { ...turn, isNew: true }, deps);
      expect(readChatTurnState(req).pluginContext).toEqual([start, note]);
      expect(claimSessionStart).not.toHaveBeenCalled();
      expect(saveStartNotes).not.toHaveBeenCalled();
    });

    it('with the first message of a copy, and only once', async () => {
      claimSessionStart.mockResolvedValueOnce(true);
      const [first, second] = [request(), request()];
      await admitChatTurn(first, turn, deps);
      await admitChatTurn(second, turn, deps);
      expect(claimSessionStart).toHaveBeenCalledWith('user-1', 'chat-1');
      expect(saveStartNotes.mock.calls).toEqual([['user-1', 'chat-1', [start]]]);
      expect(readChatTurnState(first).pluginContext).toEqual([start, note]);
      expect(readChatTurnState(second).pluginContext).toEqual([note]);
    });

    it('not with a message that is refused', async () => {
      checker.mockResolvedValue({ ok: false, code: 'prompt_refused', plugin: 'a', reason: 'no' });
      await expect(admitChatTurn(request(), { ...turn, isNew: true }, deps)).rejects.toThrow();
      expect(startSession).not.toHaveBeenCalled();
    });

    it('not when the chat is only made shorter', async () => {
      await admitChatTurn(request(undefined, { compact: true }), turn, deps);
      expect(startSession).not.toHaveBeenCalled();
    });

    it('with a message that waited in the queue', async () => {
      claimSessionStart.mockResolvedValueOnce(true);
      const req = request({ kind: 'queued', delivery: { pluginContext: [note] } } as never);
      await admitChatTurn(req, turn, deps);
      expect(readChatTurnState(req).pluginContext).toEqual([start, note]);
    });

    it('with an answer that is changed, whose question keeps what they say', async () => {
      claimSessionStart.mockResolvedValueOnce(true);
      const editedContent = { index: 0, type: 'text', text: 'Hi' };
      const req = request(undefined, { editedContent, overrideParentMessageId: 'question' });
      await admitChatTurn(req, turn, deps);
      expect(addPluginNotes).toHaveBeenCalledWith({
        user: 'user-1',
        conversationId: 'chat-1',
        messageId: 'question',
        notes: [start],
      });
      expect(readChatTurnState(req).pluginContext).toBeUndefined();
    });

    describe('and keeps what they said', () => {
      const findStartNotes = jest.fn(async () => [start]);
      const read = async (history: NotedMessage[]) => {
        const req = request();
        await admitChatTurn(req, turn, deps);
        return pluginNoteFields(req, {}, { history, findStartNotes });
      };

      it('in a branch that lost it', async () => {
        const { pluginContext } = await read([{ pluginContext: [note] }, {}]);
        expect(pluginContext).toEqual([start, note]);
      });

      it('in a chat whose summary covers it', async () => {
        const summarized = (retainedFromMessageId: string): NotedMessage[] => [
          { messageId: 'first', pluginContext: [start] },
          { messageId: 'second' },
          {
            messageId: 'third',
            content: [
              {
                type: ContentTypes.SUMMARY,
                content: [{ type: ContentTypes.TEXT, text: 'So far' }],
                coverage: { retainedFromMessageId },
                boundary: { messageId: 'step', contentIndex: 0 },
              },
            ],
          },
        ];
        expect(await read(summarized('second'))).toEqual({ pluginContext: [start, note] });
        expect(await read(summarized('first'))).toEqual({ pluginContext: [note] });
      });

      it('only once', async () => {
        expect(await read([{ pluginContext: [start, note] }, {}])).toEqual({
          pluginContext: [note],
        });
        expect(findStartNotes).not.toHaveBeenCalled();
      });

      it('and reads nothing where no plugin has such a hook', async () => {
        setPluginHookSource({ hasHooks: () => true, register: () => 0 });
        expect(await read([])).toEqual({});
        expect(findStartNotes).not.toHaveBeenCalled();
      });
    });

    it('and goes on when that fails', async () => {
      startSession.mockRejectedValueOnce(new Error('down'));
      const req = request();
      await admitChatTurn(req, { ...turn, isNew: true }, deps);
      expect(readChatTurnState(req).pluginContext).toEqual([note]);
    });
  });
});
