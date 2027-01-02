import { memo, useId, useRef, useMemo, useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import * as Ariakit from '@ariakit/react';
import { useDrag, useDrop } from 'react-dnd';
import { useAtomValue, useSetAtom } from 'jotai';
import { isPromotedSteerRequestId } from 'librechat-data-provider';
import {
  Button,
  IconButton,
  TooltipAnchor,
  DropdownPopup,
  useMediaQuery,
  useRemScale,
  useLocalize,
  useToastContext,
  disabledInkClasses,
  cn,
} from '@librechat/client';
import {
  Clock,
  Trash2,
  Pencil,
  Ellipsis,
  ChevronUp,
  ChevronDown,
  ArrowUp,
  TextQuote,
  CirclePlay,
  CirclePause,
  ScrollText,
  ShieldAlert,
  ShieldX,
  GripVertical,
  TriangleAlert,
  MessageSquarePlus,
} from 'lucide-react';
import type { AnimationEvent, NamedExoticComponent, ReactNode, RefObject } from 'react';
import type { MenuItemProps } from '@librechat/client';
import type { SteeringControls } from '../../../react/steering/useSteering';
import type { RestoreToComposer } from '../../../react/steer/restore';
import type { QueuedMessage } from '../../../core/steer/types';
import {
  escalatingSteerFamily,
  revealedQueuedTurnFamily,
  pendingSteersByConvoId,
} from '../../../react/steer/rows';
import {
  claimQueuedIntent,
  releaseQueuedIntent,
  hasQueuedIntent,
} from '../../../core/steer/intent';
import { queuedMessagesByConvoId } from '../../../react/steer/queue';
import { isQueuedTurnBlocked } from '../../../core/steer/drain';
import { useQueuedTurnPortal } from './QueuedTurnPortal';
import EscalateNowButton from '../EscalateNowButton';
import { getUnsentText } from '../../errors/unsent';
import Editor from './Editor';

const disabledRow = `${disabledInkClasses} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`;
const DRAG_TYPE = 'queued-message';
const EMPTY_QUEUE: QueuedMessage[] = [];
const QUEUE_ENTER_ANIMATION = 'composer-queue-enter';
const QUEUE_ROW_ENTER_ANIMATION = 'composer-queue-row-enter';
/** Bounded cleanup fallback when CSS `animationend` cannot fire (e.g. hidden container or jsdom). */
const ENTER_FALLBACK_MS = 220;
/** Admission holds a successor of a run that ended abnormally, or whose
 * response was never saved, for review instead of running it. */
const INTERRUPTED_RUN_CODES = new Set([
  'PARENT_NOT_FOUND',
  'PREDECESSOR_ABORTED',
  'PREDECESSOR_FAILED',
]);

function useOneShotEnter(
  ref: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  animationName: string,
  cancelNow = false,
) {
  const [entering, setEntering] = useState(() => enabled && !cancelNow);

  if (entering && (!enabled || cancelNow)) {
    setEntering(false);
  }

  useEffect(() => {
    if (!entering) {
      return;
    }
    const timer = setTimeout(() => setEntering(false), ENTER_FALLBACK_MS);
    const element = ref.current;
    const handleCancel = (event: Event) => {
      const name = (event as { animationName?: string }).animationName;
      if (event.target === element && (name == null || name === animationName)) {
        setEntering(false);
      }
    };
    element?.addEventListener('animationcancel', handleCancel);
    return () => {
      clearTimeout(timer);
      element?.removeEventListener('animationcancel', handleCancel);
    };
  }, [animationName, entering, ref]);

  const handleAnimationEnd = useCallback(
    (event: AnimationEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget || event.animationName !== animationName) {
        return;
      }
      setEntering(false);
    },
    [animationName],
  );

  return { entering, handleAnimationEnd };
}

interface DragItem {
  id: string;
  index: number;
  /** The order the drag started from, so abandoning it puts things back. */
  order: string[];
  /** Avoid repeating the same refusal while the pointer remains over a blocked row. */
  blockedTarget?: number;
}

export interface QueueProps {
  steering: SteeringControls;
  conversationId: string;
  compactionQueued?: boolean;
  onRestoreToComposer: RestoreToComposer;
  /** Whether the composer would take this conversation's words right now. */
  canRestoreToComposer: (conversationId: string) => boolean;
  /** Owned by the composer host: opens a fresh chat that starts with these words. */
  onStartNewChat: (text: string) => void;
}

interface QueueRowProps {
  message: QueuedMessage;
  index: number;
  total: number;
  /** Every queued id in order, captured when a drag starts so abandoning it
   *  can put the queue back the way it was. */
  order: string[];
  /** A server-owned row is a durable ordering boundary. */
  serverOwnedIds: ReadonlySet<string>;
  steering: SteeringControls;
  conversationId: string;
  /** One interrupt at a time: an arm is already unresolved somewhere. */
  interruptPending: boolean;
  /** Owned by the rail, so the keys are stated once rather than once per row,
   *  and scoped to THIS rail, so a split view has one hint per pane. */
  reorderHintId: string;
  onRestoreToComposer: RestoreToComposer;
  canRestoreToComposer: (conversationId: string) => boolean;
  onStartNewChat: (text: string) => void;
  /** The server has revealed this row as the next user turn; only removal remains meaningful. */
  revealed?: boolean;
  /** A failed row ahead of this one has to be sent or removed first. */
  blocked?: boolean;
  /** The matching user turn owns this row's actions when its bubble is visible. */
  portalElement?: HTMLSpanElement;
  /** Play the one-shot compositor fade only for rows appended while the rail is already open. */
  animateEnter?: boolean;
  onAnnounce: (message: string) => void;
}

