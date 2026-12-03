import React, { useMemo, useState } from 'react';
import { getDefaultStore, useAtom } from 'jotai';
import { filesFamily, isSubmittingFamily } from '@librechat/chat/react';
import '@testing-library/jest-dom';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import userEvent from '@testing-library/user-event';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { BrowserRouter as Router } from 'react-router-dom';
import { QueryKeys, EModelEndpoint } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TFile, TMessage, TConversation } from 'librechat-data-provider';
import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type BarComponent from '../Composer/Bar';
import type { ChatFormValues } from '~/common';
import { createMessageCache } from '~/Providers/ChatHostContext';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { TargetContext } from '~/Providers/TargetContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import { startupConfigKey } from '~/data-provider';
import ChatForm from '../ChatForm';

type BarProps = React.ComponentProps<typeof BarComponent>;

/* Production keeps `t` stable between language changes; the global test double returns a new one
   on every render, which makes `localize`, and every hook memoized on it, look unstable. */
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

const startupConfig = { interface: { contextUsage: true }, modelSpecs: { list: [] } };
const originalAdapter = axios.defaults.adapter;

beforeEach(() => {
  axios.defaults.adapter = async (config) => {
    if (config.url === '/api/config') {
      return { data: startupConfig, status: 200, statusText: 'OK', headers: {}, config };
    }
    throw new Error('Composer fixture blocks external API requests');
  };
});

afterEach(() => {
  axios.defaults.adapter = originalAdapter;
});

/** Props of every render of the bar, in order. Written by the probe below. */
const mockBarRenders: BarProps[] = [];

/**
 * The probe wraps the real bar in `memo`, the way the bar's own default export is, so it renders
 * exactly when `memo(Bar)` would: when a prop changes identity. A stand-in without `memo` would
 * render on every parent render and could never tell a stable prop from an unstable one.
 */
jest.mock('../Composer/Bar', () => {
  const { memo } = jest.requireActual('react');
  const Bar = jest.requireActual('../Composer/Bar').default;
  const BarProbe = memo(function BarProbe(props: BarProps) {
    mockBarRenders.push(props);
    return <Bar {...props} />;
  });
  return { __esModule: true, default: BarProbe };
});

const mockBarBody = { runs: 0 };

/**
 * The bar calls this hook once per render and nothing else does, so the count is how many times
 * the real bar body ran, whatever caused it: a prop, its own state, or a context it reads. The
 * probe above only sees props.
 */
jest.mock('~/hooks/Input/usePaletteEntries', () => {
  const actual = jest.requireActual('~/hooks/Input/usePaletteEntries');
  return {
    __esModule: true,
    ...actual,
    default: (...args: unknown[]) => {
      mockBarBody.runs += 1;
      return actual.default(...args);
    },
  };
});

const mockFormBody = { runs: 0 };

/**
 * The form calls this hook once per render and, in this tree, nothing else does, so the count is
 * how many times the form's own body ran: its props, its state, or any cache it subscribes to.
 */
jest.mock('~/hooks/Input/useAskAnswerMode', () => {
  const actual = jest.requireActual('~/hooks/Input/useAskAnswerMode');
  return {
    __esModule: true,
    ...actual,
    default: (...args: unknown[]) => {
      mockFormBody.runs += 1;
      return actual.default(...args);
    },
  };
});

const SAVED_CHAT = 'saved-chat';
const historyKey = [QueryKeys.messages, SAVED_CHAT];
const mockHistory = { renders: 0 };

/** Reads the whole history, so it renders for every write: proof that a write was delivered. */
function HistoryProbe() {
  useQuery<TMessage[]>(historyKey, { enabled: false }).data;
  mockHistory.renders += 1;
  return null;
}

