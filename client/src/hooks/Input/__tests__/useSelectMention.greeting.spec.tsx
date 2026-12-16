import axios from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { ToastContext } from '@librechat/client';
import { act, renderHook } from '@testing-library/react';
import { RecoilRoot, useRecoilValue, useSetRecoilState } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  QueryKeys,
  Permissions,
  SystemRoles,
  EModelEndpoint,
  PermissionTypes,
} from 'librechat-data-provider';
import type {
  TPreset,
  TModelSpec,
  TConversation,
  TStartupConfig,
  TEndpointsConfig,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TAuthContext } from '~/common';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import { startupConfigKey } from '~/data-provider';
import useSelectMention from '../useSelectMention';
import { AuthContext } from '~/hooks/AuthContext';
import useNewConvo from '~/hooks/useNewConvo';
import store from '~/store';

const SPEC_GREETING = 'This greeting belongs to Greeting Spec only.';

const endpointsConfig = {
  [EModelEndpoint.openAI]: { order: 0 },
  [EModelEndpoint.agents]: { type: EModelEndpoint.agents, order: 1 },
  Mock: { type: EModelEndpoint.custom, order: 2 },
} as TEndpointsConfig;

const greetingSpec: TModelSpec = {
  name: 'greeting-spec',
  label: 'Greeting Spec',
  preset: {
    endpoint: EModelEndpoint.openAI,
    model: 'gpt-4o',
    greeting: SPEC_GREETING,
  },
};

const plainSpec: TModelSpec = {
  name: 'plain-spec',
  label: 'Plain Spec',
  preset: {
    endpoint: EModelEndpoint.openAI,
    model: 'gpt-4o',
  },
};

const agentPlainSpec: TModelSpec = {
  name: 'agent-plain-spec',
  label: 'Agent Plain Spec',
  preset: {
    endpoint: EModelEndpoint.agents,
    agent_id: 'agent_1',
  },
};

const baseSpecConversation: TConversation = {
  conversationId: 'convo-1',
  title: 'Test Chat',
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
  spec: 'greeting-spec',
  iconURL: '/assets/spec.png',
  modelLabel: 'Greeting Spec',
  greeting: SPEC_GREETING,
  createdAt: '',
  updatedAt: '',
};

const authValue = {
  user: { id: 'user-1', role: SystemRoles.USER },
  isAuthenticated: true,
  roles: {
    [SystemRoles.USER]: {
      name: SystemRoles.USER,
      permissions: {
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
      },
    },
  },
} as unknown as TAuthContext;

/** Runs useSelectMention against real providers, useDefaultConvo, and useNewConvo hooks. */
function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const startupConfig = {
    interface: { modelSelect: true },
    modelSpecs: { list: [greetingSpec, plainSpec, agentPlainSpec] },
  } as TStartupConfig;
  client.setQueryData([QueryKeys.endpoints], endpointsConfig);
  client.setQueryData(startupConfigKey(false), startupConfig);
  client.setQueryData(startupConfigKey(true), startupConfig);
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContext.Provider value={authValue}>
              <ToastContext.Provider value={{ showToast: jest.fn() }}>
                {children}
              </ToastContext.Provider>
            </AuthContext.Provider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>
    );
  };
}

function setup({
  initialConversation = baseSpecConversation,
  modularChat = false,
  presets = [],
  returnHandlers = true,
}: {
  initialConversation?: TConversation;
  modularChat?: boolean;
  presets?: TPreset[];
  returnHandlers?: boolean;
} = {}) {
  const hook = renderHook(
    () => {
      const getConversation = useGetConversation(0);
      const { newConversation } = useNewConvo(0);
      const conversation = useRecoilValue(store.conversationByIndex(0));
      const setConversation = useSetRecoilState(store.conversationByIndex(0));
      const setModularChat = useSetRecoilState(store.modularChat);
      const mention = useSelectMention({
        presets,
        modelSpecs: [greetingSpec, plainSpec, agentPlainSpec],
        modularChat,
        endpointsConfig,
        getConversation,
        newConversation,
        returnHandlers,
      });
      return { conversation, setConversation, setModularChat, ...mention };
    },
    { wrapper: wrapper() },
  );

  act(() => {
    hook.result.current.setModularChat(modularChat);
    hook.result.current.setConversation(initialConversation);
  });

  return hook;
}

