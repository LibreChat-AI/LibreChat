import React, { useState } from 'react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryKeys, dataService, configSchema, EModelEndpoint } from 'librechat-data-provider';
import type {
  TConversation,
  TEndpointsConfig,
  TModelSpec,
  TStartupConfig,
} from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import {
  TRIGGER_WIDTH_KEY,
  MIN_TRIGGER_WIDTH,
  MAX_TRIGGER_WIDTH,
  clampTriggerWidth,
  readTriggerWidth,
  writeTriggerWidth,
  isModelSelectorResolving,
} from '../bounds';
import { activateCatalog, resetCatalogWarmup } from '~/hooks/useCatalogWarmup';
import { TargetContext, useTargetContext } from '~/Providers/TargetContext';
import AnnouncerContext from '~/Providers/AnnouncerContext';
import ModelSelector from '../ModelSelector';
import store from '~/store';

jest.mock('~/hooks/AuthContext', () => ({
  ...jest.requireActual('~/hooks/AuthContext'),
  useAuthContext: () => ({ user: undefined, isAuthenticated: true }),
}));

let mockAgentAccess = false;
jest.mock('~/hooks/Roles/useHasAccess', () => ({
  __esModule: true,
  default: () => mockAgentAccess,
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getStartupConfig: jest.fn(),
      getAIEndpoints: jest.fn(),
      getModels: jest.fn(),
      listAgents: jest.fn(),
      getFavorites: jest.fn(),
      getUserKeyValues: jest.fn(),
      getUserKeyExpiry: jest.fn(),
    },
  };
});

const getStartupConfig = jest.mocked(dataService.getStartupConfig);
const getAIEndpoints = jest.mocked(dataService.getAIEndpoints);
const getModels = jest.mocked(dataService.getModels);
const listAgents = jest.mocked(dataService.listAgents);
const getFavorites = jest.mocked(dataService.getFavorites);

const startupConfig: TStartupConfig = {
  appTitle: 'Test',
  discordLoginEnabled: false,
  facebookLoginEnabled: false,
  githubLoginEnabled: false,
  googleLoginEnabled: false,
  openidLoginEnabled: false,
  appleLoginEnabled: false,
  samlLoginEnabled: false,
  passkeyLoginEnabled: false,
  openidLabel: '',
  openidImageUrl: '',
  openidAutoRedirect: false,
  samlLabel: '',
  samlImageUrl: '',
  serverDomain: '',
  emailLoginEnabled: false,
  registrationEnabled: false,
  socialLoginEnabled: false,
  passwordResetEnabled: false,
  emailEnabled: false,
  allowEmailChange: false,
  showBirthdayIcon: false,
  helpAndFaqURL: '',
  sharedLinksEnabled: false,
  publicSharedLinksEnabled: false,
  allowAccountDeletion: false,
  interface: configSchema.parse({ version: '1.3.18' }).interface,
};

const baseInput = {
  selectedValues: { endpoint: '', model: '', modelSpec: '' },
  chatSelection: { endpoint: '', model: '', modelSpec: '' },
  mappedEndpoints: [
    { value: 'openAI', label: 'OpenAI', hasModels: true, isLoading: false, icon: null },
  ] as Endpoint[],
  modelSpecs: [] as TModelSpec[],
  startupLoading: false,
  endpointsLoading: false,
  rolesFetching: false,
  routeConversationPending: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ConversationBridge({
  onReady,
}: {
  onReady: (setter: (value: TConversation | null) => void) => void;
}) {
  const setConversation = useSetRecoilState(store.conversationByIndex(0));
  onReady(setConversation);
  return null;
}

type SelectedTarget = React.ContextType<typeof TargetContext>['selected'];

function TargetBridge({
  onReady,
  children,
}: {
  onReady: (setter: (value: SelectedTarget) => void) => void;
  children: React.ReactNode;
}) {
  const target = useTargetContext();
  const [selected, setSelected] = useState<SelectedTarget>();
  onReady(setSelected);
  return (
    <TargetContext.Provider value={{ ...target, selected }}>{children}</TargetContext.Provider>
  );
}

function renderRealModelSelector({
  config = startupConfig,
  initialEntry = '/c/new',
}: {
  config?: TStartupConfig;
  initialEntry?: string;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, cacheTime: 0 } },
    logger: { log: console.log, warn: console.warn, error: () => undefined },
  });
  let setConversation: (value: TConversation | null) => void = () => undefined;
  let setTarget: (value: SelectedTarget) => void = () => undefined;

  const result = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, true);
          set(store.conversationByIndex(0), null);
        }}
      >
        <AnnouncerContext.Provider
          value={{ announceAssertive: jest.fn(), announcePolite: jest.fn() }}
        >
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route
                path="/c/:conversationId"
                element={
                  <>
                    <ConversationBridge
                      onReady={(setter) => {
                        setConversation = setter;
                      }}
                    />
                    <TargetBridge
                      onReady={(setter) => {
                        setTarget = setter;
                      }}
                    >
                      <ModelSelector startupConfig={config} />
                    </TargetBridge>
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </AnnouncerContext.Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );

  return {
    ...result,
    queryClient,
    setConversation: (conversation: TConversation | null) => setConversation(conversation),
    setTarget: (target: SelectedTarget) => setTarget(target),
  };
}

