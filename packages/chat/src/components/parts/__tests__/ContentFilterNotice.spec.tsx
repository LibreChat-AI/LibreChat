/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { ContentTypes, EModelEndpoint, ErrorTypes } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import useGenerationsByLatest from '../../../react/messages/generations';
import { initEnglish } from '../../../__fixtures__/i18n';
import ContentFilterNotice from '../ContentFilterNotice';

beforeAll(initEnglish);

const reply = (overrides: Partial<TMessage> = {}): TMessage =>
  ({
    messageId: 'response-1',
    isCreatedByUser: false,
    text: 'Partial answer',
    ...overrides,
  }) as TMessage;

describe('ContentFilterNotice', () => {
  it.each(['content_filter', 'content_filtered', 'SAFETY', 'RECITATION', 'refusal'])(
    'shows the notice when finish_reason is %s',
    (finish_reason) => {
      render(<ContentFilterNotice message={reply({ finish_reason })} />);

      expect(screen.getByRole('alert')).toHaveTextContent(
        'This response was stopped by a content filter.',
      );
    },
  );

  it.each([
    ['normal stop', reply({ finish_reason: 'stop' })],
    ['length limit', reply({ finish_reason: 'length' })],
    ['no finish reason', reply()],
    ['user message', reply({ isCreatedByUser: true, finish_reason: 'content_filter' })],
    ['error message', reply({ error: true, finish_reason: 'content_filter' })],
    [
      'message with an existing refusal error part',
      reply({
        finish_reason: 'content_filter',
        content: [
          {
            type: ContentTypes.ERROR,
            [ContentTypes.ERROR]: JSON.stringify({ type: ErrorTypes.REFUSAL }),
          },
        ],
      }),
    ],
  ])('renders nothing for %s', (_label, message) => {
    const { container } = render(<ContentFilterNotice message={message} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('withholds Continue when a reply ended due to a content filter', () => {
    const filtered = useGenerationsByLatest({
      endpoint: EModelEndpoint.openAI,
      messageId: 'response-1',
      latestMessageId: 'response-1',
      finish_reason: 'content_filter',
      isSubmitting: false,
    });
    const truncated = useGenerationsByLatest({
      endpoint: EModelEndpoint.openAI,
      messageId: 'response-1',
      latestMessageId: 'response-1',
      finish_reason: 'length',
      isSubmitting: false,
    });

    expect(filtered.continueSupported).toBe(false);
    expect(truncated.continueSupported).toBe(true);
  });
});
