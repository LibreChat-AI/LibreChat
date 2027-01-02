/**
 * @jest-environment jsdom
 */
import React from 'react';
import { DndProvider } from 'react-dnd';
import { getDefaultStore, useSetAtom } from 'jotai';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { ReasoningEffort, getPromotedSteerRequestId } from 'librechat-data-provider';
import { act, render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import type { SteeringControls } from '../../../../react/steering/useSteering';
import type { QueuedMessage } from '../../../../core/steer/types';
import { revealedQueuedTurnFamily, resetSteerFamilies } from '../../../../react/steer/atoms';
import { queuedMessagesByConvoId, resetQueueFamilies } from '../../../../react/steer/queue';
import { hasQueuedIntent, releaseQueuedIntent } from '../../../../core/steer/intent';
import { QueuedTurnPortalProvider, useQueuedTurnPortal } from '../QueuedTurnPortal';
import { initEnglish } from '../../../../__fixtures__/i18n';
import Queue from '../Queue';

/** Seeds the default Jotai store before the first render, where the app's queue state lives. */
function SeedStore({ init, children }: { init?: () => void; children: React.ReactNode }) {
  React.useState(() => {
    init?.();
    return null;
  });
  return <>{children}</>;
}
const mockShowToast = jest.fn();
jest.mock('@librechat/client', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const AriakitActual = jest.requireActual('@ariakit/react') as typeof import('@ariakit/react');
  const IconButton = ReactActual.forwardRef(
    (
      {
        label,
        children,
        ...props
      }: { label?: string; children?: React.ReactNode } & Record<string, unknown>,
      ref: React.Ref<HTMLButtonElement>,
    ) =>
      ReactActual.createElement(
        'button',
        { ...props, ref, type: 'button', 'aria-label': label },
        children,
      ),
  );
  IconButton.displayName = 'IconButton';
  return {
    ...jest.requireActual('@librechat/client'),
    Button: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) =>
      ReactActual.createElement('button', { type: 'button', ...props }, children),
    IconButton,
    /* The real menu portals its items in on open; flattening them keeps every row's
       actions queryable by label without driving the popup in each test. */
    DropdownPopup: ({
      trigger,
      items,
    }: {
      trigger: React.ReactNode;
      items: Array<{
        id?: string;
        label?: string;
        show?: boolean;
        disabled?: boolean;
        onClick?: () => void;
      }>;
    }) =>
      ReactActual.createElement(
        AriakitActual.MenuProvider,
        null,
        trigger,
        items
          .filter((item) => item.show !== false)
          .map((item) =>
            ReactActual.createElement(
              'button',
              {
                key: item.id,
                type: 'button',
                'aria-label': item.label,
                disabled: item.disabled,
                onClick: item.onClick,
              },
              item.label,
            ),
          ),
      ),
    TooltipAnchor: ({
      children,
      render,
      ...props
    }: {
      children?: React.ReactNode;
      render?: React.ReactElement;
    } & Record<string, unknown>) =>
      render
        ? ReactActual.cloneElement(render, props)
        : ReactActual.createElement('span', props, children),
    useRemScale: () => 1,
    useMediaQuery: (query: string) => {
      if (query === '(min-width: 640px)') return mockWide;
      return query === '(prefers-reduced-motion: reduce)'
        ? Boolean(globalThis.matchMedia?.(query)?.matches)
        : true;
    },
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

beforeAll(initEnglish);

const CONVO_ID = 'convo-1';
let mockWide = true;
const mockSendQueuedNow = jest.fn();
const mockRemoveQueued = jest.fn();
const mockReorderQueued = jest.fn();
const mockRestoreQueuedOrder = jest.fn();
const mockDiscardQueued = jest.fn().mockResolvedValue(true);
const mockRewakeDrain = jest.fn();
const mockHoldQueued = jest.fn();
const mockEnqueue = jest.fn();

/** Only what the rail reads, filled out against the real type so a change to
 *  the contract breaks compilation rather than passing quietly. */
const steeringWith = (over: Partial<SteeringControls> = {}): SteeringControls =>
  ({
    enabled: true,
    queueKey: CONVO_ID,
    duringRunActive: true,
    canSteer: true,
    canSendQueuedNow: true,
    sendQueuedNow: mockSendQueuedNow,
    removeQueued: mockRemoveQueued,
    reorderQueued: mockReorderQueued,
    restoreQueuedOrder: mockRestoreQueuedOrder,
    discardQueued: mockDiscardQueued,
    rewakeDrain: mockRewakeDrain,
    holdQueued: mockHoldQueued,
    enqueue: mockEnqueue,
    ...over,
  }) as SteeringControls;

const steering = steeringWith();
const pausedSteering = steeringWith({ canSteer: false, canSendQueuedNow: false });
/** Paused on a tool approval: steering is unavailable, but the escalation
 *  control stays visible-and-disabled rather than vanishing mid-pause. */
const approvalPausedSteering = steeringWith({
  canSteer: false,
  canSendQueuedNow: false,
  pausedOnApproval: true,
});

function PendingTurnTarget({ requestId }: { requestId: string }) {
  const setTarget = useQueuedTurnPortal()?.setTarget;
  const register = React.useCallback(
    (element: HTMLSpanElement | null) =>
      setTarget?.(
        element == null ? null : { element, conversationId: CONVO_ID, clientRequestId: requestId },
      ),
    [setTarget, requestId],
  );
  return (
    <div data-testid="pending-turn">
      <span ref={register} />
    </div>
  );
}

const queued = (over: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({
    id: 'q1',
    text: 'follow up on this',
    files: [],
    quotes: [],
    manualSkills: [],
    ...over,
  }) as QueuedMessage;

function renderQueue(
  items: QueuedMessage[],
  steeringOverride: SteeringControls = steering,
  handlers: {
    onEditToComposer?: jest.Mock;
    onRestoreToComposer?: jest.Mock;
    canRestoreToComposer?: jest.Mock;
    onStartNewChat?: jest.Mock;
    portalRequestId?: string;
    compactionQueued?: boolean;
  } = {},
) {
  return render(
    <SeedStore init={() => getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), items)}>
      {/* Mirrors `App`, which mounts the provider around the whole tree. */}
      <DndProvider backend={HTML5Backend}>
        <QueuedTurnPortalProvider>
          <Queue
            steering={steeringOverride}
            conversationId={CONVO_ID}
            compactionQueued={handlers.compactionQueued}
            onRestoreToComposer={
              handlers.onRestoreToComposer ?? handlers.onEditToComposer ?? jest.fn()
            }
            canRestoreToComposer={handlers.canRestoreToComposer ?? jest.fn().mockReturnValue(true)}
            onStartNewChat={handlers.onStartNewChat ?? jest.fn()}
          />
          {handlers.portalRequestId != null && (
            <PendingTurnTarget requestId={handlers.portalRequestId} />
          )}
        </QueuedTurnPortalProvider>
      </DndProvider>
    </SeedStore>,
  );
}

beforeEach(() => {
  mockWide = true;
  resetQueueFamilies();
  resetSteerFamilies();
});

describe('Queue', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders no visible rail when nothing is queued', () => {
    renderQueue([]);
    expect(screen.queryByTestId('composer-queue')).not.toBeInTheDocument();
    expect(screen.queryByTestId('queued-compaction-row')).not.toBeInTheDocument();
  });

  it('gives a message that a plugin refused back to the box', async () => {
    const onEditToComposer = jest.fn().mockReturnValue(true);
    const refusal = { plugin: 'Guard', failed: false, reason: 'No version.', canSend: false };
    renderQueue([queued({ refusal, needsExplicitSend: true })], steering, { onEditToComposer });
    expect(screen.getByText('Not sent. Guard: No version.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Send anyway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    await waitFor(() => expect(onEditToComposer).toHaveBeenCalled());
  });

  it('sends a message whose check failed again, with or without the check', () => {
    const resendQueued = jest.fn();
    const message = queued({
      needsExplicitSend: true,
      refusal: { plugin: 'Guard', failed: true, canSend: true },
    });
    renderQueue([message], steeringWith({ resendQueued }));
    expect(screen.getByText("Not sent. Guard couldn't check it.")).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(resendQueued).toHaveBeenLastCalledWith(message);
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(resendQueued).toHaveBeenLastCalledWith(message, { sendUnchecked: true });
  });

  it('renders the compaction notice on its own when steering is disabled', () => {
    renderQueue([queued()], steeringWith({ enabled: false }), { compactionQueued: true });
    expect(screen.getByTestId('queued-compaction-row')).toBeVisible();
    expect(screen.getByText('Compaction queued', { selector: '[aria-live]' })).toBeInTheDocument();
    expect(screen.queryByTestId('queued-message-row')).not.toBeInTheDocument();
  });

  it('keeps the status separate from actionable queued messages', () => {
    renderQueue([queued()], steering, { compactionQueued: true });
    const notice = screen.getByTestId('queued-compaction-row');
    const messages = screen.getByRole('list', { name: 'Queued messages' });
    expect(notice.parentElement).toBe(messages.parentElement);
    expect(notice).not.toContainElement(screen.getByRole('button', { name: 'Send now' }));
    expect(within(messages).getAllByRole('listitem')).toHaveLength(1);
  });

  it('renders a row per queued message with send now, remove and one options menu', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    const rows = screen.getAllByTestId('queued-message-row');
    expect(rows).toHaveLength(2);

    const firstRow = within(rows[0]);
    expect(firstRow.getByRole('button', { name: 'Send now' })).toBeInTheDocument();
    expect(firstRow.getByTestId('queued-interrupt-now')).toBeInTheDocument();
    expect(firstRow.getByLabelText('Remove message')).toBeInTheDocument();
    expect(firstRow.getByLabelText('More options')).toBeInTheDocument();
    expect(firstRow.getByLabelText('Edit message')).toBeInTheDocument();
    expect(firstRow.getByLabelText('Start in a new chat')).toBeInTheDocument();
    expect(firstRow.getByLabelText('Disable queue')).toBeInTheDocument();
  });

  it('starts a queued message in a new chat and drops it from the queue', async () => {
    const onStartNewChat = jest.fn();
    renderQueue([queued({ id: 'q1', text: 'carry me over' })], steering, { onStartNewChat });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Start in a new chat'));
    });
    expect(mockDiscardQueued).toHaveBeenCalled();
    expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
    expect(onStartNewChat).toHaveBeenCalledWith('carry me over');
  });

  it('keeps a message with attachments out of "Start in a new chat"', () => {
    renderQueue([queued({ id: 'q1', files: [{ file_id: 'f1' }] as never })]);
    expect(screen.getByLabelText('Start in a new chat')).toBeDisabled();
  });

  it('holds a row out of the drain and releases it from the same menu item', () => {
    const toggle = jest.fn();
    renderQueue([queued({ id: 'q1' })], steeringWith({ toggleQueuedHold: toggle }));
    fireEvent.click(screen.getByLabelText('Disable queue'));
    expect(toggle).toHaveBeenCalledWith('q1', true);
  });

  it('offers to re-enable a row the user disabled, and wakes the drain when released', () => {
    const toggle = jest.fn();
    renderQueue(
      [queued({ id: 'q1', needsExplicitSend: true, heldByUser: true })],
      steeringWith({ toggleQueuedHold: toggle }),
    );
    expect(screen.getByText('Will not send automatically')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Enable queue'));
    expect(toggle).toHaveBeenCalledWith('q1', false);
    expect(mockRewakeDrain).toHaveBeenCalledWith(CONVO_ID);
  });

  it('does not let the user release a hold that a rejected steer placed', () => {
    renderQueue([queued({ id: 'q1', needsExplicitSend: true })]);
    expect(screen.getByLabelText('Disable queue')).toBeDisabled();
  });

  it('sends the row that was clicked, not the first one', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2', text: 'the second one' })]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Send now' })[1]);
    expect(mockSendQueuedNow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q2', text: 'the second one' }),
    );
  });

  it('disables send now while the run is paused on approval', () => {
    renderQueue([queued()], pausedSteering);
    const sendButton = screen.getByRole('button', { name: 'Send now' });
    expect(sendButton).toBeDisabled();
    expect(sendButton).toHaveAttribute(
      'title',
      'Available after you respond to the pending request',
    );

    fireEvent.click(sendButton);
    expect(mockSendQueuedNow).not.toHaveBeenCalled();
  });

  it('holds send now until a stopped run has released, without promising a send at its end', () => {
    renderQueue(
      [queued()],
      steeringWith({ stopping: true, canSteer: false, canSendQueuedNow: false }),
    );
    const sendButton = screen.getByRole('button', { name: 'Send now' });
    expect(sendButton).toBeDisabled();
    expect(sendButton).toHaveAttribute('title', 'Available once the response has stopped');
    expect(
      screen.queryByRole('img', { name: 'Sends when this response finishes' }),
    ).not.toBeInTheDocument();

    fireEvent.click(sendButton);
    expect(mockSendQueuedNow).not.toHaveBeenCalled();
  });

  /* Answer mode can leave duringRunActive false
     while isSubmitting is true; sendQueuedNow would no-op, so the control must
     not look actionable. */
  it('disables send now when no immediate send route exists', () => {
    renderQueue(
      [queued()],
      steeringWith({ duringRunActive: false, canSteer: false, canSendQueuedNow: false }),
    );
    const sendButton = screen.getByRole('button', { name: 'Send now' });
    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton);
    expect(mockSendQueuedNow).not.toHaveBeenCalled();
  });

  it('disables send now for a receipt-bound recovery during a live run', () => {
    renderQueue([queued({ recoverySteerId: 'srv-1' })]);
    const sendButton = screen.getByRole('button', { name: 'Send now' });

    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton);
    expect(mockSendQueuedNow).not.toHaveBeenCalled();
  });

  it.each([
    ['local', {}],
    ['server-owned', { server: { id: 'server-q1', status: 'queued' as const, revision: 1 } }],
  ])('disables live actions for a reasoning override on a %s row', (_kind, row) => {
    renderQueue([
      queued({
        ...row,
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      }),
    ]);
    const sendButton = screen.getByRole('button', { name: 'Send now' });
    const interruptButton = screen.getByTestId('queued-interrupt-now');

    expect(sendButton).toBeDisabled();
    expect(interruptButton).toBeDisabled();
    expect(sendButton).toHaveAttribute(
      'title',
      'Available after you respond to the pending request',
    );
    fireEvent.click(sendButton);
    fireEvent.click(interruptButton);
    expect(mockSendQueuedNow).not.toHaveBeenCalled();
  });

  it('allows a reasoning override to start a new generation while idle', () => {
    renderQueue(
      [
        queued({
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        }),
      ],
      steeringWith({ duringRunActive: false, canSteer: false, canSendQueuedNow: true }),
    );
    const sendButton = screen.getByRole('button', { name: 'Send now' });

    expect(sendButton).toBeEnabled();
    fireEvent.click(sendButton);
    expect(mockSendQueuedNow).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      }),
    );
  });

  it('moves a message down the queue with the arrow keys', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    const grips = screen.getAllByTestId('queued-message-grip');

    fireEvent.keyDown(grips[0], { key: 'ArrowDown' });
    expect(mockReorderQueued).toHaveBeenCalledWith('q1', 1);

    fireEvent.keyDown(grips[1], { key: 'ArrowUp' });
    expect(mockReorderQueued).toHaveBeenCalledWith('q2', 0);
  });

  it('says that a message waits for a run process, and lets it be removed', async () => {
    renderQueue([queued({ server: { id: 'server-q1', status: 'queued', waiting: true } })]);
    expect(screen.getByText('Waiting until agents are available')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove message'));
    });
    expect(mockDiscardQueued).toHaveBeenCalled();
  });

  it('keeps interrupt and removal available from the phone menu for the chosen message', async () => {
    mockWide = false;
    const message = queued({ id: 'later' });
    renderQueue([queued(), message]);
    const row = within(screen.getAllByRole('listitem')[1]);
    fireEvent.click(row.getByRole('button', { name: 'Interrupt now' }));
    expect(mockSendQueuedNow).toHaveBeenCalledWith(message, { preempt: true });
    await act(async () => {
      fireEvent.click(row.getByRole('button', { name: 'Remove message' }));
    });
    expect(mockDiscardQueued).toHaveBeenCalledWith(message);
  });

  it('offers moves only within the local segment of the phone queue', () => {
    mockWide = false;
    renderQueue([
      queued({ id: 'q1' }),
      queued({ id: 'q2' }),
      queued({ id: 'saved', server: { id: 'saved', status: 'queued', revision: 1 } }),
      queued({ id: 'q3' }),
    ]);
    const up = screen.getAllByRole('button', { name: 'Move up' });
    const down = screen.getAllByRole('button', { name: 'Move down' });
    expect(up[0]).toBeDisabled();
    expect(up[1]).toBeEnabled();
    expect(down[1]).toBeDisabled();
    expect(up[2]).toBeDisabled();
    expect(down[2]).toBeDisabled();
    expect(up[3]).toBeDisabled();
    fireEvent.click(down[0]);
    expect(mockReorderQueued).toHaveBeenCalledWith('q1', 1);
  });

  it('keeps keyboard focus on the grip handle when reordering with arrow keys', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    const grips = screen.getAllByTestId('queued-message-grip');
    grips[1].focus();
    fireEvent.keyDown(grips[1], { key: 'ArrowUp' });
    expect(mockReorderQueued).toHaveBeenCalledWith('q2', 0);
    expect(grips[1]).toHaveFocus();
  });

  it('refuses to reorder across an acknowledged server-owned row', () => {
    renderQueue([
      queued({ id: 'q1' }),
      queued({ id: 'server-q1', server: { id: 'server-q1', status: 'queued', revision: 1 } }),
      queued({ id: 'q2' }),
    ]);
    const grips = screen.getAllByTestId('queued-message-grip');
    expect(grips[0]).toHaveAttribute('aria-disabled', 'true');
    expect(grips[1]).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(grips[0], { key: 'ArrowDown' });
    expect(mockReorderQueued).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Queued turns already acknowledged by the server cannot be reordered.',
        status: 'warning',
      }),
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      'Queued turns already acknowledged by the server cannot be reordered.',
    );
  });

  it('refuses to move a message past either end of the queue', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    const grips = screen.getAllByTestId('queued-message-grip');

    fireEvent.keyDown(grips[0], { key: 'ArrowUp' });
    fireEvent.keyDown(grips[1], { key: 'ArrowDown' });
    expect(mockReorderQueued).not.toHaveBeenCalled();
  });

  it('announces where a moved message landed', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    fireEvent.keyDown(screen.getAllByTestId('queued-message-grip')[0], { key: 'ArrowDown' });
    expect(screen.getByRole('status')).toHaveTextContent('Moved to 2 of 2');
  });

  /* Swapping the handle out from under a keyboard user is how focus gets
     dropped to the top of the page when a drain shrinks the queue. */
  it('keeps the handle when the only message has nowhere to go, and refuses to move it', () => {
    renderQueue([queued()]);
    const grip = screen.getByTestId('queued-message-grip');
    expect(grip).toHaveAttribute('aria-disabled', 'true');

    fireEvent.keyDown(grip, { key: 'ArrowDown' });
    fireEvent.keyDown(grip, { key: 'ArrowUp' });
    expect(mockReorderQueued).not.toHaveBeenCalled();
  });

  it('keeps the live region and the hint out of the list itself', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
    const list = screen.getByTestId('composer-queue');
    expect(within(list).queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
    /* Every child of the list is one of its items. */
    for (const child of Array.from(list.children)) {
      expect(child).toHaveAttribute('role', 'listitem');
    }
  });

  it('returns a trashed message to the composer before dropping it', async () => {
    const onRestore = jest.fn().mockReturnValue(true);
    renderQueue(
      [
        queued({
          id: 'q1',
          files: [{ file_id: 'f1' }] as never,
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        }),
      ],
      steering,
      { onRestoreToComposer: onRestore },
    );
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove message'));
    });
    expect(onRestore).toHaveBeenCalledWith(
      'follow up on this',
      [{ file_id: 'f1' }],
      {
        quotes: [],
        manualSkills: [],
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      },
      CONVO_ID,
    );
    expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
  });

  /* The composer refuses when it is occupied or the user has moved on. Dropping
     the message anyway is the only path here that can destroy text outright. */
  it('keeps the message queued when the composer refuses to take it back', async () => {
    const onRestore = jest.fn().mockReturnValue(false);
    renderQueue([queued({ id: 'q1' })], steering, { onRestoreToComposer: onRestore });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove message'));
    });
    expect(onRestore).toHaveBeenCalled();
    expect(mockRemoveQueued).not.toHaveBeenCalled();
    /* Keeping the words is right; saying nothing about it is not. Without this
       the row simply does not react and the button reads as broken. */
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Clear the message box in this chat to take this message back.',
      }),
    );
    /* A run end that landed while this row was claimed had no unclaimed row to
       drain and spent its one-shot signal. The row is back in the queue, so a
       signal has to go back with it or these words wait for another run. */
    expect(mockRewakeDrain).toHaveBeenCalledWith(CONVO_ID);
  });

  /* Discarding the parked server copy leaves the row only in memory, so a
     composer that refuses has to refuse before that copy is given up. */
  it.each([
    ['Remove message', 'Clear the message box in this chat to take this message back.'],
    [
      'Edit message',
      'Clear the message box in this chat, or finish answering the question, to edit this message.',
    ],
  ])('keeps the parked copy when the composer would refuse (%s)', async (label, toast) => {
    const onRestore = jest.fn().mockReturnValue(true);
    renderQueue([queued({ id: 'q1', server: { id: 'turn', status: 'queued' } })], steering, {
      onRestoreToComposer: onRestore,
      canRestoreToComposer: jest.fn().mockReturnValue(false),
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText(label));
    });
    expect(mockDiscardQueued).not.toHaveBeenCalled();
    expect(onRestore).not.toHaveBeenCalled();
    expect(mockRemoveQueued).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message: toast }));
  });

  /* The composer passed the precheck but changed while the parked copy was
     being cancelled: the words go back on the durable queue in their place
     rather than living only in memory until the next reload. */
  it.each([
    ['Remove message', 'Clear the message box in this chat to take this message back.'],
    [
      'Edit message',
      'Clear the message box in this chat, or finish answering the question, to edit this message.',
    ],
  ])(
    're-queues a durable row the composer refuses after cancelling it (%s)',
    async (label, toast) => {
      const row = queued({
        id: 'q1',
        createdAt: 42,
        quotes: ['a quote'],
        server: { id: 'server-q1', status: 'queued' },
        parentMessageId: 'original-parent',
        expectedPredecessorCreatedAt: 41,
      });
      renderQueue([row], steering, {
        onRestoreToComposer: jest.fn().mockReturnValue(false),
        canRestoreToComposer: jest.fn().mockReturnValue(true),
      });
      await act(async () => {
        fireEvent.click(screen.getByLabelText(label));
      });
      expect(mockDiscardQueued).toHaveBeenCalled();
      expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
      expect(mockEnqueue).toHaveBeenCalledWith(
        'follow up on this',
        expect.objectContaining({
          id: 'q1',
          createdAt: 42,
          quotes: ['a quote'],
          skipUsageMark: true,
          lineage: { parentMessageId: 'original-parent', predecessorCreatedAt: 41 },
        }),
      );
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message: toast }));
    },
  );

  /* A recovered row's parked steer is its only durable copy and cannot be
     re-created once its run has ended, so the composer has to take the words
     before that copy is cancelled. */
  describe('handing a recovered row to the composer', () => {
    const recovered = () =>
      queued({ id: 'q1', recoverySteerId: 'steer-1', recoveryClientSteerId: 'client-1' });

    it.each([
      ['Remove message', 'Clear the message box in this chat to take this message back.'],
      [
        'Edit message',
        'Clear the message box in this chat, or finish answering the question, to edit this message.',
      ],
    ])('keeps the parked copy when the composer refuses (%s)', async (label, toast) => {
      renderQueue([recovered()], steering, {
        onRestoreToComposer: jest.fn().mockReturnValue(false),
        canRestoreToComposer: jest.fn().mockReturnValue(true),
      });
      await act(async () => {
        fireEvent.click(screen.getByLabelText(label));
      });
      expect(mockDiscardQueued).not.toHaveBeenCalled();
      expect(mockRemoveQueued).not.toHaveBeenCalled();
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message: toast }));
    });

    it('cancels the parked copy only after the composer took the words', async () => {
      const onRestore = jest.fn().mockReturnValue(true);
      mockDiscardQueued.mockImplementationOnce(async () => {
        expect(onRestore).toHaveBeenCalled();
        return true;
      });
      renderQueue([recovered()], steering, { onRestoreToComposer: onRestore });
      await act(async () => {
        fireEvent.click(screen.getByLabelText('Edit message'));
      });
      expect(mockDiscardQueued).toHaveBeenCalledWith(expect.objectContaining({ id: 'q1' }));
      expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
      expect(mockHoldQueued).not.toHaveBeenCalled();
    });

    it('holds the row out of the drain when the parked copy cannot be cancelled', async () => {
      mockDiscardQueued.mockResolvedValueOnce(false);
      renderQueue([recovered()], steering, {
        onRestoreToComposer: jest.fn().mockReturnValue(true),
      });
      await act(async () => {
        fireEvent.click(screen.getByLabelText('Remove message'));
      });
      expect(mockRemoveQueued).not.toHaveBeenCalled();
      expect(mockHoldQueued).toHaveBeenCalledWith('q1');
      expect(mockEnqueue).not.toHaveBeenCalled();
    });
  });

  it('keeps a local-only row in place when the composer refuses it', async () => {
    renderQueue([queued({ id: 'q1' })], steering, {
      onRestoreToComposer: jest.fn().mockReturnValue(false),
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove message'));
    });
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockRemoveQueued).not.toHaveBeenCalled();
  });

  it('reserves the local row, follows peer moves, and saves only nonempty edits', () => {
    const row = queued();
    const peer = queued({ id: 'peer', text: 'another' });
    renderQueue([row, peer]);
    const queue = queuedMessagesByConvoId(CONVO_ID);
    const store = getDefaultStore();
    fireEvent.click(screen.getAllByLabelText('Edit message')[0]);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: '  ' } });
    expect(screen.getByText('Save')).toBeDisabled();
    act(() => store.set(queue, ([editing, other]) => [other, editing]));
    fireEvent.change(field, { target: { value: 'corrected' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.get(queue)).toEqual([peer, { ...row, text: 'corrected', edited: true }]);
    fireEvent.click(screen.getAllByLabelText('Edit message')[1]);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'discard' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(store.get(queue)[1].text).toBe('corrected');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('hands the whole message to the composer to edit', async () => {
    const onEdit = jest.fn().mockReturnValue(true);
    renderQueue(
      [
        queued({
          id: 'q1',
          quotes: ['a quote'],
          manualSkills: ['writer'],
          reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
        }),
      ],
      steering,
      { onEditToComposer: onEdit },
    );
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Edit message'));
    });
    expect(onEdit).toHaveBeenCalledWith(
      'follow up on this',
      [],
      {
        quotes: ['a quote'],
        manualSkills: ['writer'],
        reasoningOverride: { key: 'reasoning_effort', value: ReasoningEffort.high },
      },
      CONVO_ID,
    );
    expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
  });

  /* Edit used to drop the row first and hand the words over second, so a
     composer that refuses (a paused question owns it) destroyed the message
     outright. Same restore-then-remove order as the trash. */
  it('keeps the message queued when the composer refuses to take it for editing', async () => {
    const onEdit = jest.fn().mockReturnValue(false);
    renderQueue([queued({ id: 'q1', quotes: ['existing quote'] })], steering, {
      onEditToComposer: onEdit,
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Edit message'));
    });
    expect(onEdit).toHaveBeenCalled();
    expect(mockRemoveQueued).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Clear the message box in this chat, or finish answering the question, to edit this message.',
      }),
    );
  });

  it('waits for discard before using the conversation-guarded edit restore', async () => {
    let settleDiscard: (value: boolean) => void = () => undefined;
    mockDiscardQueued.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settleDiscard = resolve;
      }),
    );
    const onRestore = jest.fn().mockReturnValue(true);
    renderQueue([queued({ id: 'q1', server: { id: 'turn', status: 'queued' } })], steering, {
      onRestoreToComposer: onRestore,
    });

    fireEvent.click(screen.getByLabelText('Edit message'));
    expect(onRestore).not.toHaveBeenCalled();

    await act(async () => settleDiscard(true));
    expect(onRestore).toHaveBeenCalledWith(
      'follow up on this',
      [],
      { quotes: [], manualSkills: [] },
      CONVO_ID,
    );
  });

  /* The drain takes the head at run end, and both handoffs above span an await
     before the row is dropped. Claiming the row for the whole handoff is what
     stops the drain sending a message the user is taking back. */
  describe('claiming a row for the handoff', () => {
    afterEach(() => releaseQueuedIntent('q1'));

    it.each(['Edit message', 'Remove message'] as const)(
      'holds the row across %s and lets it go afterwards',
      async (label) => {
        let settleDiscard: (value: boolean) => void = () => undefined;
        mockDiscardQueued.mockReturnValueOnce(
          new Promise<boolean>((resolve) => {
            settleDiscard = resolve;
          }),
        );
        renderQueue([queued({ id: 'q1', server: { id: 'turn', status: 'queued' } })], steering, {
          onRestoreToComposer: jest.fn().mockReturnValue(true),
        });

        fireEvent.click(screen.getByLabelText(label));
        expect(hasQueuedIntent('q1')).toBe(true);

        await act(async () => settleDiscard(true));
        expect(hasQueuedIntent('q1')).toBe(false);
        expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
      },
    );

    it('lets the row go when the handoff is refused', async () => {
      renderQueue([queued({ id: 'q1', server: { id: 'turn', status: 'queued' } })], steering, {
        onRestoreToComposer: jest.fn().mockReturnValue(false),
      });
      await act(async () => {
        fireEvent.click(screen.getByLabelText('Remove message'));
      });
      expect(hasQueuedIntent('q1')).toBe(false);
    });
  });

  /* Split view mounts two composers at once. A module-global id duplicated the
     hint element and pointed every handle at whichever copy won. */
  it('scopes the reorder hint to its own rail', () => {
    /** Split view: both panes share the app's store and differ by conversation. */
    const store = getDefaultStore();
    store.set(queuedMessagesByConvoId('left-convo'), [
      queued({ id: 'q1', text: 'left first' }),
      queued({ id: 'q2', text: 'left second' }),
    ]);
    store.set(queuedMessagesByConvoId('right-convo'), [
      queued({ id: 'q3', text: 'right first' }),
      queued({ id: 'q4', text: 'right second' }),
    ]);
    render(
      <DndProvider backend={HTML5Backend}>
        <SeedStore>
          <Queue
            steering={{ ...steering, queueKey: 'left-convo' }}
            conversationId="left-convo"
            onRestoreToComposer={jest.fn()}
            canRestoreToComposer={() => true}
            onStartNewChat={jest.fn()}
          />
        </SeedStore>
        <SeedStore>
          <Queue
            steering={{ ...steering, queueKey: 'right-convo' }}
            conversationId="right-convo"
            onRestoreToComposer={jest.fn()}
            canRestoreToComposer={() => true}
            onStartNewChat={jest.fn()}
          />
        </SeedStore>
      </DndProvider>,
    );

    const hints = screen.getAllByText(
      'Use the up and down arrow keys to move this message in the queue.',
    );
    expect(hints).toHaveLength(2);
    expect(hints[0].id).not.toBe(hints[1].id);

    const rails = screen.getAllByTestId('composer-queue');
    expect(within(rails[0]).getAllByTestId('queued-message-grip')).toHaveLength(2);
    expect(within(rails[1]).getAllByTestId('queued-message-grip')).toHaveLength(2);
    expect(rails[0]).toHaveTextContent('left first');
    expect(rails[0]).not.toHaveTextContent('right first');
    expect(rails[1]).toHaveTextContent('right first');
    for (const [railIndex, rail] of rails.entries()) {
      for (const grip of within(rail).getAllByTestId('queued-message-grip')) {
        expect(grip).toHaveAttribute('aria-describedby', hints[railIndex].id);
      }
    }
  });

  /* The region is removed with the rail and re-inserted with its old text
     still in it, which readers announce on insertion. */
  it('forgets its last announcement once the queue empties', () => {
    let setQueue: (items: QueuedMessage[]) => void = () => undefined;
    const Driver = () => {
      setQueue = useSetAtom(queuedMessagesByConvoId(CONVO_ID));
      return null;
    };
    render(
      <SeedStore
        init={() =>
          getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), [
            queued({ id: 'q1' }),
            queued({ id: 'q2' }),
          ])
        }
      >
        <Driver />
        <DndProvider backend={HTML5Backend}>
          <Queue
            steering={steering}
            conversationId={CONVO_ID}
            onRestoreToComposer={jest.fn()}
            canRestoreToComposer={() => true}
            onStartNewChat={jest.fn()}
          />
        </DndProvider>
      </SeedStore>,
    );

    fireEvent.keyDown(screen.getAllByTestId('queued-message-grip')[0], { key: 'ArrowDown' });
    expect(screen.getByRole('status')).toHaveTextContent('Moved to 2 of 2');

    act(() => setQueue([]));
    act(() => setQueue([queued({ id: 'q3', text: 'a new message' })]));
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  /* The rows move as the pointer crosses them, so the queue has already changed
     by the time a drag ends. Only a drag that never landed anywhere puts it
     back; and `didDrop` reports a landing even though the rows declare no
     `drop` handler, which is what makes the plain `hover` sortable work. */
  describe('drag reordering', () => {
    /* The handle only drags on a hover-capable pointer, and the suite's
       `matchMedia` answers `false` to everything, which is the touch device
       the rail deliberately refuses to drag on. */
    const realMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((query: string) =>
        ({
          matches: query === '(hover: hover)',
          media: query,
          onchange: null,
          addListener: jest.fn(),
          removeListener: jest.fn(),
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
          dispatchEvent: jest.fn(),
        }) as unknown as MediaQueryList) as typeof window.matchMedia;
    });
    afterEach(() => {
      window.matchMedia = realMatchMedia;
    });

    /* jsdom has no DataTransfer, and the HTML5 backend reads one off every
       event it handles. */
    const dataTransfer = () => ({
      dropEffect: 'move',
      effectAllowed: 'move',
      files: [],
      items: [],
      types: [],
      setData: () => undefined,
      getData: () => '',
      setDragImage: () => undefined,
    });

    const dragFirstRowOntoSecond = (drop: boolean) => {
      renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);
      const grip = screen.getAllByTestId('queued-message-grip')[0];
      const secondRow = screen.getAllByTestId('queued-message-row')[1];
      const dt = dataTransfer();

      fireEvent.dragStart(grip, { dataTransfer: dt });
      fireEvent.dragOver(secondRow, { dataTransfer: dt, clientY: 1 });
      if (drop) {
        fireEvent.drop(secondRow, { dataTransfer: dt, clientY: 1 });
      }
      fireEvent.dragEnd(grip, { dataTransfer: dt });
    };

    it('reorders a local row when dragged onto another local row', () => {
      dragFirstRowOntoSecond(true);
      expect(mockReorderQueued).toHaveBeenCalledWith('q1', 1);
      expect(mockRestoreQueuedOrder).not.toHaveBeenCalled();
    });

    it('puts the order back when the drag is abandoned', () => {
      dragFirstRowOntoSecond(false);
      expect(mockRestoreQueuedOrder).toHaveBeenCalledWith(['q1', 'q2']);
    });
    it('refuses a pointer reorder onto a server-owned row', () => {
      renderQueue([
        queued({ id: 'q1' }),
        queued({ id: 'q2' }),
        queued({ id: 'server-q1', server: { id: 'server-q1', status: 'queued', revision: 1 } }),
      ]);
      const grip = screen.getAllByTestId('queued-message-grip')[0];
      const serverRow = screen.getAllByTestId('queued-message-row')[2];
      const dt = dataTransfer();

      fireEvent.dragStart(grip, { dataTransfer: dt });
      fireEvent.dragOver(serverRow, { dataTransfer: dt, clientY: 1 });
      fireEvent.drop(serverRow, { dataTransfer: dt, clientY: 1 });
      fireEvent.dragEnd(grip, { dataTransfer: dt });

      expect(mockReorderQueued).not.toHaveBeenCalled();
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Queued turns already acknowledged by the server cannot be reordered.',
          status: 'warning',
        }),
      );
    });
  });

  it('shows an attachment count when files ride along', () => {
    renderQueue([queued({ files: [{ file_id: 'f1' }, { file_id: 'f2' }] as never })]);
    const attachmentLabel = screen.getByText('2 attachments');
    expect(attachmentLabel).toBeInTheDocument();
    expect(attachmentLabel.parentElement).toHaveAttribute(
      'title',
      '2 attachments queued with this message',
    );
    expect(attachmentLabel.parentElement).not.toHaveAttribute('aria-label');
    expect(screen.getByText('2 attachments queued with this message')).toHaveClass('sr-only');
  });

  it('shows a quoted-excerpt count when quotes ride along', () => {
    renderQueue([queued({ quotes: ['first', 'second'] })]);

    expect(screen.getByText('2')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('2 quoted excerpts included with this message')).toHaveClass('sr-only');
  });

  it('puts the during-run hint on each queued row', () => {
    renderQueue([queued({ id: 'q1' }), queued({ id: 'q2' })]);

    const rows = screen.getAllByTestId('queued-message-row');
    expect(screen.getAllByRole('img', { name: 'Sends when this response finishes' })).toHaveLength(
      2,
    );
    rows.forEach((row) => {
      expect(
        within(row).getByRole('img', { name: 'Sends when this response finishes' }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId('queued-caption')).not.toBeInTheDocument();
  });

  it('hides the queued hint after the run ends', () => {
    renderQueue([queued()], steeringWith({ duringRunActive: false }));
    expect(
      screen.queryByRole('img', { name: 'Sends when this response finishes' }),
    ).not.toBeInTheDocument();
  });
  it('reveals an admitted claimed row with only cancellation available', () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(revealedQueuedTurnFamily(CONVO_ID), {
      clientRequestId: 'req-1',
      parentMessageId: 'response-1',
      text: 'follow up on this',
      revealedAt: '2024-01-01T00:00:00.000Z',
    });

    try {
      renderQueue(
        [
          queued({
            id: 'q1',
            clientRequestId: 'req-1',
            server: { id: 'server-q1', status: 'claimed' },
          }),
          queued({ id: 'q2' }),
        ],
        steeringWith({ canSendQueuedNow: false, canSteer: false }),
      );

      const firstRow = within(screen.getAllByTestId('queued-message-row')[0]);
      expect(firstRow.getByText('Starting as the next turn')).toBeInTheDocument();
      expect(firstRow.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
      expect(firstRow.queryByLabelText('Edit message')).not.toBeInTheDocument();
      expect(firstRow.getByLabelText('Remove message')).toBeEnabled();
    } finally {
      jotaiStore.set(revealedQueuedTurnFamily(CONVO_ID), null);
    }
  });

  it('moves a claimed turn’s sole remove action into the pending user turn', async () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(revealedQueuedTurnFamily(CONVO_ID), {
      clientRequestId: 'req-1',
      parentMessageId: 'response-1',
      text: 'follow up on this',
      revealedAt: '2026-09-14T00:00:00.000Z',
    });
    try {
      renderQueue(
        [
          queued({
            id: 'q1',
            clientRequestId: 'req-1',
            server: { id: 'server-q1', status: 'claimed' },
          }),
          queued({ id: 'q2', text: 'another queued message' }),
        ],
        steeringWith({ canSendQueuedNow: false, canSteer: false }),
        { portalRequestId: 'req-1' },
      );
      const turn = within(screen.getByTestId('pending-turn'));
      expect(turn.getByLabelText('Remove message')).toBeEnabled();
      expect(turn.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
      expect(turn.queryByLabelText('Edit message')).not.toBeInTheDocument();
      /* The row that moved into the turn plays its exit before it leaves the rail. */
      await waitFor(() => expect(screen.getAllByTestId('queued-message-row')).toHaveLength(1));
      const row = screen.getByTestId('queued-message-row');
      expect(row).toHaveTextContent('another queued message');
      expect(row).not.toHaveTextContent('follow up on this');
    } finally {
      jotaiStore.set(revealedQueuedTurnFamily(CONVO_ID), null);
    }
  });

  describe('server-owned queue states', () => {
    it('says that a row waits for the failed one above it, and lets both be sent', () => {
      renderQueue(
        [
          queued({
            id: 'q1',
            clientRequestId: 'req-1',
            server: { id: 'server-q1', status: 'rejected', errorCode: 'PREDECESSOR_FAILED' },
          }),
          queued({
            id: 'q2',
            clientRequestId: 'req-2',
            server: { id: 'server-q2', status: 'queued' },
          }),
        ],
        steeringWith({ duringRunActive: false, canSteer: false, canSendQueuedNow: true }),
      );

      const [first, second] = screen.getAllByTestId('queued-message-row').map((row) => within(row));
      expect(first.getByText('Queued message failed')).toBeInTheDocument();
      expect(first.queryByText('Waiting for the message above')).not.toBeInTheDocument();
      expect(second.getByText('Waiting for the message above')).toBeInTheDocument();
      expect(first.getByRole('button', { name: 'Send now' })).toBeEnabled();
      expect(second.getByRole('button', { name: 'Send now' })).toBeEnabled();
    });

    it.each(['sending', 'claimed', 'uncertain'] as const)(
      'disables local actions while a %s row remains server-owned',
      (status) => {
        renderQueue([queued({ server: { id: 'server-q1', status } })]);

        expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
        expect(screen.getByLabelText('Edit message')).toBeDisabled();
        expect(screen.getByLabelText('Remove message')).toBeDisabled();
        expect(screen.getByTestId('queued-interrupt-now')).toBeDisabled();
      },
    );

    it('keeps a rejected row actionable and labels its failure', () => {
      renderQueue([queued({ server: { status: 'rejected' } })]);

      expect(screen.getByText('Queued message failed')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send now' })).toBeEnabled();
      expect(screen.getByLabelText('Edit message')).toBeEnabled();
      expect(screen.getByLabelText('Remove message')).toBeEnabled();
    });

    it('keeps an acknowledged queued server row actionable', () => {
      renderQueue([queued({ server: { id: 'server-q1', status: 'queued' } })]);

      expect(screen.getByRole('button', { name: 'Send now' })).toBeEnabled();
      expect(screen.getByLabelText('Edit message')).toBeEnabled();
      expect(screen.getByLabelText('Remove message')).toBeEnabled();
    });

    it('requires reconciliation and blocks removal for an indeterminate row', () => {
      renderQueue([queued({ server: { id: 'server-q1', status: 'indeterminate' } })]);

      expect(screen.getByText('Awaiting reconciliation')).toBeInTheDocument();
      expect(screen.getByText('Awaiting reconciliation')).toHaveAttribute(
        'title',
        expect.stringContaining('could not yet confirm whether this message reached the agent'),
      );
      expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
      expect(screen.getByLabelText('Edit message')).toBeDisabled();
      expect(screen.getByLabelText('Remove message')).toBeDisabled();
    });

    it.each(['ADMISSION_UNCONFIRMED', 'STEER_DELIVERY_UNCERTAIN'] as const)(
      'lets the owner remove a %s row with the unconfirmed-delivery label and hint',
      (errorCode) => {
        renderQueue([
          queued({
            server: { id: 'server-q1', status: 'rejected', errorCode },
          }),
        ]);

        expect(screen.getByText('Delivery unconfirmed')).toHaveAttribute(
          'title',
          expect.stringContaining('Check the conversation before sending it again'),
        );
        expect(screen.queryByText('Awaiting reconciliation')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Remove message')).toBeEnabled();
      },
    );

    it.each(['PARENT_NOT_FOUND', 'PREDECESSOR_ABORTED', 'PREDECESSOR_FAILED'])(
      'explains a promoted steer held after its run was interrupted (%s)',
      (errorCode) => {
        renderQueue([
          queued({
            clientRequestId: getPromotedSteerRequestId('client-steer-1'),
            server: { id: 'server-q1', status: 'rejected', errorCode },
          }),
        ]);

        const label = screen.getByText('Interrupted, not sent');
        expect(label).toHaveAttribute('title', expect.stringContaining('server restarted'));
        expect(label).toHaveTextContent('Send it now, edit it, or remove it.');
        expect(screen.queryByText('Queued message failed')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Send now' })).toBeEnabled();
        expect(screen.getByLabelText('Remove message')).toBeEnabled();
      },
    );

    it('keeps the generic failure for a directly queued turn whose branch is gone', () => {
      renderQueue([
        queued({
          clientRequestId: 'client-request-1',
          server: { id: 'server-q1', status: 'rejected', errorCode: 'PARENT_NOT_FOUND' },
        }),
      ]);

      expect(screen.getByText('Queued message failed')).toBeInTheDocument();
      expect(screen.queryByText('Interrupted, not sent')).not.toBeInTheDocument();
    });

    it('labels an uncertain start row as possibly sent and marks a local row behind it as waiting', () => {
      renderQueue(
        [
          queued({
            id: 'q-uncertain',
            text: 'First queued message',
            needsExplicitSend: true,
            deliveryUncertain: true,
          }),
          queued({
            id: 'q-next',
            text: 'Second queued message',
          }),
        ],
        steeringWith({ duringRunActive: false, canSteer: false, canSendQueuedNow: true }),
      );

      const [first, second] = screen.getAllByTestId('queued-message-row').map((row) => within(row));
      expect(first.getByText('May already have been sent')).toBeInTheDocument();
      expect(first.queryByText('Waiting for the message above')).not.toBeInTheDocument();
      expect(first.getByRole('button', { name: 'Send now' })).toBeEnabled();
      expect(first.getByLabelText('Edit message')).toBeEnabled();
      expect(first.getByLabelText('Remove message')).toBeEnabled();

      expect(first.getByLabelText('Disable queue')).toBeDisabled();
      expect(second.getByText('Waiting for the message above')).toBeInTheDocument();
      expect(second.getByRole('button', { name: 'Send now' })).toBeEnabled();
    });

    it('blocks steering or escalating a delivery-uncertain row while another run is active', () => {
      renderQueue(
        [
          queued({
            id: 'q-uncertain',
            text: 'Possibly sent turn',
            needsExplicitSend: true,
            deliveryUncertain: true,
          }),
        ],
        steeringWith({ duringRunActive: true, canSteer: true, canSendQueuedNow: true }),
      );

      expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
      expect(screen.queryByTestId('queued-interrupt-now')).not.toBeInTheDocument();
    });

    describe('status label under the message text', () => {
      /* jsdom has no layout, so these assert structure only: the label sits
         inside the same column as the message text, after it, exactly once.
         The text element is the one carrying the full text in its title. */
      const labelInTextColumn = (labelText: string) => {
        const label = screen.getByText(labelText);
        const text = screen.getByTitle('follow up on this');
        expect(text.parentElement).toBe(label.parentElement);
        const siblings = Array.from(text.parentElement!.children);
        expect(siblings.indexOf(label)).toBeGreaterThan(siblings.indexOf(text));
        expect(screen.getAllByText(labelText)).toHaveLength(1);
        return label;
      };

      it('places the generic failure label under the text, with no hint', () => {
        renderQueue([queued({ server: { status: 'rejected' } })]);

        const label = labelInTextColumn('Queued message failed');
        expect(label).not.toHaveAttribute('title');
      });

      it('places the reconciliation label under the text, with its hint', () => {
        renderQueue([queued({ server: { id: 'server-q1', status: 'indeterminate' } })]);

        const label = labelInTextColumn('Awaiting reconciliation');
        expect(label).toHaveAttribute(
          'title',
          expect.stringContaining('could not yet confirm whether this message reached the agent'),
        );
        expect(label).toHaveTextContent(
          'We could not yet confirm whether this message reached the agent.',
        );
      });

      it('places the unconfirmed-delivery label under the text, with its hint', () => {
        renderQueue([
          queued({
            server: { id: 'server-q1', status: 'rejected', errorCode: 'ADMISSION_UNCONFIRMED' },
          }),
        ]);

        const label = labelInTextColumn('Delivery unconfirmed');
        expect(label).toHaveAttribute(
          'title',
          expect.stringContaining('Check the conversation before sending it again'),
        );
        expect(label).toHaveTextContent('Check the conversation before sending it again');
      });

      it('places the expired-uncertain label under the text, with no hint', () => {
        renderQueue([
          queued({
            server: {
              id: 'server-q1',
              status: 'uncertain',
              reconciliationExpired: true,
            },
          }),
        ]);

        const label = labelInTextColumn('Delivery unconfirmed');
        expect(label).not.toHaveAttribute('title');
      });

      it('places the interrupted label under the text, with its hint', () => {
        renderQueue([
          queued({
            clientRequestId: getPromotedSteerRequestId('client-steer-1'),
            server: { id: 'server-q1', status: 'rejected', errorCode: 'PARENT_NOT_FOUND' },
          }),
        ]);

        const label = labelInTextColumn('Interrupted, not sent');
        expect(label).toHaveAttribute('title', expect.stringContaining('server restarted'));
        expect(label).toHaveTextContent('Send it now, edit it, or remove it.');
      });

      it('shows no status label for a row without a failure state', () => {
        renderQueue([queued({ server: { id: 'server-q1', status: 'queued' } })]);

        for (const labelText of [
          'Queued message failed',
          'Awaiting reconciliation',
          'Delivery unconfirmed',
          'Interrupted, not sent',
        ]) {
          expect(screen.queryByText(labelText)).not.toBeInTheDocument();
        }
      });

      it('shows a refusal and a status label together, each once, in order', () => {
        renderQueue([
          queued({
            refusal: { plugin: 'Guard', failed: false, reason: 'No version.', canSend: false },
            server: { status: 'rejected' },
          }),
        ]);

        const text = screen.getByTitle('follow up on this');
        const refusal = screen.getByText('Not sent. Guard: No version.');
        const label = labelInTextColumn('Queued message failed');
        expect(screen.getAllByText('Not sent. Guard: No version.')).toHaveLength(1);
        const siblings = Array.from(text.parentElement!.children);
        expect(siblings.indexOf(refusal)).toBeGreaterThan(siblings.indexOf(text));
        expect(siblings.indexOf(label)).toBeGreaterThan(siblings.indexOf(refusal));
      });
    });

    it('dismisses an expired uncertain row without discarding or restoring it', () => {
      const onRestore = jest.fn();
      renderQueue(
        [
          queued({
            server: {
              id: 'server-q1',
              status: 'uncertain',
              reconciliationExpired: true,
            },
          }),
        ],
        steering,
        { onRestoreToComposer: onRestore },
      );

      expect(screen.getByText('Delivery unconfirmed')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
      expect(screen.getByLabelText('Edit message')).toBeDisabled();

      fireEvent.click(screen.getByLabelText('Dismiss unconfirmed delivery'));
      expect(mockRemoveQueued).toHaveBeenCalledWith('q1');
      expect(mockDiscardQueued).not.toHaveBeenCalled();
      expect(onRestore).not.toHaveBeenCalled();
    });
  });

  /* Escalation is the only way to make a waiting message interrupt the reply
     rather than wait for its next tool step. Send now sends it as an ordinary
     steer; this sends it as an interrupt. */
  describe('interrupt escalation', () => {
    it('escalates the row that was clicked, as a preempt', () => {
      renderQueue([queued({ id: 'q1' }), queued({ id: 'q2', text: 'the second one' })]);
      fireEvent.click(screen.getAllByTestId('queued-interrupt-now')[1]);
      expect(mockSendQueuedNow).toHaveBeenCalledWith(expect.objectContaining({ id: 'q2' }), {
        preempt: true,
      });
    });

    it('leaves Send now as an ordinary steer', () => {
      renderQueue([queued({ id: 'q1' })]);
      fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
      expect(mockSendQueuedNow).toHaveBeenCalledWith(expect.objectContaining({ id: 'q1' }));
    });

    /* Hiding it during the pause is the discoverability gap this button
       closes: the pause is exactly when a user wants to cut the reply short. */
    it('stays visible but disabled while paused on an approval', () => {
      renderQueue([queued()], approvalPausedSteering);
      expect(screen.getByTestId('queued-interrupt-now')).toBeDisabled();
    });

    /* The drain starts the next run before its epoch lands, so a control that
       hid itself here would appear and vanish between queued sends. */
    it('stays visible but disabled before the generation epoch lands', () => {
      renderQueue([queued()], steeringWith({ canSteer: false }));
      expect(screen.getByTestId('queued-interrupt-now')).toBeDisabled();
    });

    it('offers nothing once the run is over', () => {
      renderQueue([queued()], steeringWith({ duringRunActive: false, canSteer: false }));
      expect(screen.queryByTestId('queued-interrupt-now')).not.toBeInTheDocument();
    });

    /* A recovered row is consumed atomically only by a normal generation, so
       escalating it would leave or duplicate its parked server copy. */
    it('offers nothing on a recovered row', () => {
      renderQueue([queued({ recoverySteerId: 'srv-1' })]);
      expect(screen.queryByTestId('queued-interrupt-now')).not.toBeInTheDocument();
    });

    it('disables Try again and Send anyway for server rows when Send now is unavailable', () => {
      const refusal = { plugin: 'guard', failed: true, canSend: true } as const;
      renderQueue(
        [
          queued({
            id: 'srv-refused',
            text: 'server row',
            server: { id: 'qt-1', status: 'queued' },
            refusal,
          }),
          queued({ id: 'local-refused', text: 'local row', refusal }),
        ],
        approvalPausedSteering,
      );
      const [serverRow, localRow] = screen.getAllByTestId('queued-message-row');
      expect(within(serverRow).getByRole('button', { name: 'Try again' })).toBeDisabled();
      expect(within(serverRow).getByRole('button', { name: 'Send anyway' })).toBeDisabled();
      expect(within(localRow).getByRole('button', { name: 'Try again' })).toBeEnabled();
      expect(within(localRow).getByRole('button', { name: 'Send anyway' })).toBeEnabled();
    });
  });

  describe('compositor-only queue motion', () => {
    const realMatchMedia = window.matchMedia;
    const mockMatchMedia = (reduced: boolean) => {
      window.matchMedia = ((query: string) =>
        ({
          matches:
            query === '(prefers-reduced-motion: reduce)' ? reduced : query === '(hover: hover)',
          media: query,
          onchange: null,
          addListener: jest.fn(),
          removeListener: jest.fn(),
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
          dispatchEvent: jest.fn(),
        }) as unknown as MediaQueryList) as typeof window.matchMedia;
    };

    afterEach(() => {
      window.matchMedia = realMatchMedia;
      jest.useRealTimers();
    });

    it('animates only the mounting rail once, then animates newly appended rows without inline height/transform styles', () => {
      mockMatchMedia(false);
      let setQueue: (items: QueuedMessage[]) => void = () => undefined;
      const Driver = () => {
        setQueue = useSetAtom(queuedMessagesByConvoId(CONVO_ID));
        return null;
      };
      const { container } = render(
        <SeedStore
          init={() =>
            getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), [queued({ id: 'q1' })])
          }
        >
          <Driver />
          <DndProvider backend={HTML5Backend}>
            <Queue
              steering={steering}
              conversationId={CONVO_ID}
              onRestoreToComposer={jest.fn()}
              canRestoreToComposer={() => true}
              onStartNewChat={jest.fn()}
            />
          </DndProvider>
        </SeedStore>,
      );

      const rail = container.querySelector('[data-queue-rail="true"]') as HTMLElement;
      expect(rail).toHaveAttribute('data-queue-enter', 'true');
      expect(rail.style.height).toBe('');

      const initialRow = screen.getByTestId('queued-message-row');
      expect(initialRow).not.toHaveAttribute('data-queue-row-enter');
      expect(initialRow.style.height).toBe('');
      expect(initialRow.style.transform).toBe('');

      const dispatchAnimEnd = (target: HTMLElement, animationName: string) => {
        const event = Object.assign(new Event('animationend', { bubbles: true }), {
          animationName,
        });
        fireEvent(target, event);
      };

      // Child animationend must not prematurely clear the rail entrance.
      dispatchAnimEnd(initialRow, 'composer-queue-enter');
      expect(rail).toHaveAttribute('data-queue-enter', 'true');

      // Wrong animationName on rail itself must not clear it either.
      dispatchAnimEnd(rail, 'other-animation');
      expect(rail).toHaveAttribute('data-queue-enter', 'true');

      // Guarded own animationend clears data-queue-enter cleanly.
      dispatchAnimEnd(rail, 'composer-queue-enter');
      expect(rail).not.toHaveAttribute('data-queue-enter');

      // Appending a second row while the rail is open plays a one-shot row entrance.
      act(() => setQueue([queued({ id: 'q1' }), queued({ id: 'q2', text: 'second' })]));
      const rows = screen.getAllByTestId('queued-message-row');
      expect(rows[0]).not.toHaveAttribute('data-queue-row-enter');
      expect(rows[1]).toHaveAttribute('data-queue-row-enter', 'true');

      // Reordering cancels an in-flight row entrance immediately so moved DOM nodes never replay it.
      act(() => setQueue([queued({ id: 'q2', text: 'second' }), queued({ id: 'q1' })]));
      const reordered = screen.getAllByTestId('queued-message-row');
      expect(reordered[0]).not.toHaveAttribute('data-queue-row-enter');
      expect(reordered[1]).not.toHaveAttribute('data-queue-row-enter');
    });

    it('clears one-shot entrance on animationcancel or bounded fallback timer and cleans up on unmount', () => {
      jest.useFakeTimers();
      mockMatchMedia(false);
      let setQueue: (items: QueuedMessage[]) => void = () => undefined;
      const Driver = () => {
        setQueue = useSetAtom(queuedMessagesByConvoId(CONVO_ID));
        return null;
      };
      const { container, unmount } = render(
        <SeedStore
          init={() =>
            getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), [queued({ id: 'q1' })])
          }
        >
          <Driver />
          <DndProvider backend={HTML5Backend}>
            <Queue
              steering={steering}
              conversationId={CONVO_ID}
              onRestoreToComposer={jest.fn()}
              canRestoreToComposer={() => true}
              onStartNewChat={jest.fn()}
            />
          </DndProvider>
        </SeedStore>,
      );

      const rail = container.querySelector('[data-queue-rail="true"]') as HTMLElement;
      expect(rail).toHaveAttribute('data-queue-enter', 'true');
      fireEvent(rail, new Event('animationcancel', { bubbles: false }));
      expect(rail).not.toHaveAttribute('data-queue-enter');

      act(() => setQueue([queued({ id: 'q1' }), queued({ id: 'q2', text: 'second' })]));
      const appended = screen.getAllByTestId('queued-message-row')[1];
      expect(appended).toHaveAttribute('data-queue-row-enter', 'true');

      act(() => {
        jest.advanceTimersByTime(250);
      });
      expect(appended).not.toHaveAttribute('data-queue-row-enter');

      // Unmounting with an active entrance cleans up timers cleanly.
      act(() => setQueue([queued({ id: 'q1' }), queued({ id: 'q2' }), queued({ id: 'q3' })]));
      unmount();
      expect(() => jest.advanceTimersByTime(500)).not.toThrow();
    });

    it('skips entrance motion on first render when prefers-reduced-motion is enabled', () => {
      mockMatchMedia(true);
      let setQueue: (items: QueuedMessage[]) => void = () => undefined;
      const Driver = () => {
        setQueue = useSetAtom(queuedMessagesByConvoId(CONVO_ID));
        return null;
      };
      const { container } = render(
        <SeedStore
          init={() =>
            getDefaultStore().set(queuedMessagesByConvoId(CONVO_ID), [queued({ id: 'q1' })])
          }
        >
          <Driver />
          <DndProvider backend={HTML5Backend}>
            <Queue
              steering={steering}
              conversationId={CONVO_ID}
              onRestoreToComposer={jest.fn()}
              canRestoreToComposer={() => true}
              onStartNewChat={jest.fn()}
            />
          </DndProvider>
        </SeedStore>,
      );

      const rail = container.querySelector('[data-queue-rail="true"]');
      expect(rail).not.toHaveAttribute('data-queue-enter');
      act(() => setQueue([queued({ id: 'q1' }), queued({ id: 'q2', text: 'second' })]));
      for (const row of screen.getAllByTestId('queued-message-row')) {
        expect(row).not.toHaveAttribute('data-queue-row-enter');
      }
    });
  });
});
