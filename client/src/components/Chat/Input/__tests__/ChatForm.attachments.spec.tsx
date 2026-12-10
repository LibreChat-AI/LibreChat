import React, { Profiler, useMemo, useState } from 'react';
import { filesFamily, isSubmittingFamily, resetSubmitting } from '@librechat/chat/react';
import '@testing-library/jest-dom';
import axios from 'axios';
import { DndProvider } from 'react-dnd';
import { useForm } from 'react-hook-form';
import { getDefaultStore, useAtom } from 'jotai';
import { RecoilRoot, useRecoilState } from 'recoil';
import userEvent from '@testing-library/user-event';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { BrowserRouter as Router } from 'react-router-dom';
import { FileContainer } from '@librechat/chat/components';
import { pendingQuotesByConvoId } from '@librechat/chat/react';
import { act, render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import { QueryKeys, FileSources, MutationKeys, EModelEndpoint } from 'librechat-data-provider';
import {
  QueryClient,
  MutationObserver,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import type { TMessage, TFile, TFileUpload, TConversation } from 'librechat-data-provider';
import type { ChatFormValues, TAskFunction } from '~/common';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { createMessageCache } from '~/Providers/ChatHostContext';
import { getDraft, getPendingDraftId, setDraft } from '~/utils';
import { ChatContext, ChatFormProvider } from '~/Providers';
import { TargetContext } from '~/Providers/TargetContext';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { SteerHostTestProvider } from 'test/steerHost';
import { startupConfigKey } from '~/data-provider';
import ChatForm from '../ChatForm';
import store from '~/store';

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

const mockUpload = jest.fn();
const mockAsk = jest.fn();

// Production keeps `t` stable between language changes; the global test double does not.
jest.mock('@librechat/chat/components', () => {
  const actual = jest.requireActual('@librechat/chat/components');
  return { ...actual, FileContainer: jest.fn(actual.FileContainer) };
});

jest.mock('react-i18next', () => {
  const actual = jest.requireActual<typeof import('react-i18next')>('react-i18next');
  const t = (key: TranslationKeys, options?: import('i18next').TOptions) =>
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

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      uploadImage: (...args: unknown[]) => mockUpload(...args),
      uploadFile: (...args: unknown[]) => mockUpload(...args),
    },
  };
});

const conversation = {
  conversationId: 'new',
  endpoint: EModelEndpoint.openAI,
  model: 'gpt-4o',
  title: 'New Chat',
} as TConversation;

const uploadResponse = {
  message: 'File uploaded',
  file_id: 'server-file-id',
  temp_file_id: 'temp-file-id',
  filename: 'cat.png',
  filepath: '/images/cat.png',
  type: 'image/png',
  bytes: 2048,
  height: 100,
  width: 100,
  source: FileSources.local,
  embedded: false,
} as unknown as TFileUpload;

/** jsdom never decodes images; `decodes` mirrors a browser that can or cannot. */
let decodes = true;

class StubImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  width = 100;
  height = 100;
  set src(_value: string) {
    setTimeout(() => (decodes ? this.onload?.() : this.onerror?.()), 0);
  }
}

let commits = 0;

function Harness() {
  const queryClient = useQueryClient();
  const messageCache = useMemo(() => createMessageCache(queryClient), [queryClient]);
  const [files, setFiles] = useAtom(filesFamily(0));
  const [isSubmitting, setIsSubmitting] = useAtom(isSubmittingFamily(0));
  /* ChatView owns this read and passes it in; the harness stands in for it. */
  const [speechSettingsInitialized] = useRecoilState(store.speechSettingsInitialized);
  const [, setFilesLoading] = useState(false);
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });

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
          messageCache.read(targetConversationId ?? conversation.conversationId ?? ''),
        messagesKey: conversation.conversationId ?? '',
        latestMessageId: undefined,
        latestMessageDepth: undefined,
        subscribeMessages: (onChange: () => void) =>
          messageCache.subscribe(conversation.conversationId ?? '', onChange),
        getMessagesRevision: () => messageCache.revision(conversation.conversationId ?? ''),
        useLiveAttachments: () => ({}),
        getMappingOptions: () => ({}),
        feedbackEnabled: false,
        setMessages: (messages: TMessage[]) =>
          messageCache.write(conversation.conversationId ?? '', messages),
        ask: (...args: Parameters<TAskFunction>) => {
          const result = mockAsk(...args);
          if (result !== false) {
            setIsSubmitting(true);
          }
          return result;
        },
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
    [files, setFiles, isSubmitting, setIsSubmitting, messageCache],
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
          <Profiler id="composer" onRender={() => (commits += 1)}>
            <ChatForm
              index={0}
              isLandingPage={false}
              speechSettingsInitialized={speechSettingsInitialized}
              footerBelow={false}
              centerFormOnLanding={false}
            />
          </Profiler>
        </TargetContext.Provider>
      </ChatContext.Provider>
    </ChatFormProvider>
  );
}

