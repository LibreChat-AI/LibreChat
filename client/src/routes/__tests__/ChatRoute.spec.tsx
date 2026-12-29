import React from 'react';
import { getDefaultStore } from 'jotai';
import { buildTurn } from '@librechat/chat';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  Constants,
  QueryKeys,
  SystemRoles,
  createPayload,
  EModelEndpoint,
} from 'librechat-data-provider';
import {
  resetQueueFamilies,
  resetSteerFamilies,
  submissionByIndex,
  queuedMessagesByConvoId,
} from '@librechat/chat/react';
import type { TConversation, TPreset, TSubmission } from 'librechat-data-provider';
import type { TAuthContext } from '~/common';
import { adoptDraftApproval, mergeDraftApproval, pickDraftApproval } from '~/utils/draftApproval';
import { useRunningConversationsQuery } from '~/data-provider/queries';
import { navigationGenerationAtom } from '~/store/navigation';
import { SteerHostTestProvider } from 'test/steerHost';
import { AuthContext } from '~/hooks/AuthContext';
import { useGetRole } from '~/data-provider';
import ChatRoute from '../ChatRoute';

const mockSetConversation = jest.fn();
const mockSend = jest.fn();
const mockFetchConversation = jest.fn();
const mockGetIfFound = jest.fn();
const mockPrefetchMessages = jest.fn();
const mockFetchMessages = jest.fn();
const mockFetchStreamStatus = jest.fn();
const mockFetchProject = jest.fn();
const mockHasSetConversation = { current: true };
let mockConversation: Partial<TConversation> | null = { conversationId: 'chat-a' };
const mockConfig = {};
const mockRefetchStartup = jest.fn();
const mockRefetchEndpoints = jest.fn();
let mockStartupQuery = {
  data: mockConfig as object | undefined,
  isError: false,
  refetch: mockRefetchStartup,
};
let mockEndpointsQuery = {
  data: mockConfig as object | undefined,
  isLoading: false,
  isError: false,
  refetch: mockRefetchEndpoints,
};
let mockPresetsQuery: { data?: TPreset[]; isFetched: boolean; isError: boolean } = {
  data: [],
  isFetched: true,
  isError: false,
};
let mockAgentByIdQuery: (id?: string | null) => {
  data?: { id: string };
  isFetched: boolean;
  isError: boolean;
  error?: unknown;
} = () => ({
  isFetched: true,
  isError: false,
});
let mockProcessValidSettings = (_params: Record<string, string>): Record<string, string> => ({});
const mockGetRole = jest.fn();
const mockNewConversation = jest.fn(
  ({ template, preset }: { template?: Partial<TConversation>; preset?: TPreset }) => {
    mockConversation = { ...preset, conversationId: 'new', ...template } as Partial<TConversation>;
    getDefaultStore().set(submissionByIndex(0), {} as TSubmission);
    mockSetConversation();
  },
);
/** A first turn's submission, as the pane holds it from the send until the pane is reset. */
const firstTurn = { conversation: { conversationId: 'new' } } as TSubmission;

