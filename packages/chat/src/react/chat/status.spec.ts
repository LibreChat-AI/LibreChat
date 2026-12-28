import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import { getChatStatus, getErrorText } from './status';

const answer = (type: ErrorTypes): TMessage => ({
  messageId: 'response-1',
  conversationId: 'convo-1',
  parentMessageId: 'user-1',
  isCreatedByUser: false,
  text: '',
  content: [
    { type: ContentTypes.TEXT, text: 'It is 21 degrees.' },
    { type: ContentTypes.ERROR, error: JSON.stringify({ type }) },
  ],
});

describe('getChatStatus', () => {
  it('is an error after a turn that failed', () => {
    const failed = answer(ErrorTypes.A2A_TASK_FAILED);
    expect(getChatStatus(false, failed)).toBe('error');
    expect(getErrorText(failed)).toContain(ErrorTypes.A2A_TASK_FAILED);
  });

  it('is ready after a complete answer with a note below it', () => {
    const revised = answer(ErrorTypes.A2A_ANSWER_REVISED);
    expect(getChatStatus(false, revised)).toBe('ready');
    expect(getErrorText(revised)).not.toContain(ErrorTypes.A2A_ANSWER_REVISED);
  });
});
