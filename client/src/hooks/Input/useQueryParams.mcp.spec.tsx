import React from 'react';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Constants,
  QueryKeys,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
} from 'librechat-data-provider';
import type {
  TConversation,
  TStartupConfig,
  MCPServersListResponse,
} from 'librechat-data-provider';
import type { MCPServerDefinition } from '~/hooks/MCP/useMCPServerManager';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { ephemeralAgentByConvoId, useGetEphemeralAgent } from '~/store/agents';
import { useEphemeralAgentState } from '~/routes/ChatSettings';
import { useMCPSelect } from '~/hooks/MCP/useMCPSelect';
import { startupConfigKey } from '~/data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import useQueryParams from './useQueryParams';

const mockSubmitMessage = jest.fn();
const mockNewConversation = jest.fn();
const mockGetMCPServers = jest.fn<Promise<MCPServersListResponse>, []>();

const NEW_CONVO_ID = Constants.NEW_CONVO as string;

let mockConversation: Partial<TConversation> = {
  conversationId: NEW_CONVO_ID,
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
};
let mockPromptText = '';
let mockStartupConfig: Partial<TStartupConfig> = {
  autoSubmitFromUrlOptIn: true,
  modelSpecs: { enforce: false, prioritize: false, list: [] },
};

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getMCPServers: (...args: []) => mockGetMCPServers(...args),
      getStartupConfig: () => Promise.resolve(mockStartupConfig),
      getAgentById: () => Promise.resolve(null),
    },
  };
});

jest.mock('~/Providers', () => ({
  useChatContext: () => ({
    index: 0,
    conversation: mockConversation,
    newConversation: mockNewConversation,
    isSubmitting: false,
  }),
  useChatFormContext: () => ({
    setValue: (_field: string, value: string) => {
      mockPromptText = value;
    },
    getValues: () => mockPromptText,
    handleSubmit: (onValid: (data: { text: string }) => void) => () =>
      onValid({ text: mockPromptText }),
  }),
}));

jest.mock('~/hooks/Messages/useSubmitMessage', () => ({
  __esModule: true,
  default: () => ({ submitMessage: mockSubmitMessage }),
}));

jest.mock('~/hooks/Conversations/useDefaultConvo', () => ({
  __esModule: true,
  default: () => () => ({}),
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({}),
}));

jest.mock('~/hooks/Chat/ask/guards', () => ({
  isHistoryRevalidating: () => false,
}));

const selectableServerDefs: MCPServerDefinition[] = [
  { serverName: 'alpha', config: { type: 'sse', url: 'http://alpha' }, effectivePermissions: 1 },
  { serverName: 'beta', config: { type: 'sse', url: 'http://beta' }, effectivePermissions: 1 },
  {
    serverName: 'spec_srv',
    config: { type: 'sse', url: 'http://spec' },
    effectivePermissions: 1,
  },
];

function createHarness({
  initialUrl,
  canUseMcp = true,
  startupConfig = {
    autoSubmitFromUrlOptIn: true,
    modelSpecs: { enforce: false, prioritize: false, list: [] },
  },
  cachedServers,
}: {
  initialUrl: string;
  canUseMcp?: boolean;
  startupConfig?: Partial<TStartupConfig>;
  cachedServers?: MCPServersListResponse;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, cacheTime: Infinity, staleTime: Infinity } },
  });
  mockStartupConfig = startupConfig;
  queryClient.setQueryData(startupConfigKey(true), startupConfig);
  if (cachedServers !== undefined) {
    queryClient.setQueryData([QueryKeys.mcpServers], cachedServers);
  }
  const jotaiStore = createStore();
  const textAreaRef = { current: document.createElement('textarea') };
  const authValue = {
    isAuthenticated: true,
    user: { id: 'user-1', role: SystemRoles.USER },
    roles: {
      [SystemRoles.USER]: {
        permissions: {
          [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: canUseMcp },
        },
      },
    },
  } as unknown as React.ContextType<typeof AuthContext>;

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <MemoryRouter initialEntries={[initialUrl]}>
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={authValue}>
          <RecoilRoot>
            <ChatSettingsContext.Provider
              value={{ ...defaultChatSettings, useEphemeralAgentState }}
            >
              <JotaiProvider store={jotaiStore}>{children}</JotaiProvider>
            </ChatSettingsContext.Provider>
          </RecoilRoot>
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );

  const hook = renderHook(
    () => {
      const location = useLocation();
      const queryParams = useQueryParams({ textAreaRef });
      const ephemeralAgent = useRecoilValue(ephemeralAgentByConvoId(Constants.NEW_CONVO));
      const getEphemeralAgent = useGetEphemeralAgent();
      const mcpSelect = useMCPSelect({
        conversationId: NEW_CONVO_ID,
        servers: selectableServerDefs,
        specName: mockConversation.spec,
        ownsChatSelection: true,
      });
      return { location, queryParams, ephemeralAgent, getEphemeralAgent, mcpSelect };
    },
    { wrapper: Wrapper },
  );

  return { ...hook, queryClient };
}

