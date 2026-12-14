import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Permissions,
  dataService,
  configSchema,
  EModelEndpoint,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type {
  Agent,
  TUserFavorite,
  TStartupConfig,
  TEndpointsConfig,
  AgentListResponse,
} from 'librechat-data-provider';
import { ModelSelectorChatProvider, ModelSelectorHostProvider } from '../ModelSelectorChatContext';
import { ModelSelectorProvider, useModelSelectorContext } from '../ModelSelectorContext';
import { activateCatalog, resetCatalogWarmup } from '~/hooks/useCatalogWarmup';
import { AgentsMapContext } from '~/Providers/AgentsMapContext';
import { useUpdateFavoritesMutation } from '~/data-provider';
import AnnouncerContext from '~/Providers/AnnouncerContext';
import useAgentsMap from '~/hooks/Agents/useAgentsMap';
import { AuthContext } from '~/hooks/AuthContext';
import { getDisplayValue } from '../utils';
import store from '~/store';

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
      updateFavorites: jest.fn(),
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
const updateFavorites = jest.mocked(dataService.updateFavorites);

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

const own = { id: 'agent_own', name: 'Own', model: 'gpt-4o', isEditable: true } as Agent;
const pinnedShared = {
  id: 'agent_pinned',
  name: 'Study Tutor',
  model: 'claude-sonnet',
  isEditable: false,
  isPublic: true,
} as Agent;
const otherShared = {
  id: 'agent_other',
  name: 'Writing Coach',
  model: 'gpt-4o-mini',
  isEditable: false,
  isPublic: true,
} as Agent;

const agentListResponse: AgentListResponse = {
  object: 'list',
  data: [own, pinnedShared, otherShared],
  first_id: own.id,
  last_id: otherShared.id,
  has_more: false,
};

let latestContext: ReturnType<typeof useModelSelectorContext> | undefined;
let mutateFavorites: ((favorites: TUserFavorite[]) => Promise<TUserFavorite[]>) | undefined;
const mockAnnouncePolite = jest.fn();

function RealAgentsMapProvider({ children }: { children: React.ReactNode }) {
  const agentsMap = useAgentsMap({ isAuthenticated: true });
  return <AgentsMapContext.Provider value={agentsMap}>{children}</AgentsMapContext.Provider>;
}

function Probe() {
  latestContext = useModelSelectorContext();
  const mutation = useUpdateFavoritesMutation();
  mutateFavorites = mutation.mutateAsync;
  return null;
}

function renderRealSelector({
  marketplace = true,
  activateAgents = true,
  hostOnly,
}: {
  marketplace?: boolean;
  activateAgents?: boolean;
  hostOnly?: readonly string[];
} = {}) {
  if (activateAgents) {
    activateCatalog('agents');
  }

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, cacheTime: 0 } },
    logger: { log: console.log, warn: console.warn, error: () => undefined },
  });

  const authValue = {
    isAuthenticated: true,
    user: { id: 'user_1', role: 'USER' },
    roles: {
      USER: {
        name: 'USER',
        permissions: {
          [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
          [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: marketplace },
        },
      },
    },
  } as never;

  const content = (
    <ModelSelectorProvider startupConfig={startupConfig}>
      <Probe />
    </ModelSelectorProvider>
  );

  const result = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.queriesEnabled, true);
          set(store.conversationByIndex(0), null);
        }}
      >
        <AuthContext.Provider value={authValue}>
          <AnnouncerContext.Provider
            value={{ announceAssertive: jest.fn(), announcePolite: mockAnnouncePolite }}
          >
            <MemoryRouter initialEntries={['/c/new']}>
              <RealAgentsMapProvider>
                {hostOnly ? (
                  <ModelSelectorHostProvider
                    endpoint={EModelEndpoint.openAI}
                    model="gpt-4o"
                    only={hostOnly}
                    onSelectModel={jest.fn()}
                  >
                    {content}
                  </ModelSelectorHostProvider>
                ) : (
                  <ModelSelectorChatProvider>{content}</ModelSelectorChatProvider>
                )}
              </RealAgentsMapProvider>
            </MemoryRouter>
          </AnnouncerContext.Provider>
        </AuthContext.Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );

  return { ...result, queryClient };
}

const getAgentsEndpoint = () =>
  latestContext?.mappedEndpoints.find((ep) => ep.value === EModelEndpoint.agents);

