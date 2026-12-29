/** @jest-environment jsdom */
import React, { useMemo } from 'react';
import { StepTypes, ContentTypes } from 'librechat-data-provider';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { Agents, TMessage, ToolRating } from 'librechat-data-provider';
import type { ToolCallGroupExpansionState } from '../parts/ToolCallGroup';
import type { PartProps } from '../partTypes';
import {
  useKeptFocus,
  useReplyMemory,
  ReplyContext,
  ReplyMemoriesProvider,
  createReplyMemories,
} from '../../react/parts/memory';
import {
  applyToolCallCompleted,
  applyToolCallDelta,
  applyToolRating,
} from '../../core/steps/tools';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../react/host';
import { applyPendingAction } from '../../core/pending';
import { initEnglish } from '../../__fixtures__/i18n';
import ApprovalProvider from '../approval/context';
import { ContentParts } from '../ContentParts';

/** How many times each tool card rendered, by its call. */
const mockCards = new Map<string, number>();

/** The real card, with a count of its renders and a place to look for it. */
jest.mock('../Part', () => {
  const { Part: Card } = jest.requireActual<typeof import('../Part')>('../Part');
  return {
    __esModule: true,
    Part: (props: PartProps) => {
      const { part } = props;
      const call = part?.type === 'tool_call' ? part.tool_call : undefined;
      const id = call != null && 'id' in call ? (call.id ?? '') : '';
      mockCards.set(id, (mockCards.get(id) ?? 0) + 1);
      return (
        <div data-testid={`card-${id}`}>
          <Card {...props} />
        </div>
      );
    },
  };
});

beforeAll(initEnglish);
beforeEach(() => mockCards.clear());

const NAMES = ['first', 'second', 'third'];

const step = (index: number): Agents.RunStep => ({
  id: `step-${NAMES[index]}`,
  runId: 'reply',
  index,
  type: StepTypes.TOOL_CALLS,
  usage: null,
  stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: [] },
});

/** The steps a stream takes, through the functions the app applies them with. */
const type = (message: TMessage, index: number, args: string): TMessage =>
  applyToolCallDelta(
    message,
    step(index),
    {
      id: step(index).id,
      delta: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [{ id: NAMES[index], name: `read_${NAMES[index]}`, args }],
      },
    },
    NAMES[index],
    0,
  ) ?? message;

const finish = (message: TMessage, index: number, output: string): TMessage =>
  applyToolCallCompleted(
    message,
    step(index),
    {
      id: step(index).id,
      index,
      tool_call: { id: NAMES[index], name: `read_${NAMES[index]}`, args: '{"id":1}', output },
    },
    0,
  );

const rate = (message: TMessage, index: number, rating: ToolRating): TMessage =>
  applyToolRating(message, step(index), rating, 0) ?? message;

const pause = (message: TMessage, index: number): TMessage =>
  applyPendingAction(message, {
    actionId: 'action',
    streamId: 'chat',
    createdAt: 1,
    payload: {
      type: 'tool_approval',
      action_requests: [
        { tool_call_id: NAMES[index], name: `read_${NAMES[index]}`, arguments: { id: 1 } },
      ],
      review_configs: [
        {
          tool_call_id: NAMES[index],
          action_name: `read_${NAMES[index]}`,
          allowed_decisions: ['approve', 'reject'],
        },
      ],
    },
  });

/** Two calls that are done and a third that still writes its arguments. */
const running = (): TMessage => {
  const empty: TMessage = {
    messageId: 'reply',
    conversationId: 'chat',
    parentMessageId: 'question',
    text: '',
    isCreatedByUser: false,
    content: [],
  };
  const first = finish(type(empty, 0, '{"id":1}'), 0, 'the first result');
  return type(finish(type(first, 1, '{"id":1}'), 1, 'the second result'), 2, '{"id"');
};

const host = createMessagePartsHost();

