import React, { useLayoutEffect, useMemo, useState } from 'react';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useNavigate, useLocation } from 'react-router-dom';
import { act, render, screen, within, fireEvent } from '@testing-library/react';
import { filesFamily, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import { Provider as JotaiProvider, createStore, getDefaultStore, useAtom } from 'jotai';
import {
  activeGenerationCreatedAtByConvoId,
  activeGenerationProtocolVersionByConvoId,
  showStopButtonByIndex,
} from '@librechat/chat/react';
import type { TConversation } from 'librechat-data-provider';
import type { Transport } from '~/hooks/Chat/contract';
import type { ChatFormValues } from '~/common';
import { ChatTransportContext, defaultChatTransport } from '~/Providers/ChatTransportContext';
import { getNewConversationDraftId, getDraft, setDraft } from '~/utils/drafts';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { TargetContext } from '~/Providers/TargetContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import { startupConfigKey } from '~/data-provider';
import ChatForm from '../ChatForm';
import store from '~/store';

const initialConversation = {
  conversationId: 'new',
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
  title: 'New Chat',
} as TConversation;

const agentConversation = {
  ...initialConversation,
  endpoint: EModelEndpoint.agents,
  agent_id: 'agent_test',
  model: undefined,
} as TConversation;

const ask = jest.fn();
const newConversation = jest.fn();
const stopGeneration = jest.fn();
const transport: Transport = {
  ...defaultChatTransport,
  listQueued: async () => [],
  steer: jest.fn(async (params) => ({
    status: 'queued' as const,
    steerId: 'test-steer',
    position: 0,
    conversationId: params.conversationId,
  })),
};

function Harness({
  conversation,
  routePending = false,
  targetReady = true,
  failure,
  onAsk = ask,
  refusesWhileSubmitting = false,
  speechSettingsInitialized = false,
  onCommit,
}: {
  conversation: TConversation;
  routePending?: boolean;
  targetReady?: boolean;
  /** Why the target could not be resolved, when it could not. */
  failure?: 'failed' | 'denied' | 'missing';
  onAsk?: typeof ask;
  /** Mirrors the real `ask`, which reads `isSubmitting` from the render it was created in. */
  refusesWhileSubmitting?: boolean;
  speechSettingsInitialized?: boolean;
  /** Runs in the commit phase, ahead of the passive effects of the same commit. */
  onCommit?: () => void;
}) {
  useLayoutEffect(() => onCommit?.());
  const [files, setFiles] = useAtom(filesFamily(0));
  const [isSubmitting] = useAtom(isSubmittingFamily(0));
  const [, setFilesLoading] = useState(false);
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  const chatHelpers = useMemo<React.ContextType<typeof ChatContext>>(
    () => ({
      index: 0,
      conversation,
      setConversation: () => undefined,
      files,
      setFiles,
      isSubmitting,
      setIsSubmitting: () => undefined,
      filesLoading: false,
      setFilesLoading,
      newConversation,
      handleStopGenerating: stopGeneration,
      stopGenerating: () => Promise.resolve(),
      getMessages: () => [],
      messagesKey: 'new',
      latestMessageId: undefined,
      latestMessageDepth: undefined,
      subscribeMessages: () => () => undefined,
      getMessagesRevision: () => 0,
      useLiveAttachments: () => ({}),
      getMappingOptions: () => ({}),
      feedbackEnabled: false,
      setMessages: () => undefined,
      ask: refusesWhileSubmitting && isSubmitting ? () => false : onAsk,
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
    }),
    [conversation, files, setFiles, isSubmitting, onAsk, refusesWhileSubmitting],
  );
  return (
    <ChatFormProvider {...methods}>
      <ChatContext.Provider value={chatHelpers}>
        <TargetContext.Provider
          value={{
            ready: targetReady,
            pending: !targetReady && failure == null,
            failed: failure != null,
            denied: failure === 'denied',
            missing: failure === 'missing',
            retry: () => {},
          }}
        >
          <ChatForm
            index={0}
            routePending={routePending}
            isLandingPage
            enterToSend
            autoSendText={-1}
            speechSettingsInitialized={speechSettingsInitialized}
            footerBelow={false}
            centerFormOnLanding={false}
          />
        </TargetContext.Provider>
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

/**
 * A recorder, an audio graph and a microphone, all fake. Every capture of the device is a
 * stoppable track in `captures`, so a test can count how many were opened and how many
 * were let go.
 */
function installMicrophone() {
  const recorderDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder');
  const devicesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const audioContextDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  const captures: jest.Mock[] = [];
  class TestRecorder extends EventTarget {
    static isTypeSupported = () => true;

    state: RecordingState = 'inactive';

    start() {
      this.state = 'recording';
    }

    stop() {
      this.state = 'inactive';
      this.dispatchEvent(new Event('stop'));
    }
  }
  class TestAudioContext {
    state: AudioContextState = 'running';

    close() {
      this.state = 'closed';
      return Promise.resolve();
    }

    createMediaStreamSource() {
      return { connect: () => undefined };
    }

    createAnalyser() {
      return { fftSize: 1024, getByteTimeDomainData: (buffer: Uint8Array) => buffer.fill(128) };
    }
  }
  Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: TestRecorder });
  Object.defineProperty(globalThis, 'AudioContext', {
    configurable: true,
    value: TestAudioContext,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => {
        const stop = jest.fn();
        captures.push(stop);
        return { getTracks: () => [{ stop }] };
      },
    },
  });
  return {
    captures,
    restore: () => {
      if (recorderDescriptor) {
        Object.defineProperty(globalThis, 'MediaRecorder', recorderDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'MediaRecorder');
      }
      if (devicesDescriptor) {
        Object.defineProperty(navigator, 'mediaDevices', devicesDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'mediaDevices');
      }
      if (audioContextDescriptor) {
        Object.defineProperty(globalThis, 'AudioContext', audioContextDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'AudioContext');
      }
    },
  };
}

