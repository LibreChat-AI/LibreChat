/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ChatSurface } from '../../../react/subagents/context';
import { MessagePartsHostProvider, emptyToolCallChrome } from '../../../react/host';
import { MessageContext, useMessageContext } from '../../../react/message';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { ChatSurfaceProvider } from '../../../react/subagents/provider';
import { initEnglish } from '../../../__fixtures__/i18n';
import BackgroundTaskCall from '../BackgroundTaskCall';

beforeAll(initEnglish);

jest.mock('../../../react/parts/useProgress', () => ({
  __esModule: true,
  default: (progress: number) => progress,
}));

jest.mock('../../../core/parts/toolLabels', () => ({
  ...jest.requireActual('../../../core/parts/toolLabels'),
  getToolDisplayLabel: (name: string) =>
    (({ bash_tool: 'Code', web_search: 'Web Search' }) as Record<string, string>)[name] ?? name,
}));

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({
    phase,
    inProgressText,
    finishedText,
    onClick,
    hasInput,
    isExpanded,
  }: {
    phase: string;
    inProgressText: string;
    finishedText: string;
    onClick: () => void;
    hasInput: boolean;
    isExpanded: boolean;
  }) => (
    <button
      type="button"
      data-testid="task-header"
      data-phase={phase}
      aria-expanded={isExpanded}
      disabled={!hasInput}
      onClick={onClick}
    >
      {phase === 'running' ? inProgressText : finishedText}
    </button>
  ),
}));

jest.mock('../ToolIcon', () => ({
  __esModule: true,
  default: ({ type }: { type: string }) => <span data-testid="tool-icon">{type}</span>,
  getToolIconType: (name: string) => name,
  getMCPServerName: () => '',
}));

jest.mock('../OutputRenderer', () => ({
  __esModule: true,
  default: ({ text, copyText }: { text: string; copyText?: string }) => (
    <pre data-testid="task-output" data-copy-text={copyText}>
      {text}
    </pre>
  ),
}));

jest.mock('../ToolCallInfo', () => ({
  __esModule: true,
  default: ({ input, output }: { input: string; output?: string }) => (
    <div data-testid="tool-call-info" data-input={input} data-output={output} />
  ),
}));

/** A host whose attachment slot draws what the app's does: the files, then the embedded app views. */
const host = createMessagePartsHost({
  useMessage: () => useMessageContext(),
  useToolCallChrome: () => ({
    ...emptyToolCallChrome(),
    renderAttachments: (attachments) => (
      <>
        <div data-testid="task-attachments" />
        <div data-testid="task-app-views" data-count={attachments.length} />
      </>
    ),
  }),
});

function Host({ children }: { children: React.ReactNode }): React.ReactElement {
  return <MessagePartsHostProvider host={host}>{children}</MessagePartsHostProvider>;
}

const completed = {
  background_task_id: 'bg-1',
  tool: 'bash_tool',
  status: 'completed',
  result: 'stdout:\nchecked at=2026-09-27T00:11:09Z\n{"checks":[]}\n[exit code: 0]',
};

function renderCall(
  output: string,
  props: Partial<React.ComponentProps<typeof BackgroundTaskCall>> = {},
) {
  return render(
    <Host>
      <BackgroundTaskCall
        args={'{"background_task_id":"bg-1"}'}
        output={output}
        isSubmitting={false}
        initialProgress={1}
        {...props}
      />
    </Host>,
  );
}

