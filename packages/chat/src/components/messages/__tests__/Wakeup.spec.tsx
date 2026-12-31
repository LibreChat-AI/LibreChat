/**
 * @jest-environment jsdom
 */
import i18next from 'i18next';
import { useAtomValue } from 'jotai';
import { SubagentNotice } from 'librechat-data-provider';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ParentSubagentSummary } from 'librechat-data-provider';
import type { MessagePartsHost, MessagePartsMarkdownProps } from '../../../react/host';
import type { ChatSurface } from '../../../react/subagents/context';
import type { WakeupDisplay } from '../../../core/parts/wakeup';
import { emptyToolCallChrome, MessagePartsHostProvider } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { ChatSurfaceProvider } from '../../../react/subagents/provider';
import { activeSubagentPanel } from '../../../react/subagents/state';
import { initEnglish } from '../../../__fixtures__/i18n';
import Wakeup, { renderWakeup } from '../Wakeup';

let mockChildren = new Map<string, ParentSubagentSummary>();
jest.mock('../../../react/subagents/parents', () => ({
  ...jest.requireActual('../../../react/subagents/parents'),
  useParentSubagents: () => ({ byThreadId: mockChildren }),
}));

beforeAll(initEnglish);
beforeEach(() => {
  mockChildren = new Map();
});

const child: ParentSubagentSummary = {
  threadId: 'thread-1',
  parentMessageId: 'parent-message',
  parentToolCallId: 'tool-call-1',
  subagentType: 'self',
  subagentKind: 'agent',
  origin: 'tool',
  status: 'completed',
  latestTaskId: 'task-1',
  tasks: [{ taskId: 'task-1', status: 'completed', createdAt: '2026-08-30T00:00:00.000Z' }],
  tasksTruncated: false,
  title: 'Subagent: self',
} as ParentSubagentSummary;

const subagentDisplay: WakeupDisplay = {
  kind: 'subagent',
  tasks: [
    {
      taskId: 'task-1',
      status: 'completed',
      result: '## Briefing\nAll clear.',
      threadId: 'thread-1',
      subagentType: 'self',
    },
  ],
};

/** A markdown renderer that marks what it was asked to draw. */
const markdown = jest.fn(({ content }: MessagePartsMarkdownProps) => (
  <div data-testid="markdown">{content}</div>
));

const chrome = {
  ...emptyToolCallChrome(),
  localize: (key: string, values?: Record<string, string | number>) => i18next.t(key, values),
};

/** The card around a header: the header sits in its own line inside it. */
const cardOf = (header: HTMLElement): HTMLElement | null =>
  header.parentElement?.parentElement ?? null;

function SelectionProbe() {
  const selection = useAtomValue(activeSubagentPanel);
  return <div data-testid="selection">{selection == null ? '' : selection.durable?.taskId}</div>;
}

function draw(node: React.ReactNode, host: Partial<MessagePartsHost> = {}) {
  const surface = { claimForeground: () => undefined } as unknown as ChatSurface;
  return render(
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        renderMarkdown: markdown,
        useToolCallChrome: () => chrome,
        ...host,
      })}
    >
      <ChatSurfaceProvider value={surface}>{node}</ChatSurfaceProvider>
    </MessagePartsHostProvider>,
  );
}

beforeEach(() => {
  markdown.mockClear();
});