function Reply({
  message,
  live = true,
  open,
}: {
  message: TMessage;
  live?: boolean;
  open?: Map<string, ToolCallGroupExpansionState>;
}) {
  const kept = useMemo(() => new Map<string, ToolCallGroupExpansionState>(), []);
  return (
    <ApprovalProvider>
      <MessagePartsHostProvider host={host}>
        <ContentParts
          messageId="reply"
          conversationId="chat"
          content={message.content}
          isLast
          isSubmitting={live}
          isLatestMessage
          isCreatedByUser={false}
          showThinking={false}
          foldLiveActivity={false}
          toolGroupExpansionState={open ?? kept}
        />
      </MessagePartsHostProvider>
    </ApprovalProvider>
  );
}

const card = (name: string) => within(screen.getByTestId(`card-${name}`));
const count = (name: string) => mockCards.get(name) ?? 0;
const header = () => screen.getByRole('button', { name: /read_first, read_second, read_third/i });

/** With the real group around the cards: a group stands between a streamed update and its rows. */
describe('tool cards of one group while a run streams', () => {
  it('leaves finished cards alone while another call in their group changes', () => {
    let message = running();
    const { rerender } = render(<Reply message={message} />);
    message = type(message, 2, ':');
    rerender(<Reply message={message} />);
    const before = NAMES.map(count);

    for (const args of ['1', '2', '3']) {
      message = type(message, 2, args);
      rerender(<Reply message={message} />);
    }

    expect(NAMES.map(count)).toEqual([before[0], before[1], before[2] + 3]);
  });

  it('shows the result of a call the moment it finishes, and only draws that card again', () => {
    const message = running();
    const { rerender } = render(<Reply message={message} />);
    rerender(<Reply message={type(message, 2, ':1}')} />);
    const before = NAMES.map(count);

    rerender(<Reply message={finish(message, 2, 'the third result')} />);

    expect(NAMES.map(count)).toEqual([before[0], before[1], before[2] + 1]);
    fireEvent.click(card('third').getAllByRole('button', { expanded: false })[0]);
    expect(card('third').getByText(/the third result/)).toBeInTheDocument();
  });

  it('asks for approval under the call that waits, and takes it away once it ran', () => {
    const message = running();
    const { rerender } = render(<Reply message={message} />);
    rerender(<Reply message={message} />);
    const before = NAMES.map(count);

    const paused = pause(message, 2);
    rerender(<Reply message={paused} />);
    expect(card('third').getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(card('first').queryByRole('button', { name: 'Approve' })).toBeNull();

    rerender(<Reply message={finish(paused, 2, 'the third result')} />);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(NAMES.map(count).slice(0, 2)).toEqual(before.slice(0, 2));
  });

  it('puts a late rating on the finished card it belongs to', () => {
    const message = running();
    const { rerender } = render(<Reply message={message} />);
    rerender(<Reply message={message} />);
    const before = NAMES.map(count);

    const rated = rate(message, 0, { verdict: 'no', probability: 0.2, reason: 'cut_off' });
    rerender(<Reply message={rated} />);

    expect(card('first').getByTestId('doubt-note')).toHaveTextContent(/The result was cut off/);
    expect(screen.getAllByTestId('doubt-note')).toHaveLength(1);
    expect(NAMES.map(count)).toEqual([before[0] + 1, before[1], before[2]]);
  });

  it('keeps an opened card open while the run goes on', () => {
    let message = running();
    const { rerender } = render(<Reply message={message} />);
    fireEvent.click(card('first').getAllByRole('button', { expanded: false })[0]);
    expect(card('first').getByText(/the first result/)).toBeInTheDocument();

    message = finish(type(message, 2, ':1}'), 2, 'the third result');
    rerender(<Reply message={message} />);
    rerender(<Reply message={message} live={false} />);

    expect(card('first').getByText(/the first result/)).toBeInTheDocument();
    expect(header()).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps a closed group closed, and remembers it where the latest render says', () => {
    const message = running();
    const old = new Map<string, ToolCallGroupExpansionState>();
    const latest = new Map<string, ToolCallGroupExpansionState>();
    const { rerender, unmount } = render(<Reply message={message} open={old} />);
    rerender(<Reply message={type(message, 2, ':1')} open={latest} />);
    act(() => header().click());
    expect(header()).toHaveAttribute('aria-expanded', 'false');
    expect(old.size).toBe(0);
    expect([...latest.values()]).toEqual([{ isExpanded: false, userOverride: true }]);

    rerender(<Reply message={finish(message, 2, 'the third result')} open={latest} />);
    expect(header()).toHaveAttribute('aria-expanded', 'false');

    unmount();
    render(<Reply message={message} open={latest} />);
    expect(header()).toHaveAttribute('aria-expanded', 'false');
  });
});

/** A live reply under the placeholder id it streams with. */
function Turn({
  message,
  live = true,
  latest = true,
  messageId = 'question_',
  conversationId = 'chat',
}: {
  message: TMessage;
  live?: boolean;
  latest?: boolean;
  messageId?: string;
  conversationId?: string;
}) {
  return (
    <ApprovalProvider>
      <MessagePartsHostProvider host={host}>
        <ContentParts
          messageId={messageId}
          conversationId={conversationId}
          content={message.content}
          isLast
          isSubmitting={live}
          isLatestMessage={latest}
          isCreatedByUser={false}
          showThinking={false}
        />
      </MessagePartsHostProvider>
    </ApprovalProvider>
  );
}

const summarized = (message: TMessage): TMessage => ({
  ...message,
  content: [
    ...(message.content ?? []),
    {
      type: ContentTypes.ACTIVITY_LABEL,
      [ContentTypes.ACTIVITY_LABEL]: 'Read three files',
      activity_label_type: 'phase',
      activity_start_index: 0,
      activity_end_index: 3,
      activity_count: 3,
      pending: false,
    } as unknown as NonNullable<TMessage['content']>[number],
  ],
});

const phase = () =>
  screen.getByTestId('activity-phase-card').querySelector<HTMLElement>('[data-fold-toggle]')!;
const toggle = (name: string) => card(name).getAllByRole('button')[0];

describe('panels a person opened or closed', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const settle = () => act(() => void jest.advanceTimersByTime(1000));

  it('stays open through an approval, the phase label and the saved reply', () => {
    let message = running();
    const { rerender } = render(<Turn message={message} />);
    fireEvent.click(phase());
    fireEvent.click(toggle('first'));
    toggle('first').focus();

    message = pause(message, 2);
    rerender(<Turn message={message} />);
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('first')).toHaveFocus();

    message = finish(message, 2, 'the third result');
    rerender(<Turn message={message} />);
    settle();
    expect(phase()).toHaveAttribute('aria-expanded', 'true');
    expect(header()).toHaveAttribute('aria-expanded', 'true');

    rerender(<Turn message={summarized(message)} live={false} messageId="saved" />);
    settle();
    expect(phase()).toHaveAttribute('aria-expanded', 'true');
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('first')).toHaveFocus();
  });

  it('keeps an opened call when intermediate thoughts are filtered from the saved reply', () => {
    const saved = finish(running(), 2, 'the third result');
    saved.content?.push({ type: ContentTypes.TEXT, text: 'Here they are.' });
    const live: TMessage = {
      ...saved,
      content: [{ type: ContentTypes.THINK, think: 'Checking' }, ...(saved.content ?? [])],
    };
    const { rerender } = render(<Turn message={live} />);
    fireEvent.click(header());
    fireEvent.click(toggle('first'));
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');

    rerender(<Turn message={saved} live={false} messageId="saved" />);
    settle();
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');
  });

  it('stays closed when closed by hand', () => {
    let message = running();
    const { rerender } = render(<Turn message={message} />);
    fireEvent.click(phase());
    fireEvent.click(header());

    message = pause(message, 2);
    rerender(<Turn message={message} />);
    expect(header()).toHaveAttribute('aria-expanded', 'false');

    message = finish(message, 2, 'the third result');
    rerender(<Turn message={summarized(message)} live={false} messageId="saved" />);
    settle();
    if (phase().getAttribute('aria-expanded') !== 'true') {
      fireEvent.click(phase());
    }
    expect(header()).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps an opened thought open when the reply takes its saved id', () => {
    const message: TMessage = {
      ...running(),
      content: [
        { type: ContentTypes.THINK, think: 'Weighing the files' },
        { type: ContentTypes.TEXT, text: 'Here they are.' },
      ],
    };
    const thought = () => screen.getByRole('button', { name: 'Thoughts' });
    const { rerender } = render(<Turn message={message} conversationId="new" />);
    fireEvent.click(thought());

    rerender(<Turn message={message} live={false} messageId="saved" />);
    expect(thought()).toHaveAttribute('aria-expanded', 'true');

    rerender(<Turn message={message} live={false} messageId="sibling" />);
    expect(thought()).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps focus in a reply box that is built again around it', () => {
    const reply = { memory: createReplyMemories().read('answer'), keyAt: String };
    function Row() {
      return (
        <div ref={useKeptFocus<HTMLDivElement>('row:call')}>
          <textarea aria-label="Reply" />
        </div>
      );
    }
    const page = (grouped: boolean) => (
      <ReplyContext.Provider value={reply}>
        {grouped ? (
          <section>
            <Row />
          </section>
        ) : (
          <Row />
        )}
      </ReplyContext.Provider>
    );
    const view = render(page(false));
    screen.getByRole('textbox', { name: 'Reply' }).focus();

    view.rerender(page(true));

    expect(screen.getByRole('textbox', { name: 'Reply' })).toHaveFocus();
  });

  it('keeps the memory of a text-only reply only for the text it had', () => {
    const text = (value: string): TMessage['content'] => [{ type: ContentTypes.TEXT, text: value }];
    const memoryAfter = (saved: string) => {
      const { result, rerender } = renderHook(
        ({ id, content }) => useReplyMemory(id, 'chat', true, content),
        { initialProps: { id: 'question_', content: text('Here') } },
      );
      const live = result.current;
      rerender({ id: 'saved', content: text(saved) });
      return result.current === live;
    };

    expect(memoryAfter('Here they are.')).toBe(true);
    expect(memoryAfter('Another answer')).toBe(false);
  });

  it.each([true, false])('remembers tool details when saved while away (latest: %s)', (latest) => {
    const message = { ...running(), content: running().content?.slice(0, 1) };
    const parameters = () => card('first').getByRole('button', { name: 'Parameters' });
    const page = (id?: string) => (
      <ReplyMemoriesProvider>
        {id && (
          <Turn
            message={message}
            messageId={id}
            live={id.endsWith('_')}
            latest={id.endsWith('_') || latest}
          />
        )}
      </ReplyMemoriesProvider>
    );
    const { rerender } = render(page('live_'));
    fireEvent.click(phase());
    fireEvent.click(parameters());
    rerender(page());
    rerender(page('live'));
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');
    expect(parameters()).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(parameters());
    rerender(page());
    rerender(page('live'));
    expect(parameters()).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the parameters of a call open when another call joins it in a group', () => {
    const message = { ...running(), content: running().content?.slice(0, 1) };
    const parameters = () => card('first').getByRole('button', { name: 'Parameters' });
    const { rerender } = render(<Turn message={message} />);
    fireEvent.click(phase());
    fireEvent.click(parameters());

    rerender(<Turn message={type(message, 1, '{"id"')} />);
    expect(toggle('first')).toHaveAttribute('aria-expanded', 'true');
    expect(parameters()).toHaveAttribute('aria-expanded', 'true');
  });
});
