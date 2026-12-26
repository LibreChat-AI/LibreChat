/**
 * @jest-environment jsdom
 */
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { coveredByCompaction, EModelEndpoint } from 'librechat-data-provider';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { PropsWithChildren } from 'react';
import type { MessageAudioProps, MessagesHost } from '../../../react/messages/host';
import type { ChatContract } from '../../../react/chat/contract';
import {
  MessagesHostProvider,
  PlaygroundEditingContext,
  PlaygroundGapProvider,
} from '../../../react/messages/host';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { ChatContext } from '../../../react/chat/context';
import { initEnglish } from '../../../__fixtures__/i18n';
import HoverButtons from '../HoverButtons';

beforeAll(async () => {
  await initEnglish();
});

const conversation = {
  conversationId: 'convo-1',
  endpoint: EModelEndpoint.agents,
} as TConversation;

const question = {
  messageId: 'user-1',
  conversationId: 'convo-1',
  parentMessageId: null,
  isCreatedByUser: true,
  text: 'What is 2 + 2?',
} as TMessage;

const answer = {
  messageId: 'assistant-1',
  conversationId: 'convo-1',
  parentMessageId: 'user-1',
  isCreatedByUser: false,
  text: 'The answer is 4.',
} as TMessage;

function renderButtons(
  overrides: Partial<MessagesHost> = {},
  isSubmitting = false,
  readOnly = false,
  message = answer,
  displayed: typeof conversation & { messageDeletionLocked?: boolean } = conversation,
  wrapper?: React.ComponentType<PropsWithChildren>,
  isLast = true,
) {
  const chat = { index: 0, isSubmitting, readOnly } as ChatContract;
  return render(
    <ChatContext.Provider value={chat}>
      <MessagesHostProvider host={createMessagesHost(overrides)}>
        <HoverButtons
          index={0}
          isLast={isLast}
          isEditing={false}
          message={message}
          conversation={displayed}
          enterEdit={jest.fn()}
          regenerate={jest.fn()}
          handleContinue={jest.fn()}
          copyToClipboard={jest.fn()}
          getCanCopy={() => true}
          latestMessageId={answer.messageId}
        />
      </MessagesHostProvider>
    </ChatContext.Provider>,
    { wrapper },
  );
}

const openOptions = () => fireEvent.click(screen.getByRole('button', { name: 'More options' }));
const deleteItem = () => {
  openOptions();
  return screen.getByRole('menuitem', { name: 'Delete message' });
};