describe('Wakeup', () => {
  it('explains an edited background task without showing model instructions', () => {
    const display: WakeupDisplay = {
      kind: 'subagent',
      tasks: [
        {
          taskId: 'task-1',
          status: 'error',
          result: SubagentNotice.detached,
          threadId: 'thread-1',
          subagentType: 'self',
        },
      ],
    };
    draw(<Wakeup display={display} />);
    fireEvent.click(screen.getByRole('button', { name: 'Task failed' }));
    expect(screen.getByText(i18next.t('com_ui_subagent_task_edited'))).toBeVisible();
  });

  it('uses a transparent disclosure for the System header', () => {
    draw(<Wakeup display={subagentDisplay} />);
    /** The disclosure variant's own marks: an inset ring and no fill when pressed. */
    expect(screen.getByRole('button', { name: 'Task completed' })).toHaveClass(
      'focus-visible:ring-focus-subtle',
      'focus-visible:ring-offset-0',
    );
  });

  it.each([
    ['subagent', subagentDisplay, 'Task completed'],
    [
      'background tool',
      {
        kind: 'background_tool' as const,
        tasks: [
          {
            taskId: 'bg-wide',
            status: 'completed' as const,
            result: 'wide output '.repeat(200),
            toolName: 'bash_tool',
          },
        ],
      },
      'Background task finished',
    ],
  ])('holds the %s width until its closing body unmounts', (_kind, display, label) => {
    draw(<Wakeup display={display} conversationId="conversation-1" />);

    const header = screen.getByRole('button', { name: label });
    const panel = screen.getByTestId('wakeup-panel');
    const card = cardOf(header);
    expect(card).not.toHaveClass('w-[36rem]');
    expect(panel).toBeEmptyDOMElement();

    fireEvent.click(header);
    expect(card).toHaveClass('w-[36rem]');
    expect(panel).not.toBeEmptyDOMElement();

    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('aria-hidden', 'true');
    expect(panel.firstElementChild).toHaveAttribute('inert');
    expect(card).toHaveClass('w-[36rem]');
    expect(panel).not.toBeEmptyDOMElement();

    fireEvent.transitionEnd(panel.firstElementChild!);
    expect(card).toHaveClass('w-[36rem]');
    expect(panel).not.toBeEmptyDOMElement();

    fireEvent.click(header);
    fireEvent.transitionEnd(panel);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(card).toHaveClass('w-[36rem]');
    expect(panel).not.toBeEmptyDOMElement();

    fireEvent.click(header);
    fireEvent.transitionEnd(panel);
    expect(card).not.toHaveClass('w-[36rem]');
    expect(panel).toBeEmptyDOMElement();
  });

  it('renders a collapsible subagent completion card with the result and panel affordance', () => {
    mockChildren = new Map([['thread-1', child]]);
    draw(
      <>
        <Wakeup display={subagentDisplay} conversationId="conversation-1" />
        <SelectionProbe />
      </>,
    );

    const header = screen.getByRole('button', { name: 'Task completed' });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('markdown')).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');

    expect(screen.getByTestId('markdown')).toHaveTextContent('Briefing');
    expect(markdown.mock.calls[0][0]).toMatchObject({ variant: 'lite', codeExecution: false });
    expect(screen.getByText('The agent continued with this result.')).toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'View activity' }));
    expect(screen.getByTestId('selection')).toHaveTextContent('task-1');
  });

  it('keeps the panel affordance for a thread omitted from the bounded index', () => {
    draw(
      <>
        <Wakeup
          display={{
            kind: 'subagent',
            tasks: [
              {
                taskId: 'task-9',
                status: 'completed',
                result: 'ok',
                threadId: 'thread-9',
                subagentType: 'self',
              },
            ],
          }}
          conversationId="conversation-1"
        />
        <SelectionProbe />
      </>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Task completed' }));
    fireEvent.click(screen.getByRole('button', { name: 'View activity' }));
    expect(screen.getByTestId('selection')).toHaveTextContent('task-9');
  });

  it('offers no panel affordance outside a chat surface', () => {
    render(
      <MessagePartsHostProvider host={createMessagePartsHost({ renderMarkdown: markdown })}>
        <Wakeup display={subagentDisplay} conversationId="conversation-1" />
      </MessagePartsHostProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Task completed' }));
    expect(screen.getByTestId('markdown')).toHaveTextContent('Briefing');
    expect(screen.queryByRole('button', { name: 'View activity' })).not.toBeInTheDocument();
  });

  it('renders a failed background tool batch with per-task statuses and no panel affordance', () => {
    draw(
      <Wakeup
        display={{
          kind: 'background_tool',
          tasks: [
            {
              taskId: 'bg-1',
              status: 'completed',
              result: 'ok',
              toolCallId: 'call-1',
              toolName: 'web_search',
            },
            {
              taskId: 'bg-2',
              status: 'error',
              result: 'boom',
              toolCallId: 'call-2',
              toolName: 'execute_code',
            },
          ],
        }}
        conversationId="conversation-1"
      />,
    );

    const header = screen.getByRole('button', { name: '2 background tasks finished' });
    fireEvent.click(header);
    const cards = screen.getAllByTestId('background-task-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('Completed');
    expect(cards[1]).toHaveTextContent('Failed');
    expect(screen.getByText('Error')).toHaveClass('text-status-error');
    expect(screen.queryByTestId('markdown')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View activity' })).not.toBeInTheDocument();
  });

  it('draws the tool icons the batch ran, with the MCP server icon the host configured', () => {
    draw(
      <Wakeup
        display={{
          kind: 'background_tool',
          tasks: [
            {
              taskId: 'bg-mcp',
              status: 'completed',
              result: 'Found 3 documents.',
              toolCallId: 'call-mcp',
              toolName: 'search_repository_mcp_Docs',
            },
          ],
        }}
      />,
      {
        useToolCallChrome: () => ({
          ...chrome,
          mcpServerNames: ['Docs'],
          mcpIconUrl: (name) => (name === 'Docs' ? 'https://example.com/docs.png' : undefined),
        }),
      },
    );
    const header = screen.getByRole('button', { name: 'Background task finished' });
    expect(header.querySelector('img[src="https://example.com/docs.png"]')).not.toBeNull();
  });

  it('shows a cancelled background result as a warning with its task details', () => {
    draw(
      <Wakeup
        display={{
          kind: 'background_tool',
          tasks: [
            {
              taskId: 'bg-cancelled',
              status: 'cancelled',
              result: 'The task was stopped.',
              toolCallId: 'call-cancelled',
              toolName: 'bash_tool',
            },
          ],
        }}
      />,
    );
    const header = screen.getByRole('button', { name: 'Background task cancelled' });
    expect(header.querySelector('[role="status"]')).toHaveClass('text-text-warning');
    fireEvent.click(header);
    expect(screen.getByTestId('background-task-card')).toHaveTextContent('Cancelled');
    expect(screen.getByTestId('background-task-card')).toHaveTextContent('The task was stopped.');
  });

  it('shows the originating MCP tool and its server separately', () => {
    draw(
      <Wakeup
        display={{
          kind: 'background_tool',
          tasks: [
            {
              taskId: 'bg-mcp',
              status: 'completed',
              result: 'Found 3 documents.',
              toolCallId: 'call-mcp',
              toolName: 'search_repository_mcp_Docs',
            },
          ],
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Background task finished' }));
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('search_repository')).toBeInTheDocument();
    expect(within(card).getByText('Docs')).toBeInTheDocument();
    expect(card).toHaveTextContent('Found 3 documents.');
  });

  it('renders the code completion as tool output rather than prose or host-internal JSON', () => {
    const output = 'stdout:\nchecked at=2026-09-27T00:11:09Z\n{"checks":[]}\n[exit code: 0]';
    draw(
      <Wakeup
        display={{
          kind: 'background_tool',
          tasks: [
            {
              taskId: 'bg-1',
              status: 'completed',
              result: output,
              toolCallId: 'call-1',
              toolName: 'bash_tool',
            },
          ],
        }}
      />,
    );

    const header = screen.getByRole('button', { name: 'Background task finished' });
    expect(cardOf(header)).not.toHaveClass('w-[36rem]');
    fireEvent.click(header);
    expect(cardOf(header)).toHaveClass('w-[36rem]');

    const card = screen.getByTestId('background-task-card');
    expect(card).toHaveTextContent('Code');
    expect(card).toHaveTextContent('Completed');
    expect(screen.getByText('Output')).toBeInTheDocument();
    expect(card.textContent).toContain('{\n  "checks": []\n}');
    expect(screen.queryByText('The agent continued with this result.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('markdown')).not.toBeInTheDocument();
  });

  it('is what renderWakeup draws', () => {
    draw(renderWakeup({ display: subagentDisplay }));
    expect(screen.getByRole('button', { name: 'Task completed' })).toBeInTheDocument();
  });
});
