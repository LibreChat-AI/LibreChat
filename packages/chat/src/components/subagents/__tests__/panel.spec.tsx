/**
 * @jest-environment jsdom
 */
import React, { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ContentTypes, EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import { Provider as JotaiProvider, createStore, useAtomValue, useSetAtom } from 'jotai';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  Agent,
  Agents,
  TMessage,
  SubagentControlResponse,
  ToolCallPartResponse,
  SubagentThreadView,
  ParentSubagentSummary,
} from 'librechat-data-provider';
import type { ChatSurface, SubagentPanelState } from '../../../react/subagents/surface';
import type { ActiveSubagentPanel } from '../../../react/subagents/state';
import type { SubagentsHost } from '../../../react/subagents/host';
import type { MessagePartsHost } from '../../../react/host';
import type { FollowedChat } from '../../../react/follow';
import {
  activeSubagentPanel,
  subagentProgressKey,
  subagentProgressByToolCallId,
} from '../../../react/subagents/state';
import { useOpenSubagentPanel, SubagentPanelStateContext } from '../../../react/subagents/surface';
import { initSubagentAggregatorState, initSubagentTickerState } from '../../../core';
import { createSubagentsHost } from '../../../__fixtures__/subagentsHost';
import { ChatSurfaceProvider } from '../../../react/subagents/provider';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { SubagentsHostProvider } from '../../../react/subagents/host';
import { subagentPanelState } from '../../../react/subagents/runtime';
import { pendingApprovalActionFamily } from '../../../react/approval';
import { MessagesHostProvider } from '../../../react/messages/host';
import { MessagePartsHostProvider } from '../../../react/host';
import { emptyToolCallChrome } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import SubagentThreadPanel from '../panel';

type JotaiStore = ReturnType<typeof createStore>;

const mockUseSubagentThreadQuery = jest.fn();
const mockUseToolCallPartQuery = jest.fn(
  (
    ..._args: unknown[]
  ): { data?: ToolCallPartResponse; isError: boolean; refetch?: () => Promise<unknown> } => ({
    data: undefined,
    isError: false,
  }),
);
const mockUseSubagentActivityStream = jest.fn();
/** Unset, as on a host that follows no thread: the panel then draws the durable view. */
const mockUseThreadChat = jest.fn();
const mockForkMutate = jest.fn();
const mockControlMutate = jest.fn();
const mockNavigateToConvo = jest.fn();
const mockNavigate = jest.fn();
/** Set by a test whose app offers a place beside the conversation. */
let mockOpenBeside: jest.Mock | undefined;
const mockShowToast = jest.fn();
const mockGetSubagentThread = jest.fn();
const mockApprovalProviderMounted = jest.fn();
const mockApprovalProviderUnmounted = jest.fn();
let mockIsMobile = false;
let mockCoarsePointer = false;
let mockViewportWidth: number | null = null;
let mockRemScale = 1;
let mockParentChildrenByMessage = new Map<string, ParentSubagentSummary[]>();
let mockParentChildrenByThread = new Map<string, ParentSubagentSummary>();
const mockRefreshParentChildren = jest.fn().mockResolvedValue(undefined);
/** The host's half of the chat surface, supplied here instead of reached for:
 *  what the panel promises is that it consults the preference and hands the
 *  words over, not which application atom either one lives in. */
let mockEnterToSend = true;
const mockClaimForeground = jest.fn();
const mockHandOffComposerText = jest.fn();
/** Real, per test: the panel reads the dispatching message from the parent
 *  conversation's loaded thread, the cache main chat itself renders from. */
let queryClient = new QueryClient();

/** The width at which the app lays the panel out as a sheet, before the reader's text scale. */
const SHEET_MAX_WIDTH = 868;

const agentFixture = (id: string, name: string, filepath?: string): Agent => ({
  id,
  name,
  description: null,
  created_at: 0,
  avatar: filepath == null ? null : { filepath, source: 'local' },
  provider: 'openAI',
  model: null,
  model_parameters: {
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
  },
});

/** The agents map the app's subagents host reads. */
const agentsMap: Record<string, Agent | undefined> = {
  'agent-1': agentFixture('agent-1', 'Analyst One', '/analyst.png'),
  'agent-2': agentFixture('agent-2', 'Analyst Two'),
};

/** The agent's avatar face, or an empty one: what main chat's author glyph and the actor picker
 *  both reduce to here. */
function AuthorFace({ src }: { src?: string }) {
  return src != null ? (
    <img src={src} alt="" data-testid="author-face" />
  ) : (
    <span data-testid="author-face" />
  );
}

const partsHost: MessagePartsHost = {
  useMessage: () => ({ messageId: 'parent-message' }),
  renderMarkdown: ({ content }) => <div>{content}</div>,
  useSmoothStreaming: () => false,
  useAgent: (agentId) => agentsMap[agentId],
  renderAgentIcon: () => null,
  renderAgentAvatar: (agent) => <AuthorFace src={agent?.avatar?.filepath} />,
  renderContentParts: () => null,
  renderImage: () => null,
  renderFilePreview: () => null,
  useFontSize: () => 'text-base',
  useShowThinking: () => false,
  useAutoExpandTools: () => false,
  useLaTeXParsing: () => false,
  useChatDirection: () => 'ltr',
  useUserTextPreferences: () => ({
    usernameDisplay: false,
    enableUserMsgMarkdown: false,
    collapseLongUserMessages: false,
  }),
  useUser: () => undefined,
  useFileMap: () => undefined,
  useToast: () => jest.fn(),
  useSandboxStarting: () => false,
  usePtcTrace: () => ({ entries: [], dropped: 0 }),
  useLoadedSkill: () => undefined,
  useToolArtifactClaim: () => [null, jest.fn()],
  useSteerEscalating: () => false,
  usePaneConversationId: () => null,
  useLiveAppliedSteer: () => [false, jest.fn()],
  useShare: () => ({}),
  useToolCallChrome: emptyToolCallChrome,
};

/** Main chat's author glyph, reduced to the face it draws: the agent's avatar
 *  when it has one. */
const messagesHost = createMessagesHost({
  renderMessageIcon: ({ agent, iconData }) => (
    <AuthorFace src={iconData?.iconURL ?? agent?.avatar?.filepath} />
  ),
});

/** The app's approval scope, reduced to the one thing the panel relies on: it mounts per key. */
function ApprovalScopeProbe({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    mockApprovalProviderMounted();
    return () => mockApprovalProviderUnmounted();
  }, []);
  return children;
}

const subagentsHost: SubagentsHost = createSubagentsHost({
  useAgentsMap: () => agentsMap,
  useThreadChat: (...args) => mockUseThreadChat(...args),
  useThread: (...args) => mockUseSubagentThreadQuery(...args),
  loadThread: (...args) => mockGetSubagentThread(...args),
  useToolCallPart: (...args) => {
    const query = mockUseToolCallPartQuery(...args);
    return {
      data: query.data,
      isError: query.isError,
      refetch: () => void query.refetch?.(),
    };
  },
  useContinueChat: (options) => ({
    mutate: (payload) => mockForkMutate(payload, options),
    isLoading: false,
  }),
  useControl: (options) => ({
    mutate: (variables) =>
      mockControlMutate(variables, {
        onSuccess: (result: SubagentControlResponse) => options.onSuccess?.(result, variables),
        onError: (error: unknown) => options.onError?.(error, variables),
      }),
    isLoading: false,
  }),
  useNavigation: () => ({
    openConversation: (conversation) => mockNavigateToConvo(conversation),
    openConversationId: (conversationId) => mockNavigate(conversationId),
    ...(mockOpenBeside != null && { openBeside: mockOpenBeside }),
  }),
  /** The app scales the sheet breakpoint by the reader's text size before it asks. */
  useSheetLayout: () =>
    mockViewportWidth == null ? mockIsMobile : mockViewportWidth <= SHEET_MAX_WIDTH * mockRemScale,
  renderApprovalScope: ({ scopeKey, children }) => (
    <ApprovalScopeProbe key={scopeKey}>{children}</ApprovalScopeProbe>
  ),
});

/** The panel's own state: the real atoms, except the activity stream, which would open a
 *  transport. */
const panelState: SubagentPanelState = {
  ...subagentPanelState,
  useActivityStream: (...args) => mockUseSubagentActivityStream(...args),
};

function Root({
  seed,
  children,
}: {
  seed?: (store: JotaiStore) => void;
  children: React.ReactNode;
}) {
  const [store] = useState(() => {
    const created = createStore();
    seed?.(created);
    return created;
  });
  const surface: ChatSurface = {
    enterToSend: mockEnterToSend,
    maximizeChatSpace: false,
    showScrollButton: true,
    composerBindings: {
      shortcutsEnabled: true,
      submitOverride: undefined,
      yieldedChords: new Set<string>(),
    },
    claimForeground: mockClaimForeground,
    handOffComposerText: mockHandOffComposerText,
  };
  return (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={store}>
        <MessagePartsHostProvider host={partsHost}>
          <MessagesHostProvider host={messagesHost}>
            <SubagentsHostProvider host={subagentsHost}>
              <ChatSurfaceProvider value={surface}>
                <SubagentPanelStateContext.Provider value={panelState}>
                  {children}
                </SubagentPanelStateContext.Provider>
              </ChatSurfaceProvider>
            </SubagentsHostProvider>
          </MessagesHostProvider>
        </MessagePartsHostProvider>
      </JotaiProvider>
    </QueryClientProvider>
  );
}

jest.mock('../../../react/subagents/parents', () => ({
  ...jest.requireActual('../../../react/subagents/parents'),
  useParentSubagents: () => ({
    byMessageId: mockParentChildrenByMessage,
    byThreadId: mockParentChildrenByThread,
    refresh: mockRefreshParentChildren,
  }),
}));

jest.mock('../conversation', () => ({
  __esModule: true,
  default: function MockConversation({
    turns,
    author,
    parentAuthor,
    stateByTask,
    detailStateByTask,
    onLoadTurnDetails,
  }: {
    author: { name: string; icon: React.ReactNode };
    parentAuthor: { name: string };
    turns: Array<{
      taskId: string;
      briefing?: boolean;
      outcome?: { text: string };
      trigger: { summary: string };
      activity: { items: Array<{ text?: string }>; activityTruncated?: boolean };
    }>;
    stateByTask?: ReadonlyMap<string, string>;
    detailStateByTask?: ReadonlyMap<string, string>;
    onLoadTurnDetails?: (taskId: string) => void;
  }) {
    const { useContext } = jest.requireActual<typeof import('react')>('react');
    const { TaskContentScopeContext } = jest.requireActual<
      typeof import('../../../react/subagents/scope')
    >('../../../react/subagents/scope');
    const scope = useContext(TaskContentScopeContext);
    return (
      <div
        data-testid="subagent-conversation"
        data-receipt-scope={JSON.stringify(scope)}
        data-state={turns[0] == null ? undefined : stateByTask?.get(turns[0].taskId)}
        data-author={author.name}
        data-parent-author={parentAuthor.name}
      >
        {author.icon}
        {turns.map((turn) => (
          <div
            key={turn.taskId}
            data-testid="conversation-turn"
            data-outcome={turn.outcome?.text}
            data-briefing={turn.briefing === true ? 'true' : undefined}
          >
            {turn.trigger.summary}
            {turn.activity.items.map((item, index) => (
              <span key={index}>{item.text}</span>
            ))}
            {turn.activity.activityTruncated === true && onLoadTurnDetails != null && (
              <button type="button" onClick={() => onLoadTurnDetails(turn.taskId)}>
                {`load-${turn.taskId}`}
              </button>
            )}
            {detailStateByTask?.get(turn.taskId)}
          </div>
        ))}
      </div>
    );
  },
}));

jest.mock('../followed', () => ({
  __esModule: true,
  default: function MockFollowedThread({
    threadId,
    agentId,
    followed,
    briefAuthor,
    controls,
    onCancelControl,
  }: {
    threadId: string;
    agentId?: string;
    briefAuthor?: { label: string };
    followed: { isLoading: boolean };
    controls?: Array<{ controlId?: string; status: string }>;
    onCancelControl?: (controlId: string) => void;
  }) {
    const { useContext } = jest.requireActual<typeof import('react')>('react');
    const { TaskContentScopeContext } = jest.requireActual<
      typeof import('../../../react/subagents/scope')
    >('../../../react/subagents/scope');
    const scope = useContext(TaskContentScopeContext);
    return (
      <div
        data-testid="followed-thread"
        data-thread={threadId}
        data-agent={agentId}
        data-brief-author={briefAuthor?.label}
        data-loading={String(followed.isLoading)}
        data-receipt-scope={JSON.stringify(scope)}
        data-controls={(controls ?? []).map((control) => control.status).join(',')}
      >
        {onCancelControl != null &&
          (controls ?? []).map((control) => (
            <button
              key={control.controlId}
              type="button"
              onClick={() => onCancelControl(control.controlId ?? '')}
            >
              {`withdraw-${control.controlId}`}
            </button>
          ))}
      </div>
    );
  },
}));

jest.mock('../transcript', () => ({
  SubagentActivityScrollSurface: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="shared-scroll-surface">{children}</div>
  ),
  SubagentActivity: function MockActivity({
    activity,
    activityId,
    state,
    onCancelControl,
  }: {
    activity: {
      status: string;
      prompt?: string;
      items: Array<{ type: string; text?: string }>;
      controls?: Array<{ invocationId: string; status: string }>;
    };
    activityId?: string;
    state: string;
    onCancelControl?: (controlId: string) => void;
  }) {
    const { useContext } = jest.requireActual<typeof import('react')>('react');
    const { TaskContentScopeContext } = jest.requireActual<
      typeof import('../../../react/subagents/scope')
    >('../../../react/subagents/scope');
    const scope = useContext(TaskContentScopeContext);
    return (
      <div
        data-testid="shared-activity"
        data-receipt-scope={JSON.stringify(scope)}
        data-activity-id={activityId}
        data-state={state}
        data-status={activity.status}
        data-can-withdraw={onCancelControl != null ? 'true' : 'false'}
      >
        {activity.prompt}
        {activity.items.map((item, index) => (
          <span key={index}>{item.text ?? item.type}</span>
        ))}
        {activity.controls?.map((control) => (
          <span key={control.invocationId}>{control.status}</span>
        ))}
        {onCancelControl != null && (
          <button
            type="button"
            data-testid="withdraw-control"
            onClick={() => onCancelControl('control-1')}
          />
        )}
      </div>
    );
  },
}));

/** The shared composer's own Enter contract, for the mock to fall back on when
 *  a host supplies no key policy. */