jest.mock('recoil', () => ({
  useRecoilValue: () => false,
  useRecoilCallback: () => () => {},
}));
jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    useCreateConversationAtom: () => ({
      conversation: mockConversation,
      hasSetConversation: mockHasSetConversation,
    }),
    useClearConvoState: () => jest.fn(),
  },
}));
jest.mock('~/store/temporary', () => ({ __esModule: true, default: {} }));
jest.mock('../useAuthRedirect', () => ({
  __esModule: true,
  default: () => ({ isAuthenticated: true }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetModelsQuery: () => ({ data: mockConfig }),
}));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getConversationById: (id: string) => mockFetchConversation(id),
      getConversationIfFound: (id: string) => mockGetIfFound(id),
      getSharedLink: async () => ({ shareId: null }),
      getRole: (name: string) => mockGetRole(name),
    },
  };
});
/** The app's provider requests the roles; here the harness does, and hands them down the same way. */
jest.mock('~/data-provider/Messages/queries', () => ({
  fetchConversationMessages: (id: string) => mockFetchMessages(id),
}));
jest.mock('~/data-provider/SSE/queries', () => ({
  fetchStreamStatus: (id: string) => mockFetchStreamStatus(id),
  streamStatusQueryKey: (id: string) => ['streamStatus', id],
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContext: jest.requireActual<typeof import('react')>('react').createContext(undefined),
}));
jest.mock('~/data-provider', () => ({
  useGetRole: (name: string, config?: object) =>
    jest.requireActual('~/data-provider/roles').useGetRole(name, config),
  usePrefetchConversationMessages: (id: string, enabled: boolean) =>
    mockPrefetchMessages(id, enabled),
  useGetStartupConfig: () => mockStartupQuery,
  useGetEndpointsQuery: () => mockEndpointsQuery,
  useGetAgentByIdQuery: (id?: string | null) => mockAgentByIdQuery(id),
  useGetPresetsQuery: () => mockPresetsQuery,
  useListAgentsQuery: () => ({}),
  useProjectQuery: (id: string | null) =>
    jest.requireActual('@tanstack/react-query').useQuery({
      queryKey: ['project-for-route-test', id],
      queryFn: () => mockFetchProject(id),
      enabled: id != null,
    }),
  useGetConvoIdQuery: (id: string, options: { enabled: boolean }) => {
    const { useGetConvoIdQuery } = jest.requireActual('~/data-provider/queries');
    return useGetConvoIdQuery(id, { ...options, retry: false });
  },
}));
jest.mock('~/hooks', () => ({
  useProjectsAccess: () => ({ loaded: true, canUse: true, canCreate: true }),
  useChatRoles: () => jest.requireActual('~/hooks/Roles/useChatRoles').default(),
  useIdChangeEffect: () => {},
  useAppStartup: () => {},
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/Providers', () => ({
  ToolCallsMapProvider: ({ children }: { children: React.ReactNode }) => children,
  useAgentsMapContext: () => mockConfig,
  useFileMapContext: () => undefined,
}));
jest.mock('@librechat/client', () => ({
  Spinner: () => <span />,
  RetryableError:
    jest.requireActual<typeof import('@librechat/client')>('@librechat/client').RetryableError,
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/utils', () => {
  const endpoints = jest.requireActual('~/utils/endpoints');
  return {
    defaultSpecAwaitsAgents: () => false,
    processValidSettings: (params: Record<string, string>) => mockProcessValidSettings(params),
    mergeQuerySettingsWithSpec: endpoints.mergeQuerySettingsWithSpec,
    getPinnedNewChatPreset: endpoints.getPinnedNewChatPreset,
    getDefaultModelSpec: endpoints.getDefaultModelSpec,
    getModelSpecPreset: endpoints.getModelSpecPreset,
    resolveAgentSpec: endpoints.resolveAgentSpec,
    getLocalStorageItems: () => ({ lastConversationSetup: {} }),
    hasModelSelection: endpoints.hasModelSelection,
    findConversationInInfinite: jest.requireActual('~/utils/convos').findConversationInInfinite,
    acceptRunningConversation: jest.requireActual('~/utils/convos').acceptRunningConversation,
    toSidebarConversation: jest.requireActual('~/utils/conversation').toSidebarConversation,
    isNotFoundError: jest.requireActual('~/utils/errors').isNotFoundError,
    isTemporaryConversation: () => false,
    clearMessagesCache: jest.fn(),
    logger: { log: jest.fn() },
  };
});
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/Chat/ChatView', () => ({
  __esModule: true,
  default: ({ historyReady }: { historyReady: boolean }) => (
    <div data-testid="composer" data-history-ready={historyReady}>
      {mockConversation?.conversationId}
      <input aria-label="Draft" />
      <button type="button" onClick={() => mockSend(mockConversation)}>
        {'Send'}
      </button>
    </div>
  ),
}));

const role = { name: SystemRoles.USER, permissions: {} };

function Harness() {
  const [, update] = React.useReducer((n: number) => n + 1, 0);
  mockSetConversation.mockImplementation(update);
  const { data } = useGetRole(SystemRoles.USER);
  const auth = {
    isAuthenticated: true,
    user: { id: 'user-1', role: SystemRoles.USER },
    roles: { [SystemRoles.USER]: data },
  } as unknown as TAuthContext;
  return (
    <AuthContext.Provider value={auth}>
      <SteerHostTestProvider>
        <ChatRoute />
      </SteerHostTestProvider>
    </AuthContext.Provider>
  );
}

