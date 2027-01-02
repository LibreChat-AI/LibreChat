import React, { useMemo, useRef } from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { Provider as JotaiProvider } from 'jotai';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  Tools,
  QueryKeys,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
  LocalStorageKeys,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { TConversation, TStartupConfig, TUser, TRole } from 'librechat-data-provider';
import type { Dictation } from '~/hooks/Input/useDictation';
import { createMessageCache } from '~/Providers/ChatHostContext';
import BadgeRowProvider from '~/Providers/BadgeRowContext';
import { startupConfigKey } from '~/data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { ChatContext } from '~/Providers';
import Bar, { ChipModes } from '../Bar';

/* AutoSizer measures its parent, which is zero in jsdom and renders no palette rows. */
jest.mock('~/hooks/Files/useSearchableFiles', () => ({
  __esModule: true,
  default: () => false,
}));

jest.mock('react-virtualized', () => {
  const actual = jest.requireActual('react-virtualized');
  return {
    ...actual,
    AutoSizer: ({ children }: { children: (size: { width: number }) => React.ReactNode }) =>
      children({ width: 640 }),
  };
});

describe('ChipModes', () => {
  it('keeps a portaled menu choice from reaching the composer', async () => {
    const user = userEvent.setup();
    const onComposerClick = jest.fn();
    const onSelect = jest.fn();
    render(
      <div onClick={onComposerClick}>
        <ChipModes modes={[{ id: 'high', label: 'High', active: false, onSelect }]} />
      </div>,
    );

    await user.click(screen.getByRole('button', { name: 'Mode' }));
    onComposerClick.mockClear();
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onComposerClick).not.toHaveBeenCalled();
  });
});