describe('model selector trigger bounds and resolution', () => {
  beforeEach(() => {
    mockAgentAccess = false;
    localStorage.clear();
    resetCatalogWarmup();
    getStartupConfig.mockResolvedValue(startupConfig);
    getAIEndpoints.mockResolvedValue({
      [EModelEndpoint.anthropic]: { order: 0 },
      [EModelEndpoint.openAI]: { order: 1 },
    } as TEndpointsConfig);
    getModels.mockResolvedValue({
      [EModelEndpoint.anthropic]: ['claude-sonnet-4-5'],
      [EModelEndpoint.openAI]: ['gpt-4o'],
    });
    listAgents.mockResolvedValue({ data: [], has_more: false } as never);
    getFavorites.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetCatalogWarmup();
    localStorage.clear();
  });

  it('clamps and persists measured trigger widths safely', () => {
    expect(clampTriggerWidth(NaN)).toBeNull();
    expect(clampTriggerWidth(0)).toBeNull();
    expect(clampTriggerWidth(30)).toBe(MIN_TRIGGER_WIDTH);
    expect(clampTriggerWidth(74)).toBe(74);
    expect(clampTriggerWidth(182.4)).toBe(182);
    expect(clampTriggerWidth(500)).toBe(MAX_TRIGGER_WIDTH);

    writeTriggerWidth(188.6);
    expect(readTriggerWidth()).toBe(189);

    localStorage.setItem(TRIGGER_WIDTH_KEY, 'not-a-number');
    expect(readTriggerWidth()).toBeNull();
  });

  it('handles unavailable localStorage without throwing', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(readTriggerWidth()).toBeNull();
    expect(() => writeTriggerWidth(180)).not.toThrow();
  });

  it('identifies resolving vs settled, empty, error, refetch, and non-default endpoint states', () => {
    expect(isModelSelectorResolving({ ...baseInput, endpointsLoading: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, startupLoading: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, rolesFetching: true })).toBe(true);
    expect(isModelSelectorResolving({ ...baseInput, routeConversationPending: true })).toBe(true);

    // Empty deployment or failed endpoints query settles immediately instead of sticking in skeleton.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        mappedEndpoints: [],
        modelsFetching: true,
      }),
    ).toBe(false);

    // Restored conversation endpoint settles once the endpoints query fails, while waiting if still loading.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        mappedEndpoints: [],
        endpointsLoading: true,
      }),
    ).toBe(true);
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
        mappedEndpoints: [],
        endpointsLoading: false,
      }),
    ).toBe(false);

    // Active models catalog fetch on cold load keeps resolving when endpoints exist.
    expect(isModelSelectorResolving({ ...baseInput, modelsFetching: true })).toBe(true);

    // 150ms handoff between live conversation selection and selectedValues stays resolving.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        chatSelection: { endpoint: 'anthropic', model: 'claude-sonnet-4-5', modelSpec: '' },
      }),
    ).toBe(true);

    // Endpoint selected while models are still loading stays resolving; settles once loaded or failed.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: '', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: '', modelSpec: '' },
        mappedEndpoints: [
          { value: 'anthropic', label: 'Anthropic', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(true);

    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'anthropic', model: '', modelSpec: '' },
        chatSelection: { endpoint: 'anthropic', model: '', modelSpec: '' },
        mappedEndpoints: [
          {
            value: 'anthropic',
            label: 'Anthropic',
            hasModels: true,
            isLoading: false,
            isUnavailable: true,
            icon: null,
          },
        ],
      }),
    ).toBe(false);

    // Background refetch once settled never reverts to resolving.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: '' },
        chatSelection: { endpoint: 'openAI', model: 'gpt-4o', modelSpec: '' },
        rolesFetching: true,
        modelsFetching: true,
        routeConversationPending: true,
      }),
    ).toBe(false);

    // Agents wait while agent display name resolves under isLoading, then settle.
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        chatSelection: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        mappedEndpoints: [
          { value: 'agents', label: 'Agents', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(true);
    expect(
      isModelSelectorResolving({
        ...baseInput,
        selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        chatSelection: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
        agentsMap: { agent_1: { id: 'agent_1', name: 'Researcher' } as never },
        mappedEndpoints: [
          { value: 'agents', label: 'Agents', hasModels: true, isLoading: true, icon: null },
        ],
      }),
    ).toBe(false);
  });

  it('waits for the answer of the server about an agent without a known name', () => {
    const input = {
      ...baseInput,
      selectedValues: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
      chatSelection: { endpoint: 'agents', model: 'agent_1', modelSpec: '' },
      mappedEndpoints: [{ value: 'agents', label: 'Agents', hasModels: true, icon: null }],
    };
    expect(isModelSelectorResolving({ ...input, agentPending: true })).toBe(true);
    expect(isModelSelectorResolving({ ...input, agentPending: false })).toBe(false);
    const agentsMap = { agent_1: { id: 'agent_1', name: 'Researcher' } as never };
    expect(isModelSelectorResolving({ ...input, agentsMap, agentPending: true })).toBe(false);
  });

  it.each(['missing', 'denied'] as const)(
    'never shows or speaks the id of an agent that is %s',
    async (reason) => {
      mockAgentAccess = true;
      getAIEndpoints.mockResolvedValue({
        [EModelEndpoint.agents]: { order: 0 },
      } as TEndpointsConfig);
      const idle = { pending: false, denied: false, missing: false };
      const { container, setConversation, setTarget } = renderRealModelSelector({
        initialEntry: '/c/convo-1',
      });
      const trigger = () => screen.getByTestId('model-selector-button');
      act(() => {
        activateCatalog('agents');
        setTarget({ ...idle, pending: true });
        setConversation({
          conversationId: 'convo-1',
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_gone',
        } as TConversation);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(trigger()).toHaveAttribute('aria-busy', 'true');
      expect(container.innerHTML).not.toContain('agent_gone');

      act(() => setTarget({ ...idle, [reason]: true }));
      await waitFor(() => expect(trigger()).toHaveTextContent('Unavailable agent'));
      expect(trigger()).toHaveAccessibleName('Unavailable agent, Select a model');
      expect(container.innerHTML).not.toContain('agent_gone');
    },
  );

  it('holds cached width across endpoints load and the 150ms conversation handoff, then settles with Ariakit trigger integration', async () => {
    jest.useFakeTimers();
    writeTriggerWidth(184);

    const endpointsDeferred = deferred<TEndpointsConfig>();
    getAIEndpoints.mockReturnValueOnce(endpointsDeferred.promise);

    const { container, queryClient, setConversation } = renderRealModelSelector();
    const wrapper = container.firstElementChild as HTMLElement;
    const trigger = screen.getByTestId('model-selector-button');

    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(wrapper).toHaveStyle({ width: '184px' });
    expect(screen.getByTestId('model-selector-skeleton')).toHaveClass('size-5', 'shrink-0');

    await act(async () => {
      endpointsDeferred.resolve({
        [EModelEndpoint.anthropic]: { order: 0 },
        [EModelEndpoint.openAI]: { order: 1 },
      } as TEndpointsConfig);
      await endpointsDeferred.promise;
    });

    act(() => {
      setConversation({
        conversationId: 'new',
        title: 'New Chat',
        endpoint: EModelEndpoint.anthropic,
        model: 'claude-sonnet-4-5',
        createdAt: '',
        updatedAt: '',
      });
    });

    // Before the real 150ms useSelectorEffects handoff completes, the trigger must remain resolving.
    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('model-selector-skeleton')).toBeInTheDocument();
    expect(wrapper).toHaveStyle({ width: '184px' });

    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 196,
      height: 36,
      top: 0,
      left: 0,
      right: 196,
      bottom: 36,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    act(() => {
      jest.advanceTimersByTime(150);
    });

    expect(trigger).not.toHaveAttribute('aria-busy');
    expect(wrapper.style.width).toBe('');
    expect(wrapper).toHaveClass('max-w-[60vw]', 'sm:max-w-xs');
    expect(wrapper).not.toHaveClass('sm:min-w-[8.5rem]');
    expect(screen.queryByTestId('model-selector-skeleton')).not.toBeInTheDocument();
    expect(trigger.querySelector('div.size-5.shrink-0')).not.toBeNull();

    const label = screen.getByText('claude-sonnet-4-5');
    expect(label).toHaveAttribute('dir', 'auto');
    expect(label).toHaveClass('min-w-0', 'truncate', 'text-start');
    expect(trigger).not.toHaveAttribute('dir');
    expect(readTriggerWidth()).toBe(196);

    // Clicking the real Ariakit menu button opens the searchable popover and warms the models catalog.
    await act(async () => {
      fireEvent.click(trigger);
    });

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toHaveAttribute('id', 'model-search');
    expect(getModels).toHaveBeenCalled();

    queryClient.clear();
  });

  it('keeps the trigger settled while a loaded catalog refetches for an endpoint without a model', async () => {
    const { queryClient, setConversation } = renderRealModelSelector();
    const trigger = screen.getByTestId('model-selector-button');
    act(() => {
      setConversation({
        conversationId: 'new',
        title: 'New Chat',
        endpoint: EModelEndpoint.openAI,
        model: '',
        createdAt: '',
        updatedAt: '',
      });
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const key = [QueryKeys.models, EModelEndpoint.openAI];
    await waitFor(() => expect(queryClient.getQueryData(key)).toBeDefined());
    await waitFor(() => expect(trigger).not.toHaveAttribute('aria-busy'));

    const refetch = deferred<Awaited<ReturnType<typeof dataService.getModels>>>();
    getModels.mockReturnValue(refetch.promise);
    act(() => {
      void queryClient.invalidateQueries([QueryKeys.models]);
    });
    await waitFor(() => expect(queryClient.isFetching(key)).toBe(1));
    expect(trigger).not.toHaveAttribute('aria-busy');
    expect(screen.queryByTestId('model-selector-skeleton')).not.toBeInTheDocument();

    await act(async () => {
      refetch.resolve({ [EModelEndpoint.openAI]: ['gpt-4o'] });
      await refetch.promise;
    });
    queryClient.clear();
  });

  it('settles out of the skeleton when the endpoints request fails', async () => {
    const endpointsDeferred = deferred<TEndpointsConfig>();
    getAIEndpoints.mockReturnValueOnce(endpointsDeferred.promise);

    const { queryClient } = renderRealModelSelector();
    const trigger = screen.getByTestId('model-selector-button');

    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('model-selector-skeleton')).toBeInTheDocument();

    await act(async () => {
      endpointsDeferred.reject(new Error('endpoints unavailable'));
      await endpointsDeferred.promise.catch(() => undefined);
    });

    await waitFor(() => {
      expect(trigger).not.toHaveAttribute('aria-busy');
    });
    expect(screen.queryByTestId('model-selector-skeleton')).not.toBeInTheDocument();
    expect(trigger.querySelector('span[dir="auto"]')).toBeInTheDocument();

    queryClient.clear();
  });
});
