/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { Constants, ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts, ToolCause } from 'librechat-data-provider';
import { initEnglish } from '../../../__fixtures__/i18n';
import { MessageContext } from '../../../react/message';
import ToolCallGroup from '../ToolCallGroup';
import { Part } from '../../Part';

beforeAll(initEnglish);

const call = (
  name: string,
  cause?: ToolCause,
  output = '[]',
  rest: Partial<Agents.ToolCall> & { runStepStatus?: Agents.RunStepClosedStatus } = {},
): TMessageContentParts => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    type: ToolCallTypes.TOOL_CALL,
    id: name,
    name,
    args: '{"query":"invoice"}',
    output,
    progress: 1,
    runStepStatus: 'completed',
    ...(cause && { cause }),
    ...rest,
  },
});
const TRACKER = 'list_comments_mcp_Tracker';

const row = (part: TMessageContentParts) => {
  const { container } = render(
    <MessageContext.Provider value={{ messageId: 'm', conversationId: 'c', isExpanded: false }}>
      <Part part={part} isSubmitting={false} showCursor={false} isCreatedByUser={false} />
    </MessageContext.Provider>,
  );
  return container.querySelector('button')!;
};

describe('the row of a call that gave no result', () => {
  it.each<[string, ToolCause, string, boolean]>([
    [TRACKER, 'empty', '· empty result', false],
    ['file_search', 'empty', '· nothing found', false],
    ['web_search', 'empty', '· nothing found', false],
    [TRACKER, 'unstarted', '· not started', true],
    [TRACKER, 'timeout', '· timed out', true],
    [TRACKER, 'failed', '· failed', true],
    ['web_search', 'failed', '· failed', true],
  ])('says for %s that ended as %s: "%s"', (name, cause, words, failed) => {
    const button = row(call(name, cause));
    expect(button).toHaveTextContent(words);
    const note = screen.getByText(words);
    expect(note.classList.contains('text-status-error')).toBe(failed);
  });

  it.each<[ToolCause, string]>([
    ['empty', 'Ran agent · empty result'],
    ['unstarted', 'Agent failed · not started'],
    ['timeout', 'Agent failed · timed out'],
  ])('says for a subagent that ended as %s: "%s"', (cause, words) => {
    expect(row(call(Constants.SUBAGENT, cause, ''))).toHaveTextContent(words);
  });

  it('stays as it was for a stopped call, an exit code and an older message', () => {
    expect(row(call(TRACKER, 'empty', '', { runStepStatus: 'cancelled' }))).not.toHaveTextContent(
      '·',
    );
    expect(row(call('lookup', 'exit', 'Done'))).not.toHaveTextContent('·');
    expect(row(call('lookup', undefined, '[]'))).not.toHaveTextContent('·');
  });
});

describe('the header above calls that gave no result', () => {
  it('counts the empty ones apart from the ones that failed or never started', () => {
    const parts = [
      call('find', undefined, 'Found it'),
      call('list', 'empty'),
      call('nobody_has', 'unstarted', 'No such tool'),
      call('slow', 'timeout', 'Gave up'),
    ];
    render(
      <ToolCallGroup
        parts={parts.map((part, idx) => ({ part, idx }))}
        isSubmitting={false}
        isLast={false}
        showThinking={false}
        lastContentIdx={parts.length - 1}
        renderPart={() => null}
      />,
    );
    const header = screen.getAllByRole('button', { expanded: false })[0];
    expect(header.getAttribute('aria-label')).toMatch(/ · 2\/4 failed · 1 empty$/);
    expect(header).toHaveTextContent('1 empty');
  });
});
