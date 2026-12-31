/**
 * @jest-environment jsdom
 */
import React, { useContext } from 'react';
import { createPortal } from 'react-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Tools, Constants, ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { StoredContentPart, TAttachment, TMessageContentParts } from 'librechat-data-provider';
import type { LiveAskPauses } from '../../../react/parts/ask';
import type { ToolCallGroupProps } from '../ToolCallGroup';
import {
  LoneGroupContext,
  SoleToolContext,
  RecoveredContext,
  useToolAutoExpand,
  GeneratedToolLabelContext,
} from '../../../react/parts/disclosure';
import { scheduleMessageContentLayoutReconcile } from '../../../react/messages/messageLayout';
import { MessagePartsHostProvider, emptyToolCallChrome } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { AskAnswerHostProvider } from '../../../react/parts/ask';
import { FailedRevealContext, useFailedReveal } from '../reveal';
import { initEnglish } from '../../../__fixtures__/i18n';
import PackageToolCallGroup from '../ToolCallGroup';
import { HeaderActionSlotContext } from '../slot';
import { FoldHeaderContext } from '../rail';
import { ToolAuthWarning } from '../auth';

const mockMCPServerNames: string[] = [];

beforeAll(initEnglish);

jest.mock('../../../react/messages/messageLayout', () => ({
  ...jest.requireActual('../../../react/messages/messageLayout'),
  scheduleMessageContentLayoutReconcile: jest.fn(() => jest.fn()),
}));

jest.mock('../StackedToolIcons', () => ({
  __esModule: true,
  default: ({
    toolNames,
    status,
    isAnimating,
  }: {
    toolNames: string[];
    status?: string;
    isAnimating?: boolean;
  }) => (
    <span
      data-testid="stacked-icons"
      data-tool-names={toolNames.join(',')}
      data-status={status}
      data-animating={String(Boolean(isAnimating))}
    />
  ),
}));

jest.mock('lucide-react', () => ({
  ChevronDown: ({ className, ...props }: React.SVGProps<SVGSVGElement>) => (
    <span data-testid="group-chevron" className={className} aria-hidden={props['aria-hidden']}>
      {'chevron'}
    </span>
  ),
  Users: () => <span>{'users'}</span>,
  Lightbulb: () => <span>{'thoughts'}</span>,
  MessageCircleQuestion: () => <span data-testid="question-icon">{'question'}</span>,
  ListChecks: () => <span data-testid="task-check-icon">{'checks'}</span>,
  TriangleAlert: () => <span>{'warning'}</span>,
  CircleX: () => <span>{'failed'}</span>,
  CircleMinus: () => <span>{'collapse'}</span>,
}));

const mockSubmittedAskAnswers = new Map<string, string>();

jest.mock('../../../core/parts/questions', () => ({
  ...jest.requireActual('../../../core/parts/questions'),
  getSubmittedAskAnswer: (part: StoredContentPart) =>
    part.type === ContentTypes.TOOL_CALL
      ? mockSubmittedAskAnswers.get(part.tool_call.id ?? '')
      : undefined,
}));

jest.mock('../../../core/parts/toolLabels', () => ({
  ...jest.requireActual('../../../core/parts/toolLabels'),
  getToolDisplayLabel: (name: string, _localize: unknown, knownServerNames?: readonly string[]) => {
    const configuredServer = knownServerNames?.find((server) => name.endsWith(`_mcp_${server}`));
    if (configuredServer) {
      return configuredServer;
    }
    if (name.includes('_mcp_')) {
      return name.slice(name.lastIndexOf('_mcp_') + '_mcp_'.length);
    }
    if (
      ['execute_code', 'bash_tool', 'run_tools_with_code', 'run_tools_with_bash'].includes(name)
    ) {
      return 'Code';
    }
    const friendlyNames: Record<string, string> = {
      web_search: 'Web Search',
      file_search: 'File Search',
      retrieval: 'File Search',
      create_file: 'Create File',
      edit_file: 'Edit File',
      ask_user_question: 'Question',
      check_background_task: 'Background tasks',
    };
    return friendlyNames[name] ?? name;
  },
}));

jest.mock('../Attachment', () => ({
  __esModule: true,
  ...jest.requireActual('../Attachment'),
  AttachmentGroup: ({ attachments }: { attachments?: TAttachment[] }) => (
    <div data-testid="attachment-group" data-count={attachments?.length ?? 0} />
  ),
}));

/** What the LibreChat app passes: one frame per embedded MCP app among the attachments. */
const renderAppViews = (attachments: TAttachment[]): React.ReactNode => (
  <>
    {attachments
      .filter((item) => item.type === 'ui_resources')
      .flatMap((item) => item.ui_resources ?? [])
      .map((resource: { resourceId: string; toolName?: string }, index) => (
        <iframe key={`${resource.resourceId}:${index}`} title={`MCP App: ${resource.toolName}`} />
      ))}
  </>
);

function ToolCallGroup(props: Omit<ToolCallGroupProps, 'renderAppViews'>): React.ReactElement {
  return <PackageToolCallGroup {...props} renderAppViews={renderAppViews} />;
}

/** The settings and catalog the LibreChat app starts with: smoothing on, tools collapsed. */
function Host({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        useSmoothStreaming: () => true,
        useToolCallChrome: () => ({ ...emptyToolCallChrome(), mcpServerNames: mockMCPServerNames }),
      })}
    >
      {children}
    </MessagePartsHostProvider>
  );
}

const makePart = (
  id: string,
  output = 'done',
  name = 'fetch_image',
  args: string | Record<string, unknown> = '{}',
): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args,
      output,
    },
  }) as unknown as TMessageContentParts;

const completed = (part: TMessageContentParts): TMessageContentParts =>
  ({
    ...part,
    [ContentTypes.TOOL_CALL]: {
      ...(part as unknown as Record<string, object>)[ContentTypes.TOOL_CALL],
      runStepStatus: 'completed',
    },
  }) as unknown as TMessageContentParts;

const settledLabel = {
  part: {
    type: ContentTypes.ACTIVITY_LABEL,
    activity_label: 'Checked the files',
    pending: false,
  } as TMessageContentParts,
  idx: 2,
};

const makeApprovalPart = (id: string, output = ''): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name: 'approval_probe',
      args: {},
      output,
      approval: {
        actionId: 'action-1',
        allowed_decisions: ['approve', 'reject'],
      },
    },
  }) as unknown as TMessageContentParts;

const makeSubagentPart = (
  id: string,
  subagentContent: TMessageContentParts[],
): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name: Constants.SUBAGENT,
      args: {},
      output: '',
      subagent_content: subagentContent,
    },
  }) as unknown as TMessageContentParts;

const makeAuthPart = (
  id: string,
  name: string,
  progress = 0.1,
  output = '',
): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args: '{}',
      output,
      progress,
      auth: `https://${name}.example.com/oauth`,
    },
  }) as unknown as TMessageContentParts;

const imageAttachment: TAttachment = {
  filename: 'foo.png',
  filepath: '/files/foo.png',
  width: 128,
  height: 128,
  messageId: 'm1',
  toolCallId: 't1',
  conversationId: 'c1',
} as unknown as TAttachment;

const fileAttachment: TAttachment = {
  filename: 'bar.pdf',
  filepath: '/files/bar.pdf',
  messageId: 'm1',
  toolCallId: 't2',
  conversationId: 'c1',
} as unknown as TAttachment;

const renderGroup = (props: React.ComponentProps<typeof ToolCallGroup>) =>
  render(
    <Host>
      <ToolCallGroup {...props} />
    </Host>,
  );

const mockScheduleMessageContentLayoutReconcile =
  scheduleMessageContentLayoutReconcile as jest.Mock;