function renderComposer({
  submitting = false,
  quotes = [],
  speechSettingsInitialized = false,
}: { submitting?: boolean; quotes?: string[]; speechSettingsInitialized?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  /* These interaction tests exercise the destination menu. Unified-mode control
   * behavior has its own focused coverage, so opt this harness into the legacy menu
   * instead of depending on the product default. */
  queryClient.setQueryData([QueryKeys.fileConfig], {
    endpoints: { default: { legacyFileUploadUX: true } },
  });
  queryClient.setQueryData(startupConfigKey(true), startupConfig);
  queryClient.setQueryData(startupConfigKey(false), startupConfig);
  queryClient.setQueryData<TFile[]>([QueryKeys.files], []);
  queryClient.setQueryData([QueryKeys.endpoints], { [EModelEndpoint.openAI]: { order: 0 } });

  getDefaultStore().set(pendingQuotesByConvoId(conversation.conversationId ?? ''), quotes);
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot
        initializeState={({ set }) => {
          getDefaultStore().set(isSubmittingFamily(0), submitting);
          set(store.speechSettingsInitialized, speechSettingsInitialized);
        }}
      >
        <SteerHostTestProvider>
          <Router>
            <AuthContextProvider authConfig={{ loginRedirect: '', test: true }}>
              <DndProvider backend={HTML5Backend}>
                <main>
                  <Harness />
                </main>
              </DndProvider>
            </AuthContextProvider>
          </Router>
        </SteerHostTestProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient };
}

const sendButton = () => screen.getByTestId('send-button');
const attach = (container: HTMLElement, file: File) =>
  userEvent.upload(container.querySelector('input[type="file"]') as HTMLInputElement, file);
const image = () => new File(['image-bytes'], 'cat.png', { type: 'image/png' });

afterEach(() => {
  resetSubmitting(getDefaultStore());
  getDefaultStore().set(filesFamily(0), new Map());
});