describe('ModelSelectorProvider pinned agents with real query cache', () => {
  beforeEach(() => {
    resetCatalogWarmup();
    latestContext = undefined;
    mutateFavorites = undefined;
    mockAnnouncePolite.mockReset();

    getStartupConfig.mockResolvedValue(startupConfig);
    getAIEndpoints.mockResolvedValue({
      [EModelEndpoint.agents]: { order: 0 },
      [EModelEndpoint.openAI]: { order: 1 },
    } as TEndpointsConfig);
    getModels.mockResolvedValue({
      [EModelEndpoint.openAI]: ['gpt-4o'],
    });
    listAgents.mockResolvedValue(agentListResponse);
    getFavorites.mockResolvedValue([]);
    updateFavorites.mockImplementation(async (favorites) => favorites);
  });

  afterEach(() => {
    cleanup();
    jest.clearAllMocks();
    resetCatalogWarmup();
  });

  it('lists pinned view-only agents alongside editable ones and omits unpinned view-only agents', async () => {
    getFavorites.mockResolvedValue([
      { agentId: pinnedShared.id },
      { model: 'gpt-4o', endpoint: EModelEndpoint.openAI },
    ]);

    renderRealSelector();

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, pinnedShared.id]);
    });
    expect(getAgentsEndpoint()?.agentNames).toEqual({
      [own.id]: own.name,
      [pinnedShared.id]: pinnedShared.name,
    });
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenCalledWith(
      expect.objectContaining({ requiredPermission: PermissionBits.VIEW }),
    );
    expect(getFavorites).toHaveBeenCalledTimes(1);
  });

  it('reselects from the cached agents list on pin and unpin mutations without refetching agents', async () => {
    getFavorites.mockResolvedValue([{ agentId: pinnedShared.id }]);

    renderRealSelector();

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, pinnedShared.id]);
    });
    expect(listAgents).toHaveBeenCalledTimes(1);

    // Unpin the view-only agent through the real favorites mutation.
    await act(async () => {
      await mutateFavorites!([]);
    });

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id]);
    });
    expect(getAgentsEndpoint()?.agentNames).toEqual({ [own.id]: own.name });
    expect(listAgents).toHaveBeenCalledTimes(1);

    // Pin another view-only agent and confirm it appears from the cached VIEW list.
    await act(async () => {
      await mutateFavorites!([{ agentId: otherShared.id }]);
    });

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, otherShared.id]);
    });
    expect(listAgents).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected agents stable when pin order or non-agent favorites change', async () => {
    getFavorites.mockResolvedValue([{ agentId: pinnedShared.id }, { agentId: own.id }]);

    renderRealSelector();

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, pinnedShared.id]);
    });
    const initialModels = getAgentsEndpoint()?.models;

    await act(async () => {
      await mutateFavorites!([
        { agentId: own.id },
        { model: 'gpt-4o', endpoint: EModelEndpoint.openAI },
        { agentId: pinnedShared.id },
      ]);
    });

    expect(getAgentsEndpoint()?.models).toBe(initialModels);
    expect(listAgents).toHaveBeenCalledTimes(1);
  });

  it('leaves no broken entry for a deleted or no-longer-shared pinned agent', async () => {
    getFavorites.mockResolvedValue([{ agentId: 'agent_deleted' }, { agentId: 'agent_unshared' }]);

    renderRealSelector();

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id]);
    });
    expect(getAgentsEndpoint()?.agentNames).toEqual({ [own.id]: own.name });
  });

  it('resolves and selects a pinned view-only agent and keeps its display name after unpinning', async () => {
    getFavorites.mockResolvedValue([{ agentId: pinnedShared.id }]);

    renderRealSelector();

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, pinnedShared.id]);
    });

    act(() => {
      latestContext!.handleSelectModel(getAgentsEndpoint()!, pinnedShared.id);
    });

    expect(latestContext?.selectedValues).toEqual({
      endpoint: EModelEndpoint.agents,
      model: pinnedShared.id,
      modelSpec: '',
    });
    expect(
      getDisplayValue({
        localize: ((key: string) => key) as never,
        mappedEndpoints: latestContext!.mappedEndpoints,
        selectedValues: latestContext!.selectedValues,
        modelSpecs: [],
        agentsMap: latestContext!.agentsMap,
      }),
    ).toBe('Study Tutor');
    expect(mockAnnouncePolite).toHaveBeenCalledTimes(1);

    // Unpinning while selected drops it from the submenu without breaking the trigger display name.
    await act(async () => {
      await mutateFavorites!([]);
    });

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id]);
    });
    expect(
      getDisplayValue({
        localize: ((key: string) => key) as never,
        mappedEndpoints: latestContext!.mappedEndpoints,
        selectedValues: latestContext!.selectedValues,
        modelSpecs: [],
        agentsMap: latestContext!.agentsMap,
      }),
    ).toBe('Study Tutor');
  });

  it('lists every viewable agent when the marketplace is off and skips fetching favorites', async () => {
    renderRealSelector({ marketplace: false });

    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([
        own.id,
        pinnedShared.id,
        otherShared.id,
      ]);
    });
    expect(getFavorites).not.toHaveBeenCalled();
  });

  it('skips fetching favorites before the agents catalog is ready, when agents endpoint is absent, or in non-agent host mode', async () => {
    renderRealSelector({ activateAgents: false });
    await waitFor(() => {
      expect(getAIEndpoints).toHaveBeenCalled();
    });
    expect(getFavorites).not.toHaveBeenCalled();
    cleanup();

    getAIEndpoints.mockResolvedValue({ [EModelEndpoint.openAI]: { order: 0 } } as TEndpointsConfig);
    renderRealSelector({ activateAgents: true });
    await waitFor(() => {
      expect(latestContext?.mappedEndpoints.some((ep) => ep.value === EModelEndpoint.openAI)).toBe(
        true,
      );
    });
    expect(getFavorites).not.toHaveBeenCalled();
    cleanup();

    getAIEndpoints.mockResolvedValue({
      [EModelEndpoint.agents]: { order: 0 },
      [EModelEndpoint.openAI]: { order: 1 },
    } as TEndpointsConfig);
    renderRealSelector({ activateAgents: true, hostOnly: [EModelEndpoint.openAI] });
    await waitFor(() => {
      expect(latestContext?.mappedEndpoints.map((ep) => ep.value)).toEqual([EModelEndpoint.openAI]);
    });
    expect(getFavorites).not.toHaveBeenCalled();
  });

  it('handles non-array or nullish favorite entries safely', async () => {
    getFavorites.mockResolvedValue([null, undefined, { agentId: pinnedShared.id }] as never);
    renderRealSelector();
    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id, pinnedShared.id]);
    });
    cleanup();

    getFavorites.mockResolvedValue(null as never);
    renderRealSelector();
    await waitFor(() => {
      expect(getAgentsEndpoint()?.models?.map((m) => m.name)).toEqual([own.id]);
    });
  });
});
