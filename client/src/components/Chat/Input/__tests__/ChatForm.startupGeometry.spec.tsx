import React, { useMemo, useState } from 'react';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { getDefaultStore, useAtom } from 'jotai';
import userEvent from '@testing-library/user-event';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { BrowserRouter as Router } from 'react-router-dom';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { filesFamily, isSubmittingFamily } from '@librechat/chat/react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import '@testing-library/jest-dom';
import type { TFile, TMessage, TConversation } from 'librechat-data-provider';
import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { ChatFormValues } from '~/common';
import { createMessageCache } from '~/Providers/ChatHostContext';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { startupConfig, stubRequests } from 'test/requests';
import { TargetContext } from '~/Providers/TargetContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import { startupConfigKey } from '~/data-provider';
import { getDraft } from '~/utils/drafts';
import ChatForm from '../ChatForm';

jest.mock('react-i18next', () => {
  const actual = jest.requireActual<typeof import('react-i18next')>('react-i18next');
  const t = (key: TranslationKeys, options?: TOptions) =>
    jest.requireActual<typeof import('~/locales/i18n')>('~/locales/i18n').default.t(key, options);
  return {
    ...actual,
    useTranslation: () => ({
      t,
      i18n: {
        ...jest.requireActual<typeof import('~/locales/i18n')>('~/locales/i18n').default,
        changeLanguage: jest.fn(),
      },
    }),
  };
});

stubRequests();

type HarnessProps = {
  conversationId: string;
  endpoint: EModelEndpoint | null;
  targetReady?: boolean;
  targetPending?: boolean;
  targetFailed?: boolean;
  retry?: () => void;
  ask?: jest.Mock;
};

function Harness({
  conversationId,
  endpoint,
  targetReady = true,
  targetPending = false,
  targetFailed = false,
  retry = () => undefined,
  ask = jest.fn(),
}: HarnessProps) {
  const queryClient = useQueryClient();
  const messageCache = useMemo(() => createMessageCache(queryClient), [queryClient]);
  const [files, setFiles] = useAtom(filesFamily(0));
  const [isSubmitting] = useAtom(isSubmittingFamily(0));
  const [, setFilesLoading] = useState(false);
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });

  const conversation = useMemo(
    () =>
      ({
        conversationId,
        endpoint,
        model: endpoint ? 'gpt-4o' : null,
        title: 'New Chat',
      }) as TConversation,
    [conversationId, endpoint],
  );

  const chatHelpers = useMemo(
    () =>
      ({
        index: 0,
        conversation,
        setConversation: () => undefined,
        files,
        setFiles,
        isSubmitting,
        setIsSubmitting: () => undefined,
        filesLoading: false,
        setFilesLoading,
        newConversation: () => undefined,
        handleStopGenerating: () => undefined,
        stopGenerating: () => Promise.resolve(),
        getMessages: (targetConversationId?: string | null) =>
          messageCache.read(targetConversationId ?? conversationId),
        messagesKey: conversationId,
        latestMessageId: undefined,
        latestMessageDepth: undefined,
        subscribeMessages: (onChange: () => void) =>
          messageCache.subscribe(conversationId, onChange),
        getMessagesRevision: () => messageCache.revision(conversationId),
        useLiveAttachments: () => ({}),
        getMappingOptions: () => ({}),
        feedbackEnabled: false,
        setMessages: (messages: TMessage[]) => messageCache.write(conversationId, messages),
        ask,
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
    [conversation, files, setFiles, isSubmitting, messageCache, conversationId, ask],
  );

  return (
    <ChatFormProvider {...methods}>
      <ChatContext.Provider value={chatHelpers}>
        <TargetContext.Provider
          value={{
            ready: targetReady,
            pending: targetPending,
            failed: targetFailed,
            denied: false,
            missing: false,
            retry,
          }}
        >
          <ChatForm
            index={0}
            isLandingPage={conversationId === 'new'}
            footerBelow={false}
            centerFormOnLanding={conversationId === 'new'}
          />
        </TargetContext.Provider>
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

function renderComposer(props: Partial<HarnessProps> & { submitting?: boolean } = {}) {
  const { submitting = false, ...harness } = props;
  const defaults: HarnessProps = {
    conversationId: 'new',
    endpoint: null,
    targetReady: false,
    targetPending: true,
    targetFailed: false,
    ...harness,
  };
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  queryClient.setQueryData(startupConfigKey(true), startupConfig);
  queryClient.setQueryData(startupConfigKey(false), startupConfig);
  queryClient.setQueryData<TFile[]>([QueryKeys.files], []);
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });
  getDefaultStore().set(isSubmittingFamily(0), submitting);

  const wrap = (next: HarnessProps) => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <SteerHostTestProvider>
          <Router>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <DndProvider backend={HTML5Backend}>
                <main>
                  <Harness {...next} />
                </main>
              </DndProvider>
            </AuthContextProvider>
          </Router>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>
  );

  const view = render(wrap(defaults));
  return {
    ...view,
    rerenderWith: (overrides: Partial<HarnessProps>) =>
      view.rerender(wrap({ ...defaults, ...overrides })),
  };
}