describe('ChatForm attachments', () => {
  beforeEach(() => {
    localStorage.clear();
    decodes = true;
    commits = 0;
    global.URL.createObjectURL = jest.fn(() => 'blob:preview');
    global.URL.revokeObjectURL = jest.fn();
    (global as unknown as { Image: unknown }).Image = StubImage;
    mockUpload.mockReset();
    mockAsk.mockReset();
    /** The server echoes the id the client sent back as `temp_file_id`. */
    mockUpload.mockImplementation((body: FormData) =>
      Promise.resolve({ ...uploadResponse, temp_file_id: body.get('file_id') as string }),
    );
  });

  test('keeps the mic disabled until speech settings hydrate', async () => {
    /** The mic is also disabled in a browser with no recognizer, which jsdom is. */
    Object.defineProperty(window, 'webkitSpeechRecognition', {
      configurable: true,
      value: function Recognition() {},
    });
    const pending = renderComposer({ speechSettingsInitialized: false });
    const micName = 'Use microphone';

    expect(await screen.findByRole('button', { name: micName })).toBeDisabled();

    pending.unmount();
    renderComposer({ speechSettingsInitialized: true });

    expect(await screen.findByRole('button', { name: micName })).toBeEnabled();
    delete (window as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
  }, 20000);

  test('re-enables send once an attachment finishes uploading', async () => {
    const { container } = renderComposer();

    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'hi');
    expect(sendButton()).toBeEnabled();

    await attach(container, image());
    await waitFor(() => expect(mockUpload).toHaveBeenCalled());

    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(textarea).toHaveValue('hi');
  }, 20000);

  test('does not steal focus when clicking the nested attachment icon', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    const trigger = screen.getByTestId('composer-palette-button');
    expect(trigger).toBeEnabled();
    const icon = trigger.querySelector('svg');
    expect(icon).not.toBeNull();
    const focus = jest.spyOn(textarea, 'focus');

    await userEvent.click(icon as SVGElement);

    expect(focus).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: 'Attach and tools' })).toBeInTheDocument();
  }, 20000);

  test('closes an open menu when the textarea is clicked', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    await userEvent.click(screen.getByTestId('composer-palette-button'));
    expect(await screen.findByRole('dialog', { name: 'Attach and tools' })).toBeInTheDocument();

    await userEvent.click(textarea);

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Attach and tools' })).not.toBeInTheDocument(),
    );
    expect(textarea).toHaveFocus();
  }, 20000);

  test('does not restore an older fragment of the sent message while the run starts', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    const message = 'i would like to learn how to use it for a demo or is it too early days';
    await userEvent.type(textarea, message);
    setDraft({ id: getPendingDraftId(), value: 'i would like to learn how to use it for a dem' });

    await userEvent.click(sendButton());

    await waitFor(() =>
      expect(mockAsk).toHaveBeenCalledWith(
        expect.objectContaining({ text: message }),
        expect.anything(),
      ),
    );
    expect(textarea).toHaveValue('');
    expect(getDraft(getPendingDraftId())).toBe('');

    await userEvent.type(textarea, 'a different follow-up');
    await waitFor(() => expect(getDraft(getPendingDraftId())).toBe('a different follow-up'));
  }, 20000);

  test('keeps the draft intact when the normal send is refused', async () => {
    mockAsk.mockReturnValue(false);
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'not sent');
    setDraft({ id: getPendingDraftId(), value: 'earlier follow-up' });

    await userEvent.click(sendButton());

    await waitFor(() => expect(mockAsk).toHaveBeenCalled());
    expect(textarea).toHaveValue('not sent');
    expect(getDraft(getPendingDraftId())).toBe('earlier follow-up');
  }, 20000);

  test('still returns focus to the textarea after a plain control click', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'hi');
    expect(sendButton()).toBeEnabled();

    await userEvent.click(sendButton());

    expect(textarea).toHaveFocus();
  }, 20000);

  test('returns focus to the textarea after a during-run hovercard action', async () => {
    renderComposer({ submitting: true });
    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'later');
    /** Ariakit shows a hovercard only after the pointer has travelled, and a
     *  keydown resets that, so the hover needs real screen-coordinate movement. */
    const anchor = await screen.findByTestId('during-run-send-button');
    fireEvent.mouseMove(anchor, { screenX: 10, screenY: 10 });
    fireEvent.mouseMove(anchor, { screenX: 20, screenY: 20 });
    const hovercard = await screen.findByRole('dialog');
    const queue = within(hovercard).getByRole('button', { name: /^Queue\b/ });
    expect(queue).toBeEnabled();

    await userEvent.click(queue);

    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(textarea).toHaveFocus();
  }, 20000);

  test('returns focus to the textarea after the primary during-run submit', async () => {
    renderComposer({ submitting: true });
    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'later');

    await userEvent.click(await screen.findByTestId('during-run-send-button'));

    await waitFor(() => expect(textarea).toHaveValue(''));
    expect(textarea).toHaveFocus();
  }, 20000);

  test('returns focus to the textarea when the last quote is removed', async () => {
    renderComposer({ quotes: ['alpha'] });
    const textarea = await screen.findByTestId('text-input');

    await userEvent.click(screen.getByRole('button', { name: 'Remove quote' }));

    await waitFor(() => expect(screen.queryAllByTestId('composer-chip-quote')).toHaveLength(0));
    expect(textarea).toHaveFocus();
  }, 20000);

  test('moves focus to the remaining quote when one of two is removed', async () => {
    renderComposer({ quotes: ['alpha', 'beta'] });
    await screen.findByTestId('text-input');
    const firstChip = () => screen.getAllByTestId('composer-chip-quote')[0];

    await userEvent.click(within(firstChip()).getByRole('button', { name: 'Remove quote' }));

    await waitFor(() => expect(screen.getAllByTestId('composer-chip-quote')).toHaveLength(1));
    expect(screen.getByText('beta')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('composer-chip-quote')).getByRole('button', {
        name: 'Remove quote',
      }),
    ).toHaveFocus();
  }, 20000);

  test('keeps focus inside the popup when removing a quote leaves several', async () => {
    renderComposer({ quotes: ['alpha', 'beta', 'gamma'] });
    await screen.findByTestId('text-input');
    const firstChip = () => screen.getAllByTestId('composer-chip-quote')[0];

    await userEvent.click(within(firstChip()).getByRole('button', { name: 'Remove quote' }));

    await waitFor(() => expect(screen.getAllByTestId('composer-chip-quote')).toHaveLength(2));
    expect(
      within(screen.getAllByTestId('composer-chip-quote')[0]).getByRole('button', {
        name: 'Remove quote',
      }),
    ).toHaveFocus();
  }, 20000);

  test('does not raise the keyboard when a quote removal collapses the popup on touch', async () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = jest.fn().mockReturnValue({
      matches: true,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }) as unknown as typeof matchMedia;
    try {
      renderComposer({ quotes: ['alpha', 'beta'] });
      const textarea = await screen.findByTestId('text-input');
      const firstChip = () => screen.getAllByTestId('composer-chip-quote')[0];

      await userEvent.click(within(firstChip()).getByRole('button', { name: 'Remove quote' }));

      await waitFor(() => expect(screen.getAllByTestId('composer-chip-quote')).toHaveLength(1));
      expect(textarea).not.toHaveFocus();
    } finally {
      window.matchMedia = matchMedia;
    }
  }, 20000);

  test('focuses the textarea when clicking empty composer space', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    const surface = screen.getByTestId('composer-surface');
    const focus = jest.spyOn(textarea, 'focus');

    fireEvent.click(surface);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(textarea).toHaveFocus();
  }, 20000);

  test('holds a send while a file switched off in the session rail is still being saved', async () => {
    const { queryClient } = renderComposer();
    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'next question');
    await waitFor(() => expect(sendButton()).toBeEnabled());

    type Saved = { excludedFiles: string[] };
    type Change = { conversationId: string; fileIds: string[]; excluded: boolean };
    const deferred = () => {
      let resolve!: (value: Saved) => void;
      const promise = new Promise<Saved>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    };
    const saves = [deferred(), deferred()];
    let started = 0;
    const write = new MutationObserver<Saved, unknown, Change>(queryClient, {
      mutationKey: [MutationKeys.setFileExclusion],
      mutationFn: () => saves[started++].promise,
    });
    const change = (conversationId: string): Change => ({
      conversationId,
      fileIds: ['f'],
      excluded: true,
    });

    /** Another conversation's save is not this one's to wait for. */
    act(() => void write.mutate(change('some-other-conversation')));
    await waitFor(() => expect(queryClient.isMutating()).toBe(1));
    expect(sendButton()).toBeEnabled();
    await act(async () => saves[0].resolve({ excludedFiles: ['f'] }));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));

    act(() => void write.mutate(change(conversation.conversationId ?? '')));
    await waitFor(() => expect(sendButton()).toBeDisabled());

    await act(async () => saves[1].resolve({ excludedFiles: ['f'] }));
    await waitFor(() => expect(sendButton()).toBeEnabled());
  }, 20000);

  test('enables send for an attachment with no composer text', async () => {
    const { container } = renderComposer();
    await screen.findByTestId('text-input');
    expect(sendButton()).toBeDisabled();

    await attach(container, image());
    await waitFor(() => expect(mockUpload).toHaveBeenCalled());

    await waitFor(() => expect(sendButton()).toBeEnabled());
  }, 20000);

  /**
   * The upload only starts once the browser has decoded the image. A decode it
   * refuses used to leave the attachment below `progress: 1`, which reads as
   * "still uploading" and disabled the send button for the rest of the session.
   */
  test('drops an image the browser cannot decode instead of disabling send', async () => {
    decodes = false;
    const { container } = renderComposer();

    const textarea = await screen.findByTestId('text-input');
    await userEvent.type(textarea, 'hi');

    await attach(container, image());
    await waitFor(() => expect(screen.queryByLabelText('Remove file')).not.toBeInTheDocument());

    expect(mockUpload).not.toHaveBeenCalled();
    expect(sendButton()).toBeEnabled();
    expect(textarea).toHaveValue('hi');
  }, 20000);

  test('does not redraw an attached document on each keystroke', async () => {
    mockUpload.mockImplementation((body: FormData) =>
      Promise.resolve({
        ...uploadResponse,
        filename: 'report.pdf',
        type: 'application/pdf',
        temp_file_id: body.get('file_id') as string,
      }),
    );
    const { container } = renderComposer();
    await attach(container, new File(['document'], 'report.pdf', { type: 'application/pdf' }));
    expect(await screen.findByRole('button', { name: 'report.pdf' })).toBeVisible();
    const textarea = screen.getByTestId('text-input');
    await userEvent.click(textarea);
    const preview = jest.mocked(FileContainer);
    preview.mockClear();

    await userEvent.type(textarea, 'read this document');

    // Allow the upload cache to reconcile once, not once per keystroke.
    expect(preview.mock.calls.length).toBeLessThanOrEqual(1);
    await userEvent.click(sendButton());
    expect(mockAsk).toHaveBeenCalledWith({ text: 'read this document' }, expect.any(Object));
    expect(textarea).toHaveValue('');
  });

  /**
   * The composer is the app's busiest surface: every keystroke already re-renders
   * it for the row count and the send button's enabled state, so anything that
   * multiplies that work per character is a regression worth failing on. The
   * measured cost is ~2.5 commits per character (react-scan reports one ChatForm
   * render per keystroke in a real browser); the bound leaves headroom for jsdom
   * scheduling without tolerating a doubling.
   */
  test('keeps typing render-bounded', async () => {
    renderComposer();
    const textarea = await screen.findByTestId('text-input');
    await waitFor(() => expect(sendButton()).toBeInTheDocument());

    commits = 0;
    await userEvent.type(textarea, 'hello there');

    expect(commits).toBeLessThanOrEqual('hello there'.length * 3);
  }, 20000);
});