describe('useSelectMention greeting transitions', () => {
  beforeEach(() => {
    localStorage.clear();
    jest.spyOn(axios, 'get').mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('clears spec display fields including greeting on a new chat when switching to a custom endpoint', async () => {
    const { result } = setup({
      initialConversation: { ...baseSpecConversation, conversationId: 'new' },
    });

    await act(async () => {
      result.current.onSelectEndpoint?.('Mock', { model: 'mock-agent-a' });
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'new',
      endpoint: 'Mock',
      endpointType: EModelEndpoint.custom,
      model: 'mock-agent-a',
      spec: null,
      iconURL: null,
      modelLabel: null,
    });
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('clears spec display fields including greeting during an in-place modular endpoint switch', async () => {
    const { result } = setup({
      initialConversation: baseSpecConversation,
      modularChat: true,
    });

    await act(async () => {
      result.current.onSelectEndpoint?.('Mock', { model: 'mock-agent-a' });
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'convo-1',
      endpoint: 'Mock',
      endpointType: EModelEndpoint.custom,
      model: 'mock-agent-a',
      spec: null,
      iconURL: null,
      modelLabel: null,
    });
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('clears spec greeting when selecting a custom endpoint model via onSelectMention', async () => {
    const { result } = setup({
      initialConversation: { ...baseSpecConversation, conversationId: 'new' },
      returnHandlers: false,
    });

    await act(async () => {
      result.current.onSelectMention?.({
        type: 'model',
        value: 'Mock',
        label: 'mock-agent-a',
      });
    });

    expect(result.current.conversation).toMatchObject({
      endpoint: 'Mock',
      model: 'mock-agent-a',
      spec: null,
      iconURL: null,
      modelLabel: null,
    });
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('clears greeting when switching an existing conversation in place to a model spec without greeting', async () => {
    const { result } = setup({
      initialConversation: baseSpecConversation,
      modularChat: true,
    });

    await act(async () => {
      result.current.onSelectSpec?.(plainSpec);
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'convo-1',
      endpoint: EModelEndpoint.openAI,
      spec: 'plain-spec',
    });
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('clears greeting on a new chat when switching to a non-param agents model spec without greeting', async () => {
    const { result } = setup({
      initialConversation: { ...baseSpecConversation, conversationId: 'new' },
    });

    await act(async () => {
      result.current.onSelectSpec?.(agentPlainSpec);
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'new',
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_1',
      spec: 'agent-plain-spec',
    });
    expect(result.current.conversation?.modelLabel).toBeUndefined();
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('applies the new spec greeting when switching from a plain spec to a spec with greeting', async () => {
    const { result } = setup({
      initialConversation: {
        ...baseSpecConversation,
        spec: 'plain-spec',
        greeting: undefined,
      },
      modularChat: true,
    });

    await act(async () => {
      result.current.onSelectSpec?.(greetingSpec);
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'convo-1',
      spec: 'greeting-spec',
      greeting: SPEC_GREETING,
    });
  });

  it('clears greeting during an in-place switch to a preset without greeting', async () => {
    const plainPreset: TPreset = {
      presetId: 'preset-plain',
      title: 'Plain Preset',
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
    };
    const { result } = setup({
      initialConversation: baseSpecConversation,
      modularChat: true,
      presets: [plainPreset],
      returnHandlers: false,
    });

    await act(async () => {
      result.current.onSelectMention?.({
        type: 'preset',
        value: 'preset-plain',
      });
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'convo-1',
      endpoint: EModelEndpoint.openAI,
      spec: null,
    });
    expect(result.current.conversation?.greeting).toBeUndefined();
  });

  it('replaces spec greeting with the selected preset greeting during an in-place switch', async () => {
    const greetingPreset: TPreset = {
      presetId: 'preset-greet',
      title: 'Greeting Preset',
      endpoint: EModelEndpoint.openAI,
      model: 'gpt-4o',
      greeting: 'Welcome from preset!',
    };
    const { result } = setup({
      initialConversation: baseSpecConversation,
      modularChat: true,
      presets: [greetingPreset],
      returnHandlers: false,
    });

    await act(async () => {
      result.current.onSelectMention?.({
        type: 'preset',
        value: 'preset-greet',
      });
    });

    expect(result.current.conversation).toMatchObject({
      conversationId: 'convo-1',
      endpoint: EModelEndpoint.openAI,
      spec: null,
      greeting: 'Welcome from preset!',
    });
  });
});