function QueuedIcon({ warning, hint }: { warning: boolean; hint?: string }) {
  if (warning) {
    return <TriangleAlert className="text-status-warning h-4 w-4 shrink-0" aria-hidden="true" />;
  }
  if (!hint) {
    return <Clock className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />;
  }
  return (
    <TooltipAnchor
      description={hint}
      render={
        <span
          role="img"
          aria-label={hint}
          tabIndex={0}
          className="focus-visible:ring-text-primary flex shrink-0 cursor-help rounded-full focus-visible:ring-2 focus-visible:outline-hidden"
        >
          <Clock className="text-text-secondary h-4 w-4" aria-hidden="true" />
        </span>
      }
    />
  );
}

function QueueRow({
  message,
  index,
  total,
  order,
  serverOwnedIds,
  steering,
  conversationId,
  interruptPending,
  reorderHintId,
  onRestoreToComposer,
  canRestoreToComposer,
  onStartNewChat,
  onAnnounce,
  revealed = false,
  blocked = false,
  portalElement,
  animateEnter = false,
}: QueueRowProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const rowRef = useRef<HTMLDivElement>(null);
  const gripRef = useRef<HTMLButtonElement>(null);
  const optionsRef = useRef<HTMLButtonElement>(null);
  const { reorderQueued, restoreQueuedOrder } = steering;
  const [actionPending, setActionPending] = useState(false);
  const isRejected = message.server?.status === 'rejected';
  const isIndeterminate = message.server?.status === 'indeterminate';
  const isUnconfirmed =
    message.server?.status === 'uncertain' && message.server.reconciliationExpired === true;
  const isDeliveryUncertain = message.deliveryUncertain === true;
  const hasWarningStatus = isRejected || isUnconfirmed || isIndeterminate || isDeliveryUncertain;
  const serverActionable =
    message.server == null ||
    isRejected ||
    (message.server.id != null && message.server.status === 'queued');
  let statusLabel:
    | 'com_ui_queued_turn_reconciliation_required'
    | 'com_ui_steer_delivery_unconfirmed'
    | 'com_ui_promoted_steer_interrupted'
    | 'com_ui_queued_may_be_sent'
    | 'com_ui_queued_turn_failed' = 'com_ui_queued_turn_failed';
  /** Why the row is in that state, for a status the label alone does not explain. */
  let statusHint:
    | 'com_ui_queued_turn_reconciliation_hint'
    | 'com_ui_queued_turn_unconfirmed_hint'
    | 'com_ui_promoted_steer_interrupted_hint'
    | undefined;
  if (isIndeterminate) {
    statusLabel = 'com_ui_queued_turn_reconciliation_required';
    statusHint = 'com_ui_queued_turn_reconciliation_hint';
  } else if (isUnconfirmed) {
    statusLabel = 'com_ui_steer_delivery_unconfirmed';
  } else if (
    isRejected &&
    (message.server?.errorCode === 'ADMISSION_UNCONFIRMED' ||
      message.server?.errorCode === 'STEER_DELIVERY_UNCERTAIN')
  ) {
    /* Gave up waiting to confirm an admission: the words may or may not have
       reached the agent, so the owner checks the conversation before resending. */
    statusLabel = 'com_ui_steer_delivery_unconfirmed';
    statusHint = 'com_ui_queued_turn_unconfirmed_hint';
  } else if (
    isRejected &&
    isPromotedSteerRequestId(message.clientRequestId) &&
    INTERRUPTED_RUN_CODES.has(message.server?.errorCode ?? '')
  ) {
    /* A steer the run accepted but never applied, kept when a restart or crash
       ended that run. Its words were never sent, so the owner decides. */
    statusLabel = 'com_ui_promoted_steer_interrupted';
    statusHint = 'com_ui_promoted_steer_interrupted_hint';
  } else if (isDeliveryUncertain) {
    statusLabel = 'com_ui_queued_may_be_sent';
  }
  /* A server-owned row is a durable ordering boundary. Local rows may move
     only within their contiguous local segment; the client cannot persist a
     position change across an acknowledged row. */
  const canMoveTo = useCallback(
    (sourceIndex: number, target: number, sourceId: string) => {
      if (target < 0 || target >= total || target === sourceIndex || serverOwnedIds.has(sourceId)) {
        return false;
      }
      const start = Math.min(sourceIndex, target);
      const end = Math.max(sourceIndex, target);
      for (let position = start; position <= end; position++) {
        if (serverOwnedIds.has(order[position])) {
          return false;
        }
      }
      return true;
    },
    [order, serverOwnedIds, total],
  );
  const reorderable =
    message.server == null && order.some((_, target) => canMoveTo(index, target, message.id));
  /* HTML5 drag needs a hover-capable pointer; on touch it would take the
     gesture away from scrolling the rail. Arrow keys reorder either way. */
  const remScale = useRemScale();
  const wide = useMediaQuery(`(min-width: ${Math.round(640 * remScale)}px)`);
  const compact = !wide && portalElement == null && !revealed;
  const canDrag = useMediaQuery('(hover: hover)');
  const refuseReorder = useCallback(() => {
    const message = localize('com_ui_queue_reorder_blocked');
    showToast({ message, status: 'warning' });
    onAnnounce(message);
  }, [localize, onAnnounce, showToast]);

  const [, drop] = useDrop<DragItem>({
    accept: DRAG_TYPE,
    hover(item, monitor) {
      const bounds = rowRef.current?.getBoundingClientRect();
      const pointer = monitor.getClientOffset();
      if (item.index === index || bounds == null || pointer == null) {
        return;
      }
      /* Swap on the crossing of the midpoint rather than on entry, so a row
       * does not flip back and forth under a pointer resting on its edge. */
      const middle = (bounds.bottom - bounds.top) / 2;
      const offset = pointer.y - bounds.top;
      if (item.index < index ? offset < middle : offset > middle) {
        return;
      }
      if (!canMoveTo(item.index, index, item.id)) {
        if (item.blockedTarget !== index) {
          refuseReorder();
          item.blockedTarget = index;
        }
        return;
      }
      item.blockedTarget = undefined;
      reorderQueued(item.id, index);
      item.index = index;
    },
    /* Mark releases over the rail as successful after hover has applied the
       validated reorder; releases outside every row still restore in `end`. */
    drop: () => ({}),
  });

  const move = useCallback(
    (offset: number, focusGrip = false) => {
      const target = index + offset;
      if (target < 0 || target >= total) {
        return;
      }
      if (!canMoveTo(index, target, message.id)) {
        refuseReorder();
        return;
      }
      reorderQueued(message.id, target);
      onAnnounce(localize('com_ui_queue_moved', { 0: String(target + 1), 1: String(total) }));
      if (focusGrip) {
        gripRef.current?.focus();
      }
      requestAnimationFrame(() => rowRef.current?.scrollIntoView?.({ block: 'nearest' }));
    },
    [canMoveTo, index, total, reorderQueued, message.id, onAnnounce, localize, refuseReorder],
  );

  const [{ isDragging }, drag] = useDrag({
    type: DRAG_TYPE,
    canDrag: reorderable && canDrag,
    item: (): DragItem => ({ id: message.id, index, order }),
    collect: (monitor) => ({ isDragging: monitor.isDragging() }),
    /* The rows are moved as the pointer crosses them, so a drag the user
       abandons (Escape, or a release outside the rail) has already changed
       the queue. Dropping nowhere puts the order back. */
    end: (item, monitor) => {
      if (!monitor.didDrop()) {
        restoreQueuedOrder(item.order);
      }
    },
  });
  /* Edit and Remove both hand this row's words somewhere else across an await
     (discarding the parked server copy) and only drop the row afterwards. The
     run-end drain can land inside that gap and send the very message being
     taken back, so the row is claimed for the whole handoff and the drain skips
     anything claimed. A second click while one is open is refused rather than
     racing it. */
  const handOff = useCallback(
    async (transfer: () => Promise<boolean>) => {
      if (!claimQueuedIntent(message.id)) {
        return;
      }
      setActionPending(true);
      let handedOff = false;
      try {
        handedOff = await transfer();
      } finally {
        releaseQueuedIntent(message.id);
        setActionPending(false);
        /* The row is going back to the queue. A run end that landed while it was
           claimed found nothing unclaimed to drain and spent its one-shot
           signal on nothing, so put one back: otherwise these words sit here
           until some later generation finishes. */
        if (!handedOff) {
          steering.rewakeDrain(conversationId);
        }
      }
    },
    [message.id, steering, conversationId],
  );

  /* The composer can change while the parked copy is being cancelled, so a
     refusal after that await would leave the words only in memory, gone on the
     next reload. Put a row that had a server copy back on the durable queue,
     in its place, instead of keeping the downgraded local one. */
  const requeueDurably = useCallback(() => {
    if (message.server == null) {
      return;
    }
    steering.removeQueued(message.id);
    steering.enqueue(message.text, {
      id: message.id,
      createdAt: message.createdAt,
      files: message.files,
      quotes: message.quotes,
      manualSkills: message.manualSkills,
      ...(message.reasoningOverride != null && { reasoningOverride: message.reasoningOverride }),
      ...(message.parentMessageId != null &&
        message.expectedPredecessorCreatedAt != null && {
          lineage: {
            parentMessageId: message.parentMessageId,
            predecessorCreatedAt: message.expectedPredecessorCreatedAt,
          },
        }),
      afterStop: message.afterStop,
      skipUsageMark: true,
    });
  }, [message, steering]);

  /* Edit and Remove both move the row's words into the composer; they differ
     only in what the refusal says. */
  const handToComposer = useCallback(
    (blockedKey: 'com_ui_queue_edit_blocked' | 'com_ui_queue_remove_blocked') =>
      handOff(async () => {
        /* Refuse before the parked copy is given up: once it is discarded the
           row only lives in memory, and a composer that then refused would
           leave the words to vanish on the next reload. */
        if (!canRestoreToComposer(conversationId)) {
          showToast({ message: localize(blockedKey), status: 'warning' });
          return false;
        }
        const restore = () =>
          onRestoreToComposer(
            message.text,
            message.files,
            {
              quotes: message.quotes,
              manualSkills: message.manualSkills,
              ...(message.reasoningOverride != null && {
                reasoningOverride: message.reasoningOverride,
              }),
            },
            conversationId,
          );
        /* A recovered row's only durable copy is the steer parked on the
           server, and nothing can re-create it: its run ended, so there is no
           live generation to queue behind. The composer takes the words first,
           and the parked copy is cancelled only once they are there. */
        if (message.server == null && message.recoverySteerId != null) {
          if (!restore()) {
            showToast({ message: localize(blockedKey), status: 'warning' });
            return false;
          }
          if (await steering.discardQueued(message)) {
            steering.removeQueued(message.id);
            return true;
          }
          /* The words are in the composer and the parked copy survived, so the
             row stays for the user to settle; the drain must not send it too. */
          steering.holdQueued(message.id);
          return false;
        }
        /* A server row still has a parked copy; discard it through its durable
           receipt first, or the edited words would come back as a second
           message on the next reload. */
        if (!(await steering.discardQueued(message))) {
          return false;
        }
        /* Dropped only once the words are somewhere else. A paused question
           owns the composer, and removing the row anyway would leave the
           message nowhere at all. */
        if (restore()) {
          steering.removeQueued(message.id);
          return true;
        }
        /* Refusing silently reads as a dead button: the row stays, nothing
           moves, and the reason (a draft in the box, another chat on screen)
           is somewhere the click was not. */
        requeueDurably();
        showToast({ message: localize(blockedKey), status: 'warning' });
        return false;
      }),
    [
      handOff,
      steering,
      message,
      onRestoreToComposer,
      canRestoreToComposer,
      requeueDurably,
      conversationId,
      showToast,
      localize,
    ],
  );

  const setQueue = useSetAtom(queuedMessagesByConvoId(steering.queueKey));
  const edit = () => {
    // Changing attachments, skills or a parked turn still needs the full
    // composer and its guarded, durable handoff.
    if (
      message.server ||
      message.recoverySteerId ||
      message.refusal ||
      hasExtras ||
      message.sendUnchecked ||
      message.clientRequestId ||
      (message.needsExplicitSend && !message.heldByUser)
    ) {
      return handToComposer('com_ui_queue_edit_blocked');
    }
    if (hasQueuedIntent(message.id)) return;
    setQueue((rows) =>
      rows.map((row) =>
        row.id === message.id && row.draft == null && !row.server
          ? { ...row, draft: row.text }
          : row,
      ),
    );
  };

  const removeToComposer = useCallback(
    () => handToComposer('com_ui_queue_remove_blocked'),
    [handToComposer],
  );

  drop(rowRef);
  drag(gripRef);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [initialIndex] = useState(index);
  const { entering, handleAnimationEnd } = useOneShotEnter(
    rowRef,
    animateEnter && !reducedMotion && portalElement == null,
    QUEUE_ROW_ENTER_ANIMATION,
    isDragging || index !== initialIndex,
  );

  const fileCount = message.files?.length ?? 0;
  const quoteCount = message.quotes?.length ?? 0;
  /** Any submission-owned non-steerable state (approval pause, answer mode,
   *  while waiting for a run to settle): `sendQueuedNow` has no immediate route and
   *  would no-op. Prefer the flag the hook already exposes over re-deriving it. */
  /* A recovered or delivery-uncertain item is consumed atomically only when it
     starts a normal generation (carrying its recovery id or clientRequestId for
     server deduplication). Escalating or steering it would bypass that guard. */
  const isRecovered = message.recoverySteerId != null;
  const requiresNewGeneration = isRecovered || isDeliveryUncertain;
  const reasoningRequiresNewGeneration =
    steering.duringRunActive && message.reasoningOverride != null;
  const sendDisabled =
    actionPending ||
    !serverActionable ||
    reasoningRequiresNewGeneration ||
    !steering.canSendQueuedNow ||
    (requiresNewGeneration && steering.duringRunActive);
  /** Shown for the whole run, disabled whenever steering cannot reach it:
   *  an approval pause, or the window before the start POST installs the
   *  generation epoch. Both are states the control must sit out, and hiding it
   *  through them is the discoverability gap this button closes: the pause is
   *  exactly when cutting the reply short is wanted, and the epoch window is
   *  short enough that appearing and vanishing again just reads as a flicker. */
  const showEscalate =
    !requiresNewGeneration && (steering.pausedOnApproval || steering.duringRunActive);
  const { refusal } = message;
  const RefusalIcon = refusal?.failed === true ? ShieldAlert : ShieldX;
  const resendDisabled =
    message.server != null
      ? sendDisabled
      : actionPending || (requiresNewGeneration && steering.duringRunActive);
  let sendTitle: string | undefined;
  if (steering.stopping) {
    sendTitle = localize('com_ui_send_now_stopping');
  } else if (!steering.canSendQueuedNow || reasoningRequiresNewGeneration) {
    sendTitle = localize('com_ui_send_now_paused');
  }

  /** The user's own hold keeps a row out of the run-end drain; a hold placed by a
   *  rejected steer belongs to its failure surface and is not released from here. */
  const held = message.needsExplicitSend === true;
  const heldByUser = message.heldByUser === true;
  const hasExtras = fileCount > 0 || quoteCount > 0 || (message.manualSkills?.length ?? 0) > 0;
  const toggleHold = useCallback(() => {
    steering.toggleQueuedHold(message.id, !heldByUser);
    /* Releasing after the run already ended would otherwise sit until some
       later generation finishes: nothing is left to wake the drain. */
    if (heldByUser) {
      steering.rewakeDrain(conversationId);
    }
  }, [steering, message.id, heldByUser, conversationId]);
  const startInNewChat = useCallback(
    () =>
      handOff(async () => {
        if (!(await steering.discardQueued(message))) {
          return false;
        }
        steering.removeQueued(message.id);
        onStartNewChat(message.text);
        return true;
      }),
    [handOff, steering, message, onStartNewChat],
  );

  const removeDisabled =
    portalElement != null
      ? actionPending ||
        hasQueuedIntent(message.id) ||
        (!serverActionable && !(message.server?.id != null && message.server.status === 'claimed'))
      : actionPending ||
        (!serverActionable &&
          !isUnconfirmed &&
          !(message.server?.id != null && message.server.status === 'claimed' && revealed));
  const dismiss = isUnconfirmed && portalElement == null;
  const removeLabel = localize(
    dismiss ? 'com_ui_dismiss_unconfirmed_delivery' : 'com_ui_remove_queued',
  );
  const remove = dismiss ? () => steering.removeQueued(message.id) : removeToComposer;
  const interruptDisabled =
    !steering.canSteer ||
    interruptPending ||
    actionPending ||
    reasoningRequiresNewGeneration ||
    !serverActionable;
  const interrupt = () => steering.sendQueuedNow(message, { preempt: true });

  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const movement = (offset: -1 | 1): MenuItemProps => {
    const target = index + offset;
    const allowed = canMoveTo(index, target, message.id);
    const boundary = message.server != null || serverOwnedIds.has(order[target]);
    const Icon = offset < 0 ? ChevronUp : ChevronDown;
    return {
      id: `${menuId}-move-${offset}`,
      label: localize(offset < 0 ? 'com_ui_move_up' : 'com_ui_move_down'),
      icon: <Icon className="size-4" aria-hidden="true" />,
      show: compact && total > 1,
      disabled: actionPending || !allowed,
      className: boundary ? 'aria-disabled:cursor-not-allowed' : disabledRow,
      description: boundary ? localize('com_ui_queue_reorder_blocked') : undefined,
      onClick: () => move(offset),
    };
  };
  const menuItems: MenuItemProps[] = [
    {
      className: disabledRow,
      id: `${menuId}-interrupt`,
      label: localize('com_ui_interrupt_steer_now'),
      icon: <ArrowUp className="size-4" aria-hidden="true" />,
      show: compact && showEscalate && refusal == null,
      disabled: interruptDisabled,
      onClick: interrupt,
    },
    movement(-1),
    movement(1),
    {
      className: disabledRow,
      id: `${menuId}-edit`,
      label: localize('com_ui_edit_message'),
      icon: <Pencil className="h-4 w-4" aria-hidden="true" />,
      disabled: actionPending || !serverActionable || hasQueuedIntent(message.id),
      onClick: () => void edit(),
    },
    {
      className: disabledRow,
      id: `${menuId}-new-chat`,
      label: localize('com_ui_queue_start_new_chat'),
      icon: <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />,
      show: portalElement == null,
      disabled:
        actionPending ||
        !serverActionable ||
        isRecovered ||
        hasExtras ||
        hasQueuedIntent(message.id),
      onClick: () => void startInNewChat(),
    },
    {
      className: disabledRow,
      id: `${menuId}-hold`,
      label: localize(heldByUser ? 'com_ui_queue_enable' : 'com_ui_queue_disable'),
      icon: heldByUser ? (
        <CirclePlay className="h-4 w-4" aria-hidden="true" />
      ) : (
        <CirclePause className="h-4 w-4" aria-hidden="true" />
      ),
      show: portalElement == null,
      disabled: actionPending || message.server != null || (held && !heldByUser),
      onClick: toggleHold,
    },
    {
      className: disabledRow,
      id: `${menuId}-remove`,
      label: removeLabel,
      icon: <Trash2 className="size-4" aria-hidden="true" />,
      show: compact,
      disabled: removeDisabled,
      onClick: remove,
    },
  ];
  const optionsMenu = (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      variant="tray"
      menuId={menuId}
      isOpen={menuOpen}
      setIsOpen={setMenuOpen}
      items={menuItems}
      className="z-50"
      trigger={
        <Ariakit.MenuButton
          ref={optionsRef}
          render={
            <IconButton
              label={localize('com_ui_more_options')}
              size="sm"
              shape="control"
              variant="ghost"
              data-testid="queued-message-options"
              disabled={actionPending}
            />
          }
        >
          <Ellipsis className="text-text-secondary h-4 w-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
    />
  );
  const removeButton = (
    <IconButton
      label={removeLabel}
      size="sm"
      shape="control"
      disabled={removeDisabled}
      onClick={remove}
      className="group"
      data-testid="queued-message-remove"
    >
      <Trash2
        className="text-text-secondary group-hover:text-text-destructive h-4 w-4 transition-colors"
        aria-hidden="true"
      />
    </IconButton>
  );

  if (message.draft != null) {
    return (
      <Editor
        message={message}
        queueKey={steering.queueKey}
        running={steering.duringRunActive}
        onDone={() => requestAnimationFrame(() => optionsRef.current?.focus())}
      />
    );
  }

  if (portalElement != null) {
    return createPortal(
      <span className="flex items-center gap-1">
        {removeButton}
        {serverActionable && optionsMenu}
      </span>,
      portalElement,
      message.id,
    );
  }

  return (
    <div
      ref={rowRef}
      role="listitem"
      data-testid="queued-message-row"
      data-queue-row-enter={entering ? 'true' : undefined}
      onAnimationEnd={entering ? handleAnimationEnd : undefined}
      className={cn(
        'group/queue-row min-w-0 shrink-0 text-sm transition-opacity duration-150 ease-out motion-reduce:transition-none',
        isDragging ? 'opacity-40' : 'opacity-100',
      )}
    >
      <div className="@container flex min-h-11 items-center gap-1 px-2.75 py-1.75 group-first/queue-row:pt-2.75 max-sm:ps-3.75 @max-[18rem]:gap-0 @max-[18rem]:px-1">
        <IconButton
          ref={gripRef}
          label={localize('com_ui_queue_reorder', {
            0: String(index + 1),
            1: String(total),
          })}
          size="sm"
          shape="control"
          title={!reorderable && total > 1 ? localize('com_ui_queue_reorder_blocked') : undefined}
          data-testid="queued-message-grip"
          /* Kept even when there is nowhere to move to, rather than swapped for
           an icon: a queue that drains to one message would otherwise unmount
           the handle a keyboard user was holding, dropping focus to the top of
           the page. */
          aria-disabled={!reorderable}
          /* A handle announces what it is but not how to work it, and the keys
           are the only way through it without a pointer. */
          aria-describedby={reorderable ? reorderHintId : undefined}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
              return;
            }
            /* Both keys scroll the rail's container otherwise, which would
             chase the row the press just moved. */
            event.preventDefault();
            move(event.key === 'ArrowUp' ? -1 : 1, true);
          }}
          className={cn(
            'group',
            compact ? 'hidden' : 'max-sm:hidden',
            reorderable ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
            canDrag && reorderable && 'touch-none',
          )}
        >
          <GripVertical
            className={cn(
              'text-text-secondary group-hover:text-text-primary h-4 w-4 transition-colors',
              !reorderable && 'opacity-40',
            )}
            aria-hidden="true"
          />
        </IconButton>
        {refusal == null ? (
          <QueuedIcon
            warning={hasWarningStatus}
            hint={
              steering.duringRunActive && !steering.stopping
                ? localize('com_ui_steer_queued_info')
                : undefined
            }
          />
        ) : (
          <RefusalIcon className="text-text-destructive size-4 shrink-0" aria-hidden="true" />
        )}
        <span className="ms-1 flex min-w-0 flex-1 flex-col gap-0.5 @md:flex-row @md:items-center @md:gap-1.5">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-text-primary truncate" title={message.text}>
              {message.text}
            </span>
            {refusal != null && (
              <span role="status" className="text-text-destructive text-xs wrap-anywhere">
                {getUnsentText(localize, refusal)}
              </span>
            )}
            {blocked && !revealed && !message.server?.waiting && (
              <span className="text-text-secondary text-xs">
                {localize('com_ui_queued_turn_blocked')}
              </span>
            )}
            {hasWarningStatus && (
              <span
                className="text-status-warning text-xs wrap-anywhere"
                title={statusHint != null ? localize(statusHint) : undefined}
              >
                {localize(statusLabel)}
                {statusHint != null && <span className="sr-only">{localize(statusHint)}</span>}
              </span>
            )}
          </span>
          {(quoteCount > 0 || fileCount > 0 || (heldByUser && !revealed)) && (
            <span className="flex min-w-0 flex-wrap items-center gap-1.5 @md:shrink-0">
              {quoteCount > 0 && (
                <span className="text-text-secondary flex shrink-0 items-center gap-0.5 text-xs">
                  <TextQuote className="h-3.5 w-3.5" aria-hidden="true" />
                  <span aria-hidden="true">{quoteCount}</span>
                  <span className="sr-only">
                    {localize('com_ui_queued_quote_count', { 0: String(quoteCount) })}
                  </span>
                </span>
              )}
              {fileCount > 0 && (
                <span
                  className="text-text-secondary shrink-0 text-xs"
                  title={localize('com_ui_queued_attachment_count', { 0: String(fileCount) })}
                >
                  <span className="sr-only">
                    {localize('com_ui_queued_attachment_count', { 0: String(fileCount) })}
                  </span>
                  <span aria-hidden="true">
                    {localize(
                      fileCount === 1 ? 'com_ui_attachment_count_one' : 'com_ui_attachment_count',
                      {
                        count: fileCount,
                      },
                    )}
                  </span>
                </span>
              )}
              {heldByUser && !revealed && (
                <span className="text-text-secondary min-w-0 text-xs @md:shrink-0">
                  {localize('com_ui_queue_held')}
                </span>
              )}
            </span>
          )}
        </span>
        {(revealed || message.server?.waiting) && (
          <span className="text-text-secondary shrink-0 text-xs">
            {localize(
              message.server?.waiting
                ? 'com_ui_queued_turn_waiting'
                : 'com_ui_queued_turn_starting',
            )}
          </span>
        )}
        {refusal != null && !refusal.failed && (
          <Button
            variant="outline"
            size="xs"
            shape="theme"
            disabled={actionPending}
            onClick={() => void edit()}
            className="shrink-0"
          >
            {localize('com_ui_edit')}
          </Button>
        )}
        {refusal?.failed === true && (
          <Button
            variant="outline"
            size="xs"
            shape="theme"
            disabled={resendDisabled}
            onClick={() => steering.resendQueued(message)}
            className="shrink-0"
          >
            {localize('com_ui_try_again')}
          </Button>
        )}
        {refusal?.canSend === true && (
          <Button
            variant="outline"
            size="xs"
            shape="theme"
            disabled={resendDisabled}
            onClick={() => steering.resendQueued(message, { sendUnchecked: true })}
            className="shrink-0"
          >
            {localize('com_ui_plugin_send_anyway')}
          </Button>
        )}
        {!revealed && refusal == null && (
          <>
            <Button
              variant="outline"
              size="compact"
              disabled={sendDisabled}
              aria-disabled={sendDisabled}
              title={sendTitle}
              aria-description={sendTitle}
              onClick={() => steering.sendQueuedNow(message)}
              className="mx-1 shrink-0 disabled:pointer-events-auto disabled:cursor-not-allowed"
            >
              <span className="text-text-primary">{localize('com_ui_send_now')}</span>
            </Button>
            {showEscalate && !compact && (
              <EscalateNowButton
                surface="queued"
                size="sm"
                shape="control"
                messageText={message.text}
                disabled={interruptDisabled}
                onClick={interrupt}
              />
            )}
          </>
        )}
        {!compact && removeButton}
        {!revealed && optionsMenu}
      </div>
    </div>
  );
}