describe('useQueryParams mcp= preselection', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    mockPromptText = '';
    mockSubmitMessage.mockReset();
    mockNewConversation.mockReset();
    mockGetMCPServers.mockReset();
    mockConversation = {
      conversationId: NEW_CONVO_ID,
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('preselects valid accessible servers, strips mcp from URL, and applies once', async () => {
    mockGetMCPServers.mockResolvedValue({
      alpha: { type: 'sse', url: 'http://alpha' },
      beta: { type: 'sse', url: 'http://beta' },
      hidden: { type: 'sse', url: 'http://hidden', chatMenu: false },
      consume_only: { type: 'sse', url: 'http://consume', consumeOnly: true },
    } as unknown as MCPServersListResponse);

    const { result } = createHarness({
      initialUrl: '/c/new?mcp=alpha,hidden,missing,consume_only,__proto__,beta,alpha',
    });

    await act(async () => {
      jest.advanceTimersByTime(100);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.ephemeralAgent?.mcp).toEqual(['alpha', 'beta']);
      expect(result.current.mcpSelect.mcpValues).toEqual(['alpha', 'beta']);
      expect(result.current.location.search).toBe('');
    });

    // User deselects a server manually; URL param must not re-apply
    act(() => {
      result.current.mcpSelect.setMCPValues(['alpha']);
    });
    await waitFor(() => {
      expect(result.current.ephemeralAgent?.mcp).toEqual(['alpha']);
      expect(result.current.mcpSelect.mcpValues).toEqual(['alpha']);
    });
  });

  it('silently ignores inaccessible servers, missing permission, saved agents, and bad input', async () => {
    // 1. User lacks MCP_SERVERS.USE permission: does not fetch or select
    const denied = createHarness({
      initialUrl: '/c/new?mcp=alpha,beta&prompt=hello',
      canUseMcp: false,
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(mockGetMCPServers).not.toHaveBeenCalled();
    expect(denied.result.current.ephemeralAgent).toBeNull();
    expect(denied.result.current.location.search).toBe('');
    expect(mockPromptText).toBe('hello');
    denied.unmount();

    // 2. Empty / malformed mcp= never errors or fetches
    mockPromptText = '';
    const malformed = createHarness({
      initialUrl: '/c/new?mcp=,,,%20,',
      canUseMcp: true,
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(mockGetMCPServers).not.toHaveBeenCalled();
    expect(malformed.result.current.ephemeralAgent).toBeNull();
    expect(malformed.result.current.location.search).toBe('');
    malformed.unmount();

    // 3. Saved agent ignores mcp=
    mockConversation = {
      conversationId: NEW_CONVO_ID,
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_saved',
    };
    const agentRun = createHarness({
      initialUrl: '/c/new?agent_id=agent_saved&mcp=alpha',
      canUseMcp: true,
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(mockGetMCPServers).not.toHaveBeenCalled();
    expect(agentRun.result.current.ephemeralAgent).toBeNull();
    agentRun.unmount();

    // 4. Existing conversation ignores mcp=
    mockConversation = {
      conversationId: 'existing-convo-1',
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
    };
    const existingRun = createHarness({
      initialUrl: '/c/existing-convo-1?mcp=alpha',
      canUseMcp: true,
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(mockGetMCPServers).not.toHaveBeenCalled();
    expect(existingRun.result.current.ephemeralAgent).toBeNull();
    existingRun.unmount();

    // 5. Spec with hideBadgeRow: true ignores mcp=
    mockConversation = {
      conversationId: NEW_CONVO_ID,
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
      spec: 'locked_spec',
    };
    mockGetMCPServers.mockResolvedValue({
      alpha: { type: 'sse', url: 'http://alpha' },
    } as unknown as MCPServersListResponse);
    const lockedRun = createHarness({
      initialUrl: '/c/new?mcp=alpha',
      canUseMcp: true,
      startupConfig: {
        autoSubmitFromUrlOptIn: true,
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'locked_spec',
              label: 'Locked Spec',
              hideBadgeRow: true,
              preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
            },
          ],
        },
      },
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(lockedRun.result.current.location.search).toBe('');
    });
    expect(lockedRun.result.current.ephemeralAgent).toBeNull();
    lockedRun.unmount();

    // 6. API failure silently drops mcp= without breaking prompt or leaving URL dirty
    mockConversation = {
      conversationId: NEW_CONVO_ID,
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
    };
    mockGetMCPServers.mockRejectedValue(new Error('500'));
    const errored = createHarness({
      initialUrl: '/c/new?mcp=alpha&prompt=still+works',
      canUseMcp: true,
    });
    await act(async () => {
      jest.advanceTimersByTime(100);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(errored.result.current.location.search).toBe('');
    });
    expect(errored.result.current.ephemeralAgent).toBeNull();
    expect(errored.result.current.queryParams.settingsError).toBe(false);
    expect(mockPromptText).toBe('still works');
    errored.unmount();
  });

  it('unions with active spec mcpServers and waits for commit before auto-submit', async () => {
    let resolveServers!: (value: MCPServersListResponse) => void;
    mockGetMCPServers.mockReturnValue(
      new Promise<MCPServersListResponse>((resolve) => {
        resolveServers = resolve;
      }),
    );
    mockConversation = {
      conversationId: NEW_CONVO_ID,
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
      spec: 'team_spec',
    };
    const submittedMcp: Array<string[] | undefined> = [];
    const { result } = createHarness({
      initialUrl: '/c/new?spec=team_spec&mcp=alpha&prompt=run+check&submit=true',
      startupConfig: {
        autoSubmitFromUrlOptIn: true,
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'team_spec',
              label: 'Team Spec',
              mcpServers: ['spec_srv'],
              preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
            },
          ],
        },
      },
    });
    mockSubmitMessage.mockImplementation(() => {
      submittedMcp.push(result.current.getEphemeralAgent(Constants.NEW_CONVO)?.mcp);
    });

    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(mockSubmitMessage).not.toHaveBeenCalled();

    await act(async () => {
      resolveServers({
        alpha: { type: 'sse', url: 'http://alpha' },
        spec_srv: { type: 'sse', url: 'http://spec' },
      } as unknown as MCPServersListResponse);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(submittedMcp).toEqual([['spec_srv', 'alpha']]);
      expect(result.current.location.search).toBe('');
    });
  });

  it('bounds waiting and cleans URL if MCP servers query never resolves without submit', async () => {
    mockGetMCPServers.mockReturnValue(new Promise(() => {}));
    const { result } = createHarness({
      initialUrl: '/c/new?mcp=alpha',
    });

    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(result.current.location.search).toBe('?mcp=alpha');

    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(result.current.location.search).toBe('');
    expect(result.current.ephemeralAgent).toBeNull();
    expect(result.current.queryParams.settingsError).toBe(false);
  });
});