const mockComposerVerdict = (
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  submitOnEnter: boolean,
): 'submit' | 'newline' | 'none' => {
  if (event.key !== 'Enter' || event.shiftKey) return 'none';
  if (!submitOnEnter && !(event.metaKey || event.ctrlKey)) return 'newline';
  return 'submit';
};

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Alert: ({ children, ...props }: React.ComponentProps<'div'>) => (
    <div role="alert" {...props}>
      {children}
    </div>
  ),
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  Skeleton: () => null,
  /** Renders the anchored control itself; the tooltip text is the control's
   *  accessible name here, which is what the assertions read. */
  TooltipAnchor: ({ render }: { render: React.ReactElement }) => render,
  ControlCombobox: ({
    items,
    setValue,
    ariaLabel,
    displayValue,
    onOpenChange,
    disabled,
    variant,
  }: {
    variant?: string;
    items: { value: string; label: string }[];
    setValue: (value: string) => void;
    ariaLabel: string;
    displayValue?: string;
    onOpenChange?: (open: boolean) => void;
    disabled?: boolean;
  }) => (
    <div>
      <button
        type="button"
        role="combobox"
        aria-controls="mock-combobox-options"
        aria-expanded="true"
        aria-label={ariaLabel}
        data-variant={variant}
        disabled={disabled}
        onClick={() => onOpenChange?.(true)}
      >
        {displayValue}
      </button>
      <div id="mock-combobox-options">
        {items.map((item) => (
          <button
            key={item.value}
            type="button"
            role="option"
            aria-selected="false"
            disabled={disabled}
            onClick={() => setValue(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  ),
  /** Mirrors the real composer's contract: one field, the caller's action row,
   *  and a send control whose accessible name says what Enter will do. */
  Composer: ({
    value,
    onChange,
    onSubmit,
    canSubmit,
    submitLabel,
    ariaLabel,
    placeholder,
    disabled,
    actions,
    submitOnEnter = true,
    resolveKeyVerdict,
    maxLength,
    onStop,
    stopLabel,
    submitActions,
  }: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: (event?: React.KeyboardEvent<HTMLTextAreaElement>) => void;
    canSubmit: boolean;
    submitLabel: string;
    ariaLabel: string;
    placeholder?: string;
    disabled?: boolean;
    actions?: React.ReactNode;
    submitOnEnter?: boolean;
    resolveKeyVerdict?: (
      event: React.KeyboardEvent<HTMLTextAreaElement>,
      isComposing: boolean,
    ) => 'submit' | 'block' | 'newline' | 'none';
    maxLength?: number;
    onStop?: () => void;
    stopLabel?: string;
    submitActions?: Array<{
      key: string;
      label: string;
      disabled?: boolean;
      onClick: () => void;
    }>;
  }) => (
    <div>
      <textarea
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          const verdict =
            resolveKeyVerdict?.(event, false) ?? mockComposerVerdict(event, submitOnEnter);
          if (verdict !== 'submit') return;
          event.preventDefault();
          /** The real composer hands the submitting event to the host, which is
           *  how a chord picks its control; a pointer click passes nothing. */
          if (canSubmit && value.trim() !== '') onSubmit(event);
        }}
      />
      {actions}
      {/* The real composer hides these behind the send control until it is
          hovered; rendering them inline keeps them reachable to assertions. */}
      {(submitActions ?? []).map((action) => (
        <button
          key={action.key}
          type="button"
          aria-disabled={action.disabled === true}
          onClick={action.disabled === true ? undefined : action.onClick}
        >
          {action.label}
        </button>
      ))}
      {onStop != null && value.trim() === '' ? (
        <button type="button" aria-label={stopLabel} onClick={onStop}>
          {stopLabel}
        </button>
      ) : (
        <button
          type="button"
          aria-label={submitLabel}
          disabled={disabled === true || !canSubmit}
          onClick={() => onSubmit()}
        >
          {submitLabel}
        </button>
      )}
    </div>
  ),
  useMediaQuery: (query: string) => query.includes('hover') && mockCoarsePointer,
  /** The real trap: its Escape listener is native and sits on the panel, so it
   *  runs before the panel's own React handler. Stubbing it made the panel's
   *  Escape assertions pass in both directions. */
  useFocusTrap: jest.requireActual('@librechat/client').useFocusTrap,
  useToastContext: () => ({ showToast: mockShowToast }),
}));

beforeAll(initEnglish);

jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  ArrowUpRight: () => null,
  CornerUpLeft: () => null,
  CheckCircle2: () => null,
  Clock: () => null,
  Clock3: () => null,
  Feather: () => null,
  OctagonPause: () => null,
  ExternalLink: () => null,
  FormInput: () => null,
  Globe: () => null,
  X: () => null,
  XCircle: () => null,
  Zap: () => null,
}));

const selection: ActiveSubagentPanel = {
  host: 'conversation',
  parentConversationId: 'parent-conversation',
  parentMessageId: 'parent-message',
  toolCallId: 'tool-call',
  partIndex: 2,
  subagentType: 'researcher',
  initialProgress: 1,
  isSubmitting: false,
  durable: { threadId: 'child-thread', taskId: 'task' },
};

const completedView: SubagentThreadView = {
  threadId: 'child-thread',
  parentConversationId: 'parent-conversation',
  parentMessageId: 'parent-message',
  parentToolCallId: 'tool-call',
  subagentType: 'researcher',
  subagentKind: 'agent',
  depth: 1,
  agentId: 'agent-1',
  title: 'Research child',
  status: 'completed',
  activity: [{ type: 'writing', text: 'The release is ready.' }],
  activityTruncated: false,
  historyTruncated: true,
  messages: [
    {
      messageId: 'task:user',
      parentMessageId: null,
      role: 'user',
      text: 'Investigate the release.',
    },
    {
      messageId: 'task:assistant',
      parentMessageId: 'task:user',
      role: 'assistant',
      text: 'The release is ready.',
      textTruncated: true,
    },
  ],
};

const completedTurns: SubagentThreadView['turns'] = [
  {
    taskId: 'task',
    trigger: { kind: 'parent_dispatch', summary: 'Historical request.' },
    status: 'completed',
    activity: completedView.activity,
    activityTruncated: false,
    messages: completedView.messages,
  },
];