interface QueueRailProps {
  queued: QueuedMessage[];
  portaledIndex: number;
  compactionQueued: boolean;
  compactionLabel: string;
  showMessages: boolean;
  reorderHintId: string;
  announcement: string;
  reducedMotion: boolean;
  renderRow: (
    message: QueuedMessage,
    index: number,
    portalElement?: HTMLSpanElement,
    animateEnter?: boolean,
  ) => ReactNode;
}

function QueueRail({
  queued,
  portaledIndex,
  compactionQueued,
  compactionLabel,
  showMessages,
  reorderHintId,
  announcement,
  reducedMotion,
  renderRow,
}: QueueRailProps) {
  const localize = useLocalize();
  const remScale = useRemScale();
  const wide = useMediaQuery(`(min-width: ${Math.round(640 * remScale)}px)`);
  const count = queued.length - (portaledIndex >= 0 ? 1 : 0);
  const scrolls = count > (wide ? 5 : 3);
  const railRef = useRef<HTMLDivElement>(null);
  const [initialIds] = useState<ReadonlySet<string>>(
    () => new Set(queued.map((message) => message.id)),
  );
  const { entering, handleAnimationEnd } = useOneShotEnter(
    railRef,
    !reducedMotion,
    QUEUE_ENTER_ANIMATION,
  );

  return (
    /* The rail lands just inside the curved ends of the composer, overlapping its 1px border. */
    <div
      ref={railRef}
      data-queue-rail="true"
      data-queue-enter={entering ? 'true' : undefined}
      onAnimationEnd={entering ? handleAnimationEnd : undefined}
      className="mx-[calc(var(--theme-composer-radius,1.75rem)+0.25rem)] -mb-px @max-[18rem]:mx-1"
    >
      <div className="border-border-light bg-surface-secondary rounded-t-theme-composer border border-b-0">
        {compactionQueued && (
          <div
            data-testid="queued-compaction-row"
            aria-hidden="true"
            className="text-text-primary flex min-h-11 items-center gap-1.5 px-3.75 py-1.5 text-sm"
          >
            <ScrollText className="text-text-secondary size-4 shrink-0" />
            <span>{compactionLabel}</span>
          </div>
        )}
        {scrolls && (
          <p className="text-text-secondary flex items-center justify-between px-3.75 py-2 text-xs">
            {localize('com_ui_queued_messages')}
            <span className="tabular-nums">{count}</span>
          </p>
        )}
        <div
          role="list"
          aria-label={localize('com_ui_queued_messages')}
          aria-hidden={!showMessages}
          data-testid={showMessages ? 'composer-queue' : undefined}
          className="flex max-h-[min(8.875rem,30dvh)] flex-col overflow-y-auto overscroll-contain sm:max-h-[min(14.625rem,30dvh)] @max-[18rem]:max-h-[14dvh]"
        >
          {queued.map((message, index) =>
            index === portaledIndex
              ? null
              : renderRow(message, index, undefined, !initialIds.has(message.id)),
          )}
        </div>
        {queued.length > 1 && (
          <span id={reorderHintId} className="sr-only">
            {localize('com_ui_queue_reorder_hint')}
          </span>
        )}
        <span role="status" aria-live="polite" className="sr-only">
          {announcement}
        </span>
      </div>
    </div>
  );
}

