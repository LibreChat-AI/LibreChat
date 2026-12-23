/**
 * @jest-environment jsdom
 */
import React from 'react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EModelEndpoint, QueryKeys, dataService } from 'librechat-data-provider';
import type {
  TAgentsMap,
  TConversation,
  TEndpointsConfig,
  TStartupConfig,
  TUser,
} from 'librechat-data-provider';
import { AgentsMapContext } from '~/Providers/AgentsMapContext';
import { LocaleProvider } from '~/Providers/LocaleContext';
import { startupConfigKey } from '~/data-provider';
import AddedConvo from './AddedConvo';
import store from '~/store';

/* Shallow copy so the HTTP service methods can be spied on while keeping the module real. */
jest.mock('librechat-data-provider', () => {
  const actual =
    jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

const addedConvo: TConversation = {
  conversationId: 'new',
  endpoint: 'Anthropic' as TConversation['endpoint'],
  title: '',
  createdAt: '',
  updatedAt: '',
  model: 'claude-opus-4-7',
};

const makeStartupConfig = (overrides: Partial<TStartupConfig> = {}): TStartupConfig =>
  overrides as TStartupConfig;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: console.log, warn: console.warn, error: () => undefined },
  });
}

function AuthUserBridge({
  onSetter,
}: {
  onSetter: (setter: (user: TUser | undefined) => void) => void;
}) {
  onSetter(useSetRecoilState(store.user));
  return null;
}