describe('BackgroundTaskCall', () => {
  it('renders App attachments once on a standalone card and leaves grouped cards to their parent', () => {
    const attachments = [{ type: 'ui_resources' }] as NonNullable<
      React.ComponentProps<typeof BackgroundTaskCall>['attachments']
    >;
    const { rerender } = renderCall(JSON.stringify(completed), { attachments });
    expect(screen.getByTestId('task-app-views')).toHaveAttribute('data-count', '1');

    rerender(
      <Host>
        <BackgroundTaskCall
          args={'{"background_task_id":"bg-1"}'}
          output={JSON.stringify(completed)}
          isSubmitting={false}
          attachments={attachments}
          hideAttachments
        />
      </Host>,
    );
    expect(screen.queryByTestId('task-app-views')).not.toBeInTheDocument();
  });

  it("draws the package's file rows when the host's chrome names no attachment renderer", () => {
    const bare = createMessagePartsHost({
      useMessage: () => useMessageContext(),
      useToolCallChrome: () => ({ ...emptyToolCallChrome(), renderAttachments: undefined }),
    });
    const attachments = [
      { type: 'text/csv', file_id: 'log', filename: 'log.csv', filepath: '/files/log.csv' },
    ] as NonNullable<React.ComponentProps<typeof BackgroundTaskCall>['attachments']>;
    render(
      <MessagePartsHostProvider host={bare}>
        <BackgroundTaskCall
          args={'{"background_task_id":"bg-1"}'}
          output={JSON.stringify(completed)}
          isSubmitting={false}
          initialProgress={1}
          attachments={attachments}
        />
      </MessagePartsHostProvider>,
    );
    expect(screen.getByRole('button', { name: 'log.csv' })).toBeInTheDocument();
  });

  it('presents a completed code task as a native result without leaking its JSON envelope', () => {
    renderCall(JSON.stringify(completed));
    const header = screen.getByTestId('task-header');
    expect(header).toHaveTextContent('Checked background tasks');
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('task-output')).not.toBeInTheDocument();

    fireEvent.click(header);
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('Code')).toBeInTheDocument();
    expect(within(card).getByText('Completed')).toBeInTheDocument();
    expect(within(card).getByTestId('tool-icon')).toHaveTextContent('bash_tool');
    expect(within(card).getByTestId('task-output')).toHaveTextContent('checked at=2026-09-27');
    expect(within(card).getByTestId('task-output').textContent).toContain('{\n  "checks": []\n}');
    expect(within(card).getByTestId('task-output')).toHaveAttribute(
      'data-copy-text',
      completed.result,
    );
    expect(screen.getByTestId('tool-call-info')).not.toHaveAttribute('data-output');
    expect(screen.queryByText(/"background_task_id"/)).not.toBeInTheDocument();
  });

  it('renders an empty list as an empty state and warns when discovery is incomplete', () => {
    renderCall(JSON.stringify({ tasks: [], outstanding: 0, partial: true, warning: 'Try again.' }));
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'failed');
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.getByText('No background tasks yet')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Some background results may not be shown. Check again later.',
    );
    expect(screen.queryByText('Try again.')).not.toBeInTheDocument();
  });

  it('distinguishes a running task from a finished result pending automatic delivery', () => {
    renderCall(
      JSON.stringify({
        tasks: [
          { background_task_id: 'bg-1', tool: 'web_search', status: 'running' },
          {
            background_task_id: 'bg-2',
            tool: 'bash_tool',
            status: 'completed',
            delivery: 'pending',
            result_available: true,
          },
        ],
        outstanding: 2,
      }),
      { args: '{}' },
    );
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.getByRole('list', { name: 'Background tasks' })).toHaveAttribute('tabindex', '0');
    const [running, pending] = screen.getAllByTestId('background-task-card');
    expect(within(running).getByText('Web Search')).toBeInTheDocument();
    expect(within(running).getByText('Running')).toBeInTheDocument();
    expect(within(pending).getByText('Result pending')).toBeInTheDocument();
    expect(within(pending).getByText('Result available on request')).toBeInTheDocument();
    expect(within(pending).queryByText('No output returned')).toBeNull();
  });

  it('shows an error with a failed task outcome and its actual error text', () => {
    renderCall(
      JSON.stringify({ ...completed, status: 'error', result: undefined, error: 'Disk full' }),
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'failed');
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Disk full')).toBeInTheDocument();
  });

  it('shows accepted subagent controls as queued while preserving the control id in raw details', () => {
    renderCall(
      JSON.stringify({
        background_task_id: 'bg-1',
        tool: 'subagent',
        subagent_type: 'researcher',
        status: 'accepted',
        control_id: 'control-42',
      }),
    );
    fireEvent.click(screen.getByTestId('task-header'));
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('Control queued')).toBeInTheDocument();
    expect(within(card).getByText('researcher')).toBeInTheDocument();
    expect(within(card).queryByText('Completed')).toBeNull();
    expect(screen.queryByText(/control-42/)).not.toBeInTheDocument();
  });

  it('keeps an already-claimed subagent result out of the available-on-request state', () => {
    renderCall(
      JSON.stringify({
        background_task_id: 'bg-1',
        tool: 'subagent',
        subagent_type: 'researcher',
        status: 'claimed',
        result_available: true,
        result_claimed: true,
      }),
    );
    fireEvent.click(screen.getByTestId('task-header'));
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('Result claimed')).toBeInTheDocument();
    expect(within(card).queryByText('Finished')).toBeNull();
    expect(within(card).queryByText('Result available on request')).toBeNull();
  });

  it('marks an interrupted subagent poll as failed even when the poll run step succeeded', () => {
    renderCall(
      JSON.stringify({
        background_task_id: 'bg-1',
        tool: 'subagent',
        status: 'interrupted',
        error: 'Server restarted before completion.',
      }),
      { runStepStatus: 'completed' },
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'failed');
    fireEvent.click(screen.getByTestId('task-header'));
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('Interrupted')).toBeInTheDocument();
    expect(within(card).getByText('Server restarted before completion.')).toBeInTheDocument();
  });

  it.each([
    ['invalid', 'Invalid background-task request. Check the task ID or control arguments.'],
    ['rejected', 'The request was rejected. Check raw details before trying again.'],
    [
      'unavailable',
      'Task or control temporarily unavailable. Check again; do not assume the task stopped or its result will not arrive.',
    ],
    ['not_found', 'No background task with that ID was found in this conversation.'],
    [
      'outcome_unknown',
      "The task's outcome is unknown. Inspect the target system before repeating an action.",
    ],
    [
      'result_unavailable',
      'The result is temporarily unavailable. Check again later; do not automatically repeat a mutating action.',
    ],
  ])(
    'announces a %s warning notice as a failed check even if the tool step succeeded',
    (status, label) => {
      const hostMessage = 'Host advice in English, for the agent only.';
      const { container } = renderCall(JSON.stringify({ status, message: hostMessage }), {
        runStepStatus: 'completed',
      });
      expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'failed');
      expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(label);
      fireEvent.click(screen.getByTestId('task-header'));
      expect(screen.getAllByText(label).length).toBeGreaterThan(1);
      expect(screen.queryByText(hostMessage)).not.toBeInTheDocument();
    },
  );

  it('localizes guidance without promising that a running task or pending result has finished', () => {
    const note =
      'Still running outside this turn; its result will arrive as a new turn when it finishes.';
    const message =
      'Automatic completion delivery is enabled for this subagent task. Continue independent work if available; otherwise end this turn and the host will resume you when the task finishes. Do not repeatedly poll an unchanged running task. Use check_background_task only for explicit status or control, or as a fallback if automatic delivery is unavailable.';
    renderCall(
      JSON.stringify({
        tasks: [{ background_task_id: 'bg-1', tool: 'subagent', status: 'running', note, message }],
        message,
      }),
    );
    fireEvent.click(screen.getByTestId('task-header'));
    expect(
      screen.getByText('Still running outside this turn. Its result may arrive as a new turn.'),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(
        'This subagent will automatically resume the agent when it finishes; there is no need to poll it repeatedly.',
      ),
    ).toHaveLength(2);
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('shows unknown host prose only inside raw task details, while preserving tool result text', () => {
    const note = 'Advice from a later server version.';
    const raw = JSON.stringify({
      background_task_id: 'bg-1',
      tool: 'bash_tool',
      status: 'completed',
      result: 'Tool-created output remains visible in its own language.',
      note,
    });
    renderCall(raw);
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.getByText('More information in raw task details.')).toBeInTheDocument();
    expect(
      screen.getByText('Tool-created output remains visible in its own language.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    const details = screen.getByText('Raw task details').closest('details');
    if (details == null) {
      throw new Error('Task details disclosure is missing');
    }
    details.open = true;
    fireEvent(details, new Event('toggle', { bubbles: true }));
    expect(screen.getAllByTestId('task-output')).toHaveLength(2);
    expect(screen.getAllByTestId('task-output')[1]).toHaveTextContent(note);
  });

  it('shows control notices as localized text and preserves unfamiliar responses as raw output', () => {
    const { rerender } = renderCall(
      JSON.stringify({
        status: 'delivery_scheduled',
        background_task_id: 'bg-1',
        message: 'This result will arrive in a new turn.',
      }),
    );
    fireEvent.click(screen.getByTestId('task-header'));
    expect(
      screen.getAllByText(
        'Result assigned to another poll or automatic delivery. It may still arrive as a new turn.',
      ).length,
    ).toBeGreaterThan(1);
    expect(screen.queryByText('This result will arrive in a new turn.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tool-call-info')).not.toHaveAttribute('data-output');

    const raw = '{"status":"unexpected","result":"preserve this"}';
    rerender(
      <Host>
        <BackgroundTaskCall args="{}" output={raw} isSubmitting={false} initialProgress={1} />
      </Host>,
    );
    expect(screen.getByTestId('tool-call-info')).toHaveAttribute('data-output', raw);
  });

  it('reveals the exact control receipt only when raw details are opened', () => {
    const output = JSON.stringify({
      status: 'accepted',
      background_task_id: 'bg-1',
      control_id: 'control-42',
      message: 'The control request was queued.',
    });
    renderCall(output);
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.queryByText(/control-42/)).not.toBeInTheDocument();

    const details = screen.getByText('Raw task details').closest('details');
    expect(details).not.toBeNull();
    if (details == null) {
      throw new Error('Task details disclosure is missing');
    }
    details.open = true;
    fireEvent(details, new Event('toggle', { bubbles: true }));
    expect(screen.getByTestId('task-output')).toHaveTextContent('control-42');
  });

  it('announces stable progress across intent deltas, then the settled intent once', () => {
    const firstArgs = '{"intent":"Checking the backgr';
    const finalArgs = '{"intent":"Checking the background task","background_task_id":"bg-1"}';
    const { container, rerender } = renderCall('', {
      args: firstArgs,
      isSubmitting: true,
      initialProgress: 0.1,
    });
    const announcement = container.querySelector('[aria-live="polite"]');
    expect(announcement).toHaveClass('sr-only');
    expect(announcement).toHaveAttribute('aria-atomic', 'true');
    expect(announcement).toHaveTextContent('Checking background tasks');
    rerender(
      <Host>
        <BackgroundTaskCall args={finalArgs} output="" isSubmitting={true} initialProgress={0.1} />
      </Host>,
    );
    expect(announcement).toHaveTextContent('Checking background tasks');
    rerender(
      <Host>
        <BackgroundTaskCall
          args={finalArgs}
          output={JSON.stringify(completed)}
          isSubmitting={false}
          initialProgress={1}
          runStepStatus="completed"
        />
      </Host>,
    );
    expect(announcement).toHaveTextContent('Checking the background task');
  });

  it.each([
    [
      'delivery_scheduled',
      'Result assigned to another poll or automatic delivery. It may still arrive as a new turn.',
    ],
    [
      'result_persisting',
      'The result is being saved or recovered. Check again shortly; do not rerun the task.',
    ],
  ])('announces %s as a pending state rather than a task failure', (status, label) => {
    const { container } = renderCall(
      JSON.stringify({ status, message: 'Untranslated backend status message.' }),
      { runStepStatus: 'completed' },
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'completed');
    expect(screen.getByTestId('task-header')).toHaveTextContent(label);
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(label);
  });

  it.each([
    ['failed', 'Failed: Background tasks'],
    ['cancelled', 'Cancelled'],
  ])('announces an explicit %s tool-run status ahead of benign output', (runStepStatus, label) => {
    const { container } = renderCall(
      JSON.stringify({ status: 'delivery_scheduled', message: 'The result will arrive later.' }),
      { runStepStatus: runStepStatus as 'failed' | 'cancelled' },
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', runStepStatus);
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(label);
    expect(container.querySelector('[aria-live="polite"]')).not.toHaveTextContent(
      'Result assigned to another poll or automatic delivery. It may still arrive as a new turn.',
    );
  });

  it('announces cancellation rather than a successful check when a result is discarded', () => {
    const { container } = renderCall(
      JSON.stringify({ status: 'cancelled', message: 'Discarded the result.' }),
      {
        runStepStatus: 'completed',
      },
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'cancelled');
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(
      'Finished result discarded. It will not arrive as a new turn.',
    );
  });

  it('keeps the row in progress while a poll streams and updates it after settlement', () => {
    const { rerender } = renderCall('', { isSubmitting: true, initialProgress: 0.1 });
    expect(screen.getByTestId('task-header')).toHaveAttribute('data-phase', 'running');
    fireEvent.click(screen.getByTestId('task-header'));
    rerender(
      <Host>
        <BackgroundTaskCall
          args={'{"background_task_id":"bg-1"}'}
          output={JSON.stringify(completed)}
          isSubmitting={false}
          initialProgress={1}
          runStepStatus="completed"
        />
      </Host>,
    );
    expect(screen.getByTestId('task-header')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('task-header').parentElement?.nextElementSibling).toHaveAttribute(
      'data-expanded',
      'true',
    );
    expect(screen.getByTestId('task-output')).toHaveTextContent('checked at=2026-09-27');
  });

  const runningReviewer = {
    background_task_id: 'task-reviewer',
    subagent_thread_id: 'thread-reviewer',
    tool: 'subagent',
    subagent_type: 'pr-reviewer',
    status: 'running',
    progress: 0,
    next_check_s: 30,
    message:
      'This subagent resumes you automatically when it finishes, so there is no need to check again. If you do, wait next_check_s and pass since: activity.cursor.',
    activity: {
      turns: 9,
      tools: 9,
      errors: 1,
      active: '9.1',
      cursor: '8.1',
      nodes: [
        {
          path: '1-3',
          kind: 'range',
          status: 'error',
          ms: 9_000,
          summary: 'bash_tool ×2, read_file',
          errors: 1,
          folded: true,
        },
        { path: '8', kind: 'turn', status: 'ok', ms: 400, summary: 'read_file', folded: true },
        { path: '9', kind: 'turn', status: 'running', ms: 42_000 },
        {
          path: '9.1',
          kind: 'tool',
          status: 'running',
          name: 'bash_tool',
          label: 'Running the jest suite',
          ms: 42_000,
        },
      ],
    },
  };

  it('renders a running subagent as a timeline with its open step listed call by call', () => {
    renderCall(JSON.stringify(runningReviewer));
    fireEvent.click(screen.getByTestId('task-header'));
    const card = screen.getByTestId('background-task-card');
    expect(within(card).getByText('pr-reviewer')).toBeInTheDocument();
    const progress = screen.getByTestId('subagent-progress');
    expect(within(progress).getByText('9 tool calls')).toBeInTheDocument();
    expect(within(progress).getByText('1 failed')).toBeInTheDocument();
    const rows = within(progress).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Steps 1–3');
    expect(within(rows[0]).getByText('Code')).toBeInTheDocument();
    expect(within(rows[0]).getByText('2')).toBeInTheDocument();
    expect(within(rows[0]).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('read_file');
    expect(rows[2]).toHaveTextContent('Running the jest suite');
    expect(progress.querySelector('details')).toBeNull();
    expect(within(progress).getAllByRole('img', { name: 'Running' })).toHaveLength(1);
    expect(
      within(screen.getByTestId('background-task-card')).getByText(
        'This subagent will automatically resume the agent when it finishes; there is no need to poll it repeatedly.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View activity' })).toBeNull();
  });

  it('drops a malformed progress digest without losing the task card', () => {
    renderCall(
      JSON.stringify({
        ...runningReviewer,
        activity: { turns: 1, tools: 1, errors: 0, nodes: [{ path: '../../x', kind: 'tool' }] },
      }),
    );
    fireEvent.click(screen.getByTestId('task-header'));
    expect(screen.getByTestId('background-task-card')).toBeInTheDocument();
    expect(screen.queryByTestId('subagent-progress')).toBeNull();
  });

  it('opens the subagent activity panel for the polled child thread', () => {
    const claimForeground = jest.fn();
    const surface = { claimForeground } as unknown as ChatSurface;
    render(
      <Host>
        <ChatSurfaceProvider value={surface}>
          <MessageContext.Provider
            value={{ messageId: 'parent-message', conversationId: 'convo-1', isExpanded: true }}
          >
            <BackgroundTaskCall
              args={'{"background_task_id":"task-reviewer"}'}
              output={JSON.stringify(runningReviewer)}
              isSubmitting={false}
              initialProgress={1}
            />
          </MessageContext.Provider>
        </ChatSurfaceProvider>
      </Host>,
    );
    fireEvent.click(screen.getByTestId('task-header'));
    const open = screen.getByRole('button', { name: 'View activity' });
    expect(open).toHaveAttribute('data-subagent-tool-call', 'wakeup:thread-reviewer');
    fireEvent.click(open);
    expect(claimForeground).toHaveBeenCalledTimes(1);
  });
});
