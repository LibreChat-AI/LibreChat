/** @jest-environment jsdom */
import React from 'react';
import { render } from '@testing-library/react';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { PartProps } from '../partTypes';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../react/host';
import { initEnglish } from '../../__fixtures__/i18n';
import { ContentParts } from '../ContentParts';

/** How many times each tool card rendered, by its call. */
const mockCards = new Map<string, number>();

jest.mock('../Part', () => ({
  __esModule: true,
  Part: ({ part }: Pick<PartProps, 'part'>) => {
    const id = part?.type === 'tool_call' ? (part.tool_call as { id?: string }).id : undefined;
    if (id != null) {
      mockCards.set(id, (mockCards.get(id) ?? 0) + 1);
    }
    return <div data-testid={`card-${id}`} />;
  },
}));

beforeAll(initEnglish);
beforeEach(() => mockCards.clear());

const tool = (id: string, output = 'done') =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name: 'search',
      args: '{}',
      output,
      progress: output ? 1 : 0.1,
    },
  }) as TMessageContentParts;

const host = createMessagePartsHost();

function Reply({ content }: { content: TMessageContentParts[] }) {
  return (
    <MessagePartsHostProvider host={host}>
      <ContentParts
        messageId="reply"
        conversationId="chat"
        content={content}
        isLast
        isSubmitting
        isLatestMessage
        isCreatedByUser={false}
        showThinking={false}
        foldLiveActivity={false}
      />
    </MessagePartsHostProvider>
  );
}

/** With the real group around the cards: a group stands between a streamed update and its rows. */
describe('tool cards of one group while a run streams', () => {
  it('leaves a finished card alone while another call in its group changes', () => {
    const settled = [tool('first'), tool('second')];
    const { rerender, getByTestId } = render(<Reply content={[...settled, tool('third', '')]} />);
    rerender(<Reply content={[...settled, tool('third', 'a')]} />);
    expect(getByTestId('card-first')).toBeInTheDocument();
    const before = mockCards.get('first');
    const running = mockCards.get('third') ?? 0;

    for (const output of ['a b', 'a b c', 'a b c d']) {
      rerender(<Reply content={[...settled, tool('third', output)]} />);
    }

    expect(mockCards.get('third')).toBe(running + 3);
    expect(mockCards.get('first')).toBe(before);
  });
});
