/**
 * @jest-environment jsdom
 */
import React from 'react';
import { ContentTypes } from 'librechat-data-provider';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ParentSubagentSummary, SubagentDigest, TMessage } from 'librechat-data-provider';
import type { BackgroundTaskView } from '../../../core/parts/background';
import BackgroundTaskCard, { taskOutcome, endedTaskDurationMs } from '../BackgroundTaskCard';
import { createReplyMemories, ReplyContext } from '../../../react/parts/memory';
import { MessageContext, useMessageContext } from '../../../react/message';
import { ToolDisclosureKeyContext } from '../../../react/parts/disclosure';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import SubagentProgress from '../SubagentProgress';

beforeAll(initEnglish);

jest.mock('../../../core/parts/toolLabels', () => ({
  ...jest.requireActual('../../../core/parts/toolLabels'),
  getToolDisplayLabel: (name: string) =>
    (({ bash_tool: 'Code', read_file: 'Read File' }) as Record<string, string>)[name] ?? name,
}));

jest.mock('../ToolIcon', () => ({
  __esModule: true,
  default: ({ type }: { type: string }) => <span data-testid="tool-icon">{type}</span>,
  getToolIconType: (name: string) => name,
}));

const output = JSON.stringify({
  background_task_id: 'task-1',
  subagent_thread_id: 'thread-1',
  tool: 'subagent',
  subagent_type: 'agent_reviewer',
  status: 'running',
  message: 'Running in the background. background_task_id: task-1',
});

const dispatch: TMessage = {
  messageId: 'parent-turn',
  parentMessageId: null,
  conversationId: 'convo-1',
  isCreatedByUser: false,
  model: 'agent_lia',
  sender: 'Lia',
  text: '',
  content: [
    {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id: 'call-1',
        name: 'subagent',
        args: JSON.stringify({
          intent: 'Asking the reviewer to restate its findings',
          description: 'A long brief the card never shows.',
          subagent_type: 'agent_reviewer',
          run_in_background: true,
        }),
        output,
        subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_reviewer' },
      },
    },
  ],
};

const agents = {
  agent_reviewer: { id: 'agent_reviewer', name: 'PR Reviewer' },
  agent_lia: { id: 'agent_lia', name: 'Lia' },
};

function renderCard(task: BackgroundTaskView, messages: TMessage[] = [dispatch]) {
  const host = createMessagesHost({
    useGetMessages: () => () => messages,
    useAgentsMap: () => agents as never,
    renderMessageIcon: ({ agent }) => <span data-testid="avatar">{agent?.name ?? 'none'}</span>,
  });
  const parts = createMessagePartsHost({ useMessage: () => useMessageContext() });
  return render(
    <MessagePartsHostProvider host={parts}>
      <MessagesHostProvider host={host}>
        <MessageContext.Provider
          value={{ messageId: 'poll-turn', conversationId: 'convo-1', isExpanded: true }}
        >
          <BackgroundTaskCard task={task} />
        </MessageContext.Provider>
      </MessagesHostProvider>
    </MessagePartsHostProvider>,
  );
}

describe('BackgroundTaskCard subagent header', () => {
  it('names the child by its agent and shows the dispatching intent, never the brief or ids', () => {
    renderCard({
      taskId: 'task-1',
      toolName: 'subagent',
      status: 'claimed',
      subagentType: 'agent_reviewer',
      threadId: 'thread-1',
    });
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByTitle('PR Reviewer')).toHaveTextContent('PR Reviewer');
    expect(within(card).getByTestId('avatar')).toHaveTextContent('PR Reviewer');
    expect(
      within(card).getByText('Asking the reviewer to restate its findings'),
    ).toBeInTheDocument();
    expect(within(card).getByText('Result claimed')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('Finished');
    expect(card).not.toHaveTextContent('agent_reviewer');
    expect(card).not.toHaveTextContent('task-1');
    expect(card).not.toHaveTextContent('A long brief');
  });

  it('shows the intent of the call that started the polled task on a continued thread', () => {
    const continuation: TMessage = {
      ...dispatch,
      messageId: 'parent-turn-2',
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'call-2',
            name: 'subagent',
            args: JSON.stringify({
              intent: 'Asking the reviewer to check the follow-up fix',
              description: 'Continue.',
              subagent_type: 'agent_reviewer',
              run_in_background: true,
            }),
            output: output.replace(/task-1/g, 'task-2'),
            subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_reviewer' },
          },
        },
      ],
    };
    const task: BackgroundTaskView = {
      taskId: 'task-2',
      toolName: 'subagent',
      status: 'claimed',
      subagentType: 'agent_reviewer',
      threadId: 'thread-1',
    };
    renderCard(task, [dispatch, continuation]);
    const card = screen.getByTestId('background-task-card');
    expect(
      within(card).getByText('Asking the reviewer to check the follow-up fix'),
    ).toBeInTheDocument();
    expect(card).not.toHaveTextContent('restate its findings');
    expect(within(card).getByTitle('PR Reviewer')).toBeInTheDocument();
  });

  it('shows no task line when the polled task has no loaded dispatch, even if its thread does', () => {
    renderCard({
      taskId: 'task-9',
      toolName: 'subagent',
      status: 'claimed',
      subagentType: 'agent_reviewer',
      threadId: 'thread-1',
    });
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByTitle('PR Reviewer')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('restate its findings');
  });

  it('falls back to the generic subagent name and no task line when the dispatch is not loaded', () => {
    renderCard(
      {
        taskId: 'task-1',
        toolName: 'subagent',
        status: 'failed',
        subagentType: 'agent_unknown',
        threadId: 'thread-1',
      },
      [],
    );
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('Subagent')).toBeInTheDocument();
    expect(within(card).getByText('Failed')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('agent_unknown');
  });
});