describe('ToolCallGroup folded-in thought', () => {
  const baseProps = {
    parts: [
      { part: makePart('t1'), idx: 0 },
      {
        part: { type: ContentTypes.THINK, think: 'Weighing the result' } as TMessageContentParts,
        idx: 1,
      },
    ],
    isSubmitting: true,
    showThinking: false,
    lastContentIdx: 1,
    renderPart: (_p: StoredContentPart, idx: number) => <div key={idx} />,
  } satisfies Omit<React.ComponentProps<typeof ToolCallGroup>, 'isLast'>;

  it('streams the thought at the tail of the group that holds the message cursor', () => {
    renderGroup({ ...baseProps, isLast: true });
    expect(screen.getByRole('button', { name: 'Thinking...' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.getByTestId('streaming-thought-peek')).toHaveTextContent('Weighing the result');
  });

  it('settles the thought at the tail of a body the run has moved past', () => {
    renderGroup({ ...baseProps, isLast: false });
    expect(screen.getByRole('button', { name: 'Thoughts' })).toBeInTheDocument();
    expect(screen.queryByTestId('streaming-thought-peek')).not.toBeInTheDocument();
  });
});

describe('ToolCallGroup package body adapter', () => {
  it('preserves the renderer child, expansion callback and reasoning disclosure across updates', () => {
    const element = <input key="tool-child" aria-label="Tool draft" defaultValue="draft" />;
    const renderPart = jest.fn<
      ReturnType<React.ComponentProps<typeof ToolCallGroup>['renderPart']>,
      Parameters<React.ComponentProps<typeof ToolCallGroup>['renderPart']>
    >(() => element);
    const parts = [
      { part: makePart('tool', ''), idx: 0 },
      {
        part: {
          type: ContentTypes.THINK,
          think: 'Checking',
          reasoning_label: 'Analysis',
        } as TMessageContentParts,
        idx: 1,
      },
    ];
    const props = {
      parts,
      renderPart,
      isSubmitting: true,
      isLast: true,
      showThinking: false,
      lastContentIdx: 1,
    };
    const { rerender } = renderGroup(props);
    const draft = screen.getByRole('textbox', { name: 'Tool draft' });
    const wrapper = draft.parentElement;
    const expand = renderPart.mock.calls[0][3];
    const disclosure = screen.getByRole('button', { name: 'Analysis' });
    fireEvent.change(draft, { target: { value: 'unsent' } });
    fireEvent.click(disclosure);
    const controls = disclosure.getAttribute('aria-controls');
    rerender(
      <Host>
        <ToolCallGroup
          {...props}
          parts={[
            { part: makePart('tool', 'done'), idx: 0 },
            {
              part: {
                type: ContentTypes.THINK,
                think: { value: 'Checked' },
                reasoning_label: 'Analysis',
              } as TMessageContentParts,
              idx: 1,
            },
          ]}
        />
      </Host>,
    );
    expect(screen.getByRole('textbox', { name: 'Tool draft' })).toBe(draft);
    expect(draft).toHaveValue('unsent');
    expect(draft.parentElement).toBe(wrapper);
    expect(renderPart.mock.results.every(({ value }) => value === element)).toBe(true);
    expect(renderPart.mock.calls.every((call) => call[3] === expand)).toBe(true);
    expect(screen.getByRole('button', { name: 'Analysis' })).toBe(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(disclosure).toHaveAttribute('aria-controls', controls);
    expect(screen.getByText('Checked')).toBeInTheDocument();
    const header = screen.getByRole('button', { name: /^Fetch_image/ });
    fireEvent.click(header);
    fireEvent.transitionEnd(screen.getByTestId('tool-call-group-panel'));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(renderPart.mock.calls[renderPart.mock.calls.length - 1]?.[3]).toBe(expand);
    expect(screen.getByRole('textbox', { name: 'Tool draft' })).toHaveValue('draft');
  });
});

describe('ToolCallGroup image hoisting', () => {
  const parts = [
    { part: makePart('t1'), idx: 0 },
    { part: makePart('t2'), idx: 1 },
  ];

  const baseProps = {
    parts,
    isSubmitting: false,
    isLast: false,
    showThinking: false,
    lastContentIdx: 1,
    renderPart: (_p: StoredContentPart, idx: number) => (
      <div data-testid={`inner-${idx}`} key={idx}>
        {'inner'}
      </div>
    ),
  } satisfies React.ComponentProps<typeof ToolCallGroup>;

  beforeEach(() => {
    mockScheduleMessageContentLayoutReconcile.mockClear();
    mockMCPServerNames.length = 0;
    mockSubmittedAskAnswers.clear();
  });

  it('renders an AttachmentGroup outside the collapsible container with all attachments', () => {
    renderGroup({
      ...baseProps,
      groupAttachments: [imageAttachment, fileAttachment],
    });

    const group = screen.getByTestId('attachment-group');
    expect(group).toBeInTheDocument();
    expect(group.getAttribute('data-count')).toBe('2');
  });

  it('keeps correlated App views outside the collapsed panel across disclosure toggles', () => {
    const appAttachment = {
      type: Tools.ui_resources,
      toolCallId: 'call-0',
      agentId: 'agent-a',
      stepId: 'step-a',
      [Tools.ui_resources]: [
        { resourceId: 'alpha', toolName: 'alpha' },
        { resourceId: 'beta', toolName: 'beta' },
      ],
    } as unknown as TAttachment;
    renderGroup({ ...baseProps, groupAttachments: [appAttachment] });

    const frames = screen.getAllByTitle(/MCP App:/);
    expect(frames).toHaveLength(2);
    expect(screen.getByTestId('tool-call-group-panel')).not.toContainElement(frames[0]);
    const firstFrame = frames[0];

    const toggle = screen.getByRole('button');
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(screen.getAllByTitle(/MCP App:/)).toHaveLength(2);
    expect(screen.getAllByTitle(/MCP App:/)[0]).toBe(firstFrame);
  });

  it('hoists non-image attachments so they survive collapse', () => {
    renderGroup({
      ...baseProps,
      groupAttachments: [fileAttachment],
    });

    const group = screen.getByTestId('attachment-group');
    expect(group).toBeInTheDocument();
    expect(group.getAttribute('data-count')).toBe('1');
  });

  it('does not render an AttachmentGroup when there are no group attachments', () => {
    renderGroup(baseProps);
    expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
  });

  it('renders one shared trust warning for multiple pending authentication calls', () => {
    const authParts = ['zapier', 'test', 'vercel', 'spotify'].map((name, idx) => ({
      part: makeAuthPart(`auth-${idx}`, name),
      idx,
    }));

    renderGroup({
      ...baseProps,
      parts: authParts,
      isSubmitting: true,
      lastContentIdx: authParts.length - 1,
      renderPart: (_part, idx) => <ToolAuthWarning key={idx} />,
    });

    expect(screen.getAllByText('Only allow sites you trust.')).toHaveLength(1);
  });

  it('keeps the trust warning for a persisted incomplete authentication call', () => {
    renderGroup({
      ...baseProps,
      parts: [{ part: makeAuthPart('auth-persisted', 'zapier'), idx: 0 }],
      lastContentIdx: 0,
      renderPart: () => <ToolAuthWarning key="auth-persisted" />,
    });

    expect(screen.getByText('Only allow sites you trust.')).toBeInTheDocument();
  });

  it('does not render a shared trust warning for completed authentication calls', () => {
    renderGroup({
      ...baseProps,
      parts: [{ part: makeAuthPart('auth-complete', 'zapier', 1, 'done'), idx: 0 }],
      lastContentIdx: 0,
      renderPart: () => null,
    });

    expect(screen.queryByText('Only allow sites you trust.')).not.toBeInTheDocument();
  });

  it('keeps the real header action target stable while the group updates', () => {
    const actionTargets: HTMLElement[] = [];
    function Action() {
      const target = useContext(HeaderActionSlotContext);
      if (target == null) {
        return null;
      }
      actionTargets.push(target);
      return createPortal(<span data-testid="tool-action">{'Sources'}</span>, target);
    }
    const props = {
      ...baseProps,
      initialExpansionState: { isExpanded: true, userOverride: true },
      renderPart: (_part: StoredContentPart, idx: number) => <Action key={idx} />,
    };
    const { rerender } = renderGroup(props);
    const header = screen.getByRole('button', { expanded: true });
    const target = screen.getAllByTestId('tool-action')[0].parentElement;
    expect(target?.parentElement).toBe(header.parentElement);
    expect(header).not.toContainElement(target);
    rerender(
      <Host>
        <ToolCallGroup {...props} isSubmitting />
      </Host>,
    );
    expect(screen.getAllByTestId('tool-action')[0].parentElement).toBe(target);
    expect(actionTargets.every((element) => element === target)).toBe(true);
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it('does not reconcile layout for an initially collapsed completed group', () => {
    renderGroup(baseProps);
    expect(mockScheduleMessageContentLayoutReconcile).not.toHaveBeenCalled();
  });

  /** A settled label proves the batch finished — a void tool's legitimate
   *  empty output must not keep its labeled group expanded forever. */
  it('auto-collapses a labeled group whose only tool returned an empty output', () => {
    const voidToolParts = [{ part: makePart('t1', '', 'update_settings'), idx: 0 }];
    const labelPart = {
      part: {
        type: ContentTypes.ACTIVITY_LABEL,
        [ContentTypes.ACTIVITY_LABEL]: 'Updated the notification settings',
        pending: false,
      } as unknown as TMessageContentParts,
      idx: 1,
    };

    renderGroup({
      ...baseProps,
      parts: voidToolParts,
      lastContentIdx: 1,
      labelPart,
    });

    expect(
      screen.getByRole('button', { name: 'Updated the notification settings' }),
    ).toBeInTheDocument();
    /** Collapsed: bodies not mounted. */
    expect(screen.queryByTestId('inner-0')).not.toBeInTheDocument();
  });

  it.each([
    { action: 'folds an automatically opened batch', reopened: false },
    { action: 'keeps a reader-opened batch visible', reopened: true },
  ])('stays open between calls and $action when prose starts', ({ reopened }) => {
    const parts = [{ part: makePart('first', '', 'lookup'), idx: 0 }];
    const view = renderGroup({ ...baseProps, parts, isSubmitting: true });
    const finished = (followedByAnswer: boolean) => (
      <Host>
        <ToolCallGroup
          {...baseProps}
          parts={[{ part: makePart('first', 'done', 'lookup'), idx: 0 }]}
          isSubmitting
          followedByAnswer={followedByAnswer}
        />
      </Host>
    );
    view.rerender(finished(false));
    const header = screen.getByRole('button', { expanded: true });
    if (reopened) {
      fireEvent.click(header);
      fireEvent.click(screen.getByRole('button', { expanded: false }));
    }
    view.rerender(finished(true));
    expect(screen.getByRole('button', { expanded: reopened })).toBeInTheDocument();
  });

  it('keeps a pending-label group expanded while its tool has no output', () => {
    const voidToolParts = [{ part: makePart('t1', '', 'update_settings'), idx: 0 }];
    const labelPart = {
      part: {
        type: ContentTypes.ACTIVITY_LABEL,
        [ContentTypes.ACTIVITY_LABEL]: '',
        pending: true,
      } as unknown as TMessageContentParts,
      idx: 1,
    };

    renderGroup({
      ...baseProps,
      parts: voidToolParts,
      lastContentIdx: 1,
      labelPart,
      isSubmitting: true,
    });

    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
  });

  it('lets the completed phase alone fold a group with an active tool', () => {
    const voidToolParts = [{ part: makePart('t1', '', 'update_settings'), idx: 0 }];
    const labelPart = {
      part: {
        type: ContentTypes.ACTIVITY_LABEL,
        [ContentTypes.ACTIVITY_LABEL]: '',
        pending: true,
      } as unknown as TMessageContentParts,
      idx: 1,
    };

    renderGroup({
      ...baseProps,
      parts: voidToolParts,
      lastContentIdx: 1,
      labelPart,
      isSubmitting: true,
      withinActivityPhase: true,
    });

    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  /** A phase can resolve while an approval inside it still blocks the run
   *  (see ActivityPhaseGroup's pending-approval retention) — the remounted
   *  group must keep the actionable card mounted, not bury it behind a
   *  second collapsed disclosure. */
  it('keeps a pending approval expanded inside a completed phase', () => {
    renderGroup({
      ...baseProps,
      labelPart: settledLabel,
      followedByAnswer: true,
      parts: [
        { part: makeApprovalPart('t1'), idx: 0 },
        { part: makeApprovalPart('t2'), idx: 1 },
      ],
      isSubmitting: true,
      withinActivityPhase: true,
    });

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
  });

  it('exposes every call on opening the outer phase', () => {
    renderGroup({ ...baseProps, withinActivityPhase: true });

    expect(screen.queryByRole('button')).toBeNull();

    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
  });

  it('does not render tool bodies for an initially collapsed large completed group', () => {
    const largeParts = Array.from({ length: 59 }, (_, idx) => ({
      part: makePart(`t${idx}`),
      idx,
    }));
    const renderPart = jest.fn((_p: StoredContentPart, idx: number) => (
      <div data-testid={`inner-${idx}`} key={idx}>
        {'inner'}
      </div>
    ));

    renderGroup({
      ...baseProps,
      parts: largeParts,
      lastContentIdx: largeParts.length - 1,
      renderPart,
    });

    expect(screen.getByRole('button', { name: /^Ran 59 actions/ })).toBeInTheDocument();
    expect(renderPart).not.toHaveBeenCalled();
    expect(screen.queryByTestId('inner-0')).not.toBeInTheDocument();
  });

  it('mounts tool bodies when a collapsed group is expanded', () => {
    renderGroup(baseProps);

    fireEvent.click(screen.getByRole('button', { name: /^Ran 2 actions/ }));

    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
  });

  it('delegates an unavailable-reasoning part to the standalone renderer', () => {
    /** A detached-subagent projection has no text to compact, so `Part`'s
     *  `ReasoningMarker` is the only thing that stands for it. Rendering it
     *  as a compact row drops the marker the moment the call joins a group. */
    const unavailablePart = {
      type: ContentTypes.THINK,
      [ContentTypes.THINK]: '',
      reasoning_unavailable: true,
    } as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('t1'), idx: 0 },
        { part: unavailablePart, idx: 1 },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /^Fetch_image/ }));

    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thoughts' })).not.toBeInTheDocument();
  });

  it('delegates an encrypted-reasoning part to the standalone renderer', () => {
    const encryptedPart = {
      type: ContentTypes.THINK,
      [ContentTypes.THINK]: Buffer.from(
        Array.from({ length: 900 }, (_, i) => (i * 37 + 3) % 256),
      ).toString('base64'),
    } as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('t1'), idx: 0 },
        { part: encryptedPart, idx: 1 },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /^Fetch_image/ }));

    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thoughts' })).not.toBeInTheDocument();
  });

  it('unmounts tool bodies after a collapsed group finishes transitioning', () => {
    renderGroup(baseProps);

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.getByTestId('inner-0')).toBeInTheDocument();

    fireEvent.transitionEnd(collapsible);

    expect(screen.queryByTestId('inner-0')).not.toBeInTheDocument();
  });

  it('names the blocked actions while a run waits for approval', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makeApprovalPart('t1'), idx: 0 },
        { part: makeApprovalPart('t2'), idx: 1 },
        { part: makePart('t3', 'done'), idx: 2 },
      ],
    });
    expect(screen.getByRole('button', { name: /^Ran 1 action, 2 waiting/ })).toBeVisible();
  });

  it('keeps unresolved approval bodies mounted while the group is collapsed', () => {
    const approvalParts = [
      { part: makeApprovalPart('t1'), idx: 0 },
      { part: makeApprovalPart('t2'), idx: 1 },
    ];
    renderGroup({
      ...baseProps,
      parts: approvalParts,
      renderPart: (_p: StoredContentPart, idx: number) => (
        <div data-testid={`approval-${idx}`} key={idx}>
          {'approval'}
        </div>
      ),
    });

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    expect(screen.getByTestId('approval-0')).toBeInTheDocument();
    const rail = screen.getByTestId('fold-rail');
    fireEvent.mouseEnter(rail);
    expect(screen.getByTestId('fold-rail-knob')).toBeInTheDocument();

    fireEvent.click(button);
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    expect(rail).toBeDisabled();
    fireEvent.mouseEnter(rail);
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    fireEvent.transitionEnd(collapsible);

    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('approval-0')).toBeInTheDocument();
    expect(screen.getByTestId('approval-1')).toBeInTheDocument();
  });

  it('clears a retained group rail when its containing phase collapses', () => {
    const phaseHeader = { current: document.createElement('div') };
    /** Two calls: a lone call draws no rail at all. */
    const groupProps = {
      ...baseProps,
      parts: [
        { part: makeApprovalPart('t1'), idx: 0 },
        { part: makePart('t2'), idx: 1 },
      ],
    };
    const group = (expanded: boolean) => (
      <Host>
        <FoldHeaderContext.Provider value={{ header: phaseHeader, expanded }}>
          <ToolCallGroup {...groupProps} />
        </FoldHeaderContext.Provider>
      </Host>
    );
    const { rerender } = render(group(true));
    const rail = screen.getByTestId('fold-rail');
    fireEvent.mouseEnter(rail);
    expect(screen.getByTestId('fold-rail-knob')).toBeInTheDocument();
    rerender(group(false));
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    expect(rail).toBeDisabled();
    rerender(group(true));
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    expect(rail).not.toBeDisabled();
  });

  it('draws no rail for a lone call, titled or not', () => {
    renderGroup({ ...baseProps, parts: [{ part: makePart('t1'), idx: 0 }] });

    expect(screen.queryByTestId('fold-rail')).toBeNull();
  });

  it('keeps deeply nested unresolved approval bodies mounted while the group is collapsed', () => {
    const nestedApprovalParts = [
      {
        part: makeSubagentPart('parent', [
          makeSubagentPart('child', [makeApprovalPart('grandchild')]),
        ]),
        idx: 0,
      },
      { part: makePart('sibling'), idx: 1 },
    ];
    renderGroup({
      ...baseProps,
      parts: nestedApprovalParts,
      renderPart: (_p: StoredContentPart, idx: number) => (
        <div data-testid={`nested-${idx}`} key={idx}>
          {'nested'}
        </div>
      ),
    });

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    fireEvent.click(button);
    fireEvent.transitionEnd(collapsible);

    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('nested-0')).toBeInTheDocument();
    expect(screen.getByTestId('nested-1')).toBeInTheDocument();
  });

  it('does not retain a collapsed group for an already resolved nested approval', () => {
    const nestedApprovalParts = [
      {
        part: makeSubagentPart('parent', [
          makeSubagentPart('child', [makeApprovalPart('grandchild', 'done')]),
        ]),
        idx: 0,
      },
      { part: makePart('sibling'), idx: 1 },
    ];
    renderGroup({
      ...baseProps,
      parts: nestedApprovalParts,
      renderPart: (_p: StoredContentPart, idx: number) => (
        <div data-testid={`resolved-nested-${idx}`} key={idx}>
          {'nested'}
        </div>
      ),
    });

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    fireEvent.click(button);
    fireEvent.transitionEnd(collapsible);

    expect(screen.queryByTestId('resolved-nested-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('resolved-nested-1')).not.toBeInTheDocument();
  });

  it('unmounts retained approval bodies after every approval in a collapsed group resolves', async () => {
    const renderPart = (_p: StoredContentPart, idx: number) => (
      <div data-testid={`retained-${idx}`} key={idx}>
        {'approval'}
      </div>
    );
    const propsFor = (
      firstOutput = '',
      secondOutput = '',
    ): React.ComponentProps<typeof ToolCallGroup> => ({
      ...baseProps,
      parts: [
        { part: makeApprovalPart('t1', firstOutput), idx: 0 },
        { part: makeApprovalPart('t2', secondOutput), idx: 1 },
      ],
      renderPart,
    });
    const { rerender } = renderGroup(propsFor());

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    fireEvent.click(button);
    fireEvent.transitionEnd(collapsible);
    expect(screen.getByTestId('retained-0')).toBeInTheDocument();

    rerender(
      <Host>
        <ToolCallGroup {...propsFor('first done')} />
      </Host>,
    );
    expect(screen.getByTestId('retained-0')).toBeInTheDocument();
    expect(screen.getByTestId('retained-1')).toBeInTheDocument();

    rerender(
      <Host>
        <ToolCallGroup {...propsFor('first done', 'second done')} />
      </Host>,
    );
    await waitFor(() => {
      expect(screen.queryByTestId('retained-0')).not.toBeInTheDocument();
      expect(screen.queryByTestId('retained-1')).not.toBeInTheDocument();
    });
  });

  it('waits for an active collapse transition before unmounting resolved approval bodies', () => {
    const renderPart = (_p: StoredContentPart, idx: number) => (
      <div data-testid={`transitioning-${idx}`} key={idx}>
        {'approval'}
      </div>
    );
    const propsFor = (output = ''): React.ComponentProps<typeof ToolCallGroup> => ({
      ...baseProps,
      parts: [
        { part: makeApprovalPart('t1', output), idx: 0 },
        { part: makeApprovalPart('t2', output), idx: 1 },
      ],
      renderPart,
    });
    const { rerender } = renderGroup(propsFor());

    const button = screen.getByRole('button', { name: /^Ran 2 actions/ });
    const collapsible = screen.getByTestId('tool-call-group-panel');
    fireEvent.click(button);

    rerender(
      <Host>
        <ToolCallGroup {...propsFor('done')} />
      </Host>,
    );
    expect(screen.getByTestId('transitioning-0')).toBeInTheDocument();
    expect(screen.getByTestId('transitioning-1')).toBeInTheDocument();

    fireEvent.transitionEnd(collapsible);
    expect(screen.queryByTestId('transitioning-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('transitioning-1')).not.toBeInTheDocument();
  });

  it('reconciles layout after the group collapses from an expanded state', async () => {
    renderGroup(baseProps);

    fireEvent.click(screen.getByRole('button', { name: /^Ran 2 actions/ }));
    expect(mockScheduleMessageContentLayoutReconcile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Ran 2 actions/ }));

    await waitFor(() => {
      expect(mockScheduleMessageContentLayoutReconcile).toHaveBeenCalledTimes(1);
    });
  });

  it('renders the image AttachmentGroup as a sibling of the collapsible panel, not a child', () => {
    const { container } = renderGroup({
      ...baseProps,
      groupAttachments: [imageAttachment],
    });

    const outer = container.firstChild as HTMLElement;
    const attachmentGroup = screen.getByTestId('attachment-group');
    expect(attachmentGroup.parentElement).toBe(outer);

    const collapsible = outer.querySelector('[style]');
    expect(collapsible?.contains(attachmentGroup)).toBe(false);
  });

  it('summarizes mixed bash PTC and bash_tool calls as one Code tool family', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart('t1', 'ptc done', Constants.PROGRAMMATIC_TOOL_CALLING, {
            code: 'echo via ptc',
          }),
          idx: 0,
        },
        {
          part: makePart('t2', 'bash done', Tools.bash_tool, {
            command: 'echo via bash',
          }),
          idx: 1,
        },
      ],
    });

    expect(screen.getByText('Code')).toBeInTheDocument();
    expect(screen.queryByText(/Code, bash_tool/)).not.toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute(
      'data-tool-names',
      'bash_tool,bash_tool',
    );
  });

  it('preserves a configured MCP server boundary in a single-tool label', () => {
    mockMCPServerNames.push('Google_mcp_Workspace');
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart('mcp-1', 'result', 'search_documents_mcp_Google_mcp_Workspace'),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Google_mcp_Workspace$/ })).toBeInTheDocument();
  });

  it('summarizes repeated completed web searches as an outcome and count', () => {
    const searchParts = Array.from({ length: 9 }, (_, idx) => ({
      part: makePart(`w${idx}`, 'result', 'web_search'),
      idx,
    }));

    renderGroup({
      ...baseProps,
      parts: searchParts,
      lastContentIdx: searchParts.length - 1,
    });

    expect(
      screen.getByRole('button', { name: 'Searched the web, 9 searches' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Searched the web')).toBeInTheDocument();
    expect(screen.getByText('9 searches')).toBeInTheDocument();
  });

  it('uses the active tense while a web-search group is running', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makePart('w1', 'result', 'web_search'), idx: 0 },
        { part: makePart('w2', '', 'web_search'), idx: 1 },
      ],
    });

    expect(
      screen.getByRole('button', { name: 'Searching the web, 2 searches' }),
    ).toBeInTheDocument();
  });

  it('summarizes mixed web and file searches without exposing tool ids', () => {
    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('w1', 'result', 'web_search'), idx: 0 },
        { part: makePart('f1', 'result', 'file_search'), idx: 1 },
        { part: makePart('f2', 'result', 'retrieval'), idx: 2 },
      ],
      lastContentIdx: 2,
    });

    expect(
      screen.getByRole('button', { name: 'Searched web and files, 3 searches' }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/web_search|file_search|retrieval/)).not.toBeInTheDocument();
  });

  it('uses the edit glyph for a create_file overwrite without changing its tool label', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart(
            'file-1',
            'Updated AGENTS.md with safe diagnostic guidance',
            'create_file',
          ),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });

    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-tool-names', 'edit_file');
    expect(screen.getByRole('button', { name: 'Create File' })).toBeInTheDocument();
  });

  it('names a lone code call by what it did, not by the bare tool name', () => {
    renderGroup({
      ...baseProps,
      parts: [{ part: completed(makePart('code-1', 'done', 'execute_code')), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Ran Code/ })).toBeInTheDocument();
  });

  it('names a lone running code call by what it is doing', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [{ part: makePart('code-1', '', 'execute_code'), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Running Code/ })).toBeInTheDocument();
  });

  it('keeps a multi-call group in the running tense while one detached task runs', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [
        { part: completed(makePart('plain-1', 'ok', 'fetch_image')), idx: 0 },
        {
          part: completed(
            makePart(
              'code-bg-2',
              JSON.stringify({
                background_task_id: 'task-2',
                tool: 'bash_tool',
                status: 'running',
                message: 'Use check_background_task to follow it',
              }),
              'bash_tool',
            ),
          ),
          idx: 1,
        },
      ],
      lastContentIdx: 1,
    });

    expect(screen.getByRole('button', { name: /^Running 2 actions/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ran 2 actions/ })).not.toBeInTheDocument();
  });

  it('does not hold a group in the running tense for a detached MCP call its row reports as ran', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [
        { part: completed(makePart('plain-1', 'ok', 'fetch_image')), idx: 0 },
        {
          part: completed(
            makePart(
              'mcp-bg',
              JSON.stringify({
                background_task_id: 'task-3',
                tool: 'search',
                status: 'running',
                message: 'Use check_background_task to follow it',
              }),
              'search_mcp_github',
            ),
          ),
          idx: 1,
        },
      ],
      lastContentIdx: 1,
    });

    expect(screen.getByRole('button', { name: /^Ran 2 actions/ })).toBeInTheDocument();
  });

  it('keeps the group open while a lone detached task is still running', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: completed(
            makePart(
              'code-bg',
              JSON.stringify({
                background_task_id: 'task-1',
                tool: 'bash_tool',
                status: 'running',
                message: 'Use check_background_task to follow it',
              }),
              'bash_tool',
            ),
          ),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Running Code/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('keeps a lone code call in the running tense while its detached task runs', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: completed(
            makePart(
              'code-1',
              JSON.stringify({
                background_task_id: 'task-1',
                tool: 'bash_tool',
                status: 'running',
                message: 'Use check_background_task to follow it',
              }),
              'bash_tool',
            ),
          ),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Running Code/ })).toBeInTheDocument();
  });

  const handleOutput = JSON.stringify({
    background_task_id: 'task-1',
    tool: 'bash_tool',
    status: 'running',
    message: 'Use check_background_task to follow it',
  });
  const detachedProps = (attachments: TAttachment[] = []) => ({
    ...baseProps,
    parts: [{ part: completed(makePart('code-1', handleOutput, 'bash_tool')), idx: 0 }],
    lastContentIdx: 0,
    groupAttachments: attachments,
  });

  it('does not keep a cancelled detached task open or live', () => {
    const cancelled = completed(makePart('code-1', handleOutput, 'bash_tool'));
    (cancelled as unknown as Record<string, Record<string, unknown>>)[
      ContentTypes.TOOL_CALL
    ].backgroundTask = { cancelled: true };
    renderGroup({ ...baseProps, parts: [{ part: cancelled, idx: 0 }], lastContentIdx: 0 });

    expect(screen.getByRole('button', { name: /^Cancelled/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('moves focus to the header when a focused detached task settles and the group collapses', () => {
    const renderPart = (_p: StoredContentPart, idx: number) => (
      <button type="button" data-testid="row" key={idx}>
        {'row'}
      </button>
    );
    const settled = {
      type: 'background_task_status',
      status: 'finished',
      toolCallId: 'code-1',
      messageId: 'm1',
    } as unknown as TAttachment;
    const tree = (attachments: TAttachment[]) => (
      <Host>
        <ToolCallGroup {...detachedProps(attachments)} renderPart={renderPart} />
      </Host>
    );
    const { rerender } = render(tree([]));
    screen.getByTestId('row').focus();
    expect(screen.getByTestId('row')).toHaveFocus();

    rerender(tree([settled]));

    expect(screen.getByRole('button', { name: /^Ran Code/ })).toHaveFocus();
  });

  it('does not call a failed lone code call "ran"', () => {
    const failed = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-f',
        name: 'execute_code',
        args: '{}',
        output: 'boom',
        runStepStatus: 'failed',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [{ part: failed, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Ran Code/ })).not.toBeInTheDocument();
  });

  it('does not call a failed lone code call "running"', () => {
    const failed = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-f2',
        name: 'execute_code',
        args: '{}',
        output: 'boom',
        runStepStatus: 'failed',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [{ part: failed, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Running Code/ })).not.toBeInTheDocument();
  });

  it('does not claim a lone code call ran when an interrupted legacy record has no success signal', () => {
    const interrupted = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-legacy',
        name: 'execute_code',
        args: '{}',
        output: '',
        progress: 0.5,
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [{ part: interrupted, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Ran Code/ })).not.toBeInTheDocument();
  });

  it('does not claim a lone code call ran when an interrupted legacy record kept partial output', () => {
    const interrupted = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-partial',
        name: 'execute_code',
        args: '{}',
        output: 'partial',
        progress: 0.5,
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [{ part: interrupted, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Ran Code/ })).not.toBeInTheDocument();
  });

  it('does not claim a lone code call ran when a legacy record has output but no progress field', () => {
    const noProgress = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-no-progress',
        name: 'execute_code',
        args: '{}',
        output: 'done',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [{ part: noProgress, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Ran Code/ })).not.toBeInTheDocument();
  });

  it('calls a lone legacy code call ran once its progress reaches 1', () => {
    const finished = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-legacy-ok',
        name: 'execute_code',
        args: '{}',
        output: 'done',
        progress: 1,
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      isSubmitting: false,
      parts: [{ part: finished, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: /^Ran Code/ })).toBeInTheDocument();
  });

  it('does not call a stopped lone code call "ran"', () => {
    const cancelled = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'code-c',
        name: 'execute_code',
        args: '{}',
        output: '',
        runStepStatus: 'cancelled',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [{ part: cancelled, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.queryByRole('button', { name: /^Ran Code/ })).not.toBeInTheDocument();
  });

  it('keeps repeated action counts and failed-call status in the compact summary', () => {
    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('c1', 'created', 'create_file'), idx: 0 },
        {
          part: makePart('c2', 'Error processing tool: disk full', 'create_file'),
          idx: 1,
        },
        { part: makePart('e1', 'edited', 'edit_file'), idx: 2 },
      ],
      lastContentIdx: 2,
    });

    expect(
      screen.getByRole('button', {
        name: 'Ran 3 actions, Create File, Edit File, 1/3 failed',
      }),
    ).toBeInTheDocument();
  });

  it('summarizes repeated task checks as checks rather than separate tasks or generic actions', () => {
    const parts = Array.from({ length: 3 }, (_, idx) => ({
      part: makePart(
        `check-${idx}`,
        JSON.stringify({
          background_task_id: 'same-task',
          tool: 'bash_tool',
          status: 'running',
        }),
        Constants.CHECK_BACKGROUND_TASK,
      ),
      idx,
    }));
    renderGroup({ ...baseProps, parts, lastContentIdx: 2 });

    expect(
      screen.getByRole('button', { name: 'Checked background tasks, 3 checks' }),
    ).toBeInTheDocument();
    expect(screen.getByText('3 checks')).toBeInTheDocument();
    expect(screen.getByTestId('task-check-icon')).toBeInTheDocument();
    expect(screen.queryByTestId('stacked-icons')).not.toBeInTheDocument();
    expect(screen.queryByText(/Ran 3 actions|check_background_task/)).not.toBeInTheDocument();
  });

  it('keeps the check group active until its outstanding poll settles', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makePart('check-1', '{"tasks":[]}', Constants.CHECK_BACKGROUND_TASK), idx: 0 },
        { part: makePart('check-2', '', Constants.CHECK_BACKGROUND_TASK), idx: 1 },
      ],
    });

    expect(
      screen.getByRole('button', { name: 'Checking background tasks, 2 checks' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('task-check-icon').parentElement).toHaveClass('animate-pulse');
  });

  it('uses the same check verb for one poll and preserves mixed-tool summaries', () => {
    const check = makePart('check-1', '{"tasks":[]}', Constants.CHECK_BACKGROUND_TASK);
    const { rerender } = renderGroup({
      ...baseProps,
      parts: [{ part: check, idx: 0 }],
      lastContentIdx: 0,
    });
    expect(screen.getByRole('button', { name: 'Checked background tasks' })).toBeInTheDocument();

    rerender(
      <Host>
        <ToolCallGroup
          {...baseProps}
          parts={[
            { part: check, idx: 0 },
            { part: makePart('b1', 'done', Tools.bash_tool), idx: 1 },
          ]}
        />
      </Host>,
    );
    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, Background tasks, Code' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toBeInTheDocument();
  });

  it.each([
    ['error', '1/1 failed'],
    ['cancelled', '1 cancelled'],
    ['interrupted', '1/1 failed'],
  ])('reflects a %s task poll in the collapsed group', (status, suffix) => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart(
            'check-1',
            JSON.stringify({
              background_task_id: 'bg-1',
              tool: 'bash_tool',
              status,
              ...(status === 'error' ? { error: 'Disk full' } : {}),
            }),
            Constants.CHECK_BACKGROUND_TASK,
          ),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });

    expect(
      screen.getByRole('button', { name: `Checked background tasks, ${suffix}` }),
    ).toBeInTheDocument();
  });

  it.each(['invalid', 'rejected', 'unavailable', 'outcome_unknown', 'result_unavailable'])(
    'shows a failed group for the %s background-task notice even when the poll step succeeds',
    (status) => {
      const part = makePart(
        'poll-1',
        JSON.stringify({ status, message: 'Host guidance about the failed check.' }),
        Constants.CHECK_BACKGROUND_TASK,
      );
      Object.assign((part as unknown as Record<string, object>)[ContentTypes.TOOL_CALL] ?? {}, {
        runStepStatus: 'completed',
      });
      renderGroup({ ...baseProps, parts: [{ part, idx: 0 }], lastContentIdx: 0 });
      expect(
        screen.getByRole('button', { name: 'Checked background tasks, 1/1 failed' }),
      ).toBeInTheDocument();
    },
  );

  it('marks an incomplete background-task list as a failed check', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart(
            'poll-1',
            JSON.stringify({ tasks: [], partial: true, warning: 'A replica is unreachable.' }),
            Constants.CHECK_BACKGROUND_TASK,
          ),
          idx: 0,
        },
      ],
      lastContentIdx: 0,
    });
    expect(
      screen.getByRole('button', { name: 'Checked background tasks, 1/1 failed' }),
    ).toBeInTheDocument();
  });

  it('counts background failures per step when provider call IDs repeat', () => {
    const executions = [
      { stepId: 'step-success', status: 'completed' },
      { stepId: 'step-failure', status: 'error' },
    ];
    const groupAttachments = executions.map(({ stepId, status }) => ({
      type: 'background_task_status',
      messageId: 'message-1',
      toolCallId: 'call_0',
      agentId: 'agent-a',
      stepId,
      status,
    })) as unknown as TAttachment[];
    const props = {
      ...baseProps,
      groupAttachments,
      parts: executions.map(({ stepId }, idx) => ({
        idx,
        part: {
          type: ContentTypes.TOOL_CALL,
          [ContentTypes.TOOL_CALL]: {
            id: 'call_0',
            name: 'execute_code',
            args: '{}',
            agentId: 'agent-a',
            stepId,
            runStepStatus: 'completed',
            output: JSON.stringify({
              background_task_id: stepId,
              tool: 'execute_code',
              status: 'running',
              message: 'Use check_background_task to poll.',
            }),
          },
        } as unknown as TMessageContentParts,
      })),
    };
    const { rerender } = renderGroup(props);
    expect(screen.getByRole('button', { name: /1\/2 failed$/ })).toBeInTheDocument();

    rerender(
      <Host>
        <ToolCallGroup {...props} groupAttachments={[...groupAttachments].reverse()} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /1\/2 failed$/ })).toBeInTheDocument();
  });

  it('honors a terminal failed run step whose output reads as benign', () => {
    const closedFailure = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'c2',
        name: 'create_file',
        args: '{}',
        output: '',
        runStepStatus: 'failed',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makePart('c1', 'created', 'create_file'), idx: 0 },
        { part: closedFailure, idx: 1 },
      ],
      lastContentIdx: 1,
    });

    /** The run closed this step as failed, so the group must read it as
     *  settled (past tense while still submitting) and count it as a
     *  failure even though the empty output never parses as an error. */
    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, Create File, 1/2 failed' }),
    ).toBeInTheDocument();
  });

  it('names a cancelled action in the header before collapsing', () => {
    const cancelled = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'c2',
        name: 'create_file',
        args: '{}',
        output: '',
        runStepStatus: 'cancelled',
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('c1', 'created', 'create_file'), idx: 0 },
        { part: cancelled, idx: 1 },
      ],
      lastContentIdx: 1,
    });

    /** A stopped action is settled but not successful, and the group collapses
     *  over the only other notice, so the header must carry it and must not
     *  count it as a failure. */
    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, Create File, 1 cancelled' }),
    ).toBeInTheDocument();
  });

  it('counts a persisted ordinary background cancellation as cancelled', () => {
    const cancelled = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'c2',
        name: 'bash_tool',
        args: '{"command":"sleep 600"}',
        output: 'Error: [bash_tool] tool call failed: Background task cancellation requested',
        runStepStatus: 'completed',
        backgrounded: true,
        backgroundTask: {
          version: 1,
          taskId: 'background-task-1',
          toolName: 'bash_tool',
          status: 'error',
          cancelled: true,
          settledAt: new Date(),
        },
      },
    } as unknown as TMessageContentParts;

    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('c1', 'created', 'create_file'), idx: 0 },
        { part: cancelled, idx: 1 },
      ],
      lastContentIdx: 1,
    });

    expect(screen.getByRole('button', { name: /1 cancelled$/ })).toBeInTheDocument();
  });

  it('labels a homogeneous ask_user_question group as its own category', () => {
    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('q1', 'blue', 'ask_user_question'), idx: 0 },
        { part: makePart('q2', 'staging', 'ask_user_question'), idx: 1 },
      ],
    });

    // Own verb, not "Used N tools"; question glyph instead of stacked wrenches;
    // raw-name summary suppressed (like subagent groups).
    expect(screen.getByRole('button', { name: 'Asked 2 questions' })).toBeInTheDocument();
    expect(screen.queryByText('Ran 2 actions')).not.toBeInTheDocument();
    expect(screen.getByTestId('question-icon')).toBeInTheDocument();
    expect(screen.queryByTestId('stacked-icons')).not.toBeInTheDocument();
    expect(screen.queryByText(/ask_user_question/)).not.toBeInTheDocument();
  });

  it('uses the present tense while a multi-question turn is still streaming', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makePart('q1', 'blue', 'ask_user_question'), idx: 0 },
        // Second question not yet answered (no output) — turn still in flight.
        { part: makePart('q2', '', 'ask_user_question'), idx: 1 },
      ],
    });

    expect(screen.getByRole('button', { name: 'Asking 2 questions' })).toBeInTheDocument();
    expect(screen.getByTestId('question-icon').parentElement).toHaveClass('animate-pulse');
  });

  it('uses a singular completed label for one question grouped with reasoning', () => {
    renderGroup({
      ...baseProps,
      parts: [{ part: makePart('q1', 'blue', 'ask_user_question'), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Asked 1 question' })).toBeInTheDocument();
  });

  /** The `tool_call` part carries no output until the turn finalizes, so a group
   *  the user already answered kept reading "Asking 1 question" for the rest of
   *  the turn. Position cannot settle it: a live pause appends its interactive
   *  card AFTER this group, so the group is not the last part exactly while the
   *  question is open. */
  it('settles the question label once the answer is recorded locally', () => {
    mockSubmittedAskAnswers.set('q1', 'Option A');
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [{ part: makePart('q1', '', 'ask_user_question'), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Asked 1 question' })).toBeInTheDocument();
    /** The glyph reads as part of the same control, so it settles with it. */
    expect(screen.getByTestId('question-icon').parentElement).not.toHaveClass('animate-pulse');
  });

  it('keeps the active label while one question of a batch is unanswered', () => {
    mockSubmittedAskAnswers.set('q1', 'Option A');
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [
        { part: makePart('q1', '', 'ask_user_question'), idx: 0 },
        { part: makePart('q2', '', 'ask_user_question'), idx: 1 },
      ],
    });

    expect(screen.getByRole('button', { name: 'Asking 2 questions' })).toBeInTheDocument();
  });

  it('keeps the active label while a question asked through the dispatcher is unanswered', () => {
    const dispatched = makePart(
      'q1',
      '',
      'call_tool',
      '{"name":"ask_user_question","arguments":"{}"}',
    );
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [{ part: dispatched, idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Asking 1 question' })).toBeInTheDocument();
  });

  it('uses a singular active label for one question grouped with reasoning', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [{ part: makePart('q1', '', 'ask_user_question'), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Asking 1 question' })).toBeInTheDocument();
  });

  it('uses a singular completed label for one subagent grouped with reasoning', () => {
    renderGroup({
      ...baseProps,
      parts: [{ part: makePart('a1', 'done', Constants.SUBAGENT), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Ran agent' })).toBeInTheDocument();
  });

  it('uses a singular active label for one subagent grouped with reasoning', () => {
    renderGroup({
      ...baseProps,
      isSubmitting: true,
      parts: [{ part: makePart('a1', '', Constants.SUBAGENT), idx: 0 }],
      lastContentIdx: 0,
    });

    expect(screen.getByRole('button', { name: 'Running agent' })).toBeInTheDocument();
  });

  it('uses an action summary for a mixed group containing a question', () => {
    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('t1', 'result', 'web_search'), idx: 0 },
        { part: makePart('q1', 'blue', 'ask_user_question'), idx: 1 },
      ],
    });

    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, Web Search, Question' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toBeInTheDocument();
  });

  it('waits for an answer on a mixed group while a question pause is live and settles once answered', () => {
    const mixedParts = [
      { part: makePart('t1', 'file1\nfile2', 'bash_tool'), idx: 0 },
      { part: makePart('q1', '', 'ask_user_question'), idx: 1 },
    ];
    const renderMixed = (liveAskPauses: LiveAskPauses | null, followedByAnswer = false) => (
      <Host>
        <AskAnswerHostProvider saveDrafts={false} liveAskPauses={liveAskPauses}>
          <ToolCallGroup
            {...baseProps}
            isSubmitting
            parts={mixedParts}
            followedByAnswer={followedByAnswer}
            labelPart={followedByAnswer ? settledLabel : undefined}
          />
        </AskAnswerHostProvider>
      </Host>
    );

    const { rerender } = render(renderMixed({ ids: [], hasUnattributed: false }));
    expect(
      screen.getByRole('button', { name: 'Running 2 actions, Code, Question' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-animating', 'true');

    rerender(renderMixed({ ids: ['q1'], hasUnattributed: false }, true));
    const waitingToggle = screen.getByRole('button', {
      name: 'Ran 1 action, 1 waiting, Code, Question',
    });
    expect(waitingToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-animating', 'false');

    fireEvent.click(waitingToggle);
    expect(waitingToggle).toHaveAttribute('aria-expanded', 'false');
    expect(waitingToggle).toHaveAccessibleName('Ran 1 action, 1 waiting, Code, Question');
    fireEvent.click(waitingToggle);
    expect(waitingToggle).toHaveAttribute('aria-expanded', 'true');

    mockSubmittedAskAnswers.set('q1', 'file1');
    rerender(renderMixed({ ids: [], hasUnattributed: false }));
    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, Code, Question' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-animating', 'false');
  });

  it('uses the waiting count for lone, multiple, combined-with-approval, and alongside-running questions', () => {
    const draw = (parts: Array<{ part: TMessageContentParts; idx: number }>, ids: string[]) => (
      <Host>
        <AskAnswerHostProvider saveDrafts={false} liveAskPauses={{ ids, hasUnattributed: false }}>
          <ToolCallGroup
            {...baseProps}
            isSubmitting
            parts={parts}
            lastContentIdx={parts.length - 1}
          />
        </AskAnswerHostProvider>
      </Host>
    );

    // Lone open question follows the same rule as a lone approval.
    const view = render(draw([{ part: makePart('q1', '', 'ask_user_question'), idx: 0 }], ['q1']));
    expect(screen.getByRole('button', { name: '1 action waiting' })).toBeInTheDocument();
    expect(screen.getByTestId('question-icon').parentElement).not.toHaveClass('animate-pulse');

    // Several open questions in one group.
    view.rerender(
      draw(
        [
          { part: makePart('t1', 'done', 'bash_tool'), idx: 0 },
          { part: makePart('t2', 'done', 'edit_file'), idx: 1 },
          { part: makePart('q1', '', 'ask_user_question'), idx: 2 },
          { part: makePart('q2', '', 'ask_user_question'), idx: 3 },
        ],
        ['q1', 'q2'],
      ),
    );
    expect(
      screen.getByRole('button', { name: 'Ran 2 actions, 2 waiting, Code, Edit File, Question' }),
    ).toBeInTheDocument();

    // Open question combined with a pending approval.
    view.rerender(
      draw(
        [
          { part: makePart('t1', 'done', 'bash_tool'), idx: 0 },
          { part: makeApprovalPart('a1'), idx: 1 },
          { part: makePart('q1', '', 'ask_user_question'), idx: 2 },
        ],
        ['q1'],
      ),
    );
    expect(
      screen.getByRole('button', {
        name: 'Ran 1 action, 2 waiting, Code, approval_probe, Question',
      }),
    ).toBeInTheDocument();

    // Real work running beside an open question keeps Running until work finishes.
    view.rerender(
      draw(
        [
          { part: makePart('t1', 'done', 'bash_tool'), idx: 0 },
          { part: makePart('t2', '', 'bash_tool'), idx: 1 },
          { part: makePart('q1', '', 'ask_user_question'), idx: 2 },
        ],
        ['q1'],
      ),
    );
    expect(screen.getByText('Running 1')).toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-animating', 'true');
  });
});

describe('ToolCallGroup failure fast path', () => {
  const RevealProbe = ({ onReveal }: { onReveal: () => void }) => {
    useFailedReveal(true, onReveal);
    return <div data-testid="probe" />;
  };
  const failedParts = [
    { part: makePart('c1', 'created', 'create_file'), idx: 0 },
    { part: makePart('c2', 'Error processing tool: disk full', 'create_file'), idx: 1 },
  ];
  const props = (onReveal: () => void) =>
    ({
      parts: failedParts,
      isSubmitting: false,
      isLast: false,
      showThinking: false,
      lastContentIdx: 1,
      renderPart: (_p: StoredContentPart, idx: number) => (
        <RevealProbe key={idx} onReveal={onReveal} />
      ),
    }) satisfies React.ComponentProps<typeof ToolCallGroup>;

  it('opens the group and asks its rows to open from the pill beside a standalone header', () => {
    const onReveal = jest.fn();
    renderGroup(props(onReveal));
    const header = screen.getByRole('button', { name: /1\/2 failed$/ });
    expect(header).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 failed call out of 2 calls' }));

    expect(header).toHaveAttribute('aria-expanded', 'true');
    /** Once per row the group rendered, after those rows mounted. */
    expect(onReveal).toHaveBeenCalledTimes(failedParts.length);
  });

  it.each(['created', 'Error processing tool: unavailable'])(
    'preserves a sparse partial batch with output %s',
    (output) => {
      renderGroup({
        ...props(jest.fn()),
        parts: [{ part: makePart('remaining', output, 'create_file'), idx: 0 }],
        labelPart: {
          part: {
            type: ContentTypes.ACTIVITY_LABEL,
            activity_label: 'Created the config files',
            pending: false,
            status: 'partial',
          } as TMessageContentParts,
          idx: 1,
        },
      });
      expect(screen.getByText('warning')).toBeInTheDocument();
    },
  );

  it.each([
    { type: ContentTypes.THINK, think: 'Remaining thought' },
    { type: ContentTypes.TEXT, text: 'Remaining commentary' },
  ])('preserves a failed batch marker with only a $type row', (part) => {
    renderGroup({
      ...props(jest.fn()),
      parts: [{ part: part as TMessageContentParts, idx: 0 }],
      labelPart: {
        part: {
          type: ContentTypes.ACTIVITY_LABEL,
          activity_label: 'Could not finish',
          pending: false,
          status: 'failed',
        } as TMessageContentParts,
        idx: 1,
      },
    });
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute('data-status', 'failed');
  });

  it('does not tint the title of a partially failed labeled group', () => {
    renderGroup({
      ...props(jest.fn()),
      labelPart: {
        part: {
          type: ContentTypes.ACTIVITY_LABEL,
          [ContentTypes.ACTIVITY_LABEL]: 'Created the config files',
          pending: false,
          status: 'partial',
        } as unknown as TMessageContentParts,
        idx: 2,
      },
    });
    expect(screen.getByText('Created the config files')).not.toHaveClass('text-text-warning');
  });

  it('clears the partial warning icon on a standalone labeled group once its failure is recovered', () => {
    const labelPart = {
      part: {
        type: ContentTypes.ACTIVITY_LABEL,
        activity_label: 'Created the config files',
        pending: false,
        status: 'partial',
      } as TMessageContentParts,
      idx: 2,
    };
    const { rerender } = render(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <RecoveredContext.Provider value={new Set(['c2'])}>
          <ToolCallGroup {...props(jest.fn())} labelPart={labelPart} />
        </RecoveredContext.Provider>
      </MessagePartsHostProvider>,
    );
    expect(screen.queryByText('warning')).toBeNull();
    expect(screen.queryByTestId('failed-reveal-pill')).toBeNull();

    rerender(
      <MessagePartsHostProvider host={createMessagePartsHost()}>
        <RecoveredContext.Provider value={new Set()}>
          <ToolCallGroup {...props(jest.fn())} labelPart={labelPart} />
        </RecoveredContext.Provider>
      </MessagePartsHostProvider>,
    );
    expect(screen.getByTestId('failed-reveal-pill')).toHaveTextContent('1 failed');
  });

  it('shows the failure count once, on the pill, when it stands alone', () => {
    renderGroup(props(jest.fn()));
    const header = screen.getByRole('button', { name: /1\/2 failed$/ });
    expect(header).not.toHaveTextContent('1/2 failed');
    expect(screen.getByTestId('failed-reveal-pill')).toHaveTextContent('1 failed');
  });

  it('hides the redundant failure count inside a phase', () => {
    renderGroup({ ...props(jest.fn()), withinActivityPhase: true });
    expect(screen.queryByText('1/2 failed')).toBeNull();
  });

  it('leaves the pill to a live phase without collapsing its running group', () => {
    renderGroup({
      ...props(jest.fn()),
      parts: [...failedParts, { part: makePart('c3', '', 'create_file'), idx: 2 }],
      lastContentIdx: 2,
      isSubmitting: true,
      parentPhaseOwnsFailurePill: true,
    });

    expect(screen.getAllByTestId('probe')).toHaveLength(3);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('failed-reveal-pill')).not.toBeInTheDocument();
  });

  it('leaves the pill to the phase header when nested in one', () => {
    renderGroup({ ...props(jest.fn()), withinActivityPhase: true });
    expect(screen.queryByTestId('failed-reveal-pill')).not.toBeInTheDocument();
  });

  it('opens for a request from a phase above when it holds a failure', () => {
    const onReveal = jest.fn();
    const { rerender } = render(
      <Host>
        <FailedRevealContext.Provider value={{ tick: 0, claimFocus: null }}>
          <ToolCallGroup {...props(onReveal)} withinActivityPhase />
        </FailedRevealContext.Provider>
      </Host>,
    );
    expect(screen.getAllByTestId('probe')).toHaveLength(2);
    rerender(
      <Host>
        <FailedRevealContext.Provider value={{ tick: 1, claimFocus: null }}>
          <ToolCallGroup {...props(onReveal)} withinActivityPhase />
        </FailedRevealContext.Provider>
      </Host>,
    );
    expect(onReveal).toHaveBeenCalled();
  });

  it('keeps an open header in its resting colour over railed rows', () => {
    renderGroup(props(jest.fn()));
    const header = screen.getByRole('button', { name: /1\/2 failed$/ });
    expect(header).not.toHaveClass('text-text-primary');
    fireEvent.click(header);
    expect(header).not.toHaveClass('text-text-primary');
    expect(screen.getByTestId('tool-call-group-panel').firstElementChild).toHaveClass('ps-6');
  });

  it('collapses from its rail, showing the knob on its header while the rail is hovered', () => {
    renderGroup(props(jest.fn()));
    const header = screen.getByRole('button', { name: /1\/2 failed$/ });
    fireEvent.click(header);
    const rail = screen.getByTestId('fold-rail');
    expect(rail).toHaveAttribute('tabindex', '-1');
    expect(rail).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    fireEvent.mouseEnter(rail);
    expect(header).toContainElement(screen.getByTestId('fold-rail-knob'));
    fireEvent.click(rail);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    /** Still drawn while the panel animates shut: a second click is a no-op. */
    fireEvent.click(rail);
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('grouped tool preparation', () => {
  it('keeps a collapsed group preparing until at least one call dispatches', () => {
    const first = makePart('first', '', 'lookup', '{"query":"first');
    const second = makePart('second', '', 'lookup', '{"query":"second');
    const parts = [
      { part: first, idx: 0 },
      { part: second, idx: 1 },
    ];
    const props = {
      parts,
      isSubmitting: true,
      isLast: true,
      showThinking: false,
      lastContentIdx: 1,
      renderPart: (_part: StoredContentPart, idx: number) => <div key={idx} />,
    };
    const { rerender } = renderGroup(props);
    fireEvent.click(screen.getByRole('button', { name: /^Preparing 2 actions/ }));
    expect(screen.getByRole('button', { name: /^Preparing 2 actions/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    const dispatched =
      first.type === ContentTypes.TOOL_CALL
        ? { ...first, tool_call: { ...first.tool_call, toolDispatchedAt: 100 } }
        : first;
    rerender(
      <Host>
        <ToolCallGroup {...props} parts={[{ part: dispatched, idx: 0 }, parts[1]]} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /^Running 2 actions/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    const closed = parts.map(({ part, idx }) => ({
      idx,
      part:
        part.type === ContentTypes.TOOL_CALL
          ? { ...part, tool_call: { ...part.tool_call, runStepStatus: 'cancelled' as const } }
          : part,
    }));
    rerender(
      <Host>
        <ToolCallGroup {...props} parts={closed} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /^Ran 2 actions/ })).toBeInTheDocument();
    expect(screen.queryByText(/^Preparing /)).not.toBeInTheDocument();
  });
});

describe('grouped subagent preparation', () => {
  const groupProps = (parts: TMessageContentParts[]) => ({
    parts: parts.map((part, idx) => ({ part, idx })),
    isSubmitting: true,
    isLast: true,
    showThinking: false,
    lastContentIdx: parts.length - 1,
    renderPart: (_part: StoredContentPart, idx: number) => <div key={idx} />,
  });

  it('names a batch of subagents being written by the agents it starts, then by the running agents', () => {
    const first = makePart('first', '', 'subagent', '{"intent":"Reviewing the change');
    const second = makePart('second', '', 'subagent', '{"intent":"Checking the tests');
    const { rerender } = renderGroup(groupProps([first, second]));
    expect(screen.getByRole('button', { name: /^Starting 2 subagents/ })).toBeInTheDocument();
    expect(screen.queryByText(/^Preparing /)).not.toBeInTheDocument();
    const dispatched =
      first.type === ContentTypes.TOOL_CALL
        ? { ...first, tool_call: { ...first.tool_call, toolDispatchedAt: 100 } }
        : first;
    rerender(
      <Host>
        <ToolCallGroup {...groupProps([dispatched, second])} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /^Running 2 agents/ })).toBeInTheDocument();
  });

  it('keeps the generic label for a batch that mixes subagents with other tools', () => {
    renderGroup(
      groupProps([
        makePart('first', '', 'subagent', '{"intent":"Reviewing'),
        makePart('second', '', 'lookup', '{"query":"second'),
      ]),
    );
    expect(screen.getByRole('button', { name: /^Preparing 2 actions/ })).toBeInTheDocument();
  });
});

describe('legacy function preparation groups', () => {
  it('prepares partial function arguments, then runs and settles using each call’s signals', () => {
    const legacy = (id: string, args: string, progress = 0.1): TMessageContentParts => ({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        id,
        type: ToolCallTypes.FUNCTION,
        function: { name: 'lookup', arguments: args, output: '' },
        progress,
      },
    });
    const props = (firstArgs: string, secondArgs: string, progress = 0.1) => ({
      parts: [
        { part: legacy('first', firstArgs, progress), idx: 0 },
        { part: legacy('second', secondArgs, progress), idx: 1 },
      ],
      isSubmitting: true,
      isLast: true,
      showThinking: false,
      lastContentIdx: 1,
      renderPart: (_part: StoredContentPart, idx: number) => <div key={idx} />,
    });
    const { rerender } = renderGroup(props('{"query":"first', '{"query":"second'));
    fireEvent.click(screen.getByRole('button', { name: /^Preparing 2 actions/ }));
    expect(screen.getByRole('button', { name: /^Preparing 2 actions/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    rerender(
      <Host>
        <ToolCallGroup {...props('{"query":"first"}', '{"query":"second')} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /^Running 2 actions/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    rerender(
      <Host>
        <ToolCallGroup {...props('{"query":"first', '{"query":"second', 1)} />
      </Host>,
    );
    expect(screen.getByRole('button', { name: /^Ran 2 actions/ })).toBeInTheDocument();
  });
});

describe('ToolCallGroup sole tool', () => {
  function Probe({ idx }: { idx: number }) {
    return <div data-testid={`probe-${idx}`}>{String(useToolAutoExpand())}</div>;
  }
  const props = (ids: string[]) =>
    ({
      parts: ids.map((id, idx) => ({ part: makePart(id), idx })),
      isSubmitting: false,
      isLast: false,
      showThinking: false,
      lastContentIdx: ids.length - 1,
      renderPart: (_p: StoredContentPart, idx: number) => <Probe key={idx} idx={idx} />,
    }) satisfies React.ComponentProps<typeof ToolCallGroup>;

  it('keeps a flattened result interactive rather than inert', () => {
    render(
      <Host>
        <GeneratedToolLabelContext.Provider value>
          <ToolCallGroup {...props(['only'])} />
        </GeneratedToolLabelContext.Provider>
      </Host>,
    );
    expect(screen.getByTestId('probe-0').closest('[inert]')).toBeNull();
  });

  it.each([['only'], ['first', 'second']])(
    'only compresses a generated group containing one call: %j',
    (...ids: string[]) => {
      function LabelProbe() {
        return (
          <div data-testid="generated-label">{String(useContext(GeneratedToolLabelContext))}</div>
        );
      }
      renderGroup({
        ...props(ids),
        labelPart: {
          part: {
            type: ContentTypes.ACTIVITY_LABEL,
            activity_label: 'Checked weather',
            pending: false,
          } as TMessageContentParts,
          idx: ids.length,
        },
        renderPart: (_part, idx) => <LabelProbe key={idx} />,
      });
      fireEvent.click(screen.getByRole('button', { expanded: false }));
      expect(screen.getAllByTestId('generated-label')[0]).toHaveTextContent(
        String(ids.length === 1),
      );
    },
  );

  it('keeps the tool header when Thoughts shares its group', () => {
    function Probe() {
      return <span data-testid="lone-with-thoughts">{String(useContext(LoneGroupContext))}</span>;
    }
    renderGroup({
      ...props(['only']),
      parts: [
        { part: makePart('only'), idx: 0 },
        { part: { type: ContentTypes.THINK, think: 'Checking' } as TMessageContentParts, idx: 1 },
      ],
      renderPart: () => <Probe />,
    });
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('lone-with-thoughts')).toHaveTextContent('false');
  });
  it('lets the grid panel shrink below its content height', () => {
    renderGroup(props(['first', 'second']));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('tool-call-group-panel').firstElementChild).toHaveClass('min-h-0');
  });

  it('opens the only tool call inside the group by default', () => {
    renderGroup(props(['only']));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('probe-0')).toHaveTextContent('true');
  });

  it('marks a one-call group as lone even when its phase holds several calls', () => {
    function LoneProbe() {
      return <div data-testid="lone">{String(useContext(LoneGroupContext))}</div>;
    }
    render(
      <Host>
        <SoleToolContext.Provider value={false}>
          <ToolCallGroup
            {...props(['only'])}
            renderPart={(_p: StoredContentPart, idx: number) => <LoneProbe key={idx} />}
          />
        </SoleToolContext.Provider>
      </Host>,
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('lone')).toHaveTextContent('true');
  });

  it('leaves a lone call its own row when a phase hides the title of its group', () => {
    function RowProbe() {
      const named = [useContext(LoneGroupContext), useContext(GeneratedToolLabelContext)];
      return <div data-testid="row">{named.join()}</div>;
    }
    renderGroup({
      ...props(['only']),
      labelPart: settledLabel,
      withinActivityPhase: true,
      renderPart: () => <RowProbe />,
    });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('row')).toHaveTextContent('false,false');
  });

  it('does not mark a two-call group as lone', () => {
    function LoneProbe({ idx }: { idx: number }) {
      return <div data-testid={`lone-${idx}`}>{String(useContext(LoneGroupContext))}</div>;
    }
    renderGroup({
      ...props(['a', 'b']),
      renderPart: (_p: StoredContentPart, idx: number) => <LoneProbe key={idx} idx={idx} />,
    });
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('lone-0')).toHaveTextContent('false');
  });

  it('keeps a one-call group collapsed when its phase holds several calls', () => {
    render(
      <Host>
        <SoleToolContext.Provider value={false}>
          <ToolCallGroup {...props(['only'])} />
        </SoleToolContext.Provider>
      </Host>,
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('probe-0')).toHaveTextContent('false');
  });

  it('leaves calls collapsed when the group holds more than one', () => {
    renderGroup(props(['a', 'b']));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByTestId('probe-0')).toHaveTextContent('false');
    expect(screen.getByTestId('probe-1')).toHaveTextContent('false');
  });
});

/**
 * A closed group has drawn none of its rows. Something that wants one of its calls on screen
 * (the session rail, taking a reader to a background tool) has to open the group first, and has
 * only the call's id to go on.
 */

describe('ToolCallGroup with calls the reviewer kept from running', () => {
  const decided = (
    id: string,
    decision: 'approve' | 'reject' | 'respond',
    name = 'lookup',
  ): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      id,
      name,
      args: '{}',
      output: 'text',
      runStepStatus: 'completed',
      approval: { actionId: 'a', allowed_decisions: ['approve', 'reject', 'respond'], decision },
    },
  });
  const label = (...parts: TMessageContentParts[]) => {
    renderGroup({
      parts: parts.map((part, idx) => ({ part, idx })),
      isSubmitting: false,
      isLast: false,
      showThinking: false,
      lastContentIdx: parts.length - 1,
      renderPart: () => null,
    });
    return screen.getByRole('button', { expanded: false }).getAttribute('aria-label');
  };

  it('says that all ran when each was approved', () => {
    expect(label(decided('a', 'approve'), decided('b', 'approve'))).toBe('Ran 2 actions, lookup');
  });

  it('counts the ones that did not run, and does not say that all did', () => {
    expect(label(decided('a', 'approve'), decided('b', 'reject'))).toBe(
      '2 actions, lookup, 1 not run',
    );
  });

  it('does not say that rejected searches searched', () => {
    expect(
      label(decided('a', 'reject', 'web_search'), decided('b', 'respond', 'web_search')),
    ).toMatch(/^2 actions, .*2 not run$/);
  });

  it('names a lone one', () => {
    expect(label(decided('a', 'respond'))).toBe('Not run: Lookup');
  });
});

describe("ToolCallGroup with a remote agent's steps", () => {
  const step = (tool: string, output?: string): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      id: tool,
      name: 'a2a_step',
      args: { tool },
      output,
      runStepStatus: 'completed',
    },
  });
  const label = (...parts: TMessageContentParts[]) => {
    renderGroup({
      parts: parts.map((part, idx) => ({ part, idx })),
      isSubmitting: false,
      isLast: false,
      showThinking: false,
      lastContentIdx: parts.length - 1,
      renderPart: () => null,
    });
    return screen.getByRole('button', { expanded: false }).getAttribute('aria-label');
  };
  it('says that all ran when each has a result', () => {
    expect(label(step('weather', '21'), step('search', ''))).toBe('Ran 2 actions, weather, search');
  });

  it('says how many have no result, and not that they ran', () => {
    expect(label(step('weather', '21'), step('search'))).toBe(
      '2 actions, weather, search, 1 without a result',
    );
  });
});

describe('ToolCallGroup notes outside the cut detail', () => {
  const decided = (id: string, decision: 'approve' | 'reject'): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      id,
      name: 'lookup',
      args: '{}',
      output: 'text',
      runStepStatus: 'completed',
      approval: { actionId: 'a', allowed_decisions: ['approve', 'reject', 'respond'], decision },
    },
  });
  const empty = (id: string): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      id,
      name: 'lookup',
      args: '{}',
      output: '[]',
      runStepStatus: 'completed',
      cause: 'empty',
    },
  });
  const stopped = (id: string): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      type: ToolCallTypes.TOOL_CALL,
      id,
      name: 'lookup',
      args: '{}',
      output: '',
      runStepStatus: 'cancelled',
    },
  });
  const renderCalls = (...parts: TMessageContentParts[]) =>
    renderGroup({
      parts: parts.map((part, idx) => ({ part, idx })),
      isSubmitting: false,
      isLast: false,
      showThinking: false,
      lastContentIdx: parts.length - 1,
      renderPart: () => null,
    });

  it('shows a single refused call outside the cut detail and once in the visible text', () => {
    renderCalls(decided('a', 'approve'), decided('b', 'reject'));
    const button = screen.getByRole('button', { name: '2 actions, lookup, 1 not run' });
    /** The cut detail carries only the tool names; the note is its next sibling. */
    const detail = within(button).getByTitle('lookup');
    expect(detail).not.toHaveTextContent('not run');
    const note = within(button).getByText('1 not run');
    expect(note.previousElementSibling).toBe(detail);
    expect(button.textContent?.match(/1 not run/g) ?? []).toHaveLength(1);
  });

  it('shows the empty and not-run notes together, empty first, outside the cut detail', () => {
    renderCalls(decided('a', 'approve'), empty('e'), decided('b', 'reject'));
    const button = screen.getByRole('button', {
      name: '3 actions, lookup, 1 not run, 1 empty',
    });
    const detail = within(button).getByTitle('lookup');
    const note = within(button).getByText('1 empty, 1 not run');
    expect(note.previousElementSibling).toBe(detail);
    expect(button.textContent?.match(/1 empty/g) ?? []).toHaveLength(1);
    expect(button.textContent?.match(/1 not run/g) ?? []).toHaveLength(1);
  });

  it('shows stopped calls outside the cut detail, before the other notes', () => {
    renderCalls(decided('a', 'approve'), stopped('s'), empty('e'), decided('b', 'reject'));
    const button = screen.getByRole('button', {
      name: '4 actions, lookup, 1 cancelled, 1 not run, 1 empty',
    });
    const note = within(button).getByText('1 cancelled, 1 empty, 1 not run');
    expect(note.previousElementSibling).toBe(within(button).getByTitle('lookup'));
    expect(button.textContent?.match(/1 cancelled/g) ?? []).toHaveLength(1);
  });

  it('counts several stopped calls outside the cut detail', () => {
    renderCalls(decided('a', 'approve'), stopped('s'), stopped('t'));
    const button = screen.getByRole('button', { name: /lookup, 2 cancelled$/ });
    const note = within(button).getByText('2 cancelled');
    expect(note.previousElementSibling).toBe(within(button).getByTitle('lookup'));
  });

  it('has no not-run note when every call ran', () => {
    renderCalls(decided('a', 'approve'), decided('b', 'approve'));
    const button = screen.getByRole('button', { name: 'Ran 2 actions, lookup' });
    expect(screen.queryByText(/not run/)).toBeNull();
    expect(button.textContent).not.toContain('not run');
  });
});
