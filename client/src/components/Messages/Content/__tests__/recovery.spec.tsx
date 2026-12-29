import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { getDefaultStore, useAtomValue } from 'jotai';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Constants, ContentTypes, ForkOptions, dataService } from 'librechat-data-provider';
import {
  getReasoningStateKey,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingComposerTextByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { MessagesViewContextValue } from '~/Providers/MessagesViewContext';
import type { ChatContract } from '~/hooks/Chat/contract';
import {
  MessagesViewContext,
  MessagesSubmittingContext,
  MessagesOperationsContext,
} from '~/Providers/MessagesViewContext';
import { MessageContext } from '~/Providers/MessageContext';
import AttachmentRecoveryActions from '../Error/recovery';
import translation from '~/locales/en/translation.json';
import { ChatContext } from '~/Providers/ChatContext';

const catalog = translation as Record<string, string>;

const mockNavigateToConvo = jest.fn();
const mockShowToast = jest.fn();
const mockForkMutate = jest.fn();
let mockForkOptions: {
  onSuccess?: (data: { conversation: TConversation; messages: TMessage[] }) => void;
} = {};

/** A copy of the request layer, so a test can answer the requests the real hooks make. */
jest.mock('librechat-data-provider', () => {
  const actual =
    jest.requireActual<typeof import('librechat-data-provider')>('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) =>
    (jest.requireActual('~/locales/en/translation.json') as Record<string, string>)[key] ?? key,
  useNavigateToConvo: () => ({ navigateToConvo: mockNavigateToConvo }),
}));

jest.mock('~/hooks/Conversations/useGetAddedConvo', () => ({
  __esModule: true,
  default: () => () => null,
}));

jest.mock('~/data-provider', () => ({
  useForkConvoMutation: (options: typeof mockForkOptions) => {
    mockForkOptions = options;
    return { mutate: mockForkMutate, isLoading: false };
  },
  /** The left-out list runs on its real hooks; only the requests behind them are replaced. */
  ...jest.requireActual('~/data-provider/FileExclusion'),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

const screenshot = { file_id: 'screenshot', filename: 'screenshot.png', type: 'image/png' };

const user = (messageId: string, parentMessageId: string, fields: Partial<TMessage> = {}) =>
  ({
    messageId,
    parentMessageId,
    conversationId: 'convo',
    isCreatedByUser: true,
    text: `question ${messageId}`,
    ...fields,
  }) as TMessage;

const answer = (messageId: string, parentMessageId: string, fields: Partial<TMessage> = {}) =>
  ({
    messageId,
    parentMessageId,
    conversationId: 'convo',
    isCreatedByUser: false,
    text: `answer ${messageId}`,
    ...fields,
  }) as TMessage;

/** Reads what the forked conversation's composer was handed. */
let composerHandoff: { text?: string; quotes: string[]; skills: string[] } | undefined;
function ComposerProbe() {
  composerHandoff = {
    text: useAtomValue(pendingComposerTextByConvoId('forked')),
    quotes: useAtomValue(pendingQuotesByConvoId('forked')),
    skills: useAtomValue(pendingManualSkillsByConvoId('forked')),
  };
  return null;
}

const uploadErrorText = 'Error uploading code environment file: 429';

function renderRecovery({
  messages,
  messageId = 'a2',
  partIndex,
  failedTurn,
  text = uploadErrorText,
  inChat = true,
  readOnly = false,
  isSubmitting = false,
  ask = jest.fn(() => true),
  endpoint = 'agents',
}: {
  messages: TMessage[];
  messageId?: string;
  partIndex?: number;
  failedTurn?: TMessage;
  text?: string;
  inChat?: boolean;
  readOnly?: boolean;
  isSubmitting?: boolean;
  ask?: jest.Mock;
  endpoint?: string;
}) {
  const conversation = { conversationId: 'convo', endpoint } as TConversation;
  const operations = {
    ask,
    regenerate: jest.fn(),
    handleContinue: jest.fn(),
    getMessages: () => messages,
    setMessages: jest.fn(),
  } as unknown as MessagesViewContextValue;
  const view = {
    ...operations,
    conversation,
    conversationId: 'convo',
    readOnly,
    isSubmitting,
  } as MessagesViewContextValue;
  const content = (
    <MessagesOperationsContext.Provider value={operations}>
      <MessagesSubmittingContext.Provider value={isSubmitting}>
        <MessagesViewContext.Provider value={view}>
          <MessageContext.Provider
            value={{ messageId, partIndex, isExpanded: true, conversationId: 'convo' }}
          >
            <AttachmentRecoveryActions text={text} failedTurn={failedTurn} />
          </MessageContext.Provider>
        </MessagesViewContext.Provider>
      </MessagesSubmittingContext.Provider>
    </MessagesOperationsContext.Provider>
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <ComposerProbe />
        {inChat ? (
          <ChatContext.Provider value={{ conversation } as unknown as ChatContract}>
            {content}
          </ChatContext.Provider>
        ) : (
          content
        )}
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { ask };
}

const retryFixture = () => [
  user('u1', Constants.NO_PARENT),
  answer('a1', 'u1'),
  user('u2', 'a1', {
    files: [screenshot],
    manualSkills: ['charts'],
    quotes: ['quoted line'],
  }),
  answer('a2', 'u2', { error: true }),
];

const branchFixture = () => [
  user('u1', Constants.NO_PARENT, { files: [screenshot] }),
  answer('a1', 'u1'),
  user('u2', 'a1', {
    files: [screenshot],
    quotes: ['quoted line'],
    manualSkills: ['charts'],
    reasoningOverride: { key: 'reasoning_effort', value: 'high' } as TMessage['reasoningOverride'],
  }),
  answer('a2', 'u2', { error: true }),
];

describe('AttachmentRecoveryActions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    composerHandoff = undefined;
    getDefaultStore().set(pendingComposerTextByConvoId('forked'), undefined);
    getDefaultStore().set(pendingQuotesByConvoId('forked'), []);
    getDefaultStore().set(pendingManualSkillsByConvoId('forked'), []);
  });

  it('retries the failed turn as a new version without any files', async () => {
    const messages = retryFixture();
    const { ask } = renderRecovery({ messages });

    expect(screen.getByText(catalog.com_error_attachments_cause, { exact: false })).toBeTruthy();
    expect(screen.queryByRole('button', { name: catalog.com_ui_branch_without_files })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: catalog.com_ui_retry_without_files }));

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(
      { text: 'question u2', parentMessageId: 'a1', conversationId: 'convo' },
      expect.objectContaining({
        overrideFiles: [],
        overrideManualSkills: ['charts'],
        overrideQuotes: ['quoted line'],
        overrideReasoning: null,
      }),
    );
    expect(ask.mock.calls[0][1]).not.toHaveProperty('isRegenerate');
  });

  it('branches into a copy without files that ends before the failed turn', async () => {
    renderRecovery({ messages: branchFixture() });

    expect(
      screen.getByText(catalog.com_error_attachments_both_info, { exact: false }),
    ).toBeTruthy();
    await userEvent.click(
      screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
    );

    expect(mockForkMutate).toHaveBeenCalledWith({
      conversationId: 'convo',
      messageId: 'a1',
      option: ForkOptions.DIRECT_PATH,
      excludeFiles: true,
    });

    const forked = { conversationId: 'forked' } as TConversation;
    const copied = [user('c1', Constants.NO_PARENT), answer('c2', 'c1')];
    act(() => mockForkOptions.onSuccess?.({ conversation: forked, messages: copied }));

    /** Everything the failed turn carried except its files reaches the copy's composer. */
    expect(composerHandoff).toEqual({
      text: 'question u2',
      quotes: ['quoted line'],
      skills: ['charts'],
    });
    expect(
      getDefaultStore().get(pendingReasoningOverrideFamily(getReasoningStateKey('forked', 0))),
    ).toEqual({ key: 'reasoning_effort', value: 'high' });
    expect(mockNavigateToConvo).toHaveBeenCalledWith(forked);
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: catalog.com_ui_branch_without_files_draft }),
    );
  });

  it('hands no words about a selected area to a copy that cannot carry the area', async () => {
    const messages = branchFixture();
    messages[2] = {
      ...messages[2],
      imageEdit: {
        file_id: 'screenshot',
        shapes: [{ type: 'rect', x: 0, y: 0, width: 0.5, height: 0.5 }],
      },
    };
    renderRecovery({ messages });
    await userEvent.click(
      screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
    );

    const forked = { conversationId: 'forked' } as TConversation;
    const copied = [user('c1', Constants.NO_PARENT), answer('c2', 'c1')];
    act(() => mockForkOptions.onSuccess?.({ conversation: forked, messages: copied }));

    expect(composerHandoff?.text).toBeUndefined();
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: catalog.com_ui_branch_without_files_done }),
    );
  });

  describe('when earlier messages carry other files', () => {
    const diagram = { file_id: 'diagram', filename: 'diagram.png', type: 'image/png' };
    const report = { file_id: 'report', filename: 'report.pdf', type: 'application/pdf' };
    const olderFixture = () => [
      user('u0', Constants.NO_PARENT, { files: [report] }),
      answer('a0', 'u0', {
        attachments: [{ file_id: 'chart', filename: 'chart.png' }] as TMessage['attachments'],
      }),
      user('u1', 'a0', { files: [diagram, screenshot] }),
      answer('a1', 'u1'),
      user('u2', 'a1', { files: [screenshot], quotes: ['quoted line'] }),
      answer('a2', 'u2', { error: true }),
    ];
    const tooLarge =
      'This turn exceeds the configured total attachment size limit (30 > 20). Remove some attachments or use smaller files and try again.';

    type Excluded = { excludedFiles: string[] };
    let getFileExclusion: jest.SpyInstance;
    let setFileExclusion: jest.SpyInstance;
    const olderButton = () =>
      screen.queryByRole('button', { name: catalog.com_ui_retry_without_older_files });
    /** The card has read the stored list once the request for it has been answered. */
    const listRead = () => waitFor(() => expect(getFileExclusion).toHaveBeenCalledWith('convo'));

    beforeEach(() => {
      getFileExclusion = jest
        .spyOn(dataService, 'getFileExclusion')
        .mockResolvedValue({ excludedFiles: [] });
      setFileExclusion = jest.spyOn(dataService, 'setFileExclusion');
    });
    afterEach(() => {
      getFileExclusion.mockRestore();
      setFileExclusion.mockRestore();
    });

    it('first offers to leave the older files out and send the turn again with its own', async () => {
      let saved!: (value: Excluded) => void;
      setFileExclusion.mockImplementation(() => new Promise((resolve) => (saved = resolve)));
      const { ask } = renderRecovery({ messages: olderFixture(), text: tooLarge });
      await listRead();

      expect(
        screen.getByText(catalog.com_error_attachments_older_info, { exact: false }),
      ).toBeTruthy();
      const [first] = screen.getAllByRole('button');
      expect(first).toHaveAccessibleName(catalog.com_ui_retry_without_older_files);
      await userEvent.click(first);

      /** Every earlier file on the branch except the one the failed turn carries itself. */
      expect(setFileExclusion).toHaveBeenCalledTimes(1);
      expect(setFileExclusion).toHaveBeenCalledWith('convo', {
        fileIds: ['diagram', 'chart', 'report'],
        excluded: true,
      });
      /** Nothing is sent, and nothing else can be started, until the list is saved. */
      expect(ask).not.toHaveBeenCalled();
      for (const button of screen.getAllByRole('button')) {
        expect(button).toBeDisabled();
      }

      await act(async () => saved({ excludedFiles: ['diagram', 'chart', 'report'] }));

      await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
      expect(ask).toHaveBeenCalledWith(
        { text: 'question u2', parentMessageId: 'a1', conversationId: 'convo' },
        expect.objectContaining({ overrideFiles: [screenshot], overrideQuotes: ['quoted line'] }),
      );
      /** With every older file left out, the same action is not offered a second time. */
      expect(olderButton()).toBeNull();
    });

    it('sends nothing again when the files could not be left out, says so, and offers it again', async () => {
      setFileExclusion.mockRejectedValue(new Error('offline'));
      const { ask } = renderRecovery({ messages: olderFixture(), text: tooLarge });
      await listRead();

      await userEvent.click(olderButton() as HTMLElement);

      await waitFor(() =>
        expect(mockShowToast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: catalog.com_ui_retry_without_older_files_error,
            status: 'error',
          }),
        ),
      );
      expect(ask).not.toHaveBeenCalled();
      await waitFor(() => expect(olderButton()).toBeEnabled());
    });

    it('keeps the other two ways out beside it', () => {
      renderRecovery({ messages: olderFixture(), text: tooLarge });

      expect(screen.getByRole('button', { name: catalog.com_ui_retry_without_files })).toBeTruthy();
      expect(
        screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
      ).toBeTruthy();
    });

    it('does not offer it for a turn with too many files of its own, and does not blame the conversation', () => {
      renderRecovery({
        messages: olderFixture(),
        text: 'This turn exceeds the configured attachment count limit (11 > 10). Remove some attachments or use smaller files and try again.',
      });

      expect(
        screen.queryByRole('button', { name: catalog.com_ui_retry_without_older_files }),
      ).toBeNull();
      expect(
        screen.getByText(catalog.com_error_attachments_count_cause, { exact: false }),
      ).toBeTruthy();
      expect(screen.queryByText(catalog.com_error_attachments_cause, { exact: false })).toBeNull();
    });

    it('leaves out only what is not left out already', async () => {
      getFileExclusion.mockResolvedValue({ excludedFiles: ['report'] });
      setFileExclusion.mockResolvedValue({ excludedFiles: ['report', 'diagram', 'chart'] });
      const { ask } = renderRecovery({ messages: olderFixture(), text: tooLarge });
      await listRead();
      await act(async () => {});

      await userEvent.click(olderButton() as HTMLElement);

      expect(setFileExclusion).toHaveBeenCalledWith('convo', {
        fileIds: ['diagram', 'chart'],
        excluded: true,
      });
      await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    });

    it('does not offer it again once every older file is already left out', async () => {
      getFileExclusion.mockResolvedValue({ excludedFiles: ['diagram', 'chart', 'report'] });
      renderRecovery({ messages: olderFixture(), text: tooLarge });

      await waitFor(() => expect(olderButton()).toBeNull());
      expect(screen.getByRole('button', { name: catalog.com_ui_retry_without_files })).toBeTruthy();
      expect(setFileExclusion).not.toHaveBeenCalled();
    });

    it('asks for the stored list only where the action could be offered', () => {
      renderRecovery({ messages: retryFixture() });

      expect(getFileExclusion).not.toHaveBeenCalled();
    });

    it('does not offer it when the only earlier file is one the failed turn carries too', () => {
      renderRecovery({ messages: branchFixture(), text: tooLarge });

      expect(
        screen.queryByRole('button', { name: catalog.com_ui_retry_without_older_files }),
      ).toBeNull();
      expect(
        screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
      ).toBeTruthy();
    });

    it('offers older-file and branch recovery for a held pre-start turn not in messages', async () => {
      setFileExclusion.mockResolvedValue({ excludedFiles: ['screenshot'] });
      const earlier = [
        user('u1', Constants.NO_PARENT, { files: [screenshot] }),
        answer('a1', 'u1'),
      ];
      const failedTurn = user('u2', 'a1', { text: 'Explain the report' });

      renderRecovery({
        messages: earlier,
        failedTurn,
        text: JSON.stringify({ type: 'resource_recovery_required' }),
      });
      await listRead();

      await userEvent.click(
        screen.getByRole('button', { name: catalog.com_ui_retry_without_older_files }),
      );
      expect(setFileExclusion).toHaveBeenCalledWith('convo', {
        fileIds: ['screenshot'],
        excluded: true,
      });
      expect(
        screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
      ).toBeTruthy();
    });
  });

  it('reports a copy that still has its files instead of announcing a recovery', async () => {
    renderRecovery({ messages: branchFixture() });
    await userEvent.click(
      screen.getByRole('button', { name: catalog.com_ui_branch_without_files }),
    );

    const forked = { conversationId: 'forked' } as TConversation;
    const copied = [user('c1', Constants.NO_PARENT, { files: [screenshot] }), answer('c2', 'c1')];
    act(() => mockForkOptions.onSuccess?.({ conversation: forked, messages: copied }));

    expect(mockNavigateToConvo).not.toHaveBeenCalled();
    expect(composerHandoff?.text).toBeUndefined();
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: catalog.com_ui_branch_without_files_unsupported,
        status: 'error',
      }),
    );
  });

  it('offers nothing in a read-only historical conversation', () => {
    renderRecovery({ messages: branchFixture(), endpoint: 'assistants' });

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers the actions without blaming files for an unrelated failure', () => {
    renderRecovery({ messages: retryFixture(), text: 'Model returned 500' });

    expect(screen.queryByText(catalog.com_error_attachments_cause, { exact: false })).toBeNull();
    expect(screen.getByText(catalog.com_error_attachments_retry_info)).toBeTruthy();
  });

  it('stays out of a failure with its own remedy', () => {
    renderRecovery({ messages: retryFixture(), text: JSON.stringify({ type: 'no_user_key' }) });

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders nothing when the branch carries no files', () => {
    const messages = [user('u1', Constants.NO_PARENT), answer('a2', 'u1', { error: true })];
    renderRecovery({ messages });

    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['outside a chat', { inChat: false }],
    ['in a read-only view', { readOnly: true }],
  ])('renders nothing %s', (_label, options) => {
    renderRecovery({ messages: retryFixture(), ...options });

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('disables the actions while a response is generating', () => {
    renderRecovery({ messages: branchFixture(), isSubmitting: true });

    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('shows the actions once, under the last error part of a row', () => {
    const messages = retryFixture();
    messages[3] = answer('a2', 'u2', {
      content: [
        { type: ContentTypes.ERROR, [ContentTypes.ERROR]: 'first' },
        { type: ContentTypes.TEXT, text: 'partial' },
        { type: ContentTypes.ERROR, [ContentTypes.ERROR]: uploadErrorText },
      ] as TMessage['content'],
    });

    renderRecovery({ messages, partIndex: 0 });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the actions under the last error part', () => {
    const messages = retryFixture();
    messages[3] = answer('a2', 'u2', {
      content: [
        { type: ContentTypes.ERROR, [ContentTypes.ERROR]: 'first' },
        { type: ContentTypes.ERROR, [ContentTypes.ERROR]: uploadErrorText },
      ] as TMessage['content'],
    });

    renderRecovery({ messages, partIndex: 1 });
    expect(screen.getByRole('button', { name: catalog.com_ui_retry_without_files })).toBeTruthy();
  });
});