/**
 * Messages waiting for the current reply to finish, as a rail tucked behind
 * the composer's top edge. Local rows move within their segment by drag,
 * arrow keys on the grip or menu commands. Acknowledged rows stay in place.
 *
 * Send-now resolves itself: `sendQueuedNow` steers into the live reply when
 * the run accepts it, or sends right away once nothing is running. While a
 * run is paused on a pending approval it would only re-queue the message at
 * the front with no visible effect, so the button disables itself for that
 * case instead of pretending to act.
 */
function Queue({
  steering,
  conversationId,
  compactionQueued = false,
  onRestoreToComposer,
  canRestoreToComposer,
  onStartNewChat,
}: QueueProps) {
  const localize = useLocalize();
  /* A revealed server turn is already shown in the live thread. Keep its
     queue receipt visible only long enough to offer safe cancellation. */
  const revealed = useAtomValue(revealedQueuedTurnFamily(steering.queueKey));
  /* Per rail, not per module: split view mounts two composers at once, and a
     shared constant id would duplicate the element and point every handle's
     `aria-describedby` at whichever copy the document happened to keep. */
  const reorderHintId = useId();
  const messages = useAtomValue(queuedMessagesByConvoId(steering.queueKey));
  const queued = steering.enabled ? messages : EMPTY_QUEUE;
  const pendingSteers = useAtomValue(pendingSteersByConvoId(conversationId));
  const escalating = useAtomValue(escalatingSteerFamily(conversationId));
  /* Only one interrupt can be unresolved at a time: a second arm would seal the
     same run twice. The escalating flag covers an arm's round trip, before its
     chip can show `preempt`. */
  const interruptPending = useMemo(
    () =>
      escalating ||
      pendingSteers.some((steer) => steer.preempt === true && steer.status !== 'failed'),
    [escalating, pendingSteers],
  );
  /* Spoken only for the keys. A drag reorders on every crossing, and a reader
     narrating each one would be behind the pointer and in the way of it. */
  const [announcement, setAnnouncement] = useState('');
  const order = useMemo(() => queued.map((message) => message.id), [queued]);
  const serverOwnedIds = useMemo(
    () => new Set(queued.filter((message) => message.server != null).map((message) => message.id)),
    [queued],
  );

  /* Cleared when the rail empties or the conversation changes: the region is
     removed with the rail and re-inserted with its old text still in it, which
     readers announce on insertion, so an unrelated new message replayed the
     last move. */
  const [spokenFor, setSpokenFor] = useState(steering.queueKey);
  if (spokenFor !== steering.queueKey || (queued.length === 0 && announcement !== '')) {
    setSpokenFor(steering.queueKey);
    setAnnouncement('');
  }

  const target = useQueuedTurnPortal()?.target;
  const portaledIndex =
    target?.conversationId === conversationId &&
    revealed?.clientRequestId === target.clientRequestId
      ? queued.findIndex((message) => message.clientRequestId === target.clientRequestId)
      : -1;

  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const showMessages = queued.length > (portaledIndex >= 0 ? 1 : 0);
  const showRail = compactionQueued || showMessages;
  const compactionLabel = compactionQueued ? localize('com_ui_context_compaction_queued') : '';

  const renderRow = (
    message: QueuedMessage,
    index: number,
    portalElement?: HTMLSpanElement,
    animateEnter = false,
  ) => (
    <QueueRow
      key={message.id}
      message={message}
      index={index}
      total={queued.length}
      order={order}
      serverOwnedIds={serverOwnedIds}
      steering={steering}
      conversationId={conversationId}
      interruptPending={interruptPending}
      reorderHintId={reorderHintId}
      onRestoreToComposer={onRestoreToComposer}
      canRestoreToComposer={canRestoreToComposer}
      onStartNewChat={onStartNewChat}
      revealed={
        revealed != null &&
        message.clientRequestId != null &&
        revealed.clientRequestId === message.clientRequestId
      }
      blocked={isQueuedTurnBlocked(queued, message)}
      portalElement={portalElement}
      animateEnter={animateEnter}
      onAnnounce={setAnnouncement}
    />
  );

  return (
    <>
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {compactionLabel}
      </span>
      {showRail && (
        <QueueRail
          key={steering.queueKey}
          queued={queued}
          portaledIndex={portaledIndex}
          compactionQueued={compactionQueued}
          compactionLabel={compactionLabel}
          showMessages={showMessages}
          reorderHintId={reorderHintId}
          announcement={announcement}
          reducedMotion={reducedMotion}
          renderRow={renderRow}
        />
      )}
      {portaledIndex >= 0 &&
        target != null &&
        renderRow(queued[portaledIndex], portaledIndex, target.element)}
    </>
  );
}

const MemoQueue: NamedExoticComponent<QueueProps> = memo(Queue);

export default MemoQueue;