describe('SubagentThreadPanel', () => {
  beforeEach(() => {
    /** The app's jest config clears mock calls between tests; this package's does not. */
    jest.clearAllMocks();
    mockUseThreadChat.mockReset();
    queryClient = new QueryClient();
    window.sessionStorage.clear();
    window.localStorage.clear();
    mockIsMobile = false;
    mockCoarsePointer = false;
    mockViewportWidth = null;
    mockRemScale = 1;
    mockEnterToSend = true;
    mockOpenBeside = undefined;
    mockClaimForeground.mockClear();
    mockHandOffComposerText.mockClear();
    mockApprovalProviderMounted.mockClear();
    mockApprovalProviderUnmounted.mockClear();
    mockForkMutate.mockClear();
    mockControlMutate.mockClear();
    mockNavigateToConvo.mockClear();
    mockNavigate.mockClear();
    mockShowToast.mockClear();
    mockGetSubagentThread.mockReset();
    mockRefreshParentChildren.mockClear();
    mockParentChildrenByMessage = new Map();
    mockParentChildrenByThread = new Map();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([false, true])(
    'provides the exact durable receipt scope with conversation projection=%s',
    (projected) => {
      mockUseSubagentThreadQuery.mockReturnValue({
        data: {
          ...completedView,
          messages: projected ? completedView.messages : [],
          turns: projected ? completedTurns : undefined,
        },
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      render(
        <Root>
          <SubagentThreadPanel selection={selection} />
        </Root>,
      );
      const surface =
        screen.queryByTestId('shared-activity') ?? screen.getByTestId('subagent-conversation');
      expect(surface).toHaveAttribute(
        'data-receipt-scope',
        JSON.stringify({
          parentConversationId: selection.parentConversationId,
          threadId: 'child-thread',
          taskId: 'task',
        }),
      );
    },
  );

  it('isolates historical event receipt scopes from the selected task', () => {
    const child: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'researcher',
      subagentKind: 'agent',
      title: 'Worker',
      origin: 'event',
      actorId: 'actor',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [
        { taskId: 'task', status: 'completed' },
        { taskId: 'earlier', status: 'completed' },
      ],
      tasksTruncated: false,
    };
    mockParentChildrenByThread = new Map([[child.threadId, child]]);
    mockParentChildrenByMessage = new Map([['parent-message', [child]]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, turns: undefined },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            event: { actorId: 'actor', progressKey: 'event-task:child-thread:task' },
          }}
        />
      </Root>,
    );
    expect(
      screen
        .getAllByTestId('shared-activity')
        .map((surface) => JSON.parse(surface.getAttribute('data-receipt-scope')!)),
    ).toEqual([
      { parentConversationId: 'parent-conversation', threadId: 'child-thread', taskId: 'earlier' },
      { parentConversationId: 'parent-conversation', threadId: 'child-thread', taskId: 'task' },
    ]);
  });

  it('does not provide private receipt scope for a foreground activity without a durable task', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, durable: undefined }} />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-receipt-scope',
      'null',
    );
  });
  it.each(['agent-1', 'missing-agent', 'self'])(
    'resolves the saved foreground identity %s in the panel',
    (subagentType) => {
      mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
      const foregroundSelection = {
        ...selection,
        durable: undefined,
        subagentType,
        subagentIdentity: {
          subagentKind: 'agent' as const,
          subagentAgentId: subagentType === 'self' ? 'agent-2' : subagentType,
        },
      };
      /** The dispatching agent, as main chat holds it: a self-spawn is that
       *  agent working on its own behalf, so it takes the parent's name. */
      queryClient.setQueryData<TMessage[]>(
        [QueryKeys.messages, 'parent-conversation'],
        [
          {
            messageId: 'parent-message',
            parentMessageId: null,
            conversationId: 'parent-conversation',
            isCreatedByUser: false,
            endpoint: EModelEndpoint.agents,
            model: 'agent-2',
            sender: 'Analyst Two',
            text: '',
          },
        ],
      );
      const { container } = render(
        <Root>
          <SubagentThreadPanel selection={foregroundSelection} />
        </Root>,
      );
      const titles: Record<string, string> = {
        'agent-1': 'Analyst One',
        'missing-agent': 'Agent',
        self: 'Analyst Two',
      };
      expect(screen.getByRole('heading', { name: titles[subagentType] })).toBeInTheDocument();
      /** Never the id: an unresolvable agent is named generically. */
      expect(screen.queryByText(/missing-agent/)).not.toBeInTheDocument();
      if (subagentType === 'agent-1') {
        expect(container.querySelector('header img[src="/analyst.png"]')).toBeInTheDocument();
      }
    },
  );

  it('opens on a call still being written as an unnamed subagent with a pending face', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    const { container } = render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            durable: undefined,
            subagentType: '',
            initialProgress: 0,
            isSubmitting: true,
            briefing: true,
            prompt: 'Ask the reviewer to',
          }}
        />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Subagent' })).toBeInTheDocument();
    expect(screen.queryByText(/^agent$/)).not.toBeInTheDocument();
    expect(container.querySelector('header [data-subagent-pending-face]')).toBeInTheDocument();
    const turn = screen.getByTestId('conversation-turn');
    expect(turn).toHaveAttribute('data-briefing', 'true');
    expect(turn).toHaveTextContent('Ask the reviewer to');
  });

  it('shows the child once it reports, even if the card never cleared its briefing snapshot', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    const progressKey = subagentProgressKey(
      selection.parentMessageId,
      selection.toolCallId,
      selection.partIndex,
    );
    render(
      <Root
        seed={(jotai) =>
          jotai.set(subagentProgressByToolCallId(progressKey), {
            subagentRunId: 'child-run',
            subagentType: 'researcher',
            status: 'message_delta',
            contentParts: [{ type: ContentTypes.TEXT, text: 'Child is working.' }],
            aggregatorState: initSubagentAggregatorState(),
            tickerState: initSubagentTickerState(),
            coverage: 'suffix',
          })
        }
      >
        <SubagentThreadPanel
          selection={{
            ...selection,
            durable: undefined,
            initialProgress: 0,
            isSubmitting: true,
            briefing: true,
            prompt: 'Ask the reviewer to check the fix.',
          }}
        />
      </Root>,
    );
    expect(screen.getByTestId('conversation-turn')).not.toHaveAttribute('data-briefing');
  });

  it('keeps the selected stream occurrence when storage compacts a reused tool-call id', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    const selected: ActiveSubagentPanel = {
      ...selection,
      durable: undefined,
      partIndex: 3,
      progressPartIndex: 3,
      initialProgress: 0,
      isSubmitting: true,
    };
    const root = (partIndex: number) => (
      <Root
        seed={(jotai) => {
          for (const [index, text] of [
            [1, 'Another child with the reused call id.'],
            [3, 'Buffered work from the selected child.'],
          ] as const) {
            jotai.set(
              subagentProgressByToolCallId(
                subagentProgressKey(selected.parentMessageId, selected.toolCallId, index),
              ),
              {
                subagentRunId: String(index),
                subagentType: 'researcher',
                status: 'message_delta',
                contentParts: [{ type: ContentTypes.TEXT, text }],
                aggregatorState: initSubagentAggregatorState(),
                tickerState: initSubagentTickerState(),
                coverage: 'suffix',
              },
            );
          }
        }}
      >
        <SubagentThreadPanel selection={{ ...selected, partIndex }} />
      </Root>
    );
    const { rerender } = render(root(3));
    expect(screen.getByText('Buffered work from the selected child.')).toBeInTheDocument();
    rerender(root(1));

    expect(screen.getByText('Buffered work from the selected child.')).toBeInTheDocument();
    expect(screen.queryByText('Another child with the reused call id.')).not.toBeInTheDocument();
    expect(mockApprovalProviderMounted).toHaveBeenCalledTimes(1);
    expect(mockApprovalProviderUnmounted).not.toHaveBeenCalled();
  });

  it('names a call still being written by the saved agent its requested type is', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    const { container } = render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            durable: undefined,
            subagentType: 'agent-1',
            initialProgress: 0,
            isSubmitting: true,
          }}
        />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Analyst One' })).toBeInTheDocument();
    expect(container.querySelector('header img[src="/analyst.png"]')).toBeInTheDocument();
    expect(container.querySelector('header [data-subagent-pending-face]')).toBeNull();
    expect(screen.getByTestId('conversation-turn')).not.toHaveAttribute('data-briefing');
  });

  it('does not name a stored call without an identity by its requested type', () => {
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
    render(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, durable: undefined, subagentType: 'agent-1' }}
        />
      </Root>,
    );
    expect(screen.queryByRole('heading', { name: 'Analyst One' })).not.toBeInTheDocument();
  });

  it('uses the durable title when the child agent is unavailable', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, agentId: 'agent_deleted', title: 'Historical Reviewer' },
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Historical Reviewer' })).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveAttribute(
      'placeholder',
      'Message Historical Reviewer',
    );
  });

  it('restores a self-spawn with the complete historical parent author', () => {
    queryClient.setQueryData<TMessage[]>(
      [QueryKeys.messages, 'parent-conversation'],
      [
        {
          messageId: 'parent-message',
          parentMessageId: null,
          conversationId: 'parent-conversation',
          isCreatedByUser: false,
          endpoint: EModelEndpoint.agents,
          model: 'agent_deleted',
          sender: 'Historical Parent',
          iconURL: '/historical-parent.png',
          text: '',
        },
      ],
    );
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: {
        ...completedView,
        subagentType: 'self',
        agentId: 'agent_deleted',
        turns: completedTurns,
      },
    });
    const { container } = render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            subagentType: 'self',
          }}
        />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Historical Parent' })).toBeInTheDocument();
    expect(container.querySelector('header img[src="/historical-parent.png"]')).toBeInTheDocument();
    const conversation = screen.getByTestId('subagent-conversation');
    expect(conversation).toHaveAttribute('data-author', 'Historical Parent');
    expect(within(conversation).getByRole('img', { hidden: true })).toHaveAttribute(
      'src',
      '/historical-parent.png',
    );
  });

  it.each(['selection', 'durable'])(
    'keeps a graph named self distinct from its parent (%s identity)',
    (source) => {
      queryClient.setQueryData<TMessage[]>(
        [QueryKeys.messages, 'parent-conversation'],
        [
          {
            messageId: 'parent-message',
            parentMessageId: null,
            conversationId: 'parent-conversation',
            isCreatedByUser: false,
            endpoint: EModelEndpoint.agents,
            model: 'agent_deleted',
            sender: 'Historical Parent',
            iconURL: '/historical-parent.png',
            text: '',
          },
        ],
      );
      mockUseSubagentThreadQuery.mockReturnValue({
        isLoading: false,
        isError: false,
        data: {
          ...completedView,
          agentId: undefined,
          subagentType: 'self',
          title: 'self',
          subagentKind: source === 'durable' ? 'graph' : undefined,
          turns: completedTurns,
        },
      });
      const { container } = render(
        <Root>
          <SubagentThreadPanel
            selection={{
              ...selection,
              subagentType: 'self',
              subagentIdentity:
                source === 'selection'
                  ? { subagentKind: 'graph', subagentAgentId: 'graph:self' }
                  : undefined,
            }}
          />
        </Root>,
      );
      expect(screen.getByRole('heading', { name: 'self' })).toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-author', 'self');
      expect(container.querySelector('header img[src="/historical-parent.png"]')).toBeNull();
    },
  );

  it.each([false, true])(
    'preserves indexed graph identity before query success (failed: %s)',
    (failed) => {
      const child: ParentSubagentSummary = {
        threadId: 'child-thread',
        parentMessageId: 'parent-message',
        subagentType: 'self',
        subagentKind: 'graph',
        title: 'self',
        origin: 'tool',
        status: 'completed',
        latestTaskId: 'task',
        tasks: [{ taskId: 'task', status: 'completed' }],
        tasksTruncated: false,
      };
      mockParentChildrenByThread.set(child.threadId, child);
      queryClient.setQueryData<TMessage[]>(
        [QueryKeys.messages, 'parent-conversation'],
        [
          {
            messageId: 'parent-message',
            parentMessageId: null,
            conversationId: 'parent-conversation',
            isCreatedByUser: false,
            endpoint: EModelEndpoint.agents,
            model: 'agent_deleted',
            sender: 'Historical Parent',
            iconURL: '/historical-parent.png',
            text: '',
          },
        ],
      );
      mockUseSubagentThreadQuery.mockReturnValue({ isLoading: !failed, isError: failed });
      const { container } = render(
        <Root>
          <SubagentThreadPanel selection={{ ...selection, subagentType: 'self' }} />
        </Root>,
      );
      expect(screen.getByRole('heading', { name: 'self' })).toBeInTheDocument();
      expect(container.querySelector('header img[src="/historical-parent.png"]')).toBeNull();
    },
  );

  it('refreshes dispatch-lane attribution when switching streamed tool calls in one parent turn', async () => {
    const first: TMessage = {
      messageId: 'parent-message',
      parentMessageId: null,
      conversationId: 'parent-conversation',
      isCreatedByUser: false,
      text: '',
      endpoint: EModelEndpoint.agents,
      model: 'agent-2',
      sender: 'Analyst Two',
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          agentId: 'agent-2',
          tool_call: { id: 'first-call', name: 'subagent', args: {} },
        },
      ],
    };
    queryClient.setQueryData([QueryKeys.messages, 'parent-conversation'], [first]);
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, turns: completedTurns },
    });
    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, toolCallId: 'first-call' }} />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst Two',
    );
    await act(async () => {
      queryClient.setQueryData(
        [QueryKeys.messages, 'parent-conversation'],
        [
          {
            ...first,
            content: [
              ...(first.content ?? []),
              {
                type: ContentTypes.TOOL_CALL,
                agentId: 'agent-1',
                tool_call: { id: 'second-call', name: 'subagent', args: {} },
              },
            ],
          },
        ],
      );
    });
    rerender(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, toolCallId: 'second-call' }} />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst One',
    );
    await act(async () => {
      queryClient.setQueryData(
        [QueryKeys.messages, 'parent-conversation'],
        [{ ...first, sender: 'Changed snapshot', text: 'Later chunk' }],
      );
    });
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst One',
    );
  });

  it('switches repeated provider IDs between parallel dispatch occurrences', async () => {
    const first: TMessage = {
      messageId: 'parent-message',
      parentMessageId: null,
      conversationId: 'parent-conversation',
      isCreatedByUser: false,
      text: '',
      endpoint: EModelEndpoint.agents,
      model: 'agent-2',
      sender: 'Analyst Two',
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          agentId: 'agent-2',
          tool_call: { id: 'repeat', name: 'subagent', args: {} },
        },
      ],
    };
    queryClient.setQueryData([QueryKeys.messages, 'parent-conversation'], [first]);
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, turns: completedTurns },
    });
    const { rerender } = render(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, durable: undefined, toolCallId: 'repeat', partIndex: 0 }}
        />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst Two',
    );
    await act(async () => {
      queryClient.setQueryData(
        [QueryKeys.messages, 'parent-conversation'],
        [
          {
            ...first,
            content: [
              ...(first.content ?? []),
              {
                type: ContentTypes.TOOL_CALL,
                agentId: 'agent-1',
                tool_call: { id: 'repeat', name: 'subagent', args: {} },
              },
            ],
          },
        ],
      );
    });
    rerender(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, durable: undefined, toolCallId: 'repeat', partIndex: 1 }}
        />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst One',
    );
  });

  it.each([false, true])(
    'retains an indexed saved agent while durable details are unavailable (failed: %s)',
    (failed) => {
      const child: ParentSubagentSummary = {
        threadId: 'child-thread',
        parentMessageId: 'parent-message',
        subagentType: 'agent-2',
        subagentKind: 'agent',
        agentId: 'agent-2',
        title: 'Analyst Two',
        origin: 'tool',
        status: 'completed',
        latestTaskId: 'task',
        tasks: [{ taskId: 'task', status: 'completed' }],
        tasksTruncated: false,
      };
      mockParentChildrenByThread.set(child.threadId, child);
      mockUseSubagentThreadQuery.mockReturnValue({ isLoading: !failed, isError: failed });
      render(
        <Root>
          <SubagentThreadPanel
            selection={{ ...selection, subagentType: 'agent-2', subagentIdentity: undefined }}
          />
        </Root>,
      );
      expect(screen.getByRole('heading', { name: 'Analyst Two' })).toBeInTheDocument();
    },
  );

  it.each(
    ['Historical Reviewer', 'Subagent: Reviewer', 'self', 'agent_research_team'].flatMap((title) =>
      [false, true].map((failed) => ({ title, failed })),
    ),
  )('retains an unavailable indexed agent title $title (failed: $failed)', ({ title, failed }) => {
    const child: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent_deleted',
      subagentKind: 'agent',
      agentId: 'agent_deleted',
      title,
      origin: 'tool',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: false,
    };
    mockParentChildrenByThread.set(child.threadId, child);
    mockUseSubagentThreadQuery.mockReturnValue({ isLoading: !failed, isError: failed });
    const view = render(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, subagentType: 'agent_deleted', subagentIdentity: undefined }}
        />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-author', title);
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, agentId: 'agent_deleted', title },
    });
    view.rerender(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, subagentType: 'agent_deleted', subagentIdentity: undefined }}
        />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', `Message ${title}`);
  });

  it('preserves a literal graph display title beginning with Subagent:', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: {
        ...completedView,
        agentId: undefined,
        subagentKind: 'graph',
        subagentType: 'Subagent: research',
        title: 'Subagent: research',
        turns: completedTurns,
      },
    });
    render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, subagentType: 'Subagent: research' }} />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Subagent: research' })).toBeInTheDocument();
  });

  it.each(['self', 'researcher'])(
    'resolves a restored %s dispatch by thread handle rather than its placeholder index',
    (type) => {
      const handle = (threadId: string) =>
        JSON.stringify({
          background_task_id: 'task',
          subagent_thread_id: threadId,
          tool: 'subagent',
          subagent_type: type,
          status: 'running',
          message: 'Poll using background_task_id task.',
        });
      const dispatch: TMessage = {
        messageId: 'parent-message',
        parentMessageId: null,
        conversationId: 'parent-conversation',
        isCreatedByUser: false,
        text: '',
        endpoint: EModelEndpoint.agents,
        model: 'agent-2',
        sender: 'Analyst Two',
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            agentId: 'agent-2',
            tool_call: {
              id: 'repeat',
              name: 'subagent',
              args: { run_in_background: true },
              output: handle('first-child'),
            },
          },
          {
            type: ContentTypes.TOOL_CALL,
            agentId: 'agent-1',
            tool_call: {
              id: 'repeat',
              name: 'subagent',
              args: { run_in_background: true },
              output: handle('child-thread'),
            },
          },
        ],
      };
      queryClient.setQueryData([QueryKeys.messages, 'parent-conversation'], [dispatch]);
      mockUseSubagentThreadQuery.mockReturnValue({
        isLoading: false,
        isError: false,
        data: { ...completedView, subagentType: type, agentId: 'agent-1', turns: completedTurns },
      });
      render(
        <Root>
          <SubagentThreadPanel
            selection={{ ...selection, subagentType: type, toolCallId: 'repeat', partIndex: 0 }}
          />
        </Root>,
      );
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
        'data-parent-author',
        'Analyst One',
      );
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
        'data-author',
        'Analyst One',
      );
    },
  );

  it('attributes restored parallel-lane self turns to the validated spawning agent', () => {
    queryClient.setQueryData<TMessage[]>(
      [QueryKeys.messages, 'parent-conversation'],
      [
        {
          messageId: 'parent-message',
          parentMessageId: null,
          conversationId: 'parent-conversation',
          isCreatedByUser: false,
          text: '',
          endpoint: EModelEndpoint.agents,
          model: 'agent-2',
          sender: 'Analyst Two',
        },
      ],
    );
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, subagentType: 'self', agentId: 'agent-1', turns: completedTurns },
    });
    const { container } = render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, subagentType: 'self' }} />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Analyst One' })).toBeInTheDocument();
    expect(container.querySelector('header img[src="/analyst.png"]')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-author',
      'Analyst One',
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst One',
    );
  });

  it('names the subagent a nested call was made by, which no message in the history can', () => {
    queryClient.setQueryData<TMessage[]>([QueryKeys.messages, 'parent-conversation'], []);
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { ...completedView, turns: completedTurns },
    });
    const nested = { ...selection, parentMessageId: 'parent-message:outer-call:assistant' };
    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={nested} />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Parent agent',
    );

    rerender(
      <Root>
        <SubagentThreadPanel
          selection={{ ...nested, caller: { agentId: 'agent-2', name: 'A stale name' } }}
        />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Analyst Two',
    );

    rerender(
      <Root>
        <SubagentThreadPanel selection={{ ...nested, caller: { name: 'Review team' } }} />
      </Root>,
    );
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-parent-author',
      'Review team',
    );
  });

  it('resolves a missing historical parent after its reply arrives and retains that author', async () => {
    queryClient.setQueryData<TMessage[]>([QueryKeys.messages, 'parent-conversation'], []);
    mockUseSubagentThreadQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: {
        ...completedView,
        agentId: 'agent_deleted',
        subagentType: 'self',
        turns: completedTurns,
      },
    });
    const { container } = render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, subagentType: 'self' }} />
      </Root>,
    );
    expect(screen.getByRole('heading', { name: 'Parent agent' })).toBeInTheDocument();
    const reply: TMessage = {
      messageId: 'reply',
      parentMessageId: 'parent-message',
      conversationId: 'parent-conversation',
      isCreatedByUser: false,
      endpoint: EModelEndpoint.agents,
      model: 'agent_deleted',
      sender: 'Late Parent',
      iconURL: '/late.png',
      text: '',
    };
    await act(async () => {
      queryClient.setQueryData([QueryKeys.messages, 'parent-conversation'], [reply]);
    });
    expect(screen.getByRole('heading', { name: 'Late Parent' })).toBeInTheDocument();
    expect(container.querySelector('header img[src="/late.png"]')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
      'data-author',
      'Late Parent',
    );
    await act(async () => {
      queryClient.setQueryData(
        [QueryKeys.messages, 'parent-conversation'],
        [{ ...reply, sender: 'Changed snapshot', iconURL: '/changed.png', text: 'Next chunk' }],
      );
    });
    expect(screen.getByRole('heading', { name: 'Late Parent' })).toBeInTheDocument();
    expect(container.querySelector('header img[src="/late.png"]')).toBeInTheDocument();
  });

  it.each([true, false])(
    'names an unavailable event actor by its projected label (indexed: %s)',
    (indexed) => {
      const child: ParentSubagentSummary = {
        threadId: 'child-thread',
        parentMessageId: 'parent-message',
        subagentType: 'agent_deleted',
        subagentKind: 'agent',
        agentId: 'agent_deleted',
        title: 'Agent actor: reviewer',
        origin: 'event',
        actorId: 'reviewer',
        status: 'completed',
        latestTaskId: 'task',
        tasks: [{ taskId: 'task', status: 'completed' }],
        tasksTruncated: false,
      };
      if (indexed) {
        mockParentChildrenByMessage = new Map([['parent-message', [child]]]);
        mockParentChildrenByThread = new Map([[child.threadId, child]]);
      }
      mockUseSubagentThreadQuery.mockReturnValue({
        isLoading: false,
        isError: false,
        data: {
          ...completedView,
          agentId: 'agent_deleted',
          title: child.title,
          turns: completedTurns,
        },
      });
      render(
        <Root>
          <SubagentThreadPanel
            selection={{
              ...selection,
              event: { actorId: 'reviewer', progressKey: 'event-task:child-thread:task' },
            }}
          />
        </Root>,
      );
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute(
        'data-author',
        'reviewer',
      );
      expect(screen.getByRole('heading', { name: 'reviewer' })).toBeInTheDocument();
      expect(screen.queryByText('Agent actor: reviewer')).not.toBeInTheDocument();
    },
  );

  it.each([undefined, { subagentKind: 'graph' as const, subagentAgentId: 'graph:agent-1' }])(
    'does not resolve graph or legacy panel types as saved agents',
    (subagentIdentity) => {
      mockUseSubagentThreadQuery.mockReturnValue({ isLoading: false, isError: false });
      render(
        <Root>
          <SubagentThreadPanel
            selection={{
              ...selection,
              durable: undefined,
              subagentType: 'agent-1',
              subagentIdentity,
            }}
          />
        </Root>,
      );
      /** A non-agent type is a readable name of its own, not an agent to look up. */
      expect(screen.getByRole('heading', { name: 'agent-1' })).toBeInTheDocument();
      expect(document.querySelector('img[src="/analyst.png"]')).toBeNull();
    },
  );

  it('focuses the panel when the same task is explicitly reopened', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const openTaskLabel = 'Open task';
    const OpenPanel = () => {
      const open = useOpenSubagentPanel();
      return (
        <button type="button" onClick={() => open?.(selection)}>
          {openTaskLabel}
        </button>
      );
    };
    render(
      <Root>
        <input aria-label="Main chat draft" />
        <OpenPanel />
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    screen.getByLabelText('Main chat draft').focus();
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }));
    expect(screen.getByRole('region', { name: 'Child agent activity' })).toHaveFocus();
  });

  it.each(['same', 'different'] as const)(
    'returns focus to the latest opener after explicitly opening the %s task',
    async (target) => {
      mockUseSubagentThreadQuery.mockReturnValue({
        data: completedView,
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      const firstOpener = document.createElement('button');
      const latestOpener = document.createElement('button');
      firstOpener.id = 'first-opener';
      latestOpener.id = 'latest-opener';
      document.body.append(firstOpener, latestOpener);
      firstOpener.focus();
      const nextSelection: ActiveSubagentPanel =
        target === 'same'
          ? selection
          : {
              ...selection,
              parentMessageId: 'unloaded-message',
              toolCallId: 'other-call',
              durable: { threadId: 'other-thread', taskId: 'other-task' },
            };
      const openTaskLabel = 'Open task';
      const PanelHost = () => {
        const selected = useAtomValue(activeSubagentPanel);
        const open = useOpenSubagentPanel();
        return (
          <>
            <button
              type="button"
              onClick={() => {
                latestOpener.focus();
                open?.(nextSelection);
              }}
            >
              {openTaskLabel}
            </button>
            {selected != null && <SubagentThreadPanel selection={selected} />}
          </>
        );
      };
      try {
        render(
          <Root seed={(store) => store.set(activeSubagentPanel, selection)}>
            <PanelHost />
          </Root>,
        );
        const panel = screen.getByRole('region', { name: 'Child agent activity' });
        expect(panel).toHaveFocus();
        fireEvent.click(screen.getByRole('button', { name: openTaskLabel }));
        expect(screen.getByRole('region', { name: 'Child agent activity' })).toBe(panel);
        expect(panel).toHaveFocus();
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(latestOpener).toHaveFocus());
        expect(firstOpener).not.toHaveFocus();
      } finally {
        firstOpener.remove();
        latestOpener.remove();
      }
    },
  );

  describe.each([false, true])('focus return with mobile = %s', (mobile) => {
    it.each([
      'available',
      'hidden',
      'inert',
      'aria-hidden',
      'aria-disabled',
      'disabled',
      'removed',
    ])(
      'prefers the explicit opener when it is %s, otherwise falls back to the message card',
      async (openerState) => {
        mockIsMobile = mobile;
        mockUseSubagentThreadQuery.mockReturnValue({
          data: completedView,
          isLoading: false,
          isError: false,
          isReadinessPending: false,
        });
        const disclosure = document.createElement('button');
        const messageCard = document.createElement('button');
        disclosure.id = 'popup-opener';
        disclosure.dataset.testid = 'header-background-tasks-button';
        messageCard.id = 'loaded-message-card';
        messageCard.dataset.subagentToolCall = selection.toolCallId;
        messageCard.dataset.subagentParentMessage = selection.parentMessageId;
        messageCard.dataset.subagentPartIndex = String(selection.partIndex);
        document.body.append(disclosure, messageCard);
        disclosure.focus();
        const PanelHost = () => {
          const selected = useAtomValue(activeSubagentPanel);
          return selected == null ? null : <SubagentThreadPanel selection={selected} />;
        };
        try {
          render(
            <Root seed={(store) => store.set(activeSubagentPanel, selection)}>
              <PanelHost />
            </Root>,
          );
          if (openerState === 'removed') disclosure.remove();
          else if (openerState === 'disabled') disclosure.disabled = true;
          else if (openerState !== 'available') {
            disclosure.setAttribute(openerState, openerState.startsWith('aria-') ? 'true' : '');
          }
          fireEvent.click(screen.getByRole('button', { name: 'Close' }));
          const destination = openerState === 'available' ? disclosure : messageCard;
          await waitFor(() => expect(destination).toHaveFocus());
        } finally {
          disclosure.remove();
          messageCard.remove();
        }
      },
    );
  });

  it('does not steal main-chat focus when the selected task advances', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const tree = (taskId: string) => (
      <Root>
        <input aria-label="Main chat draft" />
        <SubagentThreadPanel
          selection={{ ...selection, durable: { threadId: 'child-thread', taskId } }}
        />
      </Root>
    );
    const view = render(tree('task'));
    const composer = screen.getByLabelText('Main chat draft');
    composer.focus();
    view.rerender(tree('next-task'));
    expect(composer).toHaveFocus();
  });

  it('only navigates to the parent chat when explicitly requested', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(screen.getByRole('region', { name: 'Child agent activity' })).toHaveFocus();
    expect(mockNavigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Go to parent chat' }));
    expect(mockNavigate).toHaveBeenCalledWith('parent-conversation');
  });

  it('returns focus to the task disclosure when its originating call is not loaded', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const disclosure = document.createElement('button');
    disclosure.dataset.testid = 'header-background-tasks-button';
    document.body.append(disclosure);
    disclosure.focus();
    try {
      render(
        <Root>
          <SubagentThreadPanel selection={selection} />
        </Root>,
      );
      expect(screen.getByRole('region', { name: 'Child agent activity' })).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(disclosure).toHaveFocus());
      expect(mockNavigateToConvo).not.toHaveBeenCalled();
    } finally {
      disclosure.remove();
    }
  });

  it.each(['hidden', 'inert', 'aria-hidden', 'disabled'])(
    'skips an originating trigger blocked by %s when returning focus',
    async (blocked) => {
      mockUseSubagentThreadQuery.mockReturnValue({
        data: completedView,
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      const disclosure = document.createElement('button');
      const group = document.createElement('section');
      const trigger = document.createElement('button');
      trigger.dataset.subagentToolCall = 'tool-call';
      trigger.dataset.subagentParentMessage = 'parent-message';
      trigger.dataset.subagentPartIndex = '2';
      if (blocked === 'disabled') trigger.disabled = true;
      else group.setAttribute(blocked, blocked === 'aria-hidden' ? 'true' : '');
      group.append(trigger);
      document.body.append(disclosure, group);
      disclosure.focus();
      try {
        render(
          <Root>
            <SubagentThreadPanel selection={selection} />
          </Root>,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(disclosure).toHaveFocus());
      } finally {
        disclosure.remove();
        group.remove();
      }
    },
  );

  it('renders a bounded read-only activity timeline and closes its selection', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    let active: ActiveSubagentPanel | null = selection;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };

    const { container } = render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <button
          type="button"
          data-subagent-tool-call="tool-call"
          data-subagent-parent-message="parent-message"
          data-subagent-part-index="2"
        />
        <Observer />
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(mockUseSubagentThreadQuery).toHaveBeenCalledWith(
      'parent-conversation',
      'child-thread',
      'task',
      { keepPreviousData: true },
    );
    expect(mockUseSubagentActivityStream).toHaveBeenCalledWith(selection, false);
    expect(screen.getByText('Analyst One')).toBeInTheDocument();
    expect(screen.queryByText(/Level \d+ child/)).not.toBeInTheDocument();
    expect(screen.getByText('Investigate the release.')).toBeInTheDocument();
    expect(screen.getByText('The release is ready.')).toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-status', 'completed');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(active).toBeNull();
    await waitFor(() =>
      expect(
        container.querySelector(
          '[data-subagent-tool-call="tool-call"][data-subagent-parent-message="parent-message"][data-subagent-part-index="2"]',
        ),
      ).toHaveFocus(),
    );
  });

  it('returns to and restores focus on the originating parent activity', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    let active: ActiveSubagentPanel | null = selection;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };
    const { container } = render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <button
          type="button"
          data-subagent-tool-call="tool-call"
          data-subagent-parent-message="parent-message"
          data-subagent-part-index="2"
        />
        <Observer />
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(active).toBeNull();
    await waitFor(() =>
      expect(container.querySelector('[data-subagent-tool-call="tool-call"]')).toHaveFocus(),
    );
  });

  it('renders the durable branch as one conversation-native chronological thread', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        turns: [
          {
            taskId: 'task-earlier',
            trigger: { kind: 'parent_dispatch', summary: 'Initial request.' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Initial response.' }],
            activityTruncated: false,
            messages: [],
          },
          {
            taskId: 'task',
            trigger: { kind: 'parent_continuation', summary: 'Follow-up request.' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Follow-up response.' }],
            activityTruncated: false,
            messages: [completedView.messages[1]],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    queryClient.setQueryData<TMessage[]>(
      [QueryKeys.messages, 'parent-conversation'],
      [
        {
          messageId: 'parent-message',
          parentMessageId: null,
          conversationId: 'parent-conversation',
          isCreatedByUser: false,
          endpoint: EModelEndpoint.agents,
          model: 'agent-2',
          sender: 'Analyst Two',
          text: '',
        },
      ],
    );
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    /** One name for the child everywhere it appears, and the dispatching agent
     *  as the author of every briefing, never an id or a role. */
    const conversation = screen.getByTestId('subagent-conversation');
    expect(conversation).toHaveAttribute('data-author', 'Analyst One');
    expect(conversation).toHaveAttribute('data-parent-author', 'Analyst Two');
    expect(screen.getByRole('heading', { name: 'Analyst One' })).toBeInTheDocument();
    expect(screen.getAllByTestId('conversation-turn')).toHaveLength(2);
    expect(screen.getByText(/Initial request/)).toBeInTheDocument();
    expect(screen.getByText(/Follow-up request/)).toBeInTheDocument();
    expect(screen.queryByTestId('shared-activity')).not.toBeInTheDocument();
  });

  it('keeps the exact selected activity when the bounded response retains only newer turns', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        turns: [
          {
            taskId: 'task-newer',
            trigger: { kind: 'parent_continuation', summary: 'A newer request.' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'A newer response.' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getAllByTestId('conversation-turn')).toHaveLength(2);
    expect(screen.getByText('The release is ready.')).toBeInTheDocument();
    expect(screen.getByText(/A newer request/)).toBeInTheDocument();
  });

  /** The panel composer obeys the same "Press Enter to send" preference the
   *  main chat form does: with it off, reaching for a line break must not steer
   *  a live run. */
  it('leaves a bare Enter alone when the reader turned Enter-to-send off', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockEnterToSend = false;
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    /** Addressed by name, as main chat's composer addresses its agent. */
    expect(composer).toHaveAttribute('placeholder', 'Message Analyst One');
    fireEvent.change(composer, { target: { value: 'Check the primary source.' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(mockControlMutate).not.toHaveBeenCalled();

    fireEvent.keyDown(composer, { key: 'Enter', metaKey: true });
    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe('steer');
  });

  /** A delivery re-keys the query to its new task and the task view blanks for
   *  the render or two that takes. Measured against the live panel, the
   *  composer used to unmount and remount inside 10ms there, taking focus and
   *  a half-typed steer with it. */
  it('keeps the composer mounted while a delivery re-keys the task view', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    /** A fresh element each time: React bails out of an update whose element is
     *  the very same object, so a reused tree would assert nothing. */
    const tree = () => (
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>
    );
    const { rerender } = render(tree());

    const composer = screen.getByLabelText('Message input');
    fireEvent.change(composer, { target: { value: 'Half-typed steer.' } });

    /** The new task's view has not landed: `isPreviousData` withholds the task
     *  view precisely so task-scoped fields are not misattributed. */
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isPreviousData: true,
      isReadinessPending: false,
    });
    rerender(tree());

    expect(screen.getByLabelText('Message input')).toHaveValue('Half-typed steer.');
    /** Present, but not submittable until the new task's own view arrives. */
    expect(screen.getByRole('button', { name: 'Steer the current response' })).toBeDisabled();
  });

  /** A task on its way to an executor is live: withdrawing the composer until
   *  the first token lands is the swap this panel exists to avoid. But the
   *  server can only address a task that has a durable input row, it answers
   *  404 otherwise, which this panel reads as inaccessible and closes controls
   *  for good, so the field stays and submission waits instead. */
  it.each([
    ['has its durable input row', completedView.messages, 1],
    ['has not been written yet', [], 0],
  ])('keeps the composer while a dispatched task %s', (_label, messages, invocations) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'dispatched', messages, controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    expect(composer).toBeInTheDocument();
    /** Stop is a command too: on an unaddressable task it would 404 and close
     *  this task's controls for good, so the retained surface withholds it. It
     *  occupies the send slot only while the field is empty. */
    expect(screen.queryByRole('button', { name: 'Cancel task' }) != null).toBe(invocations === 1);

    fireEvent.change(composer, { target: { value: 'Check the primary source.' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(mockControlMutate).toHaveBeenCalledTimes(invocations);
  });

  /** Every door onto a command answers to the same gate, including the inline
   *  controls a touch reader gets instead of the hovercard. */
  it('withholds the inline actions while a dispatched task is unaddressable', () => {
    mockCoarsePointer = true;
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'dispatched', messages: [], controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Check the primary source.' },
    });
    const queue = screen.getByRole('button', { name: 'Queue' });
    expect(queue).toBeDisabled();
    fireEvent.click(queue);
    expect(mockControlMutate).not.toHaveBeenCalled();
  });

  /** While the panel is a focus-trapped modal the portaled list sits outside
   *  the `aside` the trap knows, so Tab never reaches it, the actions come
   *  inside the panel instead, hover or no hover. */
  it('keeps the actions inside the panel while it is a modal', () => {
    mockIsMobile = true;
    mockCoarsePointer = false;
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Check the primary source.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Queue' }));

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe('queue');
  });

  /** Queue and interrupt keep the chords main chat gives them instead of
   *  spelling themselves out beside the field. */
  it.each([
    ['queue', { key: 'Enter', ctrlKey: true }, 'queue'],
    ['interrupt', { key: 'Enter', altKey: true }, 'interrupt'],
    ['steer', { key: 'Enter' }, 'steer'],
  ])('submits a %s from its chord', (_label, event, action) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    fireEvent.change(composer, { target: { value: 'Check the primary source.' } });
    fireEvent.keyDown(composer, event);

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe(action);
  });

  /** A chord the composer refuses must leave nothing behind: the next pointer
   *  click carries no event and therefore always means the default steer. */
  it('does not let a refused chord decide a later pointer submission', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    /** Refused: the field is empty, so the composer never submits it. */
    fireEvent.keyDown(composer, { key: 'Enter', altKey: true });
    expect(mockControlMutate).not.toHaveBeenCalled();

    fireEvent.change(composer, { target: { value: 'Check the primary source.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Steer the current response' }));

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe('steer');
  });

  /** Where there is no hover, the send control's action list cannot be opened:
   *  a tap on that anchor submits, so those readers get the actions as
   *  controls of their own instead. */
  it('offers the alternate submissions inline when the pointer cannot hover', () => {
    mockIsMobile = true;
    mockCoarsePointer = true;
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Check the primary source.' },
    });
    /** The inline actions sit beside the send control, so they take its corner: the shared
     *  round shape, not a hand-set radius. */
    expect(screen.getByRole('button', { name: 'Queue' })).toHaveAttribute('shape', 'round');
    fireEvent.click(screen.getByRole('button', { name: 'Queue' }));

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe('queue');
  });

  /** Queue and interrupt keep a pointer of their own, a touch reader, or one
   *  whose shortcuts are off or rebound, still has to reach them. */
  it.each([
    ['Queue', 'queue'],
    ['Interrupt', 'interrupt'],
  ])('offers %s to a pointer', (label, action) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Check the primary source.' },
    });
    fireEvent.click(screen.getByRole('button', { name: label }));

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    expect(mockControlMutate.mock.calls[0][0].command.action).toBe(action);
  });

  it('submits one command invocation, blocks duplicate clicks, and shows its receipt', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Check the primary source.' },
    });
    const composer = screen.getByLabelText('Message input');
    fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true });

    expect(mockControlMutate).toHaveBeenCalledTimes(1);
    const [variables, callbacks]: [
      {
        parentConversationId: string;
        threadId: string;
        command: { taskId: string; invocationId: string; action: string; message: string };
      },
      { onSuccess: (value: unknown) => void },
    ] = mockControlMutate.mock.calls[0];
    expect(variables).toEqual({
      parentConversationId: 'parent-conversation',
      threadId: 'child-thread',
      submittedAt: expect.any(String),
      command: {
        taskId: 'task',
        invocationId: expect.any(String),
        action: 'queue',
        message: 'Check the primary source.',
      },
    });
    act(() => {
      callbacks.onSuccess({
        receipt: {
          invocationId: variables.command.invocationId,
          controlId: 'control-1',
          action: 'queue',
          status: 'accepted',
          createdAt: '2026-08-24T12:00:00.000Z',
          updatedAt: '2026-08-24T12:00:00.000Z',
        },
      });
    });
    expect(screen.getByText('accepted')).toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'true');
  });

  it('retries an unavailable owner with the same authoritative invocation id', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Use the primary source.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Steer the current response' }));
    const firstCommand = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });

    expect(screen.getByLabelText('Message input')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Steer the current response' })).toBeDisabled();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(mockControlMutate).toHaveBeenCalledTimes(2);
    expect(mockControlMutate.mock.calls[1][0].command).toEqual(firstCommand);
  });

  it('releases the composer after a definitive policy rejection', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Blocked guidance.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Steer the current response' }));
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 400 } });
    });

    expect(screen.getByText('The command was not accepted.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message input')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Steer the current response' })).toBeEnabled();
  });

  it('retains an ambiguous invocation across closing and reopening the panel', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const PanelHost = () => {
      const current = useAtomValue(activeSubagentPanel);
      const setCurrent = useSetAtom(activeSubagentPanel);
      return current == null ? (
        <button type="button" onClick={() => setCurrent(selection)}>
          {selection.subagentType}
        </button>
      ) : (
        <SubagentThreadPanel selection={current} />
      );
    };
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <PanelHost />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Use the primary source.' },
    });
    fireEvent.keyDown(screen.getByLabelText('Message input'), {
      key: 'Enter',
      ctrlKey: true,
    });
    const firstCommand = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: selection.subagentType }));

    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockControlMutate.mock.calls[1][0].command).toEqual(firstCommand);
  });

  it('retains an ambiguous invocation across a full page-state reload', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const first = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Keep the same invocation.' },
    });
    fireEvent.keyDown(screen.getByLabelText('Message input'), {
      key: 'Enter',
      ctrlKey: true,
    });
    const firstCommand = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });
    first.unmount();

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockControlMutate.mock.calls[1][0].command).toEqual(firstCommand);
  });

  it('records an ambiguous result after the panel closes before the mutation settles', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const PanelHost = () => {
      const current = useAtomValue(activeSubagentPanel);
      const setCurrent = useSetAtom(activeSubagentPanel);
      return current == null ? (
        <button type="button" onClick={() => setCurrent(selection)}>
          {selection.subagentType}
        </button>
      ) : (
        <SubagentThreadPanel selection={current} />
      );
    };
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <PanelHost />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Retry after closing.' },
    });
    fireEvent.keyDown(screen.getByLabelText('Message input'), {
      key: 'Enter',
      ctrlKey: true,
    });
    const firstCommand = mockControlMutate.mock.calls[0][0].command;
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });
    fireEvent.click(screen.getByRole('button', { name: selection.subagentType }));

    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockControlMutate.mock.calls[1][0].command).toEqual(firstCommand);
  });

  it('keeps an unavailable-owner retry visible if the child settles before the receipt appears', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const { rerender } = render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Use the primary source.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Steer the current response' }));
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });

    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    rerender(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(
      screen.getByText(
        'The running subagent is temporarily unavailable. Retry with the same command.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    /** The settled child leaves the composer standing, Enter continues the
     *  thread from here, but nothing in it still addresses the finished run. */
    expect(
      screen.queryByRole('button', { name: 'Steer the current response' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel task' })).not.toBeInTheDocument();
  });

  it('preserves drafted guidance when withdrawing an accepted control', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        status: 'running',
        controlReceipts: [
          {
            invocationId: 'accepted-control',
            controlId: 'control-1',
            action: 'queue',
            status: 'accepted',
            createdAt: '2026-08-24T12:00:00.000Z',
            updatedAt: '2026-08-24T12:00:00.000Z',
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    fireEvent.change(composer, { target: { value: 'Keep this draft.' } });
    fireEvent.click(screen.getByTestId('withdraw-control'));
    const command = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onSuccess({
        receipt: {
          invocationId: command.invocationId,
          controlId: 'control-1',
          action: 'cancel_message',
          status: 'applied',
          createdAt: '2026-08-24T12:00:01.000Z',
          updatedAt: '2026-08-24T12:00:01.000Z',
        },
      });
    });

    expect(composer).toHaveValue('Keep this draft.');
  });

  it('clears transient retry state when refresh returns the same durable invocation', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const { rerender } = render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Use the primary source.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Steer the current response' }));
    const command = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 503 } });
    });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(window.sessionStorage.length).toBe(1);

    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        status: 'running',
        controlReceipts: [
          {
            invocationId: command.invocationId,
            action: 'steer',
            status: 'applied',
            createdAt: '2026-08-24T12:00:00.000Z',
            updatedAt: '2026-08-24T12:00:01.000Z',
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    rerender(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getByText('applied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message input')).toHaveValue('');
    expect(
      screen.queryByText(
        'The running subagent is temporarily unavailable. Retry with the same command.',
      ),
    ).not.toBeInTheDocument();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('closes stale running controls after task cancellation is applied', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Cancel task' }));
    const command = mockControlMutate.mock.calls[0][0].command;
    act(() => {
      mockControlMutate.mock.calls[0][1].onSuccess({
        receipt: {
          invocationId: command.invocationId,
          action: 'cancel',
          status: 'applied',
          createdAt: '2026-08-24T12:00:00.000Z',
          updatedAt: '2026-08-24T12:00:01.000Z',
        },
      });
    });

    expect(screen.queryByLabelText('Message input')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel task' })).not.toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'false');
  });

  it('reports an inaccessible task without offering a misleading retry', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Cancel task' }));
    act(() => {
      mockControlMutate.mock.calls[0][1].onError({ response: { status: 404 } });
    });

    expect(screen.getByText('This subagent task is no longer accessible.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Message input')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel task' })).not.toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'false');
  });

  it('renders rejected and refreshed applied receipts independently from child status', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        status: 'running',
        controlReceipts: [
          {
            invocationId: 'persisted',
            action: 'interrupt',
            status: 'applied',
            createdAt: '2026-08-24T12:00:00.000Z',
            updatedAt: '2026-08-24T12:00:01.000Z',
          },
          {
            invocationId: 'terminal-race',
            action: 'steer',
            status: 'rejected',
            createdAt: '2026-08-24T12:00:02.000Z',
            updatedAt: '2026-08-24T12:00:03.000Z',
            reason: 'task_completed',
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getByText('applied')).toBeInTheDocument();
    expect(screen.getByText('rejected')).toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-status', 'running');
    expect(screen.queryByLabelText('Message input')).not.toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'false');
  });

  it('does not expose task controls after the selected child is terminal', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(
      screen.queryByRole('button', { name: 'Steer the current response' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Queue' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel task' })).not.toBeInTheDocument();
    expect(screen.getByTestId('shared-activity')).toHaveAttribute('data-can-withdraw', 'false');
  });

  it('renders foreground persisted activity through the same shared panel without a durable read', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const foreground: ActiveSubagentPanel = {
      host: 'conversation',
      parentConversationId: 'parent-conversation',
      parentMessageId: 'parent-message',
      toolCallId: 'foreground-call',
      partIndex: 3,
      subagentType: 'researcher',
      prompt: 'Review this change.',
      persistedContent: [{ type: ContentTypes.TEXT, text: 'Review complete.' }],
      initialProgress: 1,
      isSubmitting: false,
    };

    render(
      <Root>
        <SubagentThreadPanel selection={foreground} />
      </Root>,
    );

    expect(screen.getByText('Review this change.')).toBeInTheDocument();
    expect(screen.getByText('Review complete.')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'ready');
    expect(
      screen.queryByRole('button', { name: 'Continue in a new chat' }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ['a tool of the subagent', { parent_tool_call_id: 'foreground-call' }],
    ['a subagent below it', { parent_tool_call_id: 'in', path: ['foreground-call', 'in'] }],
    [
      'a subagent that another one started',
      { parent_tool_call_id: 'foreground-call', path: ['out', 'foreground-call'] },
    ],
  ])('ends with what %s asks, once, also when the saved call has it', (_name, subagent) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const form = {
      server: 'Calendar',
      questions: [{ key: 'day', kind: 'form' as const, message: 'Which day?', fields: [] }],
    };
    const asking: ActiveSubagentPanel = {
      host: 'conversation',
      parentConversationId: 'parent-conversation',
      parentMessageId: 'parent-message',
      toolCallId: 'foreground-call',
      partIndex: 3,
      subagentType: 'researcher',
      persistedContent: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'deep', name: 'book', inputs: [{ actionId: 'pause', form }] },
        },
      ] as unknown as ActiveSubagentPanel['persistedContent'],
      initialProgress: 0.1,
      isSubmitting: true,
    };
    const pending = {
      actionId: 'pause',
      payload: {
        type: 'tool_input',
        id: 'pause',
        subagent,
        requests: [{ tool_call_id: 'deep', name: 'book', arguments: {}, request: form, round: 1 }],
      },
    } as unknown as Agents.PendingAction;
    render(
      <Root
        seed={(store) => store.set(pendingApprovalActionFamily('parent-conversation'), pending)}
      >
        <SubagentThreadPanel selection={asking} />
      </Root>,
    );
    expect(screen.getAllByTestId('tool-input')).toHaveLength(1);
    expect(screen.getByTestId('subagent-conversation')).not.toContainElement(
      screen.getByTestId('tool-input'),
    );
  });

  describe('a foreground call the server sent as a preview', () => {
    const previewed: ActiveSubagentPanel = {
      host: 'conversation',
      parentConversationId: 'parent-conversation',
      parentMessageId: 'parent-message',
      toolCallId: 'foreground-call',
      partIndex: 3,
      subagentType: 'researcher',
      prompt: 'Review this change.',
      legacyOutput: 'Shortened final ans…',
      contentPreview: { revision: 'rev-1', stepId: 'step-9', agentId: 'agent-2' },
      initialProgress: 1,
      isSubmitting: false,
    };

    beforeEach(() => {
      mockUseSubagentThreadQuery.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
    });

    afterEach(() => {
      mockUseToolCallPartQuery.mockImplementation(() => ({ data: undefined, isError: false }));
    });

    it('loads the stored part and never shows the shortened output as the activity', () => {
      render(
        <Root>
          <SubagentThreadPanel selection={previewed} />
        </Root>,
      );

      expect(mockUseToolCallPartQuery).toHaveBeenCalledWith(
        {
          conversationId: 'parent-conversation',
          messageId: 'parent-message',
          partIndex: 3,
          toolCallId: 'foreground-call',
          stepId: 'step-9',
          agentId: 'agent-2',
        },
        { enabled: true },
        'rev-1',
      );
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'loading');
      expect(screen.queryByText('Shortened final ans…')).not.toBeInTheDocument();
    });

    it('renders the stored transcript once it arrives', () => {
      mockUseToolCallPartQuery.mockImplementation(() => ({
        data: {
          conversationId: 'parent-conversation',
          messageId: 'parent-message',
          partIndex: 3,
          tool_call: {
            id: 'foreground-call',
            name: 'subagent',
            args: '{"prompt":"Review this change, including the migration and its rollback."}',
            output: 'Full final answer.',
            subagent_content: [{ type: ContentTypes.TEXT, text: 'Stored review transcript.' }],
          },
        },
        isError: false,
      }));

      render(
        <Root>
          <SubagentThreadPanel selection={previewed} />
        </Root>,
      );

      expect(screen.getByText('Stored review transcript.')).toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'ready');
      expect(
        screen.getByText('Review this change, including the migration and its rollback.'),
      ).toBeInTheDocument();
      expect(screen.queryByText('Review this change.')).not.toBeInTheDocument();
    });

    it('reports a failed load with a retry instead of rendering the preview', () => {
      const refetch = jest.fn().mockResolvedValue(undefined);
      mockUseToolCallPartQuery.mockImplementation(() => ({
        data: undefined,
        isError: true,
        refetch,
      }));

      render(
        <Root>
          <SubagentThreadPanel selection={previewed} />
        </Root>,
      );

      expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'error');
      expect(screen.queryByText('Shortened final ans…')).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the full tool call");
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(refetch).toHaveBeenCalledTimes(1);
    });

    it('reads nothing for a call that arrived in full', () => {
      render(
        <Root>
          <SubagentThreadPanel selection={{ ...previewed, contentPreview: undefined }} />
        </Root>,
      );
      expect(mockUseToolCallPartQuery).toHaveBeenCalledWith(
        expect.anything(),
        { enabled: false },
        undefined,
      );
    });
  });

  it('continues a completed durable agent task as an ordinary conversation snapshot', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    /** The settled thread keeps ONE composer: Enter continues from it, and what
     *  the reader typed rides along instead of being discarded with the panel. */
    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Take this further.' },
    });
    fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Enter' });
    expect(mockForkMutate).toHaveBeenCalledWith(
      {
        conversationId: 'child-thread',
        messageId: 'task:assistant',
      },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );

    const mutationOptions = mockForkMutate.mock.calls[0][1];
    const conversation = { conversationId: 'continued-chat', agent_id: 'agent-1' };
    /** Typed AFTER the request went out: the fork lands a round trip later and
     *  the composer stays live for it, so the newer words are the ones that
     *  travel. */
    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Take this further, starting from the endgame.' },
    });
    act(() => mutationOptions.onSuccess({ conversation, messages: [] }));
    expect(mockNavigateToConvo).toHaveBeenCalledWith(conversation);
    /** In memory, never in the composer draft store: an unsent draft must not
     *  be written to storage a reader may have asked not to use. */
    expect(mockHandOffComposerText).toHaveBeenCalledWith(
      'continued-chat',
      'Take this further, starting from the endgame.',
    );
    expect(
      [window.localStorage, window.sessionStorage].flatMap((storage) =>
        Object.keys(storage).filter((key) => key.includes('continued-chat')),
      ),
    ).toEqual([]);
  });

  it('opens the continued conversation beside this one where the app has a place for it', () => {
    mockOpenBeside = jest.fn();
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Take this further.' },
    });
    fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Enter' });
    const mutationOptions = mockForkMutate.mock.calls[0][1];
    const conversation = { conversationId: 'continued-chat', agent_id: 'agent-1' };
    act(() => mutationOptions.onSuccess({ conversation, messages: [] }));

    /** The reader stays where they are: the words go with the conversation, as its next turn. */
    expect(mockOpenBeside).toHaveBeenCalledWith(conversation, 'Take this further.');
    expect(mockNavigateToConvo).not.toHaveBeenCalled();
    expect(mockHandOffComposerText).not.toHaveBeenCalled();
  });

  it('opens the continued conversation beside this one with no words when none were written', () => {
    mockOpenBeside = jest.fn();
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    const mutationOptions = mockForkMutate.mock.calls[0][1];
    const conversation = { conversationId: 'continued-chat', agent_id: 'agent-1' };
    act(() => mutationOptions.onSuccess({ conversation, messages: [] }));

    expect(mockOpenBeside).toHaveBeenCalledWith(conversation, undefined);
  });

  /** The composer is shared across selections, so a continuation that lands
   *  after the reader has moved on must hand over the words IT was sent with,
   *  and must not take the words now in front of them. */
  it('binds the continuation draft to the selection that asked for it', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Keep going on the first task.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));

    /** A different selection owns the composer now, same child thread, but the
     *  panel is showing it for another parent, so its control identity (and its
     *  draft) is not the one the fork was sent from. */
    const laterSelection = { ...selection, parentConversationId: 'other-parent-conversation' };
    rerender(
      <Root>
        <SubagentThreadPanel selection={laterSelection} />
      </Root>,
    );
    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'A different question entirely.' },
    });

    const conversation = { conversationId: 'continued-chat', agent_id: 'agent-1' };
    act(() => mockForkMutate.mock.calls[0][1].onSuccess({ conversation, messages: [] }));

    expect(mockHandOffComposerText).toHaveBeenCalledWith(
      'continued-chat',
      'Keep going on the first task.',
    );
    expect(screen.getByLabelText('Message input')).toHaveValue('A different question entirely.');
  });

  /** The cap belongs to the bounded control command, not to ordinary chat text
   *  bound for a composer that caps nothing. */
  it.each([
    ['a live run composes a bounded control command', 'running' as const, 4096],
    ['a settled run composes an ordinary continuation', 'completed' as const, null],
  ])('caps the field only while %s', (_label, status, expected) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status, controlReceipts: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, selection)}>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    const composer = screen.getByLabelText('Message input');
    expect(composer.getAttribute('maxlength')).toBe(expected == null ? null : String(expected));
  });

  /** The panel holds the draft that travels with a continuation, so nothing may
   *  swap the composer for another actor's while that request is out. */
  it('freezes the actor picker while a continuation is in flight', () => {
    const first: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'First actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: false,
    };
    const second: ParentSubagentSummary = {
      ...first,
      threadId: 'child-thread-2',
      subagentType: 'agent-2',
      agentId: 'agent-2',
      title: 'Second actor',
      actorId: 'actor-2',
      latestTaskId: 'task-2',
      tasks: [{ taskId: 'task-2', status: 'completed' }],
    };
    mockParentChildrenByMessage = new Map([['parent-message', [first, second]]]);
    mockParentChildrenByThread = new Map([
      [first.threadId, first],
      [second.threadId, second],
    ]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
    };

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, eventSelection)}>
        <SubagentThreadPanel selection={eventSelection} />
      </Root>,
    );

    expect(screen.getByRole('combobox', { name: 'Agent' })).toHaveAttribute(
      'data-variant',
      'field',
    );
    expect(screen.getByRole('combobox', { name: 'Agent' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    expect(screen.getByRole('combobox', { name: 'Agent' })).toBeDisabled();

    act(() => mockForkMutate.mock.calls[0][1].onError());
    expect(screen.getByRole('combobox', { name: 'Agent' })).toBeEnabled();
  });

  /** An advance changes the control identity, which empties the composer, so
   *  unsent words hold the selection wherever they came from: typed and not yet
   *  sent, or left behind by a continuation that failed and is waiting to be
   *  retried. The hold lifts once the draft is gone. */
  it.each([
    ['a draft that was never submitted', false],
    ['a draft left behind by a failed continuation', true],
  ])('holds the selection for %s', (_label, submitAndFail) => {
    const actor: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'First actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: false,
    };
    const withNewerTask: ParentSubagentSummary = {
      ...actor,
      latestTaskId: 'task-newer',
      tasks: [
        { taskId: 'task-newer', status: 'completed' },
        { taskId: 'task', status: 'completed' },
      ],
    };
    mockParentChildrenByMessage = new Map([['parent-message', [actor]]]);
    mockParentChildrenByThread = new Map([[actor.threadId, actor]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    let active: ActiveSubagentPanel | null = null;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
    };

    /** A fresh element each time: React bails out of an update whose element is
     *  the very same object, so a reused tree would assert nothing. */
    const tree = () => (
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, eventSelection)}>
        <Observer />
        <SubagentThreadPanel selection={eventSelection} />
      </Root>
    );
    const { rerender } = render(tree());

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Try that again.' },
    });
    if (submitAndFail) {
      fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    }

    mockParentChildrenByThread = new Map([[actor.threadId, withNewerTask]]);
    mockParentChildrenByMessage = new Map([['parent-message', [withNewerTask]]]);
    rerender(tree());
    if (submitAndFail) {
      act(() => mockForkMutate.mock.calls[0][1].onError());
    }
    rerender(tree());

    expect(screen.getByLabelText('Message input')).toHaveValue('Try that again.');
    expect((active as ActiveSubagentPanel | null)?.durable?.taskId).toBe('task');

    /** Draft gone, nothing left to protect: the panel follows the actor again. */
    fireEvent.change(screen.getByLabelText('Message input'), { target: { value: '' } });
    rerender(tree());
    expect((active as ActiveSubagentPanel | null)?.durable?.taskId).toBe('task-newer');
  });

  /** Emptying the field after asking to continue is the reader withdrawing the
   *  words, not leaving them behind, the destination must not reinstate what
   *  they deleted. */
  it('hands over nothing when the draft is cleared before the fork lands', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'On second thought.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    fireEvent.change(screen.getByLabelText('Message input'), { target: { value: '' } });

    const conversation = { conversationId: 'continued-chat', agent_id: 'agent-1' };
    act(() => mockForkMutate.mock.calls[0][1].onSuccess({ conversation, messages: [] }));

    expect(mockNavigateToConvo).toHaveBeenCalledWith(conversation);
    expect(mockHandOffComposerText).not.toHaveBeenCalled();
  });

  it('continues with no draft when the reader asks for the chat without typing', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    const mutationOptions = mockForkMutate.mock.calls[0][1];
    const conversation = { conversationId: 'empty-continuation', agent_id: 'agent-1' };
    act(() => mutationOptions.onSuccess({ conversation, messages: [] }));
    expect(mockNavigateToConvo).toHaveBeenCalledWith(conversation);
    expect(mockHandOffComposerText).not.toHaveBeenCalled();
  });

  it.each([
    ['a running task', { ...completedView, status: 'running' as const }],
    ['a graph child', { ...completedView, subagentKind: 'graph' as const, agentId: undefined }],
    ['a child without an agent identity', { ...completedView, agentId: undefined }],
  ])('does not offer human continuation for %s', (_label, view) => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: view,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(
      screen.queryByRole('button', { name: 'Continue in a new chat' }),
    ).not.toBeInTheDocument();
  });

  it('reports continuation failures without closing the child panel', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.change(screen.getByLabelText('Message input'), {
      target: { value: 'Carry this over.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue in a new chat' }));
    act(() => mockForkMutate.mock.calls[0][1].onError());
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'There was an error copying this conversation',
      status: 'error',
    });
    expect(screen.getByRole('region')).toBeInTheDocument();
    /** The panel stays open on this path and never took the words away, so the
     *  reader can retry with them still in front of them. */
    expect(screen.getByLabelText('Message input')).toHaveValue('Carry this over.');
  });

  it('renders newer detached progress instead of a dispatch-time parent snapshot', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running', activity: [] },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const progressKey = subagentProgressKey(
      selection.parentMessageId,
      selection.toolCallId,
      selection.partIndex,
    );
    const detachedSelection: ActiveSubagentPanel = {
      ...selection,
      persistedContent: [{ type: ContentTypes.TEXT, text: 'Dispatch-time snapshot.' }],
    };

    render(
      <Root
        seed={(jotai) =>
          jotai.set(subagentProgressByToolCallId(progressKey), {
            subagentRunId: 'child-run',
            subagentType: 'researcher',
            status: 'message_delta',
            contentParts: [{ type: ContentTypes.TEXT, text: 'latest detached text.' }],
            aggregatorState: initSubagentAggregatorState(),
            tickerState: initSubagentTickerState(),
            coverage: 'suffix',
          })
        }
      >
        <SubagentThreadPanel selection={detachedSelection} />
      </Root>,
    );

    expect(screen.getByText('Dispatch-time snapshot.latest detached text.')).toBeInTheDocument();
  });

  it('resets invocation-scoped approval state when the selected card changes', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={{ ...selection, durable: undefined }} />
      </Root>,
    );

    expect(mockApprovalProviderMounted).toHaveBeenCalledTimes(1);
    expect(mockApprovalProviderUnmounted).not.toHaveBeenCalled();

    rerender(
      <Root>
        <SubagentThreadPanel
          selection={{ ...selection, partIndex: selection.partIndex + 1, durable: undefined }}
        />
      </Root>,
    );

    expect(mockApprovalProviderUnmounted).toHaveBeenCalledTimes(1);
    expect(mockApprovalProviderMounted).toHaveBeenCalledTimes(2);
  });

  it('keeps an expected pre-reservation 404 in the readiness state', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isReadinessPending: true,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'loading');
    expect(screen.queryByTestId('shared-activity')).not.toBeInTheDocument();
    expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);
  });

  it('opens live activity before the durable child becomes addressable', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isReadinessPending: true,
    });

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);

    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, status: 'running' },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);
  });

  it('keeps streaming when terminal thread state belongs to an older task', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        messages: [{ ...completedView.messages[1], messageId: 'older-task:assistant' }],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);
  });

  it('revalidates a cached terminal event task when its lease resumes', async () => {
    const refetch = jest.fn().mockResolvedValue({ data: { ...completedView, status: 'running' } });
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
    };
    mockParentChildrenByThread = new Map([
      [
        'child-thread',
        {
          threadId: 'child-thread',
          parentMessageId: 'parent-message',
          subagentType: 'agent-1',
          subagentKind: 'agent',
          title: 'Event child',
          origin: 'event',
          actorId: 'actor-1',
          status: 'running',
          latestTaskId: 'task',
          tasks: [{ taskId: 'task', status: 'running' }],
          tasksTruncated: false,
        },
      ],
    ]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
      refetch,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={eventSelection} />
      </Root>,
    );

    expect(mockUseSubagentThreadQuery).toHaveBeenCalledWith(
      'parent-conversation',
      'child-thread',
      'task',
      { keepPreviousData: true, refetchInterval: 2000 },
    );
    expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(eventSelection, true);
    expect(screen.queryByRole('combobox', { name: 'Turn' })).not.toBeInTheDocument();
    await waitFor(() => expect(refetch).toHaveBeenCalled());
  });

  it('surfaces a durable read failure after the readiness window', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'error');
    expect(screen.queryByTestId('shared-activity')).not.toBeInTheDocument();
  });

  it('shows live detached activity while its durable view is still becoming ready', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root
        seed={(jotai) =>
          jotai.set(
            subagentProgressByToolCallId(
              subagentProgressKey(
                selection.parentMessageId,
                selection.toolCallId,
                selection.partIndex,
              ),
            ),
            {
              subagentRunId: 'run',
              subagentType: 'researcher',
              status: 'message_delta',
              contentParts: [{ type: ContentTypes.TEXT, text: 'Live child update.' }],
              aggregatorState: initSubagentAggregatorState(),
              tickerState: initSubagentTickerState(),
            },
          )
        }
      >
        <SubagentThreadPanel selection={{ ...selection, runStepStatus: 'completed' }} />
      </Root>,
    );

    expect(screen.getByText('Live child update.')).toBeInTheDocument();
    expect(screen.getByTestId('subagent-conversation')).toHaveAttribute('data-state', 'ready');
    expect(screen.queryByTestId('shared-activity')).not.toBeInTheDocument();
  });

  it('exposes the scaled overlay as a modal above the fixed mobile breakpoint', () => {
    mockViewportWidth = 800;
    mockRemScale = 1.5;
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
  });

  it('navigates event actors and renders exact durable turns as one chronological thread', () => {
    const first: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'First actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [
        { taskId: 'task', status: 'completed' },
        { taskId: 'task-earlier', status: 'completed' },
      ],
      tasksTruncated: false,
    };
    const second: ParentSubagentSummary = {
      ...first,
      threadId: 'child-thread-2',
      subagentType: 'agent-2',
      agentId: 'agent-2',
      title: 'Second actor',
      actorId: 'actor-2',
      latestTaskId: 'task-2',
      tasks: [{ taskId: 'task-2', status: 'running' }],
      status: 'running',
    };
    mockParentChildrenByMessage = new Map([
      ['parent-message', [first]],
      ['assistant-message', [second]],
    ]);
    mockParentChildrenByThread = new Map([
      [first.threadId, first],
      [second.threadId, second],
    ]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      event: {
        actorId: 'actor-1',
        progressKey: 'event-task:child-thread:task',
        siblingParentMessageIds: ['parent-message', 'assistant-message'],
      },
    };
    let active: ActiveSubagentPanel | null = eventSelection;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, eventSelection)}>
        <Observer />
        <SubagentThreadPanel selection={eventSelection} />
      </Root>,
    );

    expect(screen.queryByRole('button', { name: 'Turn' })).not.toBeInTheDocument();
    const turns = screen.getAllByTestId('shared-activity');
    expect(turns).toHaveLength(2);
    expect(turns[0]).toHaveAttribute(
      'data-activity-id',
      'parent-message\u0000tool-call\u0000task-earlier',
    );
    expect(turns[1]).toHaveAttribute('data-activity-id', 'parent-message\u0000tool-call\u0000task');
    expect(mockUseSubagentThreadQuery).toHaveBeenCalledWith(
      'parent-conversation',
      'child-thread',
      'task-earlier',
      {},
    );

    fireEvent.click(screen.getByRole('option', { name: /Analyst Two/ }));
    expect(active).toEqual(
      expect.objectContaining({
        subagentType: 'agent-2',
        event: {
          actorId: 'actor-2',
          progressKey: 'event-task:child-thread-2:task-2',
          siblingParentMessageIds: ['parent-message', 'assistant-message'],
        },
        durable: { threadId: 'child-thread-2', taskId: 'task-2' },
      }),
    );
    expect(mockRefreshParentChildren).toHaveBeenCalled();
  });

  /** The picker's popover renders inside the panel so the mobile focus trap can
   *  see it. That same trap closes the panel on Escape, which would take the
   *  composer's text with it, so an Escape aimed at the open picker has to
   *  stop there. */
  /** The picker's popover renders inside the panel so the mobile focus trap can
   *  see it. That same trap closes the panel on Escape, which would take the
   *  composer's text with it, so an Escape aimed at the OPEN picker has to stop
   *  there, while an Escape anywhere else still closes the panel. */
  it.each([
    ['closes the panel when the actor picker is shut', false, true],
    ['is left to the actor picker while it is open', true, false],
  ])('Escape %s', (_label, openPicker, expectsClose) => {
    const first: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'First actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: false,
    };
    const second: ParentSubagentSummary = {
      ...first,
      threadId: 'child-thread-2',
      subagentType: 'agent-2',
      agentId: 'agent-2',
      title: 'Second actor',
      actorId: 'actor-2',
      latestTaskId: 'task-2',
      tasks: [{ taskId: 'task-2', status: 'completed' }],
    };
    mockParentChildrenByMessage = new Map([['parent-message', [first, second]]]);
    mockParentChildrenByThread = new Map([
      [first.threadId, first],
      [second.threadId, second],
    ]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockIsMobile = true;
    let active: ActiveSubagentPanel | null = null;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
    };

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, eventSelection)}>
        <Observer />
        <SubagentThreadPanel selection={eventSelection} />
      </Root>,
    );

    const picker = screen.getByRole('combobox', { name: 'Agent' });
    if (openPicker) fireEvent.click(picker);
    fireEvent.keyDown(picker, { key: 'Escape' });

    expect(active == null).toBe(expectsClose);
  });

  it('keeps a single event actor in the compact header without a duplicate selector', () => {
    const eventChild: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'First actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: false,
    };
    mockParentChildrenByMessage = new Map([['parent-message', [eventChild]]]);
    mockParentChildrenByThread = new Map([[eventChild.threadId, eventChild]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
          }}
        />
      </Root>,
    );

    expect(screen.getByRole('heading', { name: 'Analyst One' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Agent' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Level \d+ child/)).not.toBeInTheDocument();
  });

  it.each([
    ['newest known task', 'task-new', 'last'],
    ['displaced older task', 'task-old-displaced', 'first'],
  ] as const)(
    'places a turn missing from the durable window per its identity: %s',
    (_label, selectedTaskId, position) => {
      mockParentChildrenByThread = new Map([
        [
          'child-thread',
          {
            threadId: 'child-thread',
            parentMessageId: 'parent-message',
            parentToolCallId: 'tool-call',
            subagentType: 'researcher',
            subagentKind: 'agent',
            title: 'Research child',
            origin: 'tool',
            status: 'running',
            latestTaskId: 'task-new',
            tasks: [{ taskId: 'task-new', status: 'running' }],
            tasksTruncated: false,
          },
        ],
      ]);
      mockUseSubagentThreadQuery.mockReturnValue({
        data: {
          ...completedView,
          turns: [
            {
              taskId: 'task-durable',
              trigger: { kind: 'parent_dispatch', summary: 'Durable window turn' },
              status: 'completed',
              activity: [{ type: 'writing', text: 'Durable result' }],
              activityTruncated: false,
              messages: [],
            },
          ],
        },
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      const missingSelection: ActiveSubagentPanel = {
        ...selection,
        prompt: 'Synthesized window turn',
        durable: { threadId: 'child-thread', taskId: selectedTaskId },
      };
      render(
        <Root seed={(jotai) => jotai.set(activeSubagentPanel, missingSelection)}>
          <SubagentThreadPanel selection={missingSelection} />
        </Root>,
      );

      const turns = screen.getAllByTestId('conversation-turn');
      expect(turns).toHaveLength(2);
      const synthesizedIndex = position === 'last' ? 1 : 0;
      expect(turns[synthesizedIndex]).toHaveTextContent('Synthesized window turn');
      expect(turns[1 - synthesizedIndex]).toHaveTextContent('Durable window turn');
    },
  );

  it.each(['latest window', 'empty window', 'selected trigger only'] as const)(
    'carries the exact durable answer into a selected task outside the %s',
    (window) => {
      const outcome = {
        messageId: 'task-old:assistant',
        parentMessageId: 'task-old:user',
        role: 'assistant' as const,
        text: 'Durable historical answer.',
      };
      const turn = {
        taskId: window === 'selected trigger only' ? 'task-old' : 'task-new',
        trigger: { kind: 'parent_continuation' as const, summary: 'Window trigger' },
        status: 'completed' as const,
        activity: [],
        activityTruncated: false,
        messages: [],
      };
      mockUseSubagentThreadQuery.mockReturnValue({
        data: {
          ...completedView,
          messages: [
            outcome,
            { ...outcome, messageId: 'another-task:assistant', text: 'Unrelated answer' },
          ],
          turns: window === 'empty window' ? [] : [turn],
        },
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      const selected: ActiveSubagentPanel = {
        ...selection,
        durable: { threadId: 'child-thread', taskId: 'task-old' },
      };
      render(
        <Root>
          <SubagentThreadPanel selection={selected} />
        </Root>,
      );
      const outcomes = screen
        .getAllByTestId('conversation-turn')
        .map((row) => row.getAttribute('data-outcome'))
        .filter(Boolean);
      expect(outcomes).toEqual(['Durable historical answer.']);
    },
  );

  it('does not attribute a retained previous-task response to the newly selected task', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: { ...completedView, turns: [] },
      isPreviousData: true,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(screen.getByTestId('conversation-turn')).not.toHaveAttribute('data-outcome');
  });

  it('loads an exact older turn projection only after the local disclosure is opened', async () => {
    const truncatedView: SubagentThreadView = {
      ...completedView,
      turns: [
        {
          taskId: 'task-old',
          trigger: { kind: 'parent_dispatch', summary: 'Old prompt' },
          status: 'completed',
          activity: [],
          activityTruncated: true,
          messages: [],
        },
        {
          taskId: 'task',
          trigger: { kind: 'parent_continuation', summary: 'Current prompt' },
          status: 'completed',
          activity: [{ type: 'writing', text: 'Current result' }],
          activityTruncated: false,
          messages: [],
        },
      ],
    };
    mockUseSubagentThreadQuery.mockReturnValue({
      data: truncatedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread.mockResolvedValue({
      ...completedView,
      activity: [{ type: 'writing', text: 'Loaded exact activity' }],
      activityTruncated: false,
      messages: [
        {
          messageId: 'task-old:assistant',
          parentMessageId: 'task-old:user',
          role: 'assistant',
          text: 'Loaded exact activity',
        },
      ],
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(mockGetSubagentThread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'load-task-old' }));
    await waitFor(() => expect(screen.getByText('Loaded exact activity')).toBeInTheDocument());
    expect(mockGetSubagentThread).toHaveBeenCalledTimes(1);
    expect(mockGetSubagentThread).toHaveBeenCalledWith(
      'parent-conversation',
      'child-thread',
      'task-old',
    );
  });

  it('retains partial activity when an exact historical task has vanished', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        turns: [
          {
            taskId: 'task-old',
            trigger: { kind: 'parent_dispatch', summary: 'Retained prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Retained partial result' }],
            activityTruncated: true,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread.mockResolvedValue({
      ...completedView,
      activity: [],
      activityTruncated: false,
      messages: [],
      turns: [],
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'load-task-old' }));
    await waitFor(() =>
      expect(screen.getAllByTestId('conversation-turn')[1]).toHaveTextContent('unavailable'),
    );
    expect(screen.getByText('Retained partial result')).toBeInTheDocument();
  });

  it('prepends an older bounded page without adding it to live polling', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        nextCursor: 'older:assistant',
        turns: [
          {
            taskId: 'task',
            trigger: { kind: 'parent_dispatch', summary: 'Current prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Current result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread.mockResolvedValue({
      ...completedView,
      activity: [],
      messages: [],
      historyTruncated: false,
      turns: [
        {
          taskId: 'older',
          trigger: { kind: 'parent_dispatch', summary: 'Older prompt' },
          status: 'completed',
          activity: [{ type: 'writing', text: 'Older result' }],
          activityTruncated: false,
          messages: [],
        },
      ],
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(2));
    expect(mockGetSubagentThread).toHaveBeenCalledWith(
      'parent-conversation',
      'child-thread',
      undefined,
      'older:assistant',
    );
    expect(mockUseSubagentThreadQuery.mock.calls.every((call) => call[2] === 'task')).toBe(true);
  });

  it('discards an older-page response when the latest cursor generation advances', async () => {
    let resolveOlderPage: (view: SubagentThreadView) => void = () => undefined;
    const olderPage = new Promise<SubagentThreadView>((resolve) => {
      resolveOlderPage = resolve;
    });
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        nextCursor: 'older-a:assistant',
        turns: [
          {
            taskId: 'task',
            trigger: { kind: 'parent_dispatch', summary: 'Current prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Current result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread.mockReturnValueOnce(olderPage);

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        nextCursor: 'older-b:assistant',
        turns: [
          {
            taskId: 'task-new',
            trigger: { kind: 'parent_continuation', summary: 'New prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'New result' }],
            activityTruncated: false,
            messages: [],
          },
          {
            taskId: 'task',
            trigger: { kind: 'parent_dispatch', summary: 'Current prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Current result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    await act(async () => {
      resolveOlderPage({
        ...completedView,
        activity: [],
        messages: [],
        turns: [
          {
            taskId: 'older-a',
            trigger: { kind: 'parent_dispatch', summary: 'Displaced prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Displaced result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      });
      await olderPage;
    });

    expect(screen.queryByText('Displaced result')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
  });

  it('shows only the retry control after an earlier-history request fails', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        nextCursor: 'older:assistant',
        turns: [
          {
            taskId: 'task',
            trigger: { kind: 'parent_dispatch', summary: 'Current prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Current result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread.mockRejectedValueOnce(new Error('history unavailable'));

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('shows a compact inaccessible-history boundary when no recovery cursor exists', () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        historyTruncated: true,
        turns: [
          {
            taskId: 'task',
            trigger: { kind: 'parent_dispatch', summary: 'Current prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Current result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    expect(
      screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
    ).toHaveTextContent('•••');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('preserves an unrecoverable boundary while loading later cursor pages', async () => {
    mockUseSubagentThreadQuery.mockReturnValue({
      data: {
        ...completedView,
        nextCursor: 'older:assistant',
        turns: [],
      },
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    mockGetSubagentThread
      .mockResolvedValueOnce({
        ...completedView,
        nextCursor: 'oldest:assistant',
        historyTruncated: true,
        historyUnavailable: true,
        activity: [],
        messages: [],
        turns: [],
      })
      .mockResolvedValueOnce({
        ...completedView,
        historyTruncated: false,
        activity: [],
        messages: [],
        turns: [],
      });

    render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() =>
      expect(mockGetSubagentThread).toHaveBeenLastCalledWith(
        'parent-conversation',
        'child-thread',
        undefined,
        'older:assistant',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() =>
      expect(mockGetSubagentThread).toHaveBeenLastCalledWith(
        'parent-conversation',
        'child-thread',
        undefined,
        'oldest:assistant',
      ),
    );

    expect(
      screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
    ).toHaveTextContent('•••');
  });

  it('preserves a cursorless truncated boundary after the latest polling window moves', async () => {
    let latestView: SubagentThreadView = {
      ...completedView,
      historyTruncated: true,
      historyUnavailable: undefined,
      nextCursor: undefined,
      turns: [],
    };
    mockUseSubagentThreadQuery.mockImplementation(() => ({
      data: latestView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    }));

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(
      screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
    ).toBeInTheDocument();

    latestView = {
      ...latestView,
      historyTruncated: false,
      nextCursor: 'new-boundary:assistant',
    };
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    await waitFor(() =>
      expect(
        screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
      ).toBeInTheDocument(),
    );
  });

  it('rejects stale exact-detail responses across an actor A-B-A switch', async () => {
    let resolveStaleDetail: (view: SubagentThreadView) => void = () => undefined;
    const staleDetail = new Promise<SubagentThreadView>((resolve) => {
      resolveStaleDetail = resolve;
    });
    const viewFor = (threadId: string, taskId: string): SubagentThreadView => ({
      ...completedView,
      threadId,
      activity: [],
      activityTruncated: true,
      messages: [],
      turns: [
        {
          taskId,
          trigger: { kind: 'parent_dispatch', summary: `${threadId} prompt` },
          status: 'completed',
          activity: [],
          activityTruncated: true,
          messages: [],
        },
      ],
    });
    mockUseSubagentThreadQuery.mockImplementation(
      (_parentConversationId: string, requestedThreadId: string, requestedTaskId: string) => ({
        data: viewFor(requestedThreadId, requestedTaskId),
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      }),
    );
    mockGetSubagentThread.mockReturnValueOnce(staleDetail).mockResolvedValueOnce({
      ...completedView,
      threadId: 'thread-a',
      activity: [{ type: 'writing', text: 'Fresh detail' }],
      activityTruncated: false,
      messages: [
        {
          messageId: 'task-a:assistant',
          parentMessageId: 'task-a:user',
          role: 'assistant',
          text: 'Fresh detail',
        },
      ],
    });
    const selectionA: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'thread-a', taskId: 'task-a' },
    };
    const selectionB: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'thread-b', taskId: 'task-b' },
    };

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selectionA} />
      </Root>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'load-task-a' }));
    rerender(
      <Root>
        <SubagentThreadPanel selection={selectionB} />
      </Root>,
    );
    rerender(
      <Root>
        <SubagentThreadPanel selection={selectionA} />
      </Root>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'load-task-a' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'load-task-a' }));
    await waitFor(() => expect(screen.getByText('Fresh detail')).toBeInTheDocument());

    await act(async () => {
      resolveStaleDetail({
        ...completedView,
        threadId: 'thread-a',
        activity: [{ type: 'writing', text: 'Stale detail' }],
        activityTruncated: false,
        messages: [],
      });
      await staleDetail;
    });

    expect(screen.getByText('Fresh detail')).toBeInTheDocument();
    expect(screen.queryByText('Stale detail')).not.toBeInTheDocument();
  });

  it('rejects stale history responses across an actor A-B-A switch', async () => {
    let resolveStaleHistory: (view: SubagentThreadView) => void = () => undefined;
    const staleHistory = new Promise<SubagentThreadView>((resolve) => {
      resolveStaleHistory = resolve;
    });
    const viewFor = (threadId: string, taskId: string): SubagentThreadView => ({
      ...completedView,
      threadId,
      nextCursor: `${taskId}-older:assistant`,
      activity: [{ type: 'writing', text: `${threadId} current` }],
      turns: [
        {
          taskId,
          trigger: { kind: 'parent_dispatch', summary: `${threadId} prompt` },
          status: 'completed',
          activity: [{ type: 'writing', text: `${threadId} current` }],
          activityTruncated: false,
          messages: [],
        },
      ],
    });
    mockUseSubagentThreadQuery.mockImplementation(
      (_parentConversationId: string, requestedThreadId: string, requestedTaskId: string) => ({
        data: viewFor(requestedThreadId, requestedTaskId),
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      }),
    );
    mockGetSubagentThread.mockReturnValueOnce(staleHistory).mockResolvedValueOnce({
      ...completedView,
      threadId: 'thread-a',
      activity: [],
      messages: [],
      turns: [
        {
          taskId: 'fresh-older',
          trigger: { kind: 'parent_dispatch', summary: 'Fresh older prompt' },
          status: 'completed',
          activity: [{ type: 'writing', text: 'Fresh older result' }],
          activityTruncated: false,
          messages: [],
        },
      ],
    });
    const selectionA: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'thread-a', taskId: 'task-a' },
    };
    const selectionB: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'thread-b', taskId: 'task-b' },
    };

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selectionA} />
      </Root>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    rerender(
      <Root>
        <SubagentThreadPanel selection={selectionB} />
      </Root>,
    );
    rerender(
      <Root>
        <SubagentThreadPanel selection={selectionA} />
      </Root>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByText('Fresh older result')).toBeInTheDocument());

    await act(async () => {
      resolveStaleHistory({
        ...completedView,
        threadId: 'thread-a',
        activity: [],
        messages: [],
        turns: [
          {
            taskId: 'stale-older',
            trigger: { kind: 'parent_dispatch', summary: 'Stale older prompt' },
            status: 'completed',
            activity: [{ type: 'writing', text: 'Stale older result' }],
            activityTruncated: false,
            messages: [],
          },
        ],
      });
      await staleHistory;
    });

    expect(screen.getByText('Fresh older result')).toBeInTheDocument();
    expect(screen.queryByText('Stale older result')).not.toBeInTheDocument();
  });

  it('retains a latest-window turn displaced after older history has loaded', async () => {
    const makeTurn = (taskId: string, text: string) => ({
      taskId,
      trigger: { kind: 'parent_dispatch' as const, summary: `${text} prompt` },
      status: 'completed' as const,
      activity: [{ type: 'writing' as const, text }],
      activityTruncated: false,
      messages: [],
    });
    let latestView: SubagentThreadView = {
      ...completedView,
      nextCursor: 'boundary:assistant',
      activity: [{ type: 'writing', text: 'Current result' }],
      turns: [makeTurn('boundary', 'Boundary result'), makeTurn('task', 'Current result')],
    };
    let resolveReconnect: (view: SubagentThreadView) => void = () => undefined;
    const reconnectPage = new Promise<SubagentThreadView>((resolve) => {
      resolveReconnect = resolve;
    });
    mockUseSubagentThreadQuery.mockImplementation(() => ({
      data: latestView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    }));
    mockGetSubagentThread
      .mockResolvedValueOnce({
        ...completedView,
        nextCursor: 'very-old:assistant',
        activity: [],
        messages: [],
        turns: [makeTurn('very-old', 'Very old result')],
      })
      .mockResolvedValueOnce({
        ...completedView,
        nextCursor: 'middle-older:assistant',
        activity: [],
        messages: [],
        historyTruncated: true,
        turns: [makeTurn('middle-newer', 'Newer middle result')],
      })
      .mockReturnValueOnce(reconnectPage);

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(3));

    latestView = {
      ...latestView,
      nextCursor: 'middle:assistant',
      turns: [makeTurn('task-new', 'New result'), makeTurn('task-newer', 'Newest result')],
    };
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(5));
    expect(screen.getByText('Very old result')).toBeInTheDocument();
    expect(screen.getByText('Boundary result')).toBeInTheDocument();
    expect(screen.getByText('Current result')).toBeInTheDocument();
    expect(screen.getByText('New result')).toBeInTheDocument();
    expect(screen.getByText('Newest result')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() =>
      expect(mockGetSubagentThread).toHaveBeenLastCalledWith(
        'parent-conversation',
        'child-thread',
        undefined,
        'middle:assistant',
      ),
    );
    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(6));

    latestView = {
      ...latestView,
      nextCursor: 'new-live-boundary:assistant',
      turns: [makeTurn('task-final', 'Final live result')],
    };
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(7));

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() =>
      expect(mockGetSubagentThread).toHaveBeenLastCalledWith(
        'parent-conversation',
        'child-thread',
        undefined,
        'middle-older:assistant',
      ),
    );

    latestView = {
      ...latestView,
      nextCursor: 'ultimate-live-boundary:assistant',
      turns: [makeTurn('task-ultimate', 'Ultimate live result')],
    };
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    await waitFor(() => expect(screen.getByText('Ultimate live result')).toBeInTheDocument());

    await act(async () => {
      resolveReconnect({
        ...completedView,
        activity: [],
        messages: [],
        historyTruncated: false,
        turns: [
          makeTurn('boundary', 'Boundary result'),
          makeTurn('middle-older', 'Older middle result'),
        ],
      });
      await reconnectPage;
    });

    await waitFor(() => expect(screen.getAllByTestId('conversation-turn')).toHaveLength(9));
    expect(screen.getAllByTestId('conversation-turn').map((turn) => turn.textContent)).toEqual([
      expect.stringContaining('Very old result'),
      expect.stringContaining('Boundary result'),
      expect.stringContaining('Current result'),
      expect.stringContaining('Older middle result'),
      expect.stringContaining('Newer middle result'),
      expect.stringContaining('New result'),
      expect.stringContaining('Newest result'),
      expect.stringContaining('Final live result'),
      expect.stringContaining('Ultimate live result'),
    ]);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('does not accumulate displaced latest-window turns before history is requested', async () => {
    const makeTurn = (taskId: string, text: string) => ({
      taskId,
      trigger: { kind: 'parent_dispatch' as const, summary: `${text} prompt` },
      status: 'completed' as const,
      activity: [{ type: 'writing' as const, text }],
      activityTruncated: false,
      messages: [],
    });
    let latestView: SubagentThreadView = {
      ...completedView,
      nextCursor: 'old:assistant',
      turns: [makeTurn('old', 'Old result'), makeTurn('task', 'Current result')],
    };
    mockUseSubagentThreadQuery.mockImplementation(() => ({
      data: latestView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    }));

    const { rerender } = render(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );
    expect(screen.getByText('Old result')).toBeInTheDocument();

    latestView = {
      ...latestView,
      nextCursor: 'task:assistant',
      turns: [makeTurn('task', 'Current result'), makeTurn('new', 'New result')],
    };
    rerender(
      <Root>
        <SubagentThreadPanel selection={selection} />
      </Root>,
    );

    await waitFor(() => expect(screen.queryByText('Old result')).not.toBeInTheDocument());
    expect(screen.getByText('Current result prompt')).toBeInTheDocument();
    expect(screen.getByText('New result')).toBeInTheDocument();
  });

  it('follows a newly appended latest turn while preserving the continuous history', async () => {
    const eventChild: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'Actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'running',
      latestTaskId: 'task-new',
      tasks: [
        { taskId: 'task-new', status: 'running' },
        { taskId: 'task-old', status: 'completed' },
      ],
      tasksTruncated: false,
    };
    mockParentChildrenByMessage = new Map([['parent-message', [eventChild]]]);
    mockParentChildrenByThread = new Map([[eventChild.threadId, eventChild]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const staleSelection: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'child-thread', taskId: 'task-old' },
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task-old' },
    };
    let active: ActiveSubagentPanel | null = staleSelection;
    const Observer = () => {
      active = useAtomValue(activeSubagentPanel);
      return null;
    };

    render(
      <Root seed={(jotai) => jotai.set(activeSubagentPanel, staleSelection)}>
        <Observer />
        <SubagentThreadPanel selection={staleSelection} />
      </Root>,
    );

    await waitFor(() =>
      expect(active?.durable).toEqual({ threadId: 'child-thread', taskId: 'task-new' }),
    );
    expect(screen.getAllByTestId('shared-activity')).toHaveLength(2);
  });

  it('loads retained event history in bounded pages and marks an omitted beginning', () => {
    const tasks = Array.from({ length: 5 }, (_, index) => ({
      taskId: `task-${5 - index}`,
      status: 'completed' as const,
    }));
    const eventChild: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'Actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task-5',
      tasks,
      tasksTruncated: true,
    };
    mockParentChildrenByMessage = new Map([['parent-message', [eventChild]]]);
    mockParentChildrenByThread = new Map([[eventChild.threadId, eventChild]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });
    const eventSelection: ActiveSubagentPanel = {
      ...selection,
      durable: { threadId: 'child-thread', taskId: 'task-5' },
      event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task-5' },
    };

    render(
      <Root>
        <SubagentThreadPanel selection={eventSelection} />
      </Root>,
    );

    expect(screen.getAllByTestId('shared-activity')).toHaveLength(3);
    expect(new Set(mockUseSubagentThreadQuery.mock.calls.map((call) => call[2]))).toEqual(
      new Set(['task-5', 'task-4', 'task-3']),
    );
    expect(screen.queryByText('Some earlier activity is unavailable.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    expect(screen.getAllByTestId('shared-activity')).toHaveLength(5);
    expect(new Set(mockUseSubagentThreadQuery.mock.calls.map((call) => call[2]))).toEqual(
      new Set(['task-5', 'task-4', 'task-3', 'task-2', 'task-1']),
    );
    expect(
      screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
    ).toHaveTextContent('•••');
  });

  it('marks a truncated one-task legacy event window as incomplete', () => {
    const eventChild: ParentSubagentSummary = {
      threadId: 'child-thread',
      parentMessageId: 'parent-message',
      subagentType: 'agent-1',
      subagentKind: 'agent',
      agentId: 'agent-1',
      title: 'Actor',
      origin: 'event',
      actorId: 'actor-1',
      status: 'completed',
      latestTaskId: 'task',
      tasks: [{ taskId: 'task', status: 'completed' }],
      tasksTruncated: true,
    };
    mockParentChildrenByMessage = new Map([['parent-message', [eventChild]]]);
    mockParentChildrenByThread = new Map([[eventChild.threadId, eventChild]]);
    mockUseSubagentThreadQuery.mockReturnValue({
      data: completedView,
      isLoading: false,
      isError: false,
      isReadinessPending: false,
    });

    render(
      <Root>
        <SubagentThreadPanel
          selection={{
            ...selection,
            event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
          }}
        />
      </Root>,
    );

    expect(screen.getAllByTestId('shared-activity')).toHaveLength(1);
    expect(
      screen.getByRole('status', { name: 'Some earlier activity is unavailable.' }),
    ).toHaveTextContent('•••');
  });

  describe('following a background child thread', () => {
    const followedChat = (overrides: Partial<FollowedChat> = {}): FollowedChat => ({
      chat: undefined,
      messages: [],
      status: 'ready',
      connection: 'idle',
      error: undefined,
      isLoading: false,
      isFollowing: false,
      isSettling: false,
      isRunning: false,
      isUnattached: false,
      isLoadError: false,
      retry: jest.fn(),
      hasEarlier: false,
      isLoadingEarlier: false,
      isEarlierError: false,
      loadEarlier: () => undefined,
      canSend: () => false,
      send: () => false,
      stop: () => Promise.resolve(),
      attach: () => undefined,
      ...overrides,
    });

    const reply = (content?: TMessage['content']): TMessage =>
      ({
        messageId: 'task:assistant',
        conversationId: 'child-thread',
        parentMessageId: 'task:user',
        isCreatedByUser: false,
        text: 'Done',
        ...(content == null ? {} : { content }),
      }) as TMessage;

    const view = (status: SubagentThreadView['status']) =>
      mockUseSubagentThreadQuery.mockReturnValue({
        data: { ...completedView, status, turns: completedTurns },
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });

    const mount = (panelSelection: ActiveSubagentPanel = selection) =>
      render(
        <Root>
          <SubagentThreadPanel selection={panelSelection} />
        </Root>,
      );

    const remount = (
      rerender: ReturnType<typeof render>['rerender'],
      panelSelection: ActiveSubagentPanel = selection,
    ) =>
      rerender(
        <Root>
          <SubagentThreadPanel selection={panelSelection} />
        </Root>,
      );

    it('draws a finished thread as a conversation, read through its parent', () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat());

      mount();

      const thread = screen.getByTestId('followed-thread');
      expect(thread).toHaveAttribute('data-thread', 'child-thread');
      expect(thread).toHaveAttribute('data-agent', 'agent-1');
      /** The brief is the dispatching agent's turn; unresolved here, so its fallback name. */
      expect(thread).toHaveAttribute('data-brief-author', 'Parent agent');
      expect(thread).toHaveAttribute(
        'data-receipt-scope',
        JSON.stringify({
          parentConversationId: 'parent-conversation',
          threadId: 'child-thread',
          taskId: 'task',
        }),
      );
      expect(screen.queryByTestId('subagent-conversation')).not.toBeInTheDocument();
      expect(mockUseThreadChat).toHaveBeenLastCalledWith('parent-conversation', 'child-thread', {
        live: false,
        enabled: true,
      });
    });

    it("names a self-spawn's brief for the agent it runs as, as the durable view does", () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat());

      mount({ ...selection, subagentType: 'self' });

      expect(screen.getByTestId('followed-thread')).toHaveAttribute(
        'data-brief-author',
        'Analyst One',
      );
    });

    it('shows the thread while its messages load', () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat({ isLoading: true }));

      mount();

      expect(screen.getByTestId('followed-thread')).toHaveAttribute('data-loading', 'true');
    });

    it('tells the thread a run is live while its task is running', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat({ isFollowing: true, status: 'streaming' }));

      mount();

      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();
      expect(mockUseThreadChat).toHaveBeenLastCalledWith('parent-conversation', 'child-thread', {
        live: true,
        enabled: true,
      });
      /** One stream per thread: the activity feed stays closed while the thread is followed. */
      expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, false);
    });

    it('keeps the durable view for a running task with no generation to follow', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat({ isUnattached: true }));

      mount();

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();
      expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);
    });

    it('does not take an attachment that has not started yet for one that found nothing', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat());
      const { rerender } = mount();
      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();

      mockUseThreadChat.mockReturnValue(followedChat({ isFollowing: true, status: 'streaming' }));
      remount(rerender);

      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();
      expect(screen.queryByTestId('subagent-conversation')).not.toBeInTheDocument();
      expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, false);
    });

    it('hands a run back to the durable view when its followed stream is lost for good', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat({ isFollowing: true, status: 'streaming' }));
      const { rerender } = mount();
      expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, false);

      mockUseThreadChat.mockReturnValue(followedChat({ isUnattached: true, status: 'error' }));
      remount(rerender);

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();
      expect(mockUseSubagentActivityStream).toHaveBeenLastCalledWith(selection, true);
    });

    it('keeps the durable view for a finished thread whose stored reply lacks its parts', () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat({ messages: [reply()] }));

      mount();

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();
    });

    it('draws a finished thread whose stored reply holds its parts as a conversation', () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(
        followedChat({ messages: [reply([{ type: ContentTypes.TEXT, text: 'Done' }])] }),
      );

      mount();

      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();
    });

    it('does not judge a reply still being streamed by the parts it has so far', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(
        followedChat({ isFollowing: true, status: 'streaming', messages: [reply()] }),
      );

      mount();

      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();
    });

    it("keeps the durable view when the thread's messages cannot be read", () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat({ isLoadError: true }));

      mount();

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();
    });

    it('stays on the conversation when the run it followed ends before the task view catches up', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat({ isFollowing: true, status: 'streaming' }));
      const { rerender } = mount();
      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();

      mockUseThreadChat.mockReturnValue(followedChat());
      remount(rerender);

      expect(screen.getByTestId('followed-thread')).toBeInTheDocument();
      expect(screen.queryByTestId('subagent-conversation')).not.toBeInTheDocument();
    });

    it('stays on the durable view it chose when that run ends', () => {
      view('running');
      mockUseThreadChat.mockReturnValue(followedChat({ isUnattached: true }));
      const { rerender } = mount();
      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();

      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat());
      remount(rerender);

      expect(screen.getByTestId('subagent-conversation')).toBeInTheDocument();
      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
    });

    it('hands the conversation the guidance still waiting on the child, and withdraws it', () => {
      mockUseSubagentThreadQuery.mockReturnValue({
        data: {
          ...completedView,
          status: 'running',
          turns: completedTurns,
          controlReceipts: [
            {
              invocationId: 'invocation-1',
              controlId: 'control-1',
              action: 'steer',
              status: 'accepted',
              createdAt: '2026-11-16T13:42:38.000Z',
              updatedAt: '2026-11-16T13:42:38.000Z',
              message: 'Check the release notes too.',
            },
          ],
        },
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      mockUseThreadChat.mockReturnValue(followedChat({ isFollowing: true, status: 'streaming' }));

      mount();

      expect(screen.getByTestId('followed-thread')).toHaveAttribute('data-controls', 'accepted');
      fireEvent.click(screen.getByRole('button', { name: 'withdraw-control-1' }));

      expect(mockControlMutate).toHaveBeenCalledTimes(1);
      expect(mockControlMutate.mock.calls[0][0]).toMatchObject({
        parentConversationId: 'parent-conversation',
        threadId: 'child-thread',
        command: { taskId: 'task', action: 'cancel_message', controlId: 'control-1' },
      });
    });

    it('follows nothing for a foreground child, which has no thread of its own', () => {
      mockUseSubagentThreadQuery.mockReturnValue({
        isLoading: false,
        isError: false,
        isReadinessPending: false,
      });
      mockUseThreadChat.mockReturnValue(followedChat());
      const foreground = { ...selection, durable: undefined };

      mount(foreground);

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(mockUseThreadChat).toHaveBeenLastCalledWith('parent-conversation', '', {
        live: false,
        enabled: false,
      });
    });

    it('keeps an event thread on its task timeline', () => {
      view('completed');
      mockUseThreadChat.mockReturnValue(followedChat());
      const eventSelection = {
        ...selection,
        event: { actorId: 'actor-1', progressKey: 'event-task:child-thread:task' },
      };

      mount(eventSelection);

      expect(screen.queryByTestId('followed-thread')).not.toBeInTheDocument();
      expect(mockUseThreadChat).toHaveBeenLastCalledWith('parent-conversation', 'child-thread', {
        live: false,
        enabled: false,
      });
    });
  });
});