function mountComposer(
  conversation = initialConversation,
  {
    pathname = `/c/${conversation.conversationId}`,
    query = 'agent_id=agent_test&q=hi&submit=true',
    routePending = false,
    targetReady = true,
    failure,
    speechSettingsInitialized = false,
    liveRun = false,
  }: {
    pathname?: string;
    query?: string;
    routePending?: boolean;
    targetReady?: boolean;
    failure?: 'failed' | 'denied' | 'missing';
    speechSettingsInitialized?: boolean;
    liveRun?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, cacheTime: Infinity },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData([QueryKeys.files], []);
  queryClient.setQueryData(startupConfigKey(true), { modelSpecs: { list: [] } });
  queryClient.setQueryData(startupConfigKey(false), { modelSpecs: { list: [] } });
  queryClient.setQueryData([QueryKeys.fileConfig], {});
  queryClient.setQueryData([QueryKeys.tokenConfig], {});
  queryClient.setQueryData([QueryKeys.customConfigSpeech], {});
  queryClient.setQueryData([QueryKeys.name, EModelEndpoint.openAI], { expiresAt: '' });
  queryClient.setQueryData([QueryKeys.name, EModelEndpoint.agents], { expiresAt: '' });
  queryClient.setQueryData([QueryKeys.name, EModelEndpoint.assistants], { expiresAt: '' });
  queryClient.setQueryData([QueryKeys.messages, conversation.conversationId], []);
  queryClient.setQueryData([QueryKeys.messages, 'other-chat'], []);
  queryClient.setQueryData([QueryKeys.messages, 'chat-b'], []);
  queryClient.setQueryData([QueryKeys.assistant, EModelEndpoint.assistants, 'asst_test'], {
    id: 'asst_test',
    model: 'gpt-4o',
  });
  queryClient.setQueryData([QueryKeys.toolAuth, 'web_search'], { authenticated: false });
  queryClient.setQueryData([QueryKeys.toolFavorites], []);
  queryClient.setQueryData([QueryKeys.skillStates], {});
  queryClient.setQueryData([QueryKeys.agent, 'agent_test'], {
    id: 'agent_test',
    name: 'Test agent',
    provider: EModelEndpoint.openAI,
    model: 'gpt-4o',
    tools: [],
  });
  queryClient.setQueryData([QueryKeys.endpoints], {
    [EModelEndpoint.openAI]: { order: 0 },
    [EModelEndpoint.agents]: { order: 1 },
  });
  let navigate: ReturnType<typeof useNavigate>;
  let location: ReturnType<typeof useLocation>;
  function NavigationBridge() {
    navigate = useNavigate();
    location = useLocation();
    return null;
  }
  const jotaiStore = createStore();
  if (liveRun) {
    jotaiStore.set(showStopButtonByIndex(0), true);
    jotaiStore.set(activeGenerationCreatedAtByConvoId(conversation.conversationId ?? ''), 1000);
    jotaiStore.set(activeGenerationProtocolVersionByConvoId(conversation.conversationId ?? ''), 2);
  }
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <RecoilRoot
          initializeState={({ set }) => {
            if (liveRun) {
              jotaiStore.set(isSubmittingFamily(0), true);
            }
            if (speechSettingsInitialized) {
              set(store.engineSTT, 'external');
              set(store.autoTranscribeAudio, false);
            }
          }}
        >
          <SteerHostTestProvider>
            <MemoryRouter initialEntries={[`${pathname}?${query}`]}>
              <NavigationBridge />
              <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
                <ChatTransportContext.Provider value={transport}>
                  <DndProvider backend={HTML5Backend}>{children}</DndProvider>
                </ChatTransportContext.Provider>
              </AuthContextProvider>
            </MemoryRouter>
          </SteerHostTestProvider>
        </RecoilRoot>
      </JotaiProvider>
    </QueryClientProvider>
  );
  const view = render(
    <Harness
      conversation={conversation}
      routePending={routePending}
      targetReady={targetReady}
      failure={failure}
      speechSettingsInitialized={speechSettingsInitialized}
    />,
    {
      wrapper,
    },
  );
  return {
    ...view,
    navigate: (to: string) => navigate(to),
    getLocation: () => location,
    setSubmitting: (value: boolean) => jotaiStore.set(isSubmittingFamily(0), value),
  };
}

