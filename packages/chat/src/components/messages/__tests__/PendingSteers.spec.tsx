/**
 * @jest-environment jsdom
 */
import { useEffect } from 'react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Constants, ContentTypes, QueryKeys } from 'librechat-data-provider';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Agents, TMessage } from 'librechat-data-provider';
import type {
  PendingSteer,
  ChatSteerResult,
  ChatArmSteerResult,
  ChatCancelSteerResult,
} from '../../../core';
import type { RestoreToComposer } from '../../../react/steer/restore';
import {
  pendingSteersByConvoId,
  activeGenerationCreatedAtByConvoId,
  activeGenerationProtocolVersionByConvoId,
} from '../../../react/steer/atoms';
import { ComposerRestoreProvider, useComposerRestoreHost } from '../../../react/steer/restore';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { queuedMessagesByConvoId } from '../../../react/steer/queue';
import { siblingIdxFamily, siblingKey } from '../../../react/thread';
import { hasLiveRunPause, applyPendingAction } from '../../../core';
import { MessagesHostProvider } from '../../../react/messages/host';
import { createSteerHost } from '../../../__fixtures__/steerHost';
import { keepSentToolInputs } from '../../../react/parts/inputs';
import { MessagePartsHostProvider } from '../../../react/host';
import { SteerHostProvider } from '../../../react/steer/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import PendingSteers from '../PendingSteers';

const cancelSteer = jest.fn(async (): Promise<ChatCancelSteerResult> => ({ removed: true }));
const armSteer = jest.fn(async (): Promise<ChatArmSteerResult> => ({ armed: true }));
const steerMessage = jest.fn(
  (): Promise<ChatSteerResult> => new Promise<ChatSteerResult>(() => undefined),
);
const showToast = jest.fn();

beforeAll(initEnglish);

function PublishRestore({ restore }: { restore?: RestoreToComposer }) {
  const host = useComposerRestoreHost();
  useEffect(() => {
    if (restore == null) {
      return;
    }
    host.publish(restore);
    return () => host.publish(null);
  }, [host, restore]);
  return null;
}

const CONVO_ID = 'convo-1';

const pending = (over: Partial<PendingSteer> = {}): PendingSteer => ({
  steerId: 's1',
  text: 'change of plan',
  status: 'sending',
  createdAt: 1,
  ...over,
});