function Harness({ conversationId }: { conversationId: string }) {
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
        endpoint: EModelEndpoint.openAI,
        model: 'gpt-4o',
        title: 'New Chat',
      }) as TConversation,
    [conversationId],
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
    [conversation, files, setFiles, isSubmitting, messageCache, conversationId],
  );

  return (
    <ChatFormProvider {...methods}>
      <ChatContext.Provider value={chatHelpers}>
        <TargetContext.Provider
          value={{
            ready: true,
            pending: false,
            failed: false,
            denied: false,
            missing: false,
            retry: () => {},
          }}
        >
          <ChatForm
            index={0}
            isLandingPage={false}
            footerBelow={false}
            centerFormOnLanding={false}
          />
        </TargetContext.Provider>
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

function renderComposer({
  conversationId = 'new',
  submitting = false,
}: { conversationId?: string; submitting?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  queryClient.setQueryData(startupConfigKey(true), startupConfig);
  queryClient.setQueryData(startupConfigKey(false), startupConfig);
  queryClient.setQueryData<TFile[]>([QueryKeys.files], []);
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });
  getDefaultStore().set(isSubmittingFamily(0), submitting);

  const view = render(
    <QueryClientProvider client={queryClient}>
      <HistoryProbe />
      <RecoilRoot>
        <SteerHostTestProvider>
          <Router>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <DndProvider backend={HTML5Backend}>
                <main>
                  <Harness conversationId={conversationId} />
                </main>
              </DndProvider>
            </AuthContextProvider>
          </Router>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

/** Names of the props whose identity differs between two renders of the bar. */
function changedProps(previous: BarProps, next: BarProps): string[] {
  const keys = Object.keys(next) as Array<keyof BarProps>;
  return keys.filter((key) => !Object.is(previous[key], next[key]));
}

/** For each render of the bar after the first `count`, the props that changed to cause it. */
function rendersAfter(count: number): string[][] {
  return mockBarRenders
    .slice(count)
    .map((props, offset) => changedProps(mockBarRenders[count + offset - 1], props));
}

beforeEach(() => {
  localStorage.clear();
  mockBarRenders.length = 0;
  mockBarBody.runs = 0;
  mockFormBody.runs = 0;
  mockHistory.renders = 0;
});

afterEach(() => {
  getDefaultStore().set(filesFamily(0), new Map());
  getDefaultStore().set(isSubmittingFamily(0), false);
});

describe('ChatForm action bar', () => {
  test.each([
    { name: 'a new chat', conversationId: 'new', submitting: false },
    { name: 'a saved chat', conversationId: 'saved-chat', submitting: false },
    { name: 'a saved chat with a run in flight', conversationId: 'saved-chat', submitting: true },
  ])(
    'does not re-render while the draft is typed in $name',
    async (scenario) => {
      renderComposer(scenario);
      const textarea = await screen.findByTestId('text-input');
      await userEvent.click(textarea);
      const rendersBefore = mockBarRenders.length;
      const runsBefore = mockBarBody.runs;
      /* A probe or spy that never fires would pass for the wrong reason. */
      expect(rendersBefore).toBeGreaterThan(0);
      expect(runsBefore).toBeGreaterThan(0);

      await userEvent.keyboard('hello');

      expect(textarea).toHaveValue('hello');
      expect(rendersAfter(rendersBefore)).toEqual([]);
      expect(mockBarBody.runs).toBe(runsBefore);
    },
    20000,
  );

  test.each([
    { name: 'a new chat', conversationId: 'new', submitting: false },
    { name: 'a saved chat with a run in flight', conversationId: 'saved-chat', submitting: true },
  ])(
    'the form body does not re-run while the draft is typed in $name',
    async (scenario) => {
      renderComposer(scenario);
      const textarea = await screen.findByTestId('text-input');
      await userEvent.click(textarea);
      await userEvent.keyboard('h');
      const runsBefore = mockFormBody.runs;
      expect(runsBefore).toBeGreaterThan(0);

      await userEvent.keyboard('ello');

      expect(textarea).toHaveValue('hello');
      expect(mockFormBody.runs).toBe(runsBefore);
    },
    20000,
  );

  test('send follows the draft', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    expect(await screen.findByTestId('send-button')).toBeDisabled();

    await userEvent.type(textarea, 'hi');
    expect(screen.getByTestId('send-button')).toBeEnabled();

    await userEvent.clear(textarea);
    expect(screen.getByTestId('send-button')).toBeDisabled();

    await userEvent.type(textarea, '   ');
    expect(screen.getByTestId('send-button')).toBeDisabled();
  }, 20000);

  test('the during-run send follows the draft while a run is in flight', async () => {
    renderComposer({ conversationId: 'saved-chat', submitting: true });
    const textarea = await screen.findByTestId('text-input');
    expect(screen.queryByTestId('during-run-send-button')).not.toBeInTheDocument();

    await userEvent.type(textarea, 'later');
    expect(await screen.findByTestId('during-run-send-button')).toBeEnabled();

    await userEvent.clear(textarea);
    expect(screen.queryByTestId('during-run-send-button')).not.toBeInTheDocument();
  }, 20000);
});

describe('ChatForm while a reply streams', () => {
  const turn = (text: string): TMessage[] =>
    [
      {
        messageId: 'user-1',
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        conversationId: SAVED_CHAT,
        isCreatedByUser: true,
        text: 'question',
      },
      {
        messageId: 'reply-1',
        parentMessageId: 'user-1',
        conversationId: SAVED_CHAT,
        isCreatedByUser: false,
        text,
        content: [{ type: 'text', text }],
      },
    ] as TMessage[];

  /** Every streamed delta is a write to the history the form sends from. The form reads where
   *  the reply sits and whether the run has paused, neither of which a delta moves, so it has
   *  nothing to render for one; it used to render for each, and re-measure its textarea. */
  test('does not re-render for a delta', async () => {
    const { queryClient } = renderComposer({ conversationId: SAVED_CHAT, submitting: true });
    await screen.findByTestId('text-input');
    act(() => {
      queryClient.setQueryData(historyKey, turn(''));
    });
    await waitFor(() => expect(mockHistory.renders).toBeGreaterThan(1));

    const formBefore = mockFormBody.runs;
    const barBefore = mockBarBody.runs;
    expect(formBefore).toBeGreaterThan(0);

    for (const text of ['The', 'The answer', 'The answer is']) {
      const delivered = mockHistory.renders;
      act(() => {
        queryClient.setQueryData(historyKey, turn(text));
      });
      await waitFor(() => expect(mockHistory.renders).toBeGreaterThan(delivered));
    }

    expect(mockFormBody.runs).toBe(formBefore);
    expect(mockBarBody.runs).toBe(barBefore);
  }, 20000);
});