describe('ChatForm startup DraftField geometry', () => {
  /** Composers share draft keys through storage, so one case's draft would be the next one's. */
  beforeEach(() => localStorage.clear());

  it('reserves non-interactive draft geometry before endpoint resolution and swaps cleanly to DraftField once resolved', async () => {
    const user = userEvent.setup();
    const ask = jest.fn();
    const { rerenderWith } = renderComposer({
      conversationId: 'new',
      endpoint: null,
      targetReady: false,
      targetPending: true,
      ask,
    });

    const placeholder = screen.getByTestId('composer-field-placeholder');
    expect(placeholder).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByTestId('text-input')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('send-button')).not.toBeInTheDocument();

    rerenderWith({
      endpoint: EModelEndpoint.openAI,
      targetReady: true,
      targetPending: false,
      ask,
    });

    const input = await screen.findByTestId('text-input');
    expect(screen.queryByTestId('composer-field-placeholder')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-button')).toBeDisabled();

    await user.type(input, 'Hello{Shift>}{Enter}{/Shift}second line');
    expect(input).toHaveValue('Hello\nsecond line');
    await waitFor(() => expect(screen.getByTestId('send-button')).toBeEnabled());
  });

  it('keeps placeholder geometry alongside target failure recovery alerts without exposing a live textbox', async () => {
    const user = userEvent.setup();
    const retry = jest.fn();
    renderComposer({
      conversationId: 'new',
      endpoint: null,
      targetReady: false,
      targetPending: false,
      targetFailed: true,
      retry,
    });

    expect(screen.getByTestId('composer-field-placeholder')).toBeInTheDocument();
    expect(screen.queryByTestId('text-input')).not.toBeInTheDocument();
    const retryButton = screen.getByRole('button', { name: /retry/i });
    await user.click(retryButton);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('mounts DraftField immediately on an existing chat and keeps send disabled while submitting or not ready', async () => {
    const { rerenderWith } = renderComposer({
      conversationId: 'existing-convo',
      endpoint: EModelEndpoint.openAI,
      targetReady: false,
      targetPending: false,
      submitting: false,
    });

    expect(screen.queryByTestId('composer-field-placeholder')).not.toBeInTheDocument();
    const input = await screen.findByTestId('text-input');
    const user = userEvent.setup();
    await user.type(input, 'Draft while target not ready');
    expect(screen.getByTestId('send-button')).toBeDisabled();

    rerenderWith({
      conversationId: 'existing-convo',
      endpoint: EModelEndpoint.openAI,
      targetReady: true,
      targetPending: false,
    });
    await waitFor(() => expect(screen.getByTestId('send-button')).toBeEnabled());
  });

  it('restores the first words typed after a cold load of a new chat when it reloads at once', async () => {
    const user = userEvent.setup();
    const { rerenderWith, unmount } = renderComposer({ conversationId: 'new', endpoint: null });
    rerenderWith({ endpoint: EModelEndpoint.openAI });
    await user.type(await screen.findByTestId('text-input'), 'First words');
    window.dispatchEvent(new Event('pagehide'));
    expect(getDraft('new')).toBe('First words');
    unmount();

    renderComposer({ conversationId: 'new', endpoint: EModelEndpoint.openAI });
    await waitFor(() => expect(screen.getByTestId('text-input')).toHaveValue('First words'));
  });

  it('keeps the draft when the composer closes before the last key is saved', async () => {
    const { unmount } = renderComposer({
      conversationId: 'existing-convo',
      endpoint: EModelEndpoint.openAI,
      targetReady: true,
      targetPending: false,
    });
    fireEvent.input(await screen.findByTestId('text-input'), {
      target: { value: 'Not sent yet' },
    });
    unmount();
    expect(getDraft('existing-convo')).toBe('Not sent yet');
  });
});