function renderPending(
  steers: PendingSteer[],
  messages?: TMessage[],
  activeSiblingIndex?: number,
  /** Split view: this tree renders in `index`, while pane 0 shows another chat. */
  pane?: { index: number; siblingKeyId: string; otherConversationId: string },
  /** Pane 0 still names the previous chat while this one renders from cache. */
  stalePaneConversationId?: string,
  fullWidth = false,
  restore?: RestoreToComposer,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData([QueryKeys.messages, CONVO_ID], messages ?? []);
  const jotaiStore = createStore();
  jotaiStore.set(pendingSteersByConvoId(CONVO_ID), steers);
  jotaiStore.set(activeGenerationCreatedAtByConvoId(CONVO_ID), 1);
  jotaiStore.set(activeGenerationProtocolVersionByConvoId(CONVO_ID), 1);
  if (activeSiblingIndex != null) {
    jotaiStore.set(
      siblingIdxFamily(
        siblingKey(
          pane?.siblingKeyId ?? (stalePaneConversationId != null ? CONVO_ID : 'root-user'),
        ),
      ),
      activeSiblingIndex,
    );
  }
  const paneIds: Record<number, string | null> = {
    0: pane?.otherConversationId ?? stalePaneConversationId ?? CONVO_ID,
  };
  if (pane != null) {
    paneIds[pane.index] = CONVO_ID;
  }
  const partsHost = createMessagePartsHost({
    useToast: () => showToast,
    usePaneConversationId: (paneIndex) => paneIds[paneIndex] ?? null,
    renderMarkdown: ({ content }) => <span>{content}</span>,
  });
  const messagesHost = createMessagesHost({
    useConversationMessages: (id) =>
      queryClient.getQueryData<TMessage[]>([QueryKeys.messages, id ?? '']),
  });
  const steerHost = createSteerHost({
    useCancelSteer: () => cancelSteer,
    useArmSteer: () => armSteer,
    useSteerMessageAsync: () => steerMessage,
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <JotaiProvider store={jotaiStore}>
        <SteerHostProvider host={steerHost}>
          <MessagesHostProvider host={messagesHost}>
            <MessagePartsHostProvider host={partsHost}>
              <ComposerRestoreProvider>
                <PublishRestore restore={restore} />
                <PendingSteers
                  conversationId={CONVO_ID}
                  index={pane?.index}
                  fullWidth={fullWidth}
                />
              </ComposerRestoreProvider>
            </MessagePartsHostProvider>
          </MessagesHostProvider>
        </SteerHostProvider>
      </JotaiProvider>
    </QueryClientProvider>,
  );
  return { ...view, jotaiStore };
}

describe('PendingSteers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cancelSteer.mockResolvedValue({ removed: true });
    armSteer.mockResolvedValue({ armed: true });
  });

  it('renders nothing with no pending steers', () => {
    const { container } = renderPending([]);
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['sending', { status: 'sending' as const }, 'Sending…'],
    ['delivered', { status: 'pending' as const }, 'Waiting to apply'],
    ['interrupting', { status: 'pending' as const, preempt: true }, 'Interrupt requested'],
  ])('renders one %s status beneath the bubble', (receiptState, over, label) => {
    renderPending([pending(over)]);

    expect(screen.getByTestId('steer-part')).toHaveTextContent('change of plan');
    expect(screen.getByRole('listitem')).not.toHaveClass('opacity-60');
    expect(screen.getByTestId('steer-receipt')).toHaveAttribute('data-receipt-state', receiptState);
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.queryByText('Sending...')).not.toBeInTheDocument();
    if (receiptState !== 'sending') {
      expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
    }
  });

  it('says what a plugin said about a message it refused, which can be changed', () => {
    const refusal = { plugin: 'Guard', failed: false, reason: 'No version.', canSend: false };
    renderPending([pending({ status: 'failed', refusal })]);
    expect(screen.getByText('Not sent. Guard: No version.')).toBeVisible();
    expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual(['Edit']);
  });

  it('sends a message whose check failed without the check', async () => {
    const refusal = { plugin: 'Guard', failed: true, canSend: true };
    renderPending([pending({ status: 'failed', refusal })]);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() =>
      expect(steerMessage).toHaveBeenCalledWith(expect.objectContaining({ sendUnchecked: true })),
    );
  });

  it.each(['sending', 'pending', 'failed'] as const)(
    'renders quoted excerpts in the %s bubble',
    (status) => {
      renderPending([
        pending({ status, quotes: ['first excerpt\nwith a second line', 'second excerpt'] }),
      ]);

      const bubble = within(screen.getByTestId('steer-part'));
      const quotes = bubble.getByRole('list', { name: 'Referenced quotes' });
      const excerpts = within(quotes).getAllByRole('listitem');
      expect(excerpts).toHaveLength(2);
      expect(excerpts[0]).toHaveTextContent('first excerpt with a second line');
      expect(excerpts[0].textContent).toBe('first excerpt\nwith a second line');
      expect(excerpts[1]).toHaveTextContent('second excerpt');
      expect(bubble.getByText('change of plan')).toBeInTheDocument();
    },
  );

  it('keeps each waiting message paired with its own quotes', () => {
    renderPending([
      pending({ status: 'pending', text: 'close them please', quotes: ['first reference'] }),
      pending({
        steerId: 's2',
        status: 'pending',
        text: 'explain this in more detail',
        quotes: ['second reference'],
      }),
    ]);

    const bubbles = screen.getAllByTestId('steer-part');
    expect(within(bubbles[0]).getByText('first reference')).toBeInTheDocument();
    expect(within(bubbles[0]).queryByText('second reference')).not.toBeInTheDocument();
    expect(within(bubbles[1]).getByText('second reference')).toBeInTheDocument();
    expect(within(bubbles[1]).queryByText('first reference')).not.toBeInTheDocument();
    for (const bubble of bubbles) {
      expect(within(bubble).getByTestId('steer-receipt')).toHaveAttribute(
        'data-receipt-state',
        'delivered',
      );
    }
  });

  it.each([undefined, []])('omits quote blocks when quotes are %p', (quotes) => {
    renderPending([pending({ status: 'pending', quotes })]);

    expect(screen.queryByTestId('message-quotes')).not.toBeInTheDocument();
    expect(screen.getByText('change of plan')).toBeInTheDocument();
  });

  it('renders queue as an icon-only message action', () => {
    renderPending([pending({ status: 'pending' })]);

    expect(screen.getByRole('button', { name: 'Queue for after the response' }).textContent).toBe(
      '',
    );
  });

  it('renders cancel as an icon-only message action', () => {
    renderPending([pending({ status: 'pending' })]);

    expect(screen.getByRole('button', { name: 'Cancel' }).textContent).toBe('');
  });

  it('uses the message-action treatment for interrupting a pending steer', () => {
    renderPending([pending({ status: 'pending' })]);

    expect(screen.getByTestId('steer-escalate-now')).toHaveClass('text-text-secondary-alt');
  });

  it('keeps delivered controls available and aligned with the bubble', () => {
    renderPending([pending({ status: 'pending' })]);

    expect(screen.getByTestId('steer-escalate-now')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Queue for after the response' })).toBeEnabled();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeEnabled();
    expect(cancel.parentElement).toHaveClass('flex-wrap', 'justify-end');
    expect(cancel.parentElement).not.toHaveClass('ps-9');
  });

  it('aligns failed-steer recovery actions with the bubble and allows wrapping', () => {
    renderPending([pending({ status: 'failed' })]);

    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry.parentElement).toHaveClass('flex-wrap', 'justify-end');
    expect(retry.parentElement).not.toHaveClass('ps-9');
  });

  it.each(['sending', 'pending', 'failed'] as const)(
    'constrains %s steers to the centered message column with mobile gutters',
    (status) => {
      renderPending([pending({ status })]);

      expect(screen.getByTestId('pending-steers')).toHaveClass(
        'mx-auto',
        'w-full',
        'px-4',
        'sm:px-2',
        'md:max-w-3xl',
        'xl:max-w-4xl',
      );
    },
  );

  it('uses the host-supplied full-width preference without imposing a narrower column', () => {
    renderPending([pending()], undefined, undefined, undefined, undefined, true);

    const list = screen.getByTestId('pending-steers');
    expect(list).toHaveClass('mx-auto', 'w-full', 'max-w-full', 'px-4', 'sm:px-2');
    expect(list).not.toHaveClass('md:max-w-3xl', 'xl:max-w-4xl');
  });

  it('offers retry and send-as-new on failure', () => {
    renderPending([pending({ status: 'failed' })]);
    expect(screen.getByText("Couldn't add to this reply")).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();
    expect(screen.getByText('Send as new message')).toBeInTheDocument();
  });

  it('shows the quote count carried by a failed steer', () => {
    renderPending([pending({ status: 'failed', quotes: ['first', 'second'] })]);

    expect(screen.getByText('2')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('2 quoted excerpts included with this message')).toHaveClass('sr-only');
  });

  it('locks recovery actions while a protocol-v1 delivery is uncertain', () => {
    renderPending([
      pending({
        status: 'failed',
        deliveryUncertain: true,
        generationProtocolVersion: 1,
      }),
    ]);

    expect(
      screen.getByText(
        'Delivery status is unknown; this steering message may still reach the agent',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Retry')).not.toBeInTheDocument();
    expect(screen.queryByText('Send as new message')).not.toBeInTheDocument();
  });

  it('offers only same-id retry for an uncertain protocol-v2 delivery', () => {
    renderPending([
      pending({
        status: 'failed',
        deliveryUncertain: true,
        generationProtocolVersion: 2,
      }),
    ]);

    expect(
      screen.getByText(
        'Delivery status is unknown; this steering message may still reach the agent',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();
    expect(screen.queryByText('Send as new message')).not.toBeInTheDocument();
  });

  it('reclaims an acknowledged steer before moving it to the queue', async () => {
    const steer = pending({ status: 'pending', steerId: 's-ack' });
    const { jotaiStore } = renderPending([steer]);

    fireEvent.click(screen.getByRole('button', { name: 'Queue for after the response' }));

    await waitFor(() =>
      expect(cancelSteer).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONVO_ID, steerId: steer.steerId }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole('listitem')).not.toBeInTheDocument());
    expect(jotaiStore.get(queuedMessagesByConvoId(CONVO_ID)).map((item) => item.text)).toContain(
      steer.text,
    );
  });

  it('reports when a steer reached the agent before it could be reclaimed', async () => {
    cancelSteer.mockResolvedValue({ removed: false });
    renderPending([pending({ status: 'pending' })]);

    fireEvent.click(screen.getByRole('button', { name: 'Queue for after the response' }));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        message: 'That steering message already reached the agent, so it was left in the response',
        status: 'info',
      }),
    );
  });

  it('retries the failed steer by id', () => {
    renderPending([pending({ status: 'failed', steerId: 's-failed' })]);
    fireEvent.click(screen.getByText('Retry'));
    expect(steerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: CONVO_ID,
        text: 'change of plan',
        clientSteerId: 's-failed',
      }),
    );
  });

  it('sends the failed steer as new by id', () => {
    const { jotaiStore } = renderPending([pending({ status: 'failed', steerId: 's-failed' })]);
    fireEvent.click(screen.getByText('Send as new message'));
    expect(steerMessage).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).not.toBeInTheDocument();
    expect(jotaiStore.get(queuedMessagesByConvoId(CONVO_ID)).map((item) => item.text)).toContain(
      'change of plan',
    );
  });

  it('returns a definitively failed steer whole so it can be corrected', () => {
    const restore = jest.fn(() => true);
    const steer = pending({ status: 'failed', steerId: 's-failed', quotes: ['excerpt'] });
    renderPending([steer], undefined, undefined, undefined, undefined, false, restore);
    fireEvent.click(screen.getByText('Edit'));
    expect(restore).toHaveBeenCalledWith(
      steer.text,
      undefined,
      expect.objectContaining({ quotes: ['excerpt'] }),
      CONVO_ID,
    );
    expect(showToast).not.toHaveBeenCalled();
    expect(steerMessage).not.toHaveBeenCalled();
  });

  it('queues a rejected steer for an explicit send when the composer will not take it', () => {
    const { jotaiStore } = renderPending([
      pending({ status: 'failed', steerId: 's-failed', quotes: ['excerpt'] }),
    ]);
    fireEvent.click(screen.getByText('Edit'));
    expect(showToast).toHaveBeenCalledWith({
      message: 'Moved to the queue: it sends when this response finishes',
      status: 'info',
    });
    expect(jotaiStore.get(queuedMessagesByConvoId(CONVO_ID))[0]?.needsExplicitSend).toBe(true);
  });

  /* An uncertain delivery may still be held by the server, so every action that
     assumes the words are the client's again stays hidden, editing included. */
  it('withholds editing while delivery is uncertain', () => {
    renderPending([pending({ status: 'failed', deliveryUncertain: true })]);
    expect(screen.queryByText('Edit')).not.toBeInTheDocument();
  });

  /* The escalation control is the in-thread half of the `escalateSteer`
     shortcut: it only exists on a steer the server can still be asked to
     interrupt, so the shortcut never aims at a row that cannot act. */
  describe('interrupt escalation', () => {
    it('offers escalation on an acknowledged steer', () => {
      renderPending([pending({ status: 'pending', steerId: 's-ack' })]);
      expect(screen.getByTestId('steer-escalate-now')).toBeEnabled();
    });

    it('arms the steer by id, carrying its own generation', async () => {
      renderPending([pending({ status: 'pending', steerId: 's-ack', generationCreatedAt: 4141 })]);
      fireEvent.click(screen.getByTestId('steer-escalate-now'));
      await waitFor(() =>
        expect(armSteer).toHaveBeenCalledWith({
          conversationId: CONVO_ID,
          steerId: 's-ack',
          generationCreatedAt: 4141,
        }),
      );
    });

    /* Arming removes the control that was just activated, so a keyboard user
       would be dropped on the document body in the middle of the thread. */
    it('moves focus to the row`s cancel action once the arm is confirmed', async () => {
      renderPending([pending({ status: 'pending', steerId: 's-ack' })]);
      fireEvent.click(screen.getByTestId('steer-escalate-now'));

      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    });

    it.each([
      ['still sending, so it has no server id to arm', { status: 'sending' as const }],
      ['already interrupting', { status: 'pending' as const, preempt: true }],
      ['failed, where retry is the offer instead', { status: 'failed' as const }],
    ])('offers nothing on a steer that is %s', (_label, over) => {
      renderPending([pending(over)]);
      expect(screen.queryByTestId('steer-escalate-now')).not.toBeInTheDocument();
    });

    /* One interrupt at a time: a second arm would seal the same run twice. */
    it('disables escalation while another steer is already interrupting', () => {
      renderPending([
        pending({ status: 'pending', steerId: 's-arming', preempt: true }),
        pending({ status: 'pending', steerId: 's-other' }),
      ]);
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
    });

    /* Both an unresolved tool approval and a live `ask_user_question` suspend
       the generation while keeping its submission slot occupied, so an arm
       would be refused either way. Gating on approvals alone left this control
       enabled through a question while the composer correctly refused. */
    it('disables escalation while the run is paused on a question', () => {
      const askAction = {
        actionId: 'a1',
        streamId: 's1',
        createdAt: 0,
        payload: { type: 'ask_user_question', question: { question: 'Which one?' } },
      } as unknown as Agents.PendingAction;
      const paused = applyPendingAction(
        {
          messageId: 'm1',
          parentMessageId: 'root-user',
          conversationId: CONVO_ID,
          isCreatedByUser: false,
          content: [],
        } as unknown as TMessage,
        askAction,
      );
      expect(hasLiveRunPause([paused])).toBe(true);
      renderPending([pending({ status: 'pending', steerId: 's-paused' })], [paused]);
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
    });

    it('offers escalation again once the answer to a tool was accepted', () => {
      const call = { id: 'call', name: 'book', args: '', inputs: [{ actionId: 'a1' }] };
      const waiting = {
        messageId: 'm1',
        parentMessageId: 'root-user',
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [{ type: 'tool_call', tool_call: call }],
      } as unknown as TMessage;
      const { jotaiStore } = renderPending(
        [pending({ status: 'pending', steerId: 's-answered' })],
        [waiting],
      );
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
      const form = { server: 'Calendar', questions: [] };
      const request = {
        tool_call_id: 'call',
        name: 'call',
        arguments: {},
        request: form,
        round: 1,
      };
      const asked = { type: 'tool_input' as const, id: 'a1', requests: [request] };
      act(() => keepSentToolInputs(jotaiStore, 'a1', asked, { call: { replies: {} } }));
      expect(screen.getByTestId('steer-escalate-now')).toBeEnabled();
    });

    it('ignores a pause on an inactive sibling branch', () => {
      const root = {
        messageId: 'root-user',
        parentMessageId: '',
        conversationId: CONVO_ID,
        isCreatedByUser: true,
        content: [],
      } as unknown as TMessage;
      const active = {
        messageId: 'active',
        parentMessageId: root.messageId,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [],
      } as unknown as TMessage;
      const inactive = {
        messageId: 'inactive',
        parentMessageId: root.messageId,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'inactive-call',
              name: 'shell',
              approval: { actionId: 'inactive' },
              output: '',
            },
          },
        ],
      } as unknown as TMessage;

      renderPending([pending({ status: 'pending' })], [root, active, inactive], 1);
      expect(screen.getByTestId('steer-escalate-now')).toBeEnabled();
    });

    it('disables escalation for a pause on the active sibling branch', () => {
      const root = {
        messageId: 'root-user',
        parentMessageId: '',
        conversationId: CONVO_ID,
        isCreatedByUser: true,
        content: [],
      } as unknown as TMessage;
      const active = {
        messageId: 'active-approval',
        parentMessageId: root.messageId,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'active-call',
              name: 'shell',
              approval: { actionId: 'active' },
              output: '',
            },
          },
        ],
      } as unknown as TMessage;
      const inactive = {
        messageId: 'inactive-no-pause',
        parentMessageId: root.messageId,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [],
      } as unknown as TMessage;

      renderPending([pending({ status: 'pending' })], [root, active, inactive], 1);
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
    });

    it('reads the pause from the branch its own pane has selected', () => {
      const paused = {
        messageId: 'root-paused',
        parentMessageId: Constants.NO_PARENT,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'root-call',
              name: 'shell',
              approval: { actionId: 'root' },
              output: '',
            },
          },
        ],
      } as unknown as TMessage;
      const plain = {
        messageId: 'root-plain',
        parentMessageId: Constants.NO_PARENT,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [],
      } as unknown as TMessage;

      renderPending([pending({ status: 'pending' })], [paused, plain], 1, {
        index: 1,
        siblingKeyId: CONVO_ID,
        otherConversationId: 'other-conversation',
      });
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
    });

    it('keeps escalation off until the pane owns the rendered conversation', () => {
      const plain = {
        messageId: 'root-plain',
        parentMessageId: Constants.NO_PARENT,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [],
      } as unknown as TMessage;
      const paused = {
        messageId: 'root-paused',
        parentMessageId: Constants.NO_PARENT,
        conversationId: CONVO_ID,
        isCreatedByUser: false,
        content: [
          {
            type: ContentTypes.TOOL_CALL,
            tool_call: {
              id: 'root-call',
              name: 'shell',
              approval: { actionId: 'root' },
              output: '',
            },
          },
        ],
      } as unknown as TMessage;

      renderPending(
        [pending({ status: 'pending' })],
        [paused, plain],
        1,
        undefined,
        'previous-conversation',
      );
      expect(screen.getByTestId('steer-escalate-now')).toBeDisabled();
    });

    it('labels a steer that is already interrupting', () => {
      renderPending([pending({ status: 'pending', preempt: true })]);
      expect(screen.getByText('Interrupt requested')).toBeInTheDocument();
    });
  });
});