describe('AddedConvo', () => {
  let queryClient: QueryClient;
  let getEndpoints: jest.SpyInstance;
  let getStartupConfig: jest.SpyInstance;

  function renderAddedConvo(
    convo: TConversation | null,
    options: {
      setAddedConvo?: jest.Mock;
      agentsMap?: TAgentsMap;
      locale?: string;
      user?: TUser;
    } = {},
  ) {
    const setAddedConvo = options.setAddedConvo ?? jest.fn();
    let updateUser: (user: TUser | undefined) => void = () => undefined;

    function Wrapper({ children }: { children: React.ReactNode }) {
      return (
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.queriesEnabled, true);
            if (options.user) {
              set(store.user, options.user);
            }
          }}
        >
          <QueryClientProvider client={queryClient}>
            <AuthUserBridge
              onSetter={(setter) => {
                updateUser = setter;
              }}
            />
            <AgentsMapContext.Provider value={options.agentsMap}>
              {options.locale ? (
                <LocaleProvider locale={options.locale}>{children}</LocaleProvider>
              ) : (
                children
              )}
            </AgentsMapContext.Provider>
          </QueryClientProvider>
        </RecoilRoot>
      );
    }

    const result = render(<AddedConvo addedConvo={convo} setAddedConvo={setAddedConvo} />, {
      wrapper: Wrapper,
    });

    return {
      ...result,
      setAddedConvo,
      setUser: (user: TUser | undefined) => updateUser(user),
    };
  }

  beforeEach(() => {
    queryClient = createQueryClient();
    getEndpoints = jest.spyOn(dataService, 'getAIEndpoints').mockResolvedValue({});
    getStartupConfig = jest
      .spyOn(dataService, 'getStartupConfig')
      .mockResolvedValue(makeStartupConfig());
  });

  afterEach(() => {
    queryClient.clear();
    jest.restoreAllMocks();
  });

  it('displays the configured model label', async () => {
    const endpoints: TEndpointsConfig = {
      Anthropic: {
        order: 0,
        modelLabels: { 'claude-opus-4-7': 'Claude Opus 4.7' },
      },
    };
    getEndpoints.mockResolvedValue(endpoints);

    renderAddedConvo(addedConvo);

    expect(await screen.findByText('+ Claude Opus 4.7')).toBeInTheDocument();
  });

  it('falls back to the model id when the configured label is empty', async () => {
    getEndpoints.mockResolvedValue({
      Anthropic: { order: 0, modelLabels: { 'claude-opus-4-7': '' } },
    });

    renderAddedConvo(addedConvo);

    await waitFor(() => expect(queryClient.getQueryData([QueryKeys.endpoints])).toBeDefined());
    expect(screen.getByText('+ claude-opus-4-7')).toBeInTheDocument();
  });

  it('displays the model spec label instead of the endpoint modelDisplayLabel when spec is set', async () => {
    getEndpoints.mockResolvedValue({
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    });
    getStartupConfig.mockResolvedValue(
      makeStartupConfig({
        modelSpecs: {
          enforce: true,
          prioritize: false,
          list: [
            {
              name: 'gpt-everyday',
              label: 'GPT Model (Everyday)',
              preset: {
                endpoint: 'My Gateway',
                model: 'gpt-4o',
              },
            },
          ],
        },
      }),
    );

    renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'gpt-everyday',
    });

    expect(await screen.findByText('+ GPT Model (Everyday)')).toBeInTheDocument();
    expect(screen.queryByText('+ My Gateway')).not.toBeInTheDocument();
  });

  it('transitions from the fallback label to the spec label once startup config resolves', async () => {
    const pendingStartup = deferred<TStartupConfig>();
    getEndpoints.mockResolvedValue({
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    });
    getStartupConfig.mockReturnValue(pendingStartup.promise);

    renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'gpt-everyday',
    });

    expect(await screen.findByText('+ My Gateway')).toBeInTheDocument();

    await act(async () => {
      pendingStartup.resolve(
        makeStartupConfig({
          modelSpecs: {
            enforce: true,
            prioritize: false,
            list: [
              {
                name: 'gpt-everyday',
                label: 'GPT Model (Everyday)',
                preset: {
                  endpoint: 'My Gateway',
                  model: 'gpt-4o',
                },
              },
            ],
          },
        }),
      );
    });

    expect(await screen.findByText('+ GPT Model (Everyday)')).toBeInTheDocument();
    expect(screen.queryByText('+ My Gateway')).not.toBeInTheDocument();
  });

  it('normalizes specs missing a label through useGetStartupConfig to their spec name', async () => {
    getEndpoints.mockResolvedValue({
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    });
    getStartupConfig.mockResolvedValue(
      makeStartupConfig({
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'unnamed-spec',
              label: '',
              preset: {
                endpoint: 'My Gateway',
                model: 'gpt-4o',
              },
            },
          ],
        },
      }),
    );

    renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'unnamed-spec',
    });

    expect(await screen.findByText('+ unnamed-spec')).toBeInTheDocument();
    expect(screen.queryByText('+ My Gateway')).not.toBeInTheDocument();
  });

  it('refetches startup config under the authenticated query key when user signs in', async () => {
    getStartupConfig.mockResolvedValueOnce(makeStartupConfig()).mockResolvedValueOnce(
      makeStartupConfig({
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'team-spec',
              label: 'Team Assistant',
              preset: {
                endpoint: 'My Gateway',
                model: 'gpt-4o',
              },
            },
          ],
        },
      }),
    );

    const { setUser } = renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'team-spec',
    });

    await waitFor(() => expect(queryClient.getQueryData(startupConfigKey(false))).toBeDefined());
    expect(getStartupConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByText('+ gpt-4o')).toBeInTheDocument();
    expect(queryClient.getQueryData(startupConfigKey(true))).toBeUndefined();

    act(() => {
      setUser({ id: 'user-1' } as TUser);
    });

    expect(await screen.findByText('+ Team Assistant')).toBeInTheDocument();
    expect(getStartupConfig).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(startupConfigKey(true))).toBeDefined();
  });

  it('keeps the fallback label when fetching startup config fails', async () => {
    getEndpoints.mockResolvedValue({
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    });
    getStartupConfig.mockRejectedValue(new Error('network down'));

    renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'gpt-everyday',
    });

    expect(await screen.findByText('+ My Gateway')).toBeInTheDocument();
    await waitFor(() =>
      expect(queryClient.getQueryState(startupConfigKey(false))?.status).toBe('error'),
    );
    expect(screen.getByText('+ My Gateway')).toBeInTheDocument();
  });

  it('resolves localized model spec labels for the active locale', async () => {
    getStartupConfig.mockResolvedValue(
      makeStartupConfig({
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'fast-spec',
              label: { en: 'Fast Model', fr: 'Modèle rapide' },
              preset: {
                endpoint: 'My Gateway',
                model: 'gpt-4o-mini',
              },
            },
          ],
        },
      }),
    );

    renderAddedConvo(
      {
        ...addedConvo,
        endpoint: 'My Gateway' as TConversation['endpoint'],
        model: 'gpt-4o-mini',
        spec: 'fast-spec',
      },
      { locale: 'fr' },
    );

    expect(await screen.findByText('+ Modèle rapide')).toBeInTheDocument();
  });

  it('falls back to modelDisplayLabel, modelLabel, then model when spec is unknown or has a whitespace label', async () => {
    getEndpoints.mockResolvedValue({
      'My Gateway': {
        order: 0,
        modelDisplayLabel: 'My Gateway',
      },
    });
    getStartupConfig.mockResolvedValue(
      makeStartupConfig({
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'blank-spec',
              label: '   ',
              preset: {
                endpoint: 'My Gateway',
                model: 'gpt-4o',
              },
            },
          ],
        },
      }),
    );

    const { rerender, setAddedConvo } = renderAddedConvo({
      ...addedConvo,
      endpoint: 'My Gateway' as TConversation['endpoint'],
      model: 'gpt-4o',
      spec: 'unknown-spec',
      modelLabel: 'Custom Model Label',
    });

    expect(await screen.findByText('+ My Gateway')).toBeInTheDocument();
    await waitFor(() => expect(queryClient.getQueryData(startupConfigKey(false))).toBeDefined());

    act(() => {
      queryClient.setQueryData([QueryKeys.endpoints], {});
    });
    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: 'blank-spec',
          modelLabel: 'Custom Model Label',
        }}
        setAddedConvo={setAddedConvo}
      />,
    );

    expect(screen.getByText('+ Custom Model Label')).toBeInTheDocument();

    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: 'My Gateway' as TConversation['endpoint'],
          model: 'gpt-4o',
          spec: null,
          modelLabel: null,
        }}
        setAddedConvo={setAddedConvo}
      />,
    );

    expect(screen.getByText('+ gpt-4o')).toBeInTheDocument();
  });

  it('uses the spec label for agent-backed specs and preserves agent fallback when spec is absent', async () => {
    const agentsMap: TAgentsMap = {
      agent_123: {
        id: 'agent_123',
        name: 'Research Agent',
      } as TAgentsMap[string],
    };
    getStartupConfig.mockResolvedValue(
      makeStartupConfig({
        modelSpecs: {
          enforce: false,
          prioritize: false,
          list: [
            {
              name: 'research-spec',
              label: 'Research Assistant',
              preset: {
                endpoint: EModelEndpoint.agents,
                agent_id: 'agent_123',
              },
            },
          ],
        },
      }),
    );

    const { rerender, setAddedConvo } = renderAddedConvo(
      {
        ...addedConvo,
        endpoint: EModelEndpoint.agents,
        agent_id: 'agent_123',
        model: 'private-model-name',
        spec: 'research-spec',
      },
      { agentsMap },
    );

    expect(await screen.findByText('+ Research Assistant')).toBeInTheDocument();

    rerender(
      <AddedConvo
        addedConvo={{
          ...addedConvo,
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_123',
          model: 'private-model-name',
          spec: null,
        }}
        setAddedConvo={setAddedConvo}
      />,
    );

    expect(screen.getByText('+ Research Agent')).toBeInTheDocument();
  });

  it('clears the added conversation when the close button is clicked', async () => {
    const { setAddedConvo } = renderAddedConvo(addedConvo);

    await waitFor(() => expect(queryClient.getQueryData(startupConfigKey(false))).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Close added conversation' }));

    expect(setAddedConvo).toHaveBeenCalledWith(null);
  });

  it('renders nothing when addedConvo is null', async () => {
    const { container } = renderAddedConvo(null);

    await waitFor(() => expect(queryClient.getQueryData(startupConfigKey(false))).toBeDefined());
    expect(container).toBeEmptyDOMElement();
  });
});