afterEach(() => {
  resetSubmitting(getDefaultStore());
});

describe('ChatForm target failure', () => {
  it.each([
    ['denied', 'You do not have access to this agent.'],
    ['missing', 'This agent is no longer available.'],
    ['failed', 'Unable to load this chat’s model or agent.'],
  ] as const)('states a %s agent in the composer alert beside Retry', (failure, copy) => {
    mountComposer(agentConversation, { targetReady: false, failure, query: '' });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(copy);
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('ChatForm URL submission', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    ask.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('retargets an unavailable saved agent before waiting for replacement send readiness', async () => {
    newConversation.mockClear();
    const source = {
      ...initialConversation,
      conversationId: 'saved-chat',
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_deleted',
      model: undefined,
    };
    const view = mountComposer(source, {
      targetReady: false,
      query: 'endpoint=openAI&model=gpt-4o&q=recover+this+chat&submit=true',
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(newConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: expect.objectContaining({ endpoint: EModelEndpoint.openAI, model: 'gpt-4o' }),
      }),
    );
    expect(screen.getByTestId('text-input')).toHaveValue('recover this chat');
    expect(ask).not.toHaveBeenCalled();
    const destination = { ...initialConversation, conversationId: 'saved-chat' };
    await act(async () =>
      view.rerender(<Harness conversation={destination} targetReady={false} />),
    );
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).not.toHaveBeenCalled();
    expect(screen.getByTestId('text-input')).toHaveValue('recover this chat');
    await act(async () => view.rerender(<Harness conversation={destination} targetReady />));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'recover this chat' }),
      expect.anything(),
    );
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('enables Send when an existing conversation restores a saved draft', async () => {
    const conversation = { ...initialConversation, conversationId: 'existing-chat' };
    setDraft({ id: conversation.conversationId, value: 'restored draft' });

    mountComposer(conversation, { query: '' });
    await act(async () => jest.advanceTimersByTime(100));

    expect(screen.getByTestId('text-input')).toHaveValue('restored draft');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
  });

  it('processes a queued prompt URL after ordinary conversation navigation without remounting', async () => {
    const source = { ...initialConversation, conversationId: 'source-chat' };
    const view = mountComposer(source, { query: '' });
    await act(async () => jest.advanceTimersByTime(100));
    const destinationAsk = jest.fn();
    await act(async () => {
      view.navigate('/c/new?prompt=queued+words&submit=true');
      view.rerender(<Harness conversation={source} routePending onAsk={destinationAsk} />);
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(destinationAsk).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(<Harness conversation={initialConversation} onAsk={destinationAsk} />);
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(destinationAsk).toHaveBeenCalledTimes(1);
    expect(destinationAsk).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'queued words' }),
      expect.anything(),
    );
    expect(view.getLocation().search).toBe('');
    expect(ask).not.toHaveBeenCalled();
  });

  it('sends a queued prompt in a new chat only once the source run has released the composer', async () => {
    const source = { ...initialConversation, conversationId: 'source-chat' };
    const view = mountComposer(source, { query: '', liveRun: true });
    await act(async () => jest.advanceTimersByTime(100));
    const destinationAsk = jest.fn();
    const destination = (
      <Harness conversation={initialConversation} onAsk={destinationAsk} refusesWhileSubmitting />
    );
    await act(async () => {
      view.navigate('/c/new?prompt=queued+words&submit=true');
      view.rerender(destination);
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(destinationAsk).not.toHaveBeenCalled();
    expect(view.getLocation().search).toBe('?prompt=queued+words&submit=true');
    expect(screen.getByTestId('text-input')).toHaveValue('queued words');

    await act(async () => view.setSubmitting(false));
    expect(destinationAsk).toHaveBeenCalledTimes(1);
    expect(destinationAsk).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'queued words' }),
      expect.anything(),
    );
    expect(view.getLocation().search).toBe('');
  });

  it.each([500, 3500])(
    'keeps applied URL settings pending until composer release after %i ms',
    async (releaseDelay) => {
      const view = mountComposer(initialConversation, { liveRun: true });
      await act(async () => jest.advanceTimersByTime(100));
      view.rerender(<Harness conversation={agentConversation} refusesWhileSubmitting />);
      await act(async () => jest.advanceTimersByTime(releaseDelay));
      expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(view.getLocation().search).toContain('submit=true');
      expect(ask).not.toHaveBeenCalled();

      await act(async () => view.setSubmitting(false));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
      expect(view.getLocation().search).toBe('');
      await act(async () => jest.advanceTimersByTime(4000));
      expect(ask).toHaveBeenCalledTimes(1);
    },
  );

  it('still expires unapplied URL settings while the composer is busy', async () => {
    const view = mountComposer(initialConversation, { liveRun: true });
    await act(async () => jest.advanceTimersByTime(100));
    await act(async () => jest.advanceTimersByTime(3000));
    expect(screen.getByText(/Chat settings could not be applied/)).toBeInTheDocument();
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(view.getLocation().search).toBe('');
    await act(async () => view.setSubmitting(false));
    expect(ask).not.toHaveBeenCalled();
  });

  it('restarts the settings wait when applied URL settings are replaced before composer release', async () => {
    const view = mountComposer(initialConversation, { liveRun: true });
    await act(async () => jest.advanceTimersByTime(100));
    view.rerender(<Harness conversation={agentConversation} refusesWhileSubmitting />);
    await act(async () => jest.advanceTimersByTime(1000));
    view.rerender(<Harness conversation={initialConversation} refusesWhileSubmitting />);
    await act(async () => jest.advanceTimersByTime(2999));
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    expect(view.getLocation().search).toContain('submit=true');
    await act(async () => jest.advanceTimersByTime(1));
    expect(screen.getByText(/Chat settings could not be applied/)).toBeInTheDocument();
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(view.getLocation().search).toBe('');
    await act(async () => view.setSubmitting(false));
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'sends once when the settings wait elapses before the effects of the commit that applied them (busy composer: %p)',
    async (liveRun) => {
      const view = mountComposer(initialConversation, { liveRun });
      await act(async () => jest.advanceTimersByTime(100));
      await act(async () => jest.advanceTimersByTime(2900));
      expect(ask).not.toHaveBeenCalled();
      let elapsed = false;
      const elapseSettingsWait = () => {
        if (elapsed) {
          return;
        }
        elapsed = true;
        jest.advanceTimersByTime(100);
      };
      await act(async () => {
        view.rerender(
          <Harness
            conversation={agentConversation}
            onCommit={elapseSettingsWait}
            refusesWhileSubmitting
          />,
        );
      });
      expect(elapsed).toBe(true);
      expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
      if (liveRun) {
        expect(ask).not.toHaveBeenCalled();
        expect(view.getLocation().search).toContain('submit=true');
        await act(async () => view.setSubmitting(false));
      }
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
      expect(view.getLocation().search).toBe('');
      await act(async () => jest.advanceTimersByTime(4000));
      expect(ask).toHaveBeenCalledTimes(1);
    },
  );

  it('submits to an existing conversation during its own run without waiting for the composer', async () => {
    const view = mountComposer(
      { ...agentConversation, conversationId: 'existing-live-chat' },
      { liveRun: true },
    );
    await act(async () => jest.advanceTimersByTime(100));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
    expect(view.getLocation().search).toBe('');
    await act(async () => view.setSubmitting(false));
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('cancels an applied URL submission if its route changes before composer release', async () => {
    const view = mountComposer(initialConversation, { liveRun: true });
    await act(async () => jest.advanceTimersByTime(100));
    view.rerender(<Harness conversation={agentConversation} refusesWhileSubmitting />);
    await act(async () => jest.advanceTimersByTime(3500));
    await act(async () => {
      view.navigate('/c/other-chat');
      view.rerender(
        <Harness conversation={{ ...initialConversation, conversationId: 'other-chat' }} />,
      );
    });
    await act(async () => view.setSubmitting(false));
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).not.toHaveBeenCalled();
    expect(view.getLocation().pathname).toBe('/c/other-chat');
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
  });

  it('processes a new agent URL once after a previous URL request has completed', async () => {
    const view = mountComposer(initialConversation, { query: 'q=first&submit=true' });
    await act(async () => jest.advanceTimersByTime(100));
    expect(ask).toHaveBeenCalledTimes(1);
    await act(async () => view.navigate('/c/new?agent_id=agent_test&q=second&submit=true'));
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByTestId('text-input')).toHaveValue('second');
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    await act(async () => {
      view.rerender(
        <Harness
          conversation={{
            ...initialConversation,
            endpoint: EModelEndpoint.agents,
            agent_id: 'agent_test',
            model: undefined,
          }}
        />,
      );
    });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: 'second' }),
      expect.anything(),
    );
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).toHaveBeenCalledTimes(2);
    expect(view.getLocation().search).toBe('');
  });

  it('replaces a pending URL request without replaying its timeout into the new request', async () => {
    const view = mountComposer(initialConversation, {
      query: 'agent_id=missing&q=old&submit=true',
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByTestId('text-input')).toHaveValue('old');
    await act(async () => view.navigate('/c/new?q=new&submit=true'));
    await act(async () => jest.advanceTimersByTime(100));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'new' }), expect.anything());
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    expect(view.getLocation().search).toBe('');
  });

  it.each(['chat-a', 'chat-b'])(
    'waits for route reconciliation while %s remains in the store',
    async (sourceId) => {
      const source = { ...initialConversation, conversationId: sourceId };
      setDraft({ id: sourceId, value: 'source draft' });
      const view = mountComposer(source, {
        pathname: '/c/chat-b',
        query: 'endpoint=openAI&q=hi&submit=true',
        routePending: true,
      });
      await act(async () => jest.advanceTimersByTime(6000));
      expect(ask).not.toHaveBeenCalled();
      expect(newConversation).not.toHaveBeenCalled();
      expect(screen.getByTestId('text-input')).toHaveValue('source draft');
      expect(view.getLocation().search).toContain('q=hi');
      const destinationAsk = jest.fn();
      await act(async () => {
        view.rerender(
          <Harness
            conversation={{ ...initialConversation, conversationId: 'chat-b' }}
            onAsk={destinationAsk}
          />,
        );
      });
      await act(async () => jest.advanceTimersByTime(100));
      expect(destinationAsk).toHaveBeenCalledTimes(1);
      expect(destinationAsk).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'hi' }),
        expect.anything(),
      );
      expect(ask).not.toHaveBeenCalled();
      expect(getDraft(sourceId)).toBe('source draft');
    },
  );

  it.each(['', 'old draft'])(
    'persists an unsent URL prompt over settled draft %p',
    async (oldDraft) => {
      const source = { ...initialConversation, conversationId: 'source-chat' };
      setDraft({ id: source.conversationId, value: oldDraft });
      const view = mountComposer(source, { query: 'q=hi' });
      await act(async () => jest.advanceTimersByTime(100));
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(getDraft(source.conversationId)).toBe('hi');
      await act(async () => {
        view.navigate('/c/other-chat');
        view.rerender(
          <Harness conversation={{ ...initialConversation, conversationId: 'other-chat' }} />,
        );
      });
      await act(async () => {
        view.navigate('/c/source-chat');
        view.rerender(<Harness conversation={source} />);
      });
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(ask).not.toHaveBeenCalled();
    },
  );

  it.each(['timeout', 'refusal'])(
    'persists a URL prompt after %s without native input',
    async (outcome) => {
      setDraft({ id: getNewConversationDraftId(), value: 'old draft' });
      const source =
        outcome === 'refusal'
          ? {
              ...initialConversation,
              endpoint: EModelEndpoint.agents,
              agent_id: 'agent_test',
              model: undefined,
            }
          : initialConversation;
      if (outcome === 'refusal') {
        ask.mockReturnValueOnce(false);
      }
      const view = mountComposer(source);
      await act(async () => jest.advanceTimersByTime(100));
      if (outcome === 'timeout') {
        await act(async () => jest.advanceTimersByTime(3000));
      }
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(getDraft(getNewConversationDraftId())).toBe('hi');
      await act(async () => {
        view.navigate('/c/other-chat');
        view.rerender(
          <Harness conversation={{ ...initialConversation, conversationId: 'other-chat' }} />,
        );
      });
      await act(async () => {
        view.navigate('/c/new');
        view.rerender(<Harness conversation={source} />);
      });
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(ask).toHaveBeenCalledTimes(outcome === 'refusal' ? 1 : 0);
    },
  );

  it('holds live-run composer actions during URL preparation while leaving Stop available', async () => {
    mountComposer(
      { ...initialConversation, conversationId: 'existing-live-chat' },
      {
        query: 'endpoint=openAI&model=unavailable-model&q=hi&submit=true',
        liveRun: true,
      },
    );
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(screen.getByTestId('during-run-send-button')).toBeDisabled();
    expect(screen.queryByTestId('interrupt-steer-button')).not.toBeInTheDocument();
    const stop = screen.getByRole('button', { name: 'Stop generating' });
    expect(stop).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('during-run-send-button'));
      fireEvent.submit(screen.getByTestId('text-input').closest('form') as HTMLFormElement);
      fireEvent.keyDown(screen.getByTestId('text-input'), {
        key: 'Enter',
        ctrlKey: true,
        shiftKey: true,
      });
    });
    expect(transport.steer).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    await act(async () => fireEvent.click(stop));
    expect(stopGeneration).toHaveBeenCalledTimes(1);
    expect(transport.steer).not.toHaveBeenCalled();
  });

  it('disables the microphone while URL settings are preparing and re-enables it on timeout', async () => {
    mountComposer(initialConversation, { speechSettingsInitialized: true });
    expect(screen.getByRole('button', { name: 'Use microphone' })).not.toBeDisabled();
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByRole('button', { name: 'Use microphone' })).toBeDisabled();
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    await act(async () => jest.advanceTimersByTime(3000));
    expect(screen.getByRole('button', { name: 'Use microphone' })).not.toBeDisabled();
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(ask).not.toHaveBeenCalled();
  });

  it('disables recording send during URL preparation without disabling stop', async () => {
    const microphone = installMicrophone();
    setDraft({ id: getNewConversationDraftId(), value: 'unsent draft' });
    const view = mountComposer(initialConversation, { speechSettingsInitialized: true });
    try {
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Use microphone' })),
      );
      expect(screen.getByRole('button', { name: 'Stop' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Send message' })).not.toBeDisabled();
      await act(async () => jest.advanceTimersByTime(100));
      expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Stop' })).not.toBeDisabled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop' })));
      expect(microphone.captures).toHaveLength(1);
      expect(microphone.captures[0]).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      microphone.restore();
    }
  });

  /* An empty draft draws the live waveform in place of the placeholder, and the trace
     listens on a capture of its own beside the recorder's. However the take ends, both
     have to be let go of together: a capture left running keeps the browser's recording
     indicator on behind a composer that no longer offers a way to stop it. */
  it.each([
    ['stopped', async () => fireEvent.click(screen.getByRole('button', { name: 'Stop' }))],
    ['cancelled', async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ])('lets go of the recorder and the waveform together when a take is %s', async (_how, end) => {
    const microphone = installMicrophone();
    const view = mountComposer(initialConversation, { speechSettingsInitialized: true });
    try {
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Use microphone' })),
      );
      expect(view.container.querySelector('canvas')).not.toBeNull();
      expect(microphone.captures.length).toBeGreaterThan(1);

      await act(end);

      for (const stopped of microphone.captures) {
        expect(stopped).toHaveBeenCalledTimes(1);
      }
    } finally {
      view.unmount();
      microphone.restore();
    }
  });

  it('lets go of the recorder and the waveform together when the composer is left mid-take', async () => {
    const microphone = installMicrophone();
    const view = mountComposer(initialConversation, { speechSettingsInitialized: true });
    try {
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Use microphone' })),
      );
      expect(microphone.captures.length).toBeGreaterThan(1);

      view.unmount();

      for (const stopped of microphone.captures) {
        expect(stopped).toHaveBeenCalledTimes(1);
      }
    } finally {
      microphone.restore();
    }
  });

  it('shows the prompt and Sending status while blocking duplicate manual sends', async () => {
    mountComposer();
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(screen.getByTestId('text-input')).toBeDisabled();
    expect(screen.getByTestId('send-button')).toBeDisabled();
    expect(screen.getByText('Sending...').closest('[role="status"]')).not.toBeNull();
    await act(async () => {
      fireEvent.submit(screen.getByTestId('text-input').closest('form') as HTMLFormElement);
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('keeps the draft and explains a timeout instead of sending to a different agent', async () => {
    mountComposer();
    await act(async () => jest.advanceTimersByTime(100));
    await act(async () => jest.advanceTimersByTime(3000));
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(
      screen.getByText(/Chat settings could not be applied/).closest('[role="status"]'),
    ).not.toBeNull();
    expect(ask).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.submit(screen.getByTestId('text-input').closest('form') as HTMLFormElement);
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
  });

  it.each(['', 'unrelated saved message'])(
    'preserves the URL prompt when the new conversation restores draft %p',
    async (savedText) => {
      setDraft({ id: getNewConversationDraftId(), value: savedText });
      const view = mountComposer({
        ...initialConversation,
        conversationId: 'existing-assistants-chat',
        endpoint: EModelEndpoint.assistants,
        assistant_id: 'asst_test',
      });
      await act(async () => jest.advanceTimersByTime(100));
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      view.rerender(
        <Harness
          conversation={{
            ...initialConversation,
            endpoint: EModelEndpoint.agents,
            agent_id: 'agent_test',
            model: undefined,
          }}
        />,
      );
      await act(async () => Promise.resolve());
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
    },
  );

  it.each([EModelEndpoint.openAI, EModelEndpoint.agents])(
    'cancels the URL request when navigating to another %s chat',
    async (endpoint) => {
      setDraft({ id: 'other-chat', value: 'destination draft' });
      const view = mountComposer();
      await act(async () => jest.advanceTimersByTime(100));
      await act(async () => {
        view.navigate('/c/other-chat');
        view.rerender(
          <Harness
            conversation={{
              ...initialConversation,
              conversationId: 'other-chat',
              endpoint,
              ...(endpoint === EModelEndpoint.agents ? { agent_id: 'agent_test' } : {}),
            }}
          />,
        );
      });
      expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
      expect(screen.getByTestId('text-input')).not.toBeDisabled();
      expect(screen.queryByText('Sending...')).not.toBeInTheDocument();
      expect(ask).not.toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTime(4000));
      expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
      expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
      expect(ask).not.toHaveBeenCalled();
    },
  );

  it.each(['', 'original unsent draft'])(
    'preserves the departing chat draft %p when a URL prompt starts another chat',
    async (sourceDraft) => {
      const sourceConversation = {
        ...initialConversation,
        conversationId: 'existing-chat',
        endpoint: EModelEndpoint.assistants,
        assistant_id: 'asst_test',
      };
      setDraft({ id: sourceConversation.conversationId, value: sourceDraft });
      const view = mountComposer(sourceConversation);
      expect(screen.getByTestId('text-input')).toHaveValue(sourceDraft);
      await act(async () => jest.advanceTimersByTime(100));
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      await act(async () => {
        view.navigate('/c/new?agent_id=agent_test&q=hi&submit=true');
        view.rerender(
          <Harness
            conversation={{
              ...initialConversation,
              endpoint: EModelEndpoint.agents,
              agent_id: 'agent_test',
              model: undefined,
            }}
          />,
        );
      });
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
      expect(getDraft(sourceConversation.conversationId) ?? '').toBe(sourceDraft);
      await act(async () => {
        view.navigate('/c/existing-chat');
        view.rerender(<Harness conversation={sourceConversation} />);
      });
      expect(screen.getByTestId('text-input')).toHaveValue(sourceDraft);
    },
  );

  it('preserves the source draft if the URL request is cancelled before its switch completes', async () => {
    const sourceConversation = {
      ...initialConversation,
      conversationId: 'existing-chat',
      endpoint: EModelEndpoint.assistants,
      assistant_id: 'asst_test',
    };
    setDraft({ id: sourceConversation.conversationId, value: 'original unsent draft' });
    setDraft({ id: 'other-chat', value: 'destination draft' });
    const view = mountComposer(sourceConversation);
    await act(async () => jest.advanceTimersByTime(100));
    await act(async () => {
      view.navigate('/c/other-chat');
      view.rerender(
        <Harness conversation={{ ...initialConversation, conversationId: 'other-chat' }} />,
      );
    });
    expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
    expect(getDraft(sourceConversation.conversationId)).toBe('original unsent draft');
    expect(ask).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(4000));
    expect(getDraft(sourceConversation.conversationId)).toBe('original unsent draft');
  });

  it.each([null, 'project-one'])(
    'submits changed settings in an existing conversation with project %p',
    async (chatProjectId) => {
      const conversation = {
        ...initialConversation,
        conversationId: 'existing-chat',
        chatProjectId,
      };
      const view = mountComposer(conversation, {
        query: 'endpoint=openAI&model=gpt-4.1&q=hi&submit=true',
      });
      await act(async () => jest.advanceTimersByTime(100));
      expect(newConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          template: expect.objectContaining({ conversationId: 'existing-chat', chatProjectId }),
          preset: expect.objectContaining({ model: 'gpt-4.1' }),
        }),
      );
      expect(screen.getByTestId('text-input')).toHaveValue('hi');
      expect(screen.getByText('Sending...')).toBeInTheDocument();
      expect(ask).not.toHaveBeenCalled();
      await act(async () => {
        view.rerender(<Harness conversation={{ ...conversation, model: 'gpt-4.1' }} />);
      });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
      expect(view.getLocation().pathname).toBe('/c/existing-chat');
      expect(view.getLocation().search).toBe('');
      await act(async () => jest.advanceTimersByTime(4000));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    },
  );

  it('retains timeout guidance for unapplied settings in an existing project conversation', async () => {
    const conversation = {
      ...initialConversation,
      conversationId: 'existing-chat',
      chatProjectId: 'project-one',
    };
    const view = mountComposer(conversation, {
      query: 'endpoint=openAI&model=gpt-4.1&q=hi&submit=true',
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    await act(async () => jest.advanceTimersByTime(3000));
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(screen.getByText(/Chat settings could not be applied/)).toBeInTheDocument();
    expect(getDraft(conversation.conversationId)).toBe('hi');
    expect(view.getLocation().search).toBe('');
    expect(ask).not.toHaveBeenCalled();
  });

  it('cancels when the existing conversation project changes before settings apply', async () => {
    const conversation = {
      ...initialConversation,
      conversationId: 'existing-chat',
      chatProjectId: 'project-one',
    };
    const view = mountComposer(conversation, {
      query: 'endpoint=openAI&model=gpt-4.1&q=hi&submit=true',
    });
    await act(async () => jest.advanceTimersByTime(100));
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    await act(async () => {
      view.rerender(
        <Harness
          conversation={{ ...conversation, model: 'gpt-4.1', chatProjectId: 'project-two' }}
        />,
      );
    });
    expect(screen.queryByText('Sending...')).not.toBeInTheDocument();
    expect(ask).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTime(4000));
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    expect(view.getLocation().search).toContain('submit=true');
    expect(ask).not.toHaveBeenCalled();
  });

  it('clears settled setup guidance when leaving for another chat', async () => {
    setDraft({ id: 'other-chat', value: 'destination draft' });
    const view = mountComposer();
    await act(async () => jest.advanceTimersByTime(3100));
    expect(screen.getByText(/Chat settings could not be applied/)).toBeInTheDocument();
    await act(async () => {
      view.navigate('/c/other-chat');
      view.rerender(
        <Harness conversation={{ ...initialConversation, conversationId: 'other-chat' }} />,
      );
    });
    expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
    expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    expect(ask).not.toHaveBeenCalled();
  });

  it('allows its own URL-preserving switch from an existing chat to a new one', async () => {
    const view = mountComposer({
      ...initialConversation,
      conversationId: 'existing-chat',
      endpoint: EModelEndpoint.assistants,
      assistant_id: 'asst_test',
    });
    await act(async () => jest.advanceTimersByTime(100));
    await act(async () => {
      view.navigate('/c/new?agent_id=agent_test&q=hi&submit=true');
      view.rerender(
        <Harness
          conversation={{
            ...initialConversation,
            endpoint: EModelEndpoint.agents,
            agent_id: 'agent_test',
            model: undefined,
          }}
        />,
      );
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
  });

  it.each(['', 'unrelated saved draft'])(
    'submits across the inherited project rewrite with destination draft %p',
    async (savedText) => {
      setDraft({ id: getNewConversationDraftId(), value: savedText });
      const view = mountComposer({
        ...initialConversation,
        conversationId: 'existing-chat',
        chatProjectId: 'project-one',
        endpoint: EModelEndpoint.assistants,
        assistant_id: 'asst_test',
      });
      await act(async () => jest.advanceTimersByTime(100));
      expect(newConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          template: expect.objectContaining({ chatProjectId: 'project-one' }),
        }),
      );
      await act(async () => {
        view.navigate('/c/new?agent_id=agent_test&q=hi&submit=true&projectId=project-one');
        view.rerender(
          <Harness
            conversation={{
              ...initialConversation,
              endpoint: EModelEndpoint.agents,
              agent_id: 'agent_test',
              model: undefined,
              chatProjectId: 'project-one',
            }}
          />,
        );
      });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
      expect(view.getLocation().search).toBe('?projectId=project-one');
      await act(async () => jest.advanceTimersByTime(4000));
      expect(ask).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Chat settings could not be applied/)).not.toBeInTheDocument();
    },
  );

  it('preserves the inherited project during setup-timeout URL cleanup', async () => {
    const view = mountComposer({
      ...initialConversation,
      conversationId: 'existing-chat',
      chatProjectId: 'project-one',
      endpoint: EModelEndpoint.assistants,
      assistant_id: 'asst_test',
    });
    await act(async () => jest.advanceTimersByTime(100));
    await act(async () => {
      view.navigate('/c/new?agent_id=agent_test&q=hi&submit=true&projectId=project-one');
      view.rerender(
        <Harness conversation={{ ...initialConversation, chatProjectId: 'project-one' }} />,
      );
    });
    expect(screen.getByText('Sending...')).toBeInTheDocument();
    await act(async () => jest.advanceTimersByTime(3000));
    expect(screen.getByTestId('text-input')).toHaveValue('hi');
    expect(screen.getByText(/Chat settings could not be applied/)).toBeInTheDocument();
    expect(view.getLocation().search).toBe('?projectId=project-one');
    expect(ask).not.toHaveBeenCalled();
  });

  it('rejects an unrelated project rewrite even when it retains the submission query', async () => {
    const view = mountComposer({
      ...initialConversation,
      conversationId: 'existing-chat',
      chatProjectId: 'project-one',
      endpoint: EModelEndpoint.assistants,
      assistant_id: 'asst_test',
    });
    await act(async () => jest.advanceTimersByTime(100));
    setDraft({ id: getNewConversationDraftId(), value: 'destination draft' });
    await act(async () => {
      view.navigate('/c/new?agent_id=agent_test&q=hi&submit=true&projectId=project-two');
      view.rerender(
        <Harness
          conversation={{
            ...initialConversation,
            endpoint: EModelEndpoint.agents,
            agent_id: 'agent_test',
            model: undefined,
            chatProjectId: 'project-two',
          }}
        />,
      );
    });
    expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
    expect(screen.getByTestId('text-input')).not.toBeDisabled();
    await act(async () => jest.advanceTimersByTime(4000));
    expect(view.getLocation().search).toContain('projectId=project-two');
    expect(screen.getByTestId('text-input')).toHaveValue('destination draft');
    expect(ask).not.toHaveBeenCalled();
  });

  it('sends the visible prompt once when the requested agent reaches the conversation', async () => {
    const view = mountComposer();
    await act(async () => jest.advanceTimersByTime(100));
    view.rerender(
      <Harness
        conversation={{
          ...initialConversation,
          endpoint: EModelEndpoint.agents,
          agent_id: 'agent_test',
          model: undefined,
        }}
      />,
    );
    await act(async () => Promise.resolve());
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), expect.anything());
    expect(screen.queryByText('Sending...')).not.toBeInTheDocument();
    await act(async () => jest.advanceTimersByTime(4000));
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
