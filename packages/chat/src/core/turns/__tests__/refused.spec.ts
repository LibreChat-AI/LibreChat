import { ContentTypes } from 'librechat-data-provider';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import { undoRefusedTurn } from '../refused';

const message = (messageId: string, over: Partial<TMessage> = {}): TMessage => ({
  messageId,
  text: messageId,
  conversationId: 'convo-1',
  parentMessageId: null,
  isCreatedByUser: false,
  ...over,
});

const before = [message('question', { isCreatedByUser: true })];
const user = message('new', { isCreatedByUser: true, text: 'Ship it', quotes: ['a line'] });

const submission = (over: Partial<TSubmission> = {}): TSubmission => ({
  messages: before,
  userMessage: user,
  isTemporary: false,
  conversation: {},
  endpointOption: { endpoint: null },
  ...over,
});

describe('undoRefusedTurn', () => {
  it('gives the box its text, quotes and skills again', () => {
    const { messages, retry, draft } = undoRefusedTurn(submission({ manualSkills: ['notes'] }));
    expect(messages).toBe(before);
    expect(retry).toEqual({ kind: 'send' });
    expect(draft).toMatchObject({ text: 'Ship it', quotes: ['a line'], manualSkills: ['notes'] });
  });

  it('holds a request for an area of a picture whole, away from the box', () => {
    const imageEdit = { fileId: 'picture', shapes: [] } as unknown as TMessage['imageEdit'];
    const { retry, draft } = undoRefusedTurn(
      submission({ userMessage: { ...user, imageEdit, parentMessageId: 'answer' } }),
    );
    expect(draft).toBeUndefined();
    expect(retry).toMatchObject({
      kind: 'area',
      imageEdit,
      parentMessageId: 'answer',
      draft: { text: 'Ship it', quotes: ['a line'] },
    });
  });

  it('gives an edited message back to its editor, not to the box', () => {
    const { retry, draft } = undoRefusedTurn(submission({ editOf: 'question' }));
    expect(retry).toMatchObject({
      kind: 'edit',
      messageId: 'question',
      draft: { text: 'Ship it' },
    });
    expect(draft).toBeUndefined();
  });

  it('leaves a queued message to its row', () => {
    const origin = { conversationId: 'convo-1' };
    const turn = undoRefusedTurn(submission({ queuedMessageOrigin: origin }));
    expect(turn).toEqual({ messages: before });
  });

  it('returns an edited assistant part to its own editor after a refused rerun', () => {
    const answer = message('answer', { parentMessageId: 'question' });
    const turn = undoRefusedTurn(
      submission({
        isRegenerate: true,
        regenerateMessages: [...before, answer],
        initialResponse: answer,
        editedContent: { index: 2, type: ContentTypes.THINK, think: 'Revised reasoning' },
      }),
    );
    expect(turn.retry).toMatchObject({
      kind: 'edit',
      messageId: answer.messageId,
      partIndex: 2,
      draft: { text: 'Revised reasoning' },
    });
  });

  it('keeps the earlier answer when it was to be written again', () => {
    const answer = message('answer', { parentMessageId: 'question' });
    const all = [...before, answer];
    const { messages, retry, draft } = undoRefusedTurn(
      submission({ isRegenerate: true, regenerateMessages: all, initialResponse: answer }),
    );
    expect(messages).toBe(all);
    expect(draft).toBeUndefined();
    expect(retry).toMatchObject({
      kind: 'regenerate',
      target: { messageId: 'answer', parentMessageId: 'question' },
    });
  });
});