describe('HoverButtons', () => {
  it('protects the editor and refreshes generation controls after a parent role correction', () => {
    let rows = [question, answer];
    const getMessages = () => rows;
    let toggle: (active: boolean) => void;
    function Wrapper({ children }: PropsWithChildren) {
      const [active, setActive] = useState(false);
      toggle = setActive;
      return (
        <PlaygroundEditingContext.Provider value={active}>
          <PlaygroundGapProvider value={active ? () => null : undefined}>
            {children}
          </PlaygroundGapProvider>
        </PlaygroundEditingContext.Provider>
      );
    }
    renderButtons(
      { useGetMessages: () => getMessages, renderDeleteDialog: () => <div role="dialog" /> },
      false,
      false,
      answer,
      conversation,
      Wrapper,
    );
    const regenerate = () => screen.queryByTestId('regenerate-generation-button');
    expect(regenerate()).toBeEnabled();
    fireEvent.click(deleteItem());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => toggle(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    rows = [{ ...question, isCreatedByUser: false }, answer];
    act(() => toggle(false));
    expect(regenerate()).toBeNull();
    act(() => toggle(true));
    rows = [question, answer];
    act(() => toggle(false));
    expect(regenerate()).toBeEnabled();
    expect(deleteItem()).toBeEnabled();
  });

  it('offers delete in the row, behind the same confirmation, while playground is open', () => {
    const renderDeleteDialog = jest.fn(() => <div role="dialog" />);
    function Playground({ children }: PropsWithChildren) {
      return <PlaygroundGapProvider value={() => null}>{children}</PlaygroundGapProvider>;
    }
    renderButtons({ renderDeleteDialog }, false, false, answer, conversation, Playground);
    expect(screen.queryByRole('button', { name: 'More options' })).toBeNull();
    expect(renderDeleteDialog).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete message' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(renderDeleteDialog).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: answer.messageId, conversation }),
    );
  });

  it('hides the row delete while a playground draft is open', () => {
    function Editing({ children }: PropsWithChildren) {
      return (
        <PlaygroundEditingContext.Provider value={true}>
          <PlaygroundGapProvider value={() => null}>{children}</PlaygroundGapProvider>
        </PlaygroundEditingContext.Provider>
      );
    }
    renderButtons(
      { renderDeleteDialog: () => <div role="dialog" /> },
      false,
      false,
      answer,
      conversation,
      Editing,
    );
    expect(screen.queryByRole('button', { name: 'Delete message' })).toBeNull();
  });

  it('keeps row actions visible on earlier turns in playground, while normal chat keeps hover reveal', () => {
    function Playground({ children }: PropsWithChildren) {
      return <PlaygroundGapProvider value={() => null}>{children}</PlaygroundGapProvider>;
    }
    const { unmount } = renderButtons(
      { renderDeleteDialog: () => <div role="dialog" /> },
      false,
      false,
      question,
      conversation,
      Playground,
      false,
    );
    for (const name of ['Copy to clipboard', 'Edit', 'Delete message']) {
      expect(screen.getByRole('button', { name })).not.toHaveClass('no-touch:opacity-0');
    }
    unmount();

    renderButtons(
      { renderDeleteDialog: () => <div role="dialog" /> },
      false,
      false,
      question,
      conversation,
      undefined,
      false,
    );
    for (const name of ['Copy to clipboard', 'Edit', 'More options']) {
      expect(screen.getByRole('button', { name })).toHaveClass('no-touch:opacity-0');
    }
  });

  it('disables a summarized ancestor but allows a later turn on the path', () => {
    const checkpoint = { ...answer, summary: 'Saved context' };
    const later = { ...question, parentMessageId: answer.messageId, messageId: 'later' };
    const rows = [question, checkpoint, later];
    const options = {
      renderDeleteDialog: jest.fn(() => null),
      useIsCompactionCovered: (_conversation: string | null | undefined, id: string) =>
        coveredByCompaction(rows).has(id),
    };
    const { unmount } = renderButtons(options, false, false, question);
    const locked = deleteItem();
    expect(locked).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(locked);
    expect(options.renderDeleteDialog).not.toHaveBeenCalled();
    unmount();
    renderButtons(options, false, false, later);
    fireEvent.click(deleteItem());
    expect(options.renderDeleteDialog).toHaveBeenCalled();
  });

  it('disables a mounted toolbar when a saved summary arrives', () => {
    let update: (rows: TMessage[]) => void;
    renderButtons(
      {
        renderDeleteDialog: () => <div role="dialog" />,
        useIsCompactionCovered: (_conversation, id) => {
          const [rows, setRows] = useState([question, answer]);
          update = setRows;
          return coveredByCompaction(rows).has(id);
        },
      },
      false,
      false,
      question,
    );
    const action = deleteItem();
    fireEvent.click(action);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const checkpoint = { ...answer, hasCheckpointSummary: true };
    act(() => update([question, checkpoint]));
    expect(deleteItem()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('draws Delete message as a plain menu row in the primary ink, without a tooltip', () => {
    renderButtons({ renderDeleteDialog: () => null });
    const remove = deleteItem();
    expect(remove).toHaveClass('text-text-primary');
    expect(remove).not.toHaveClass('text-text-destructive');
    expect(remove.className).not.toMatch(/bg-surface-destructive|destructive-soft/);
    fireEvent.mouseEnter(remove);
    fireEvent.focus(remove);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('opens the host confirmation only after an explicit click', () => {
    const renderDeleteDialog = jest.fn(() => <div role="dialog" />);
    renderButtons({ renderDeleteDialog });
    expect(renderDeleteDialog).not.toHaveBeenCalled();
    fireEvent.click(deleteItem());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(renderDeleteDialog).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: answer.messageId, conversation }),
    );
  });

  it.each<Pick<Partial<TConversation>, 'endpoint' | 'endpointType'>>([
    { endpoint: 'assistants', endpointType: EModelEndpoint.openAI },
    { endpointType: 'azureAssistants' },
    {},
  ])('withholds deletion for retired history: %j', (fields) => {
    const renderDeleteDialog = jest.fn(() => null);
    const message =
      fields.endpoint || fields.endpointType ? answer : { ...answer, endpoint: 'assistants' };
    renderButtons({ renderDeleteDialog }, false, false, message, { ...conversation, ...fields });
    const options = screen.queryByRole('button', { name: 'More options' });
    if (options) fireEvent.click(options);
    expect(screen.queryByRole('menuitem', { name: 'Delete message' })).toBeNull();
    expect(renderDeleteDialog).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeInTheDocument();
  });

  it('exposes the server-provided durable-history lock without exposing private state', () => {
    const renderDeleteDialog = jest.fn(() => null);
    renderButtons({ renderDeleteDialog }, false, false, answer, {
      ...conversation,
      messageDeletionLocked: true,
    });
    const action = deleteItem();
    expect(action).toHaveAttribute('aria-disabled', 'true');
    expect(action).toHaveAttribute('aria-description');
    fireEvent.click(action);
    expect(renderDeleteDialog).not.toHaveBeenCalled();
  });

  it.each([
    [true, false, false],
    [false, true, false],
    [false, false, true],
  ])(
    'withholds deletion while submitting=%s, readOnly=%s, queued=%s',
    (sending, readOnly, queued) => {
      renderButtons(
        { renderDeleteDialog: () => null, useHasPendingTurn: () => queued },
        sending,
        readOnly,
      );
      const options = screen.queryByRole('button', { name: 'More options' });
      if (options) fireEvent.click(options);
      expect(screen.queryByRole('menuitem', { name: 'Delete message' })).toBeNull();
    },
  );
  it.each([false, true])('offers usage for a response, streaming=%s', (streaming) => {
    const renderMessageUsage = jest.fn(
      ({ children }: { children?: React.ReactNode }) => children ?? <span>Usage details</span>,
    );
    renderButtons({ renderMessageUsage }, streaming);
    openOptions();
    expect(renderMessageUsage).toHaveBeenCalledWith({
      message: answer,
      conversationId: 'convo-1',
      isLast: true,
    });
    expect(screen.getByText('Usage details')).toBeInTheDocument();
  });

  it('omits an empty menu when the host cannot fork and has no usage', () => {
    renderButtons(
      { useForkConversation: () => null, renderMessageUsage: () => null },
      false,
      false,
      question,
    );
    expect(screen.queryByRole('button', { name: 'More options' })).toBeNull();
  });

  it('shows only usage when it is the sole action during streaming', () => {
    renderButtons(
      {
        useForkConversation: () => null,
        renderMessageUsage: ({ children }) => children ?? <span>Turn details</span>,
      },
      true,
    );
    openOptions();
    expect(screen.getByText('Turn details')).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete message' })).toBeNull();
  });

  it('does not offer provider usage on a user message', () => {
    const renderMessageUsage = jest.fn(() => null);
    renderButtons({ renderMessageUsage }, false, false, question);
    expect(renderMessageUsage).not.toHaveBeenCalled();
  });

  it('draws no read-aloud control when the host renders none', () => {
    renderButtons();

    expect(screen.queryByTestId('read-aloud-button')).toBeNull();
    expect(screen.getByTestId('copy-response-button')).toHaveAccessibleName('Copy to clipboard');
  });

  it('hands the host the spoken text and draws its control as a toolbar button', () => {
    const renderMessageAudio = jest.fn(({ renderButton }: MessageAudioProps) =>
      renderButton?.({ onClick: jest.fn(), title: 'Read aloud', icon: null }),
    );
    renderButtons({ renderMessageAudio });

    expect(renderMessageAudio).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, messageId: answer.messageId, content: answer.text }),
    );
    expect(screen.getByTestId('read-aloud-button')).toHaveAccessibleName('Read aloud');
  });

  it('offers rerun once the host thread shows the parent is the user turn', () => {
    renderButtons({ useGetMessages: () => () => [question, answer] });

    expect(screen.getByTestId('regenerate-generation-button')).toBeEnabled();
    expect(screen.getByTestId('regenerate-generation-button')).toHaveAccessibleName('Regenerate');
  });

  it('withholds rerun when the host thread holds no parent to replay', () => {
    renderButtons({ useGetMessages: () => () => [answer] });

    expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();
  });

  it('withholds rerun while a queued follow-up is about to start', () => {
    renderButtons({
      useGetMessages: () => () => [question, answer],
      useHasPendingTurn: (conversationId) => conversationId === conversation.conversationId,
    });

    expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();
  });

  it('withholds rerun while the pane is generating', () => {
    renderButtons({ useGetMessages: () => () => [question, answer] }, true);

    expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();
  });

  it('keeps copy and withholds rerun and edit where the reader takes no turn', () => {
    renderButtons({ useGetMessages: () => () => [question, answer] }, false, true);

    expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeInTheDocument();
  });
  /**
   * A send replaces the pane's chat contract several times, as the tail moves, and each
   * replacement reaches every mounted toolbar in the thread.
   */
  describe('when the pane replaces its chat contract', () => {
    function mount() {
      /** Called once in each render of the toolbar. */
      const useHasPendingTurn = jest.fn(() => false);
      const host = createMessagesHost({
        useGetMessages: () => () => [question, answer],
        useHasPendingTurn,
      });
      /** One row's props, held across renders the way a memoized row holds them. */
      const row = {
        index: 0,
        isLast: true,
        isEditing: false,
        message: answer,
        conversation,
        enterEdit: jest.fn(),
        regenerate: jest.fn(),
        handleContinue: jest.fn(),
        copyToClipboard: jest.fn(),
        getCanCopy: () => true,
        latestMessageId: answer.messageId,
      };
      const under = (chat: Partial<ChatContract>) => (
        <ChatContext.Provider
          value={{ index: 0, isSubmitting: false, readOnly: false, ...chat } as ChatContract}
        >
          <MessagesHostProvider host={host}>
            <HoverButtons {...row} />
          </MessagesHostProvider>
        </ChatContext.Provider>
      );
      const view = render(under({}));
      return {
        renders: useHasPendingTurn,
        replace: (chat: Partial<ChatContract>) => view.rerender(under(chat)),
      };
    }

    it('does not render the toolbar again while the fields it reads are the same', () => {
      const { renders, replace } = mount();

      replace({ latestMessageId: 'user-2' });
      replace({ latestMessageId: 'assistant-2', latestMessageDepth: 3 });

      expect(renders).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('regenerate-generation-button')).toBeInTheDocument();
    });

    it('renders the toolbar again when a run starts and when it ends', () => {
      const { renders, replace } = mount();

      replace({ isSubmitting: true });
      expect(renders).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();

      replace({ isSubmitting: false });
      expect(renders).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('regenerate-generation-button')).toBeInTheDocument();
    });

    it('renders the toolbar again when the reader stops taking turns', () => {
      const { renders, replace } = mount();

      replace({ readOnly: true });

      expect(renders).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('regenerate-generation-button')).toBeNull();
    });
  });

  it('keeps Regenerate enabled and keyboard-reachable on a blank stopped answer', () => {
    const emptyStopped = {
      ...answer,
      text: '',
      content: [],
      unfinished: true,
      error: false,
    } as TMessage;
    const regenerate = jest.fn();
    render(
      <ChatContext.Provider
        value={{ index: 0, isSubmitting: false, readOnly: false } as ChatContract}
      >
        <MessagesHostProvider
          host={createMessagesHost({ useGetMessages: () => () => [question, emptyStopped] })}
        >
          <HoverButtons
            index={0}
            isLast={true}
            isEditing={false}
            message={emptyStopped}
            conversation={conversation}
            enterEdit={jest.fn()}
            regenerate={regenerate}
            handleContinue={jest.fn()}
            copyToClipboard={jest.fn()}
            getCanCopy={() => false}
            latestMessageId={emptyStopped.messageId}
          />
        </MessagesHostProvider>
      </ChatContext.Provider>,
    );
    const button = screen.getByRole('button', { name: 'Regenerate' });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-hidden');
    expect(button).not.toHaveAttribute('tabindex', '-1');
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(regenerate).toHaveBeenCalledTimes(1);
  });
});