describe('parent index task records', () => {
  const child = (status: ParentSubagentSummary['status']): ParentSubagentSummary => ({
    threadId: 'thread-1',
    parentMessageId: 'parent-turn',
    subagentType: 'agent_reviewer',
    subagentKind: 'agent',
    title: 'PR Reviewer',
    origin: 'tool',
    status,
    tasks: [
      {
        taskId: 'task-1',
        status,
        startedAt: '2026-11-23T10:00:00.000Z',
        createdAt: '2026-11-23T10:02:05.000Z',
      },
    ],
    tasksTruncated: false,
  });

  it('reads a claimed task as the outcome its index record carries, and claimed without one', () => {
    expect(taskOutcome('claimed', child('failed'), 'task-1')).toBe('failed');
    expect(taskOutcome('claimed', child('cancelled'), 'task-1')).toBe('cancelled');
    expect(taskOutcome('claimed', child('completed'), 'task-1')).toBe('completed');
    expect(taskOutcome('claimed', child('running'), 'task-1')).toBe('claimed');
    expect(taskOutcome('claimed', child('completed'), 'task-2')).toBe('claimed');
    expect(taskOutcome('claimed', undefined, 'task-1')).toBe('claimed');
    expect(taskOutcome('failed', child('completed'), 'task-1')).toBe('failed');
  });

  it('measures an ended task from its dispatch to its end record', () => {
    expect(endedTaskDurationMs(child('completed'), 'task-1')).toBe(125_000);
  });

  it('reports nothing while running, for another task, or without a dispatch time', () => {
    expect(endedTaskDurationMs(child('running'), 'task-1')).toBeUndefined();
    expect(endedTaskDurationMs(child('completed'), 'task-2')).toBeUndefined();
    const legacy = child('completed');
    delete legacy.tasks[0].startedAt;
    expect(endedTaskDurationMs(legacy, 'task-1')).toBeUndefined();
    expect(endedTaskDurationMs(undefined, 'task-1')).toBeUndefined();
  });
});