function setup(
  initialEntries = ['/c/chat-a'],
  initialIndex = initialEntries.length - 1,
  roleLoaded = true,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (roleLoaded) {
    client.setQueryData([QueryKeys.roles, SystemRoles.USER], role);
  }
  const router = createMemoryRouter([{ path: '/c/:conversationId', element: <Harness /> }], {
    initialEntries,
    initialIndex,
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client, router };
}

beforeEach(() => {
  mockPrefetchMessages.mockClear();
  mockFetchProject.mockReset().mockResolvedValue(null);
  mockRefetchStartup.mockReset();
  mockRefetchEndpoints.mockReset();
  mockGetRole.mockReset();
  mockStartupQuery = { data: mockConfig, isError: false, refetch: mockRefetchStartup };
  mockEndpointsQuery = {
    data: mockConfig,
    isLoading: false,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  mockPresetsQuery = { data: [], isFetched: true, isError: false };
  mockAgentByIdQuery = () => ({ isFetched: true, isError: false });
  mockProcessValidSettings = () => ({});
  mockConversation = { conversationId: 'chat-a' };
  mockHasSetConversation.current = true;
  mockFetchConversation.mockImplementation(async (id: string) => ({ conversationId: id }));
  getDefaultStore().set(submissionByIndex(0), null);
});

it('reconciles Back and Forward with each route, including new chat', async () => {
  const { router } = setup(['/c/new', '/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('new'));
  await act(async () => {
    await router.navigate(1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
});

describe('missing history on an already selected route', () => {
  const notFound = { status: 404 };
  const id = 'chat-a';
  const queryKey = [QueryKeys.messages, id];

  beforeEach(() => {
    jest.useFakeTimers();
    mockNewConversation.mockClear();
    mockFetchMessages.mockReset();
    mockGetIfFound.mockReset();
    mockFetchStreamStatus.mockReset();
    mockFetchMessages.mockRejectedValue(notFound);
    mockGetIfFound.mockResolvedValue(null);
    mockFetchStreamStatus.mockResolvedValue({ active: false });
    resetQueueFamilies();
    resetSteerFamilies();
  });

  afterEach(() => jest.useRealTimers());

  async function failHistory(client: QueryClient, error: unknown = notFound) {
    await act(async () => {
      await client.fetchQuery(queryKey, () => Promise.reject(error)).catch(() => undefined);
    });
  }

  async function verifyHistory() {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
  }

  it('checks a history failure from an active submission only after the submission ends', async () => {
    const { client } = setup();
    const store = getDefaultStore();
    act(() => {
      store.set(submissionByIndex(0), { conversation: { conversationId: id } } as TSubmission);
    });
    await failHistory(client);
    await verifyHistory();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    expect(client.getQueryData(['streamStatus', id])).toBeUndefined();

    act(() => {
      store.set(submissionByIndex(0), null);
    });
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeVisible();
    await verifyHistory();
    expect(client.getQueryData(['streamStatus', id])).toEqual({ active: false });
  });

  it('offers retry and replaces a route only after confirming the record and history are missing', async () => {
    const { client } = setup();
    await failHistory(client);
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeVisible();
    expect(mockNewConversation).not.toHaveBeenCalled();

    await verifyHistory();

    expect(mockFetchMessages).toHaveBeenCalledWith(id);
    expect(mockGetIfFound).toHaveBeenCalledWith(id);
    expect(mockFetchStreamStatus).toHaveBeenCalledWith(id);
    expect(mockNewConversation).toHaveBeenCalledWith(
      expect.objectContaining({ replaceNavigation: true, keepComposerState: true }),
    );
  });

  it.each([100, 300])(
    'orders inactive verification against cached activity at %i',
    async (askedAt) => {
      const { client } = setup();
      const statusKey = ['streamStatus', id];
      const cached = { active: true, askedAt };
      const fresh = { active: false, askedAt: 200 };
      client.setQueryData(statusKey, cached);
      mockFetchStreamStatus.mockResolvedValueOnce(fresh);
      await failHistory(client);
      await verifyHistory();

      expect(client.getQueryData(statusKey)).toEqual(askedAt > fresh.askedAt ? cached : fresh);
      expect(mockNewConversation).toHaveBeenCalledTimes(askedAt > fresh.askedAt ? 0 : 1);
    },
  );

  it('retries both history and failed endpoints on one click', async () => {
    mockEndpointsQuery = { ...mockEndpointsQuery, isError: true };
    const { client } = setup();
    const read = jest.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce([]);
    await act(async () => {
      await client.fetchQuery(queryKey, read).catch(() => undefined);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    });
    expect(mockRefetchEndpoints).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each(['before the history failed', 'during the check'])(
    'does not replace the route when another chat was picked %s',
    async (moment) => {
      const { client } = setup();
      /** Picking a chat whose record is not loaded yet leaves the route here until it arrives. */
      const pick = () => getDefaultStore().set(navigationGenerationAtom, (count) => count + 1);
      if (moment === 'before the history failed') pick();
      else
        mockFetchStreamStatus.mockImplementationOnce(async () => {
          pick();
          return { active: false };
        });
      await failHistory(client);
      await verifyHistory();
      expect(mockFetchStreamStatus).toHaveBeenCalledTimes(1);
      expect(mockNewConversation).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      });
      await failHistory(client, { status: 404 });
      await verifyHistory();
      expect(mockNewConversation).toHaveBeenCalledTimes(1);
    },
  );

  it('waits for the project before replacing a verified missing route', async () => {
    const projectId = '507f1f77bcf86cd799439011';
    let resolveProject!: (project: { _id: string }) => void;
    mockFetchProject.mockReturnValueOnce(
      new Promise<{ _id: string }>((resolve) => {
        resolveProject = resolve;
      }),
    );
    const { client } = setup([`/c/${id}?projectId=${projectId}`]);

    await failHistory(client);
    await verifyHistory();
    expect(mockFetchStreamStatus).toHaveBeenCalledWith(id);
    expect(mockNewConversation).not.toHaveBeenCalled();

    await act(async () => {
      resolveProject({ _id: projectId });
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(mockNewConversation).toHaveBeenCalledWith(
      expect.objectContaining({ replaceNavigation: true, template: { chatProjectId: projectId } }),
    );
  });

  it('restores messages if the history becomes readable', async () => {
    const { client } = setup();
    const rows = [{ messageId: 'message-saved-after-404', conversationId: id }];
    mockFetchMessages.mockResolvedValueOnce(rows);
    await failHistory(client);
    await verifyHistory();

    expect(client.getQueryData(queryKey)).toEqual(rows);
    expect(mockGetIfFound).not.toHaveBeenCalled();
    expect(mockNewConversation).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['an active generation', null, { active: true, createdAt: 123 }],
    ['recoverable steers', null, { active: false, unrecoveredSteers: [{ steerId: 'saved' }] }],
    ['a saved record', { conversationId: id }, { active: false }],
  ])('keeps the route when it has %s', async (_label, record, status) => {
    const { client } = setup();
    mockGetIfFound.mockResolvedValueOnce(record);
    mockFetchStreamStatus.mockResolvedValueOnce(status);
    await failHistory(client);
    await verifyHistory();

    expect(mockNewConversation).not.toHaveBeenCalled();
    if (status.active) expect(client.getQueryData(['streamStatus', id])).toEqual(status);
  });

  it.each([
    ['stays', false],
    ['leaves before the status answers', true],
  ])('queues steers the status read claimed when the reader %s', async (_label, leaves) => {
    const { client, router } = setup();
    let answer!: (status: object) => void;
    mockFetchStreamStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await failHistory(client);
    await verifyHistory();
    if (leaves) await act(async () => router.navigate('/c/chat-b'));
    /** An older run's steers are handed out once: every later read answers without them. */
    await act(async () =>
      answer({
        active: false,
        unrecoveredSteers: [{ steerId: 'steer-1', text: 'also add tests', createdAt: 1 }],
      }),
    );
    expect(getDefaultStore().get(queuedMessagesByConvoId(id))).toEqual([
      expect.objectContaining({ text: 'also add tests' }),
    ]);
    if (leaves) return;

    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    await failHistory(client, { status: 404 });
    await verifyHistory();
    expect(mockFetchStreamStatus).toHaveBeenCalledTimes(2);
    expect(mockNewConversation).not.toHaveBeenCalled();
  });

  it('offers manual retry on a transient error without treating the route as missing', async () => {
    const { client } = setup();
    const read = jest.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce([]);
    await act(async () => {
      await client.fetchQuery(queryKey, read).catch(() => undefined);
    });
    await verifyHistory();
    expect(mockFetchMessages).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(mockNewConversation).not.toHaveBeenCalled();
  });

  it('ignores a verification that completes after navigation', async () => {
    const { client, router } = setup();
    let finish!: (value: null) => void;
    mockGetIfFound.mockImplementationOnce(
      () =>
        new Promise<null>((resolve) => {
          finish = resolve;
        }),
    );
    await failHistory(client);
    await verifyHistory();
    await act(async () => {
      await router.navigate('/c/chat-b');
    });
    await act(async () => {
      finish(null);
    });

    expect(mockNewConversation).not.toHaveBeenCalledWith(
      expect.objectContaining({ replaceNavigation: true }),
    );
  });
});

it('starts loading the routed conversation messages before the conversation record resolves', async () => {
  mockFetchConversation.mockImplementation(() => new Promise(() => {}));
  setup(['/c/chat-b']);
  await waitFor(() => expect(mockPrefetchMessages).toHaveBeenCalledWith('chat-b', true));
  expect(screen.queryByTestId('composer')).not.toHaveTextContent('chat-b');
});

it('does not reset a new conversation when its server id arrives before the URL', async () => {
  mockConversation = { conversationId: 'new' };
  const { router } = setup(['/c/new']);
  act(() => {
    mockConversation = { conversationId: 'created-chat' };
    mockSetConversation();
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  await act(async () => {
    await router.navigate('/c/created-chat', { replace: true });
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(mockFetchConversation).not.toHaveBeenCalled();
});

it('starts a new chat when Back leaves a named first turn for the new chat it was sent from', async () => {
  mockConversation = { conversationId: 'new' };
  const { router } = setup(['/c/new']);
  /** The send opens its own entry; its run then names the conversation and renames that entry's
   * address without the router, which still reads `new`. */
  await act(async () => {
    getDefaultStore().set(submissionByIndex(0), firstTurn);
    await router.navigate('/c/new');
  });
  act(() => {
    mockConversation = { conversationId: 'created-chat' };
    mockSetConversation();
  });
  expect(mockNewConversation).not.toHaveBeenCalled();

  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('new'));
  expect(mockNewConversation).toHaveBeenCalledTimes(1);
  expect(getDefaultStore().get(submissionByIndex(0))).toEqual({});
  expect(mockFetchConversation).not.toHaveBeenCalled();
});

it('starts a new chat when Back leaves a first turn its run has not named yet', async () => {
  mockConversation = { conversationId: 'new' };
  const { router } = setup(['/c/new']);
  await act(async () => {
    getDefaultStore().set(submissionByIndex(0), firstTurn);
    await router.navigate('/c/new');
  });

  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(getDefaultStore().get(submissionByIndex(0))).toEqual({});
  expect(screen.getByTestId('composer')).toBeVisible();
});

it('keeps an unsent new chat when history moves between new-chat entries', async () => {
  mockConversation = { conversationId: 'new' };
  const { router } = setup(['/c/new', '/c/new']);
  await act(async () => {
    await router.navigate(-1);
  });
  await act(async () => {
    await router.navigate(1);
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(screen.getByTestId('composer')).toBeVisible();
});

it('reuses the full cached record when returning through history', async () => {
  mockFetchConversation.mockImplementation(() => new Promise(() => {}));
  const { client, router } = setup(['/c/chat-b', '/c/chat-a']);
  client.setQueryData(['conversation', 'chat-b'], {
    conversationId: 'chat-b',
    model: 'saved-model',
  });
  await act(async () => {
    await router.navigate(-1);
  });
  await waitFor(() =>
    expect(mockConversation).toMatchObject({ conversationId: 'chat-b', model: 'saved-model' }),
  );
});

it('initializes from a warm history record without losing the assigned draft approval pick', async () => {
  mockFetchConversation.mockImplementation(() => new Promise(() => {}));
  const { client, router } = setup(['/c/new', '/c/chat-b', '/c/chat-a']);
  const persisted: TConversation = {
    conversationId: 'chat-b',
    endpoint: EModelEndpoint.agents,
    agent_id: 'workspace-agent',
    title: 'Recovered first turn',
    createdAt: '',
    updatedAt: '',
    codeApprovalMode: 'fullAccess',
    codeEnvironmentMode: 'attached',
    codeWorkspaces: [{ environmentId: 'dev', workspaceId: 'primary' }],
  };
  const submission = {
    conversation: { ...persisted, conversationId: Constants.NEW_CONVO },
  } as TSubmission;
  pickDraftApproval(client, submission, 'ask');
  adoptDraftApproval(client, submission, 'chat-b');
  // A raw cache write can land after the pick was assigned. POP does not wait for a refetch.
  client.setQueryData([QueryKeys.conversation, 'chat-b'], persisted);
  const other = { ...persisted, conversationId: 'chat-a', codeApprovalMode: 'acceptEdits' };
  client.setQueryData([QueryKeys.conversation, 'chat-a'], other);

  const go = async (delta: number) => {
    await act(async () => {
      await router.navigate(delta);
    });
  };
  const restored = { ...persisted, codeApprovalMode: 'ask' };
  await go(-1);
  expect(mockNewConversation).toHaveBeenLastCalledWith(
    expect.objectContaining({ template: restored, preset: restored }),
  );
  await go(-1);
  expect(mockConversation).toEqual({ conversationId: Constants.NEW_CONVO });
  await go(1);
  expect(mockConversation).toEqual(restored);
  await go(1);
  expect(mockConversation).toEqual(other);
});

it.each([
  ['saved mode', { codeApprovalMode: 'acceptEdits' as const }],
  ['saved reply', { lastResponseMessageId: 'later-reply' }],
])('initializes warm history from a newer %s seeded by the running query', async (_, change) => {
  const { client, router } = setup(['/c/chat-b', '/c/chat-a']);
  const key = [QueryKeys.conversation, 'chat-b'];
  const baseline: TConversation = {
    conversationId: 'chat-b',
    title: 'Saved first turn',
    endpoint: EModelEndpoint.agents,
    createdAt: '',
    updatedAt: '',
    lastResponseMessageId: 'first-reply',
    codeApprovalMode: 'ask',
  };
  const submission = { conversation: { conversationId: Constants.NEW_CONVO } } as TSubmission;
  pickDraftApproval(client, submission, 'fullAccess');
  adoptDraftApproval(client, submission, 'chat-b');
  expect(mergeDraftApproval(client, baseline).codeApprovalMode).toBe('fullAccess');

  const newer = { ...baseline, ...change, title: 'Newer saved record', isShared: false };
  mockGetIfFound.mockResolvedValueOnce(newer);
  renderHook(() => useRunningConversationsQuery(['chat-b']), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(client.getQueryData(key)).toEqual(newer));

  // History has only the warm record. A later fetch cannot correct its first initialization.
  mockFetchConversation.mockClear();
  mockFetchConversation.mockImplementation(() => new Promise(() => {}));
  await act(async () => router.navigate(-1));
  expect(mockConversation).toEqual(newer);
  expect(adoptDraftApproval(client, submission, 'chat-b')).toBeUndefined();
});

it('keeps the departing composer mounted but hidden until the destination record arrives', async () => {
  let resolveRecord: (value: Partial<TConversation>) => void = () => {};
  mockFetchConversation.mockReturnValue(
    new Promise<Partial<TConversation>>((resolve) => {
      resolveRecord = resolve;
    }),
  );
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  const composer = screen.getByTestId('composer');
  await act(async () => {
    await router.navigate(-1);
  });
  expect(screen.getByTestId('composer')).toBe(composer);
  expect(composer).not.toBeVisible();
  await act(async () => {
    resolveRecord({ conversationId: 'chat-b' });
  });
  await waitFor(() => expect(composer).toBeVisible());
  expect(composer).toHaveTextContent('chat-b');
});

it('ignores a response for a route left while its record was loading', async () => {
  let resolveRecord: (value: Partial<TConversation>) => void = () => {};
  mockFetchConversation.mockReturnValue(
    new Promise<Partial<TConversation>>((resolve) => {
      resolveRecord = resolve;
    }),
  );
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await act(async () => {
    await router.navigate(1);
  });
  await act(async () => {
    resolveRecord({ conversationId: 'chat-b' });
  });
  expect(screen.getByTestId('composer')).toHaveTextContent('chat-a');
  expect(mockNewConversation).not.toHaveBeenCalled();
});

it('allows retry after a failed history load without replacing the departing draft', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockFetchConversation.mockRejectedValueOnce(new Error('offline'));
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  await screen.findByRole('alert');
  expect(mockConversation?.conversationId).toBe('chat-a');
  expect(screen.getByTestId('composer')).not.toBeVisible();

  let finish: (value: Partial<TConversation>) => void = () => {};
  mockFetchConversation.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const retry = screen.getByRole('button', { name: 'com_ui_retry' });
  retry.focus();
  fireEvent.click(retry);
  /** The same button reports the progress, so a keyboard reader is not dropped. */
  await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'true'));
  expect(retry).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('com_agents_error_retrying');
  await act(async () => finish({ conversationId: 'chat-b' }));
  await waitFor(() => expect(screen.getByTestId('composer')).toBeVisible());
  expect(mockConversation?.conversationId).toBe('chat-b');
  expect(consoleError).toHaveBeenCalledWith(new Error('offline'));
});

it('waits for the conversation record even when endpoint catalogs are already loaded', async () => {
  mockFetchConversation.mockReturnValue(new Promise(() => {}));
  const { router } = setup(['/c/chat-b', '/c/chat-a']);
  await act(async () => {
    await router.navigate(-1);
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(mockConversation?.conversationId).toBe('chat-a');
  expect(screen.getByTestId('composer')).not.toBeVisible();
});

it('reconciles a remounted chat route with conversation state retained by the shell', async () => {
  setup(['/c/chat-b']);
  await waitFor(() => expect(screen.getByTestId('composer')).toHaveTextContent('chat-b'));
  expect(mockFetchConversation).toHaveBeenCalledWith('chat-b');
});

it('builds the first Marketplace send for the selected agent without the retained chat ID', async () => {
  mockConversation = {
    conversationId: 'chat-a',
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent-a',
  };
  mockProcessValidSettings = jest.requireActual(
    '~/utils/createChatSearchParams',
  ).processValidSettings;
  setup(['/c/new?endpoint=agents&agent_id=agent-b']);

  fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
  expect(mockSend).toHaveBeenCalledTimes(1);
  const conversation: TConversation = mockSend.mock.calls[0][0];
  const turn = buildTurn({
    text: 'Hello',
    params: { text: 'Hello' },
    options: {},
    conversation,
    conversationId: conversation.conversationId,
    latestMessage: null,
    canClearFiles: false,
    routeProjectId: null,
    isTemporary: false,
    ephemeralAgent: null,
    getSender: () => 'Assistant',
    userKey: undefined,
    manualSkills: [],
    quotes: [],
    reasoningOverride: undefined,
    code: { approvalMode: undefined, environmentMode: undefined, workspaces: undefined },
  });
  expect(createPayload(turn.submission).payload).toMatchObject({
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent-b',
    conversationId: null,
    parentMessageId: Constants.NO_PARENT,
  });
  expect(mockFetchConversation).not.toHaveBeenCalled();
});

it('reconciles a remounted new-chat route when a first-turn submission is still active', async () => {
  mockConversation = { conversationId: 'new' };
  getDefaultStore().set(submissionByIndex(0), firstTurn);
  setup(['/c/new']);

  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(getDefaultStore().get(submissionByIndex(0))).toEqual({});
  expect(mockFetchConversation).not.toHaveBeenCalled();
  expect(screen.getByTestId('composer')).toBeVisible();
});

it('renders a cold new-chat composer while configuration and endpoint metadata are pending', async () => {
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockStartupQuery = { data: undefined, isError: false, refetch: mockRefetchStartup };
  mockEndpointsQuery = {
    data: undefined,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  setup(['/c/new']);
  const input = screen.getByRole('textbox', { name: 'Draft' });
  fireEvent.change(input, { target: { value: 'Written before startup finishes' } });
  expect(input).toHaveValue('Written before startup finishes');
  expect(mockNewConversation).not.toHaveBeenCalled();
  act(() => {
    mockStartupQuery = { data: mockConfig, isError: false, refetch: mockRefetchStartup };
    mockEndpointsQuery = {
      data: mockConfig,
      isLoading: false,
      isError: false,
      refetch: mockRefetchEndpoints,
    };
    mockSetConversation();
  });
  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('textbox', { name: 'Draft' })).toBe(input);
  expect(input).toHaveValue('Written before startup finishes');
});

it.each([
  ['a new chat', '/c/new'],
  ['a saved chat', '/c/chat-b'],
])(
  'asks for a role that could not be loaded again on Retry, then starts %s',
  async (_kind, path) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockConversation = null;
    mockHasSetConversation.current = false;
    mockGetRole.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(role);
    setup([path], 0, false);

    await screen.findByRole('alert');
    expect(screen.getByTestId('composer')).not.toBeVisible();
    expect(mockGetRole).toHaveBeenCalledTimes(1);
    expect(mockNewConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    expect(mockGetRole.mock.calls).toEqual([[SystemRoles.USER], [SystemRoles.USER]]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer')).toBeVisible();
    consoleError.mockRestore();
  },
);

it('does not hide a restored chat behind unrelated catalog loading', () => {
  mockEndpointsQuery = {
    data: mockConfig,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  setup(['/c/chat-a']);
  expect(screen.getByTestId('composer')).toBeVisible();
  expect(mockNewConversation).not.toHaveBeenCalled();
});

it('keeps the pane mounted and defers resume until its record, before configuration', async () => {
  mockConversation = null;
  mockHasSetConversation.current = false;
  mockStartupQuery = { data: undefined, isError: false, refetch: mockRefetchStartup };
  mockEndpointsQuery = {
    data: undefined,
    isLoading: true,
    isError: false,
    refetch: mockRefetchEndpoints,
  };
  let resolveRecord!: (value: Partial<TConversation>) => void;
  mockFetchConversation.mockReturnValue(
    new Promise((resolve) => {
      resolveRecord = resolve;
    }),
  );
  setup(['/c/cold-history']);
  const pane = screen.getByTestId('composer');
  expect(pane).not.toBeVisible();
  expect(mockFetchConversation).toHaveBeenCalledWith('cold-history');
  expect(pane).toHaveAttribute('data-history-ready', 'false');
  await act(async () => resolveRecord({ conversationId: 'cold-history', model: 'saved-model' }));
  await waitFor(() => expect(pane).toHaveAttribute('data-history-ready', 'true'));
  expect(pane).not.toBeVisible();
  expect(mockNewConversation).not.toHaveBeenCalled();
  act(() => {
    mockStartupQuery = { data: mockConfig, isError: false, refetch: mockRefetchStartup };
    mockEndpointsQuery = {
      data: mockConfig,
      isLoading: false,
      isError: false,
      refetch: mockRefetchEndpoints,
    };
    mockSetConversation();
  });
  await waitFor(() => expect(pane).toBeVisible());
  expect(screen.getByTestId('composer')).toBe(pane);
  expect(mockConversation).toMatchObject({ conversationId: 'cold-history', model: 'saved-model' });
});

it.each(['startup', 'endpoints'] as const)(
  'exposes retry for a failed %s query on a pending saved route',
  async (failed) => {
    mockConversation = null;
    mockHasSetConversation.current = false;
    if (failed === 'startup')
      mockStartupQuery = { ...mockStartupQuery, data: undefined, isError: true };
    else mockEndpointsQuery = { ...mockEndpointsQuery, data: undefined, isError: true };
    setup(['/c/cold-failure']);
    await waitFor(() => expect(mockFetchConversation).toHaveBeenCalledWith('cold-failure'));
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByTestId('composer')).not.toBeVisible();
    const retry = failed === 'startup' ? mockRefetchStartup : mockRefetchEndpoints;
    retry.mockImplementation(() => {
      if (failed === 'startup')
        mockStartupQuery = { ...mockStartupQuery, data: mockConfig, isError: false };
      else mockEndpointsQuery = { ...mockEndpointsQuery, data: mockConfig, isError: false };
      mockSetConversation();
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('composer')).toBeVisible());
    expect(mockConversation).toMatchObject({ conversationId: 'cold-failure' });
  },
);

describe('pinned preset on a new chat', () => {
  const modelSpecs = {
    prioritize: true,
    list: [
      {
        name: 'fast-chat',
        label: 'Fast Chat',
        default: true,
        preset: { endpoint: 'openAI', model: 'gpt-fast' },
      },
      {
        name: 'large-chat',
        label: 'Large Chat',
        preset: { endpoint: 'openAI', model: 'gpt-large' },
      },
    ],
  };
  const pinned = {
    presetId: 'pinned-1',
    title: 'Pinned',
    defaultPreset: true,
    endpoint: 'openAI',
    model: 'gpt-large',
    spec: 'large-chat',
  } as TPreset;

  beforeEach(() => {
    mockNewConversation.mockClear();
    mockStartupQuery = {
      data: { interface: { presets: true, modelSelect: true }, modelSpecs },
      isError: false,
      refetch: mockRefetchStartup,
    };
    mockPresetsQuery = { data: undefined, isFetched: false, isError: false };
    mockProcessValidSettings = (params) => params;
    mockHasSetConversation.current = false;
    mockConversation = null;
  });

  it('waits for the presets and then starts from the pinned preset ahead of a prioritized default spec', async () => {
    setup(['/c/new']);
    expect(mockNewConversation).not.toHaveBeenCalled();

    act(() => {
      mockPresetsQuery = {
        data: [{ ...pinned, defaultPreset: false, presetId: 'other' }, pinned],
        isFetched: true,
        isError: false,
      };
      mockSetConversation();
    });

    await waitFor(() =>
      expect(mockNewConversation).toHaveBeenCalledWith(
        expect.objectContaining({ preset: pinned, disableParams: true }),
      ),
    );
    expect(mockNewConversation).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default spec when a pinned preset carries no valid spec under prioritized specs', async () => {
    mockPresetsQuery = {
      data: [{ ...pinned, spec: 'removed-spec' }],
      isFetched: true,
      isError: false,
    };
    setup(['/c/new']);

    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    const options = mockNewConversation.mock.calls[0][0] as { preset?: Partial<TPreset> };
    expect(options.preset).toEqual(
      expect.objectContaining({ endpoint: 'openAI', model: 'gpt-fast', spec: 'fast-chat' }),
    );
    expect(options).not.toHaveProperty('disableParams');
  });

  it('falls back to the default spec once a presets request has failed', async () => {
    mockPresetsQuery = { data: undefined, isFetched: true, isError: true };
    setup(['/c/new']);

    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    const options = mockNewConversation.mock.calls[0][0] as { preset?: Partial<TPreset> };
    expect(options.preset).toEqual(
      expect.objectContaining({ endpoint: 'openAI', model: 'gpt-fast', spec: 'fast-chat' }),
    );
    expect(options).not.toHaveProperty('disableParams');
  });

  it('lets a URL that names its own settings start without waiting for presets', async () => {
    setup(['/c/new?spec=fast-chat']);

    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    const options = mockNewConversation.mock.calls[0][0] as { preset?: Partial<TPreset> };
    expect(options.preset).toEqual(
      expect.objectContaining({ endpoint: 'openAI', model: 'gpt-fast', spec: 'fast-chat' }),
    );
    expect(options).not.toHaveProperty('disableParams');
  });

  it('does not wait for presets where the presets menu is off', async () => {
    mockStartupQuery = {
      data: { interface: { presets: false, modelSelect: true }, modelSpecs },
      isError: false,
      refetch: mockRefetchStartup,
    };
    setup(['/c/new']);

    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    const options = mockNewConversation.mock.calls[0][0] as { preset?: Partial<TPreset> };
    expect(options.preset).toEqual(
      expect.objectContaining({ endpoint: 'openAI', model: 'gpt-fast', spec: 'fast-chat' }),
    );
    expect(options).not.toHaveProperty('disableParams');
  });

  it('falls back to the default spec when a pinned agent preset is confirmed unavailable', async () => {
    const agentSpecs = {
      prioritize: true,
      list: [
        ...modelSpecs.list,
        {
          name: 'support',
          label: 'Support',
          preset: { endpoint: 'agents', agent_id: 'agent_gone' },
        },
      ],
    };
    mockStartupQuery = {
      data: { interface: { presets: true, modelSelect: true }, modelSpecs: agentSpecs },
      isError: false,
      refetch: mockRefetchStartup,
    };
    mockPresetsQuery = {
      data: [
        {
          presetId: 'pinned-agent',
          title: 'Support Pin',
          defaultPreset: true,
          endpoint: 'agents',
          agent_id: 'agent_gone',
          spec: 'support',
        } as TPreset,
      ],
      isFetched: true,
      isError: false,
    };
    mockAgentByIdQuery = (id) =>
      id === 'agent_gone'
        ? {
            isFetched: true,
            isError: true,
            error: Object.assign(new Error('forbidden'), { status: 403 }),
          }
        : { isFetched: true, isError: false };

    setup(['/c/new']);

    await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
    const options = mockNewConversation.mock.calls[0][0] as { preset?: Partial<TPreset> };
    expect(options.preset).toEqual(
      expect.objectContaining({ endpoint: 'openAI', model: 'gpt-fast', spec: 'fast-chat' }),
    );
    expect(options).not.toHaveProperty('disableParams');
  });
});

it('selects the sole enforced model spec for an agent link and keeps strict behavior otherwise', async () => {
  mockProcessValidSettings = jest.requireActual(
    '~/utils/createChatSearchParams',
  ).processValidSettings;
  const helperSpec = {
    name: 'helper',
    label: 'Helper',
    iconURL: 'https://example.com/helper.png',
    preset: {
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent-b',
      greeting: 'Welcome from Helper',
      instructions: 'Spec instructions',
    },
  };
  const openAndSend = async (
    url: string,
    modelSpecs: { enforce: boolean; list: Array<Record<string, unknown>> },
  ) => {
    mockSend.mockClear();
    mockNewConversation.mockClear();
    mockConversation = null;
    mockHasSetConversation.current = false;
    mockStartupQuery = {
      data: { modelSpecs },
      isError: false,
      refetch: mockRefetchStartup,
    };
    setup([url]);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    const conversation = mockSend.mock.calls[0][0] as TConversation;
    const turn = buildTurn({
      text: 'Hello',
      params: { text: 'Hello' },
      options: {},
      conversation,
      conversationId: conversation.conversationId,
      latestMessage: null,
      canClearFiles: false,
      routeProjectId: null,
      isTemporary: false,
      ephemeralAgent: null,
      getSender: () => 'Assistant',
      userKey: undefined,
      manualSkills: [],
      quotes: [],
      reasoningOverride: undefined,
      code: { approvalMode: undefined, environmentMode: undefined, workspaces: undefined },
    });
    cleanup();
    return { conversation, payload: createPayload(turn.submission).payload };
  };

  const single = await openAndSend(
    '/c/new?agent_id=agent-b&greeting=Spoofed&instructions=Spoofed',
    {
      enforce: true,
      list: [
        {
          name: 'default-chat',
          label: 'Default',
          default: true,
          preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
        },
        helperSpec,
      ],
    },
  );
  expect(single.payload).toMatchObject({
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent-b',
    spec: 'helper',
    greeting: 'Welcome from Helper',
    instructions: 'Spec instructions',
  });
  expect(single.conversation.iconURL).toBe('https://example.com/helper.png');

  const missing = await openAndSend('/c/new?agent_id=agent-other', {
    enforce: true,
    list: [helperSpec],
  });
  expect(missing.payload.spec).toBeUndefined();

  const ambiguous = await openAndSend('/c/new?agent_id=agent-b', {
    enforce: true,
    list: [helperSpec, { ...helperSpec, name: 'helper-alt' }],
  });
  expect(ambiguous.payload.spec).toBeUndefined();

  const colliding = await openAndSend('/c/new?agent_id=agent-b', {
    enforce: true,
    list: [
      {
        name: 'helper',
        label: 'Other',
        preset: { endpoint: EModelEndpoint.agents, agent_id: 'agent-a' },
      },
      helperSpec,
    ],
  });
  expect(colliding.payload.spec).toBeUndefined();

  const explicitEmpty = await openAndSend('/c/new?agent_id=agent-b&spec=', {
    enforce: true,
    list: [helperSpec],
  });
  expect(explicitEmpty.payload.spec).toBeUndefined();

  const unenforced = await openAndSend('/c/new?agent_id=agent-b', {
    enforce: false,
    list: [helperSpec],
  });
  expect(unenforced.payload.spec).toBeUndefined();
});
