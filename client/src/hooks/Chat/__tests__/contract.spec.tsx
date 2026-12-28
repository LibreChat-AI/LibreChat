import React from 'react';
import { getDefaultStore } from 'jotai';
import { RetentionMode } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { RecoilRoot, useRecoilValue, useSetRecoilState } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { filesFamily, isSubmittingFamily, useChatHelpers } from '@librechat/chat/react';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import type { MutableSnapshot } from 'recoil';
import type { ChatSettings } from '../contract';
import type { ExtendedFile } from '~/common';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import { usePaneConversationState } from '~/routes/ChatSettings';
import { SteerHostTestProvider } from 'test/steerHost';
import { ChatHostTestProvider } from 'test/chatHost';
import useTokenLimits from '../useTokenLimits';
import store from '~/store';

/** No `useGetStartupConfig`: a hook that still read the deployment config directly would throw. */
jest.mock('~/data-provider', () => ({
  useTokenConfigQuery: () => ({ data: undefined }),
  useGetEndpointsQuery: () => ({ data: undefined }),
  useGetAgentByIdQuery: () => ({ data: undefined }),
  useAbortStreamMutation: () => ({ mutateAsync: jest.fn() }),
  supportsGenerationProtocolV2: () => false,
}));

jest.mock('~/hooks/Messages/useLatestMessage', () => ({
  useLatestMessage: () => null,
  useLatestMessageId: () => null,
}));

jest.mock('~/hooks/Chat/services', () => ({
  __esModule: true,
  default: () => jest.requireActual('test/turnServices').createTestTurnServices(),
}));

jest.mock('~/hooks/useNewConvo', () => ({
  __esModule: true,
  default: () => ({ newConversation: jest.fn() }),
}));

/** The pane conversation comes from the app's pane store, as the host supplies it. */
const paneSettings: ChatSettings = { ...defaultChatSettings, usePaneConversationState };

function createWrapper(
  initializeState?: (snapshot: MutableSnapshot) => void,
  settings: ChatSettings = paneSettings,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <RecoilRoot initializeState={initializeState}>
          <ChatSettingsContext.Provider value={settings}>
            <SteerHostTestProvider>
              <ChatHostTestProvider>{children}</ChatHostTestProvider>
            </SteerHostTestProvider>
          </ChatSettingsContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>
    );
  };
}

function renderChatHelpers(
  paramId?: string,
  initializeState?: (snapshot: MutableSnapshot) => void,
) {
  return renderHook(() => useChatHelpers(0, paramId), {
    wrapper: createWrapper(initializeState),
  });
}

describe('useChatHelpers contract members', () => {
  it('reports the route id as the messages key before the conversation catches up', () => {
    const { result } = renderChatHelpers('convo-2', ({ set }) => {
      set(store.conversationByIndex(0), { conversationId: 'convo-1' } as TConversation);
    });

    expect(result.current.conversation?.conversationId).toBe('convo-1');
    expect(result.current.messagesKey).toBe('convo-2');
  });

  it('reports an empty messages key before the pane has a conversation', () => {
    expect(renderChatHelpers().result.current.messagesKey).toBe('');
  });

  it('falls back to the conversation id without a route id', () => {
    const { result } = renderChatHelpers(undefined, ({ set }) => {
      set(store.conversationByIndex(0), { conversationId: 'convo-1' } as TConversation);
    });

    expect(result.current.messagesKey).toBe('convo-1');
  });

  it('never commits a submitting flag with the files a send just cleared', () => {
    const jotaiStore = getDefaultStore();
    const commits: Array<{ prompt: string; submitting: boolean; fileCount: number }> = [];
    const { result } = renderHook(
      () => {
        const prompt = useRecoilValue(store.activePromptByIndex(0));
        const helpers = useChatHelpers(0);
        commits.push({
          prompt: prompt ?? '',
          submitting: helpers.isSubmitting,
          fileCount: helpers.files.size,
        });
        return { helpers, setPrompt: useSetRecoilState(store.activePromptByIndex(0)) };
      },
      { wrapper: createWrapper() },
    );

    const staged = new Map<string, ExtendedFile>([
      ['file-1', { file_id: 'file-1' } as ExtendedFile],
      ['file-2', { file_id: 'file-2' } as ExtendedFile],
    ]);
    act(() => {
      jotaiStore.set(filesFamily(0), staged);
    });
    expect(result.current.helpers.files.size).toBe(2);

    /** A dictation send clears the files and flips submitting in one task, then a Recoil
     *  write renders the composer: the commit that carries the new prompt must not pair the
     *  fresh flag with the sent files, or autosave writes them back as the next draft. */
    act(() => {
      jotaiStore.set(filesFamily(0), new Map());
      jotaiStore.set(isSubmittingFamily(0), true);
      result.current.setPrompt('next');
    });

    const withNewPrompt = commits.filter(({ prompt }) => prompt === 'next');
    expect(withNewPrompt.length).toBeGreaterThan(0);
    expect(withNewPrompt.every(({ submitting, fileCount }) => submitting && fileCount === 0)).toBe(
      true,
    );
    expect(result.current.helpers.files.size).toBe(0);

    act(() => {
      jotaiStore.set(isSubmittingFamily(0), false);
      result.current.setPrompt('');
    });
  });
});

describe('substitute host config', () => {
  const modelSpecs = [
    { name: 'long', label: 'Long', preset: { endpoint: 'openAI', maxContextTokens: 4_096 } },
  ] as TModelSpec[];
  const hostSettings: ChatSettings = {
    ...defaultChatSettings,
    config: {
      feedbackEnabled: true,
      canRenameRunningChat: true,
      retentionMode: RetentionMode.EPHEMERAL,
      modelSpecs,
    },
  };
  const wrapper = createWrapper(undefined, hostSettings);

  it('reaches the chat helpers', () => {
    const { result } = renderHook(() => useChatHelpers(0), { wrapper });

    expect(result.current.feedbackEnabled).toBe(true);
  });

  it('reaches temporary chat', () => {
    const { result } = renderHook(() => useTemporaryChat(), { wrapper });

    expect(result.current.isEnforced).toBe(true);
  });

  it('reaches the token limits', () => {
    const conversation = { endpoint: 'openAI', spec: 'long' } as TConversation;
    const { result } = renderHook(() => useTokenLimits(conversation), { wrapper });

    expect(result.current.maxContextTokens).toBe(4_096);
  });

  it('leaves them on their defaults without a host', () => {
    const conversation = { endpoint: 'openAI', spec: 'long' } as TConversation;
    const { result } = renderHook(
      () => ({
        helpers: useChatHelpers(0),
        temporary: useTemporaryChat(),
        limits: useTokenLimits(conversation),
      }),
      { wrapper: createWrapper() },
    );

    expect(result.current.helpers.feedbackEnabled).toBe(false);
    expect(result.current.temporary.isEnforced).toBe(false);
    expect(result.current.limits.maxContextTokens).toBeUndefined();
  });
});