describe('Bar tool chip order', () => {
  const widthByLabel: Record<string, number> = {
    'MCP Servers': 130,
    'Web search': 115,
    'Run code': 95,
    'File search': 110,
    Skills: 75,
    Memory: 85,
    Artifacts: 95,
    'GitHub Enterprise MCP': 220,
  };

  const mockUser = {
    id: 'user-1',
    role: SystemRoles.USER,
    personalization: { memories: true },
  } as TUser;

  const mockRoles: Record<string, TRole> = {
    [SystemRoles.USER]: {
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
        [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
        [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
        [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
        [PermissionTypes.SKILLS]: { [Permissions.USE]: true },
        [PermissionTypes.MEMORIES]: {
          [Permissions.USE]: true,
          [Permissions.CREATE]: true,
          [Permissions.UPDATE]: true,
        },
      },
    } as TRole,
  };

  const idleDictation: Dictation = {
    active: false,
    transcribing: false,
    elapsed: 0,
    unavailable: null,
    startDisabled: false,
    start: jest.fn(),
    stopToComposer: jest.fn(),
    stopAndSend: jest.fn(),
    cancel: jest.fn(),
    unattended: false,
    listen: jest.fn(),
    hold: jest.fn(),
    abandon: jest.fn(),
    spokenTurns: 0,
  };

  let offsetWidthDescriptor: PropertyDescriptor | undefined;
  let originalAdapter: typeof axios.defaults.adapter;

  beforeAll(() => {
    offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        const label = this.getAttribute('aria-label');
        if (label == null) {
          return 0;
        }
        const base = widthByLabel[label] ?? 90;
        if (label === 'Artifacts' && this.textContent?.includes('Custom')) {
          return 210;
        }
        if (label === 'Artifacts' && this.textContent?.includes('Default')) {
          return 185;
        }
        return base;
      },
    });
  });

  afterAll(() => {
    if (offsetWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor);
    } else {
      delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    }
  });

  beforeEach(() => {
    localStorage.clear();
    originalAdapter = axios.defaults.adapter;
  });

  afterEach(() => {
    axios.defaults.adapter = originalAdapter;
  });

  function renderRealBar(defaultPinnedTools: string[]) {
    const config = {
      interface: {
        contextUsage: true,
        defaultPinnedTools,
      },
      modelSpecs: { list: [] },
      memoryDisabled: false,
    } as unknown as TStartupConfig;

    const endpoints = {
      [EModelEndpoint.openAI]: { order: 0 },
      [EModelEndpoint.agents]: {
        capabilities: [
          AgentCapabilities.execute_code,
          AgentCapabilities.file_search,
          AgentCapabilities.web_search,
          AgentCapabilities.artifacts,
          AgentCapabilities.skills,
          AgentCapabilities.memory,
        ],
      },
    };

    const mcpServers = {
      github: {
        title: 'GitHub Enterprise MCP',
        chatMenu: true,
      },
    };

    const mcpConnectionStatus = {
      success: true,
      connectionStatus: {
        github: { connectionState: 'connected' },
      },
    };

    axios.defaults.adapter = async (request) => {
      const url = request.url ?? '';
      const ok = (data: unknown) => ({
        data,
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      });
      if (url.includes('/api/config')) {
        return ok(config);
      }
      if (url.includes('/api/endpoints')) {
        return ok(endpoints);
      }
      if (url.includes('/api/agents/tools/')) {
        return ok({ authenticated: true, authTypes: [] });
      }
      if (url.includes('/api/mcp/connection/status')) {
        return ok(mcpConnectionStatus);
      }
      if (url.includes('/api/mcp/servers')) {
        return ok(mcpServers);
      }
      if (url.includes('/api/user/settings/favorites/tools')) {
        return ok([]);
      }
      if (url.includes('/api/skills')) {
        return ok({ skills: [], hasMore: false });
      }
      if (url.includes('/api/files')) {
        return ok([]);
      }
      return ok({});
    };

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(startupConfigKey(true), config);
    queryClient.setQueryData(startupConfigKey(false), config);
    queryClient.setQueryData([QueryKeys.endpoints], endpoints);
    queryClient.setQueryData([QueryKeys.toolAuth, Tools.web_search], {
      authenticated: true,
      authTypes: [],
    });
    queryClient.setQueryData([QueryKeys.mcpServers], mcpServers);
    queryClient.setQueryData([QueryKeys.mcpConnectionStatus], mcpConnectionStatus);
    queryClient.setQueryData([QueryKeys.files], []);

    function ComposerShell() {
      const anchorRef = useRef<HTMLDivElement>(null);
      const client = useQueryClient();
      const messageCache = useMemo(() => createMessageCache(client), [client]);
      const conversation = useMemo(
        () =>
          ({
            conversationId: 'new',
            endpoint: EModelEndpoint.openAI,
            model: 'gpt-4o',
            title: 'New Chat',
          }) as TConversation,
        [],
      );
      const files = useMemo(() => new Map(), []);
      const chatContext = useMemo(
        () =>
          ({
            index: 0,
            conversation,
            setConversation: () => undefined,
            files,
            setFiles: () => undefined,
            isSubmitting: false,
            setIsSubmitting: () => undefined,
            filesLoading: false,
            setFilesLoading: () => undefined,
            newConversation: () => undefined,
            handleStopGenerating: () => undefined,
            stopGenerating: () => Promise.resolve(),
            getMessages: () => messageCache.read('new'),
            messagesKey: 'new',
            latestMessageId: undefined,
            latestMessageDepth: undefined,
            subscribeMessages: (onChange: () => void) => messageCache.subscribe('new', onChange),
            getMessagesRevision: () => messageCache.revision('new'),
            useLiveAttachments: () => ({}),
            getMappingOptions: () => ({}),
            feedbackEnabled: false,
            setMessages: (messages) => messageCache.write('new', messages),
            ask: () => undefined,
            regenerate: () => undefined,
            setSiblingIdx: () => undefined,
            abortScroll: false,
            setAbortScroll: () => undefined,
            preset: null,
            setPreset: () => undefined,
            optionSettings: {},
            setOptionSettings: () => undefined,
            handleRegenerate: () => undefined,
            handleContinue: () => undefined,
          }) satisfies React.ContextType<typeof ChatContext>,
        [conversation, files, messageCache],
      );

      return (
        <ChatContext.Provider value={chatContext}>
          <div ref={anchorRef}>
            <Bar
              index={0}
              disabled={false}
              endpoint={EModelEndpoint.openAI}
              conversationId="new"
              conversation={conversation}
              files={files}
              setFiles={jest.fn()}
              setFilesLoading={jest.fn()}
              canAttach={false}
              anchorRef={anchorRef}
              showTools={true}
              isSubmitting={false}
              showSpeech={false}
              speechDisabled={true}
              hasAddedConversation={false}
              actionSlot={null}
              dictation={idleDictation}
            />
          </div>
        </ChatContext.Provider>
      );
    }

    const authValue = {
      user: mockUser,
      token: 'test-token',
      isAuthenticated: true,
      isAuthReady: true,
      unavailable: false,
      error: undefined,
      login: jest.fn(),
      logout: jest.fn(),
      setError: jest.fn(),
      retrySession: jest.fn(),
      completeAuthentication: jest.fn(),
      roles: mockRoles,
    };

    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <JotaiProvider>
            <RecoilRoot>
              <ToastProvider>
                <AuthContext.Provider value={authValue}>
                  <BadgeRowProvider conversationId="new">
                    <ComposerShell />
                  </BadgeRowProvider>
                </AuthContext.Provider>
              </ToastProvider>
            </RecoilRoot>
          </JotaiProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const chipOrder = () =>
    screen.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'));

  it('keeps pinned badge order stable through real toggles and Artifacts mode changes', async () => {
    const user = userEvent.setup();
    renderRealBar([
      'mcp',
      Tools.web_search,
      Tools.execute_code,
      Tools.file_search,
      AgentCapabilities.skills,
      Tools.memory,
      AgentCapabilities.artifacts,
    ]);

    const expected = [
      'MCP Servers',
      'Web search',
      'Run code',
      'File search',
      'Skills',
      'Memory',
      'Artifacts',
    ];
    await waitFor(() => expect(chipOrder()).toEqual(expected));

    /* Turning on Artifacts mounts its mode switcher and makes it the widest chip in the row. */
    const artifactsBtn = screen.getByRole('button', { name: 'Artifacts' });
    await user.click(artifactsBtn);
    await waitFor(() => expect(artifactsBtn).toHaveAttribute('aria-pressed', 'true'));
    expect(chipOrder()).toEqual(expected);

    /* Switching Artifacts modes changes the chip width again. */
    await user.click(screen.getByRole('button', { name: /Mode/i }));
    await user.click(screen.getByRole('menuitemradio', { name: /Custom/i }));
    expect(chipOrder()).toEqual(expected);

    /* Toggling every other pinned built-in tool on and off keeps every chip in its slot. */
    for (const label of ['Web search', 'Run code', 'File search', 'Skills', 'Memory']) {
      const btn = screen.getByRole('button', { name: label });
      await user.click(btn);
      await waitFor(() => expect(btn).toHaveAttribute('aria-pressed', 'true'));
      expect(chipOrder()).toEqual(expected);
      await user.click(btn);
      await waitFor(() => expect(btn).toHaveAttribute('aria-pressed', 'false'));
      expect(chipOrder()).toEqual(expected);
    }

    await user.click(artifactsBtn);
    await waitFor(() => expect(artifactsBtn).toHaveAttribute('aria-pressed', 'false'));
    expect(chipOrder()).toEqual(expected);
  });

  it('appends unpinned tools and wide MCP servers after pinned badges via the real palette and catalog', async () => {
    const user = userEvent.setup();
    renderRealBar([
      'mcp',
      Tools.file_search,
      AgentCapabilities.skills,
      AgentCapabilities.artifacts,
    ]);

    const pinned = ['MCP Servers', 'File search', 'Skills', 'Artifacts'];
    await waitFor(() => expect(chipOrder()).toEqual(pinned));

    /* Open the real palette and toggle unpinned Web Search on. */
    await user.click(screen.getByRole('button', { name: 'Attach and tools' }));
    const webSearchRow = await screen.findByRole('button', { name: 'Web search' });
    await user.click(webSearchRow);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(chipOrder()).toEqual([...pinned, 'Web search']));

    /* Open the real MCP Servers dialog and select a server wider than every pinned badge. */
    await user.click(screen.getByRole('button', { name: 'MCP Servers' }));
    const mcpCard = await screen.findByRole('button', { name: /GitHub Enterprise MCP/ });
    await user.click(mcpCard);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(chipOrder()).toEqual([...pinned, 'Web search', 'GitHub Enterprise MCP']),
    );

    /* Turning on pinned Artifacts keeps it in its pinned slot ahead of unpinned chips. */
    const artifactsBtn = screen.getByRole('button', { name: 'Artifacts' });
    await user.click(artifactsBtn);
    await waitFor(() => expect(artifactsBtn).toHaveAttribute('aria-pressed', 'true'));
    expect(chipOrder()).toEqual([...pinned, 'Web search', 'GitHub Enterprise MCP']);

    /* Turning off unpinned chips leaves pinned badges untouched. */
    await user.click(screen.getByRole('button', { name: 'Web search' }));
    await user.click(screen.getByRole('button', { name: 'GitHub Enterprise MCP' }));
    await waitFor(() => expect(chipOrder()).toEqual(pinned));
  });

  it('keeps unpinned active badges in stable order when no badges are pinned', async () => {
    const user = userEvent.setup();
    localStorage.setItem(`${LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_}new`, 'true');
    localStorage.setItem(`${LocalStorageKeys.LAST_ARTIFACTS_TOGGLE_}new`, '"default"');
    renderRealBar([]);

    await waitFor(() => expect(chipOrder()).toEqual(['Web search', 'Artifacts']));

    await user.click(screen.getByRole('button', { name: /Mode/i }));
    await user.click(screen.getByRole('menuitemradio', { name: /Custom/i }));
    expect(chipOrder()).toEqual(['Web search', 'Artifacts']);

    /* Turn Artifacts off, then back on through the real palette: stays after Web Search. */
    await user.click(screen.getByRole('button', { name: 'Artifacts' }));
    await waitFor(() => expect(chipOrder()).toEqual(['Web search']));

    await user.click(screen.getByRole('button', { name: 'Attach and tools' }));
    const artifactsRow = await screen.findByRole('button', { name: 'Artifacts' });
    await user.click(artifactsRow);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(chipOrder()).toEqual(['Web search', 'Artifacts']));
  });
});
