import type { SubmissionChecker } from '~/agents/hooks/submission';
import type { ChatTurnOrigin } from './origin';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { admitChatTurn, pluginNoteFields } from './admission';
import { setPluginHookSource } from '~/agents/hooks/source';
import { restoreChatTurnOrigin } from './origin';
import { readChatTurnState } from './state';

const checker = jest.fn<ReturnType<SubmissionChecker>, Parameters<SubmissionChecker>>();
const turn = { text: 'hello', conversationId: 'chat-1' };

function request(origin?: Partial<ChatTurnOrigin>, body: Record<string, unknown> = {}) {
  const req = { body, user: { id: 'user-1' } };
  if (origin) {
    restoreChatTurnOrigin(req, { kind: 'user', ...origin } as ChatTurnOrigin);
  }
  return req;
}

beforeEach(() => {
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
    await admitChatTurn(req, turn);
    expect(readChatTurnState(req).pluginContext).toEqual([{ plugin: 'a', text: 'note' }]);
    expect(pluginNoteFields(req)).toEqual({ pluginContext: [{ plugin: 'a', text: 'note' }] });
    expect(pluginNoteFields(req, { isEdited: true })).toEqual({});
    expect(pluginNoteFields(req, { isCompaction: true })).toEqual({});
    expect(pluginNoteFields(request())).toEqual({});
  });

  it('throws what the sender is told', async () => {
    checker.mockResolvedValue({ ok: false, code: 'prompt_refused', plugin: 'a', reason: 'no' });
    const refused = admitChatTurn(request(), turn);
    await expect(refused).rejects.toBeInstanceOf(SubmissionRefusedError);
    await expect(refused).rejects.toMatchObject({ status: 400, body: { reason: 'no' } });
  });

  it.each(['schedule', 'event', 'queued'] as const)(
    'asks for a message of the kind %s, where nobody can choose to send it anyway',
    async (kind) => {
      await admitChatTurn(request({ kind }, { sendUnchecked: true }), turn);
      expect(checker.mock.calls[0][0]).toMatchObject({ canAsk: false, sendUnchecked: false });
    },
  );

  it('passes on that a person chose to send', async () => {
    await admitChatTurn(request(undefined, { sendUnchecked: true }), turn);
    expect(checker.mock.calls[0][0]).toMatchObject({ canAsk: true, sendUnchecked: true });
  });

  it.each([
    ['the report of a background task', { kind: 'event', delivery: { agentCompletion: {} } }],
    ['another try of a schedule', { kind: 'schedule', schedule: { retryConversationId: 'c' } }],
  ])('does not ask for %s', async (_, origin) => {
    await admitChatTurn(request(origin as unknown as ChatTurnOrigin), turn);
    expect(checker).not.toHaveBeenCalled();
  });

  it.each([
    ['a chat that is made shorter', { compact: true }],
    ['an answer that was changed', { editedContent: { index: 0, type: 'text', text: 'Hi' } }],
  ])('does not ask for %s', async (_, body) => {
    await admitChatTurn(request(undefined, body), turn);
    expect(checker).not.toHaveBeenCalled();
  });

  it.each([
    ['goes on with an answer', { isContinued: true }],
    ['has an empty change', { isContinued: true, editedContent: '' }],
    ['has zero as its change', { editedContent: 0 }],
  ])('asks for the message of a turn that %s', async (_, body) => {
    await admitChatTurn(request(undefined, body), turn);
    expect(checker.mock.calls[0][0]).toMatchObject({ prompt: 'hello' });
  });

  it('shows the quotes in front of the text, as the model gets them', async () => {
    await admitChatTurn(request(undefined, { quotes: ['one', ' '] }), turn);
    expect(checker.mock.calls[0][0]).toMatchObject({ prompt: '> one\n\nhello' });
  });

  it('does not ask again for a message read when it was queued', async () => {
    const pluginContext = [{ plugin: 'b', text: 'from the queue' }];
    const req = request({ kind: 'queued', delivery: { pluginContext } } as never);
    await admitChatTurn(req, turn);
    expect(checker).not.toHaveBeenCalled();
    expect(readChatTurnState(req).pluginContext).toEqual(pluginContext);
  });

  it('asks again where only the sender says that it was read', async () => {
    await admitChatTurn(request({ kind: 'user', delivery: { pluginContext: [] } } as never), turn);
    expect(checker).toHaveBeenCalledTimes(1);
  });
});