describe('SubagentProgress timeline', () => {
  const finished: SubagentDigest = {
    turns: 17,
    tools: 30,
    errors: 0,
    nodes: [
      {
        path: '1-10',
        kind: 'range',
        status: 'ok',
        ms: 92_000,
        summary: 'bash_tool ×9, read_file ×4 +3 more',
        folded: true,
      },
      {
        path: '15',
        kind: 'turn',
        status: 'ok',
        ms: 1_900,
        summary: 'github, bash_tool ×2',
        label: 'Fetching a sample pull request',
        folded: true,
      },
      { path: '16', kind: 'turn', status: 'ok', ms: 1_400, summary: 'bash_tool', folded: true },
      { path: '17', kind: 'turn', status: 'ok', ms: 6_100 },
      { path: '17.1', kind: 'text', status: 'ok', ms: 6_100, chars: 1284 },
    ],
  };

  it('reads each step as a sentence, tallies folded ranges, and marks the finish', () => {
    render(<SubagentProgress digest={finished} settled />);
    const progress = screen.getByTestId('subagent-progress');
    expect(progress).toHaveTextContent('30 tool calls');
    expect(progress).toHaveTextContent('across 17 steps');
    expect(progress).not.toHaveTextContent(/\d+ failed/);
    const rows = within(progress).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent('Steps 1–10');
    expect(rows[0]).toHaveTextContent('+3 more');
    expect(within(rows[0]).getByText('9')).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('Fetching a sample pull request');
    expect(rows[1]).toHaveTextContent('+2 more');
    expect(rows[2]).toHaveTextContent('Code');
    expect(rows[3]).toHaveTextContent('Wrote the reply');
    expect(rows[3]).toHaveTextContent('1,284 characters');
    const finish = within(rows[3]).getByRole('img', { name: 'Completed' });
    expect(finish).toHaveClass('bg-status-success');
    const earlier = within(rows[2]).getByRole('img', { name: 'Completed' });
    expect(earlier).not.toHaveClass('bg-status-success');
  });

  it('scales each duration bar to the longest step at its level', () => {
    const { container } = render(<SubagentProgress digest={finished} settled />);
    const widths = Array.from(
      container.querySelectorAll<HTMLElement>('li > div > span[aria-hidden] > span[style]'),
    ).map((bar) => bar.style.width);
    expect(widths[0]).toBe('100%');
    expect(Number.parseFloat(widths[3])).toBeCloseTo((6_100 / 92_000) * 100, 3);
    expect(Number.parseFloat(widths[2])).toBe(2.5);
  });

  it('shows a running call and a thinking phase without marking a finish', () => {
    render(
      <SubagentProgress
        digest={{
          turns: 3,
          tools: 3,
          errors: 1,
          phase: 'thinking',
          nodes: [
            { path: '2', kind: 'turn', status: 'error', ms: 900, summary: 'github', folded: true },
            { path: '3', kind: 'turn', status: 'ok', ms: 4_000 },
            {
              path: '3.1',
              kind: 'tool',
              status: 'ok',
              name: 'read_file',
              label: 'Reading the diff',
              ms: 4_000,
            },
          ],
        }}
      />,
    );
    const progress = screen.getByTestId('subagent-progress');
    expect(progress).toHaveTextContent('1 failed');
    const rows = within(progress).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Failed');
    expect(rows[1]).toHaveTextContent('Reading the diff');
    expect(within(rows[1]).getByRole('img')).not.toHaveClass('bg-status-success');
    expect(rows[2]).toHaveTextContent('Thinking');
    expect(within(rows[2]).getByRole('img', { name: 'Running' })).toBeInTheDocument();
  });

  it('nests a nested subagent run beneath the call that started it', () => {
    render(
      <SubagentProgress
        digest={{
          turns: 1,
          tools: 2,
          errors: 0,
          nodes: [
            { path: '1', kind: 'turn', status: 'running', ms: 3_000 },
            {
              path: '1.1',
              kind: 'tool',
              status: 'running',
              name: 'subagent',
              label: 'Asking a helper',
              ms: 3_000,
              summary: '1 turn, 1 tool',
            },
            { path: '1.1.1', kind: 'turn', status: 'running', ms: 2_000 },
            {
              path: '1.1.1.1',
              kind: 'tool',
              status: 'running',
              name: 'bash_tool',
              label: 'Listing files',
              ms: 2_000,
            },
          ],
        }}
      />,
    );
    const lists = screen.getAllByRole('list');
    expect(lists).toHaveLength(2);
    expect(lists[0]).toHaveTextContent('Asking a helper');
    expect(lists[0]).toHaveTextContent('Turns 1 · Tool calls 1');
    expect(lists[1]).toHaveTextContent('Listing files');
  });
});

it('opens the error details of one task of a list at a time', () => {
  const reply = { memory: createReplyMemories().read('answer'), keyAt: String };
  const failure = 'Error: [search] tool call failed: unavailable';
  const task = (taskId: string): BackgroundTaskView => ({
    taskId,
    toolName: 'bash_tool',
    status: 'failed',
    error: failure,
  });
  render(
    <MessagePartsHostProvider host={createMessagePartsHost()}>
      <ReplyContext.Provider value={reply}>
        <ToolDisclosureKeyContext.Provider value="call">
          <BackgroundTaskCard task={task('task-1')} />
          <BackgroundTaskCard task={task('task-2')} />
        </ToolDisclosureKeyContext.Provider>
      </ReplyContext.Provider>
    </MessagePartsHostProvider>,
  );
  fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]);
  expect(screen.getAllByText(failure)).toHaveLength(1);
});
