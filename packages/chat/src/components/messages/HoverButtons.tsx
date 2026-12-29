import React, { useState, useMemo, useCallback, useContext, memo } from 'react';
import { Copy, Check, Trash2 } from 'lucide';
import {
  Button,
  EditIcon,
  MorphIcon,
  useLocalize,
  ContinueIcon,
  TooltipAnchor,
  RegenerateIcon,
} from '@librechat/client';
import {
  getSpeechText,
  findMessageById,
  isUserInitiatedCompaction,
  isRetiredEndpoint,
  withoutFilePlaceholders,
} from 'librechat-data-provider';
import type { TConversation, TMessage, TFeedback } from 'librechat-data-provider';
import type { NamedExoticComponent, ReactNode } from 'react';
import type { MessageUsageProps } from '../../react/messages/host';
import type { FeedbackHandler } from './Feedback';
import {
  MessageAudioSlot,
  MessageUsageSlot,
  PlaygroundEditingContext,
  useMessagesHost,
  usePlaygroundGap,
  isSameUsage,
} from '../../react/messages/host';
import useGenerationsByLatest from '../../react/messages/generations';
import { hasEditablePart } from '../../core/parts/editableParts';
import { ChatContext } from '../../react/chat/context';
import ActionButton from './ActionButton';
import Feedback from './Feedback';
import Options from './Options';
import Fork from './Fork';

type THoverButtons = {
  isEditing: boolean;
  enterEdit: (cancel?: boolean) => void;
  copyToClipboard: (setIsCopied: React.Dispatch<React.SetStateAction<boolean>>) => void;
  getCanCopy: () => boolean;
  conversation: TConversation | null;
  message: TMessage;
  regenerate: () => false | void;
  handleContinue: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** The tail as of the row's last render, which the row re-renders on whenever
   *  this message enters or leaves it; compared against, never sent anywhere. */
  latestMessageId?: string;
  /** The tail at call time, for actions that send it (forking at a split target). */
  getLatestMessageId?: () => string | undefined;
  isLast: boolean;
  index: number;
  handleFeedback?: FeedbackHandler;
  /** The rating a surface holds since its last successful write, cleared ones included, drawn in
   *  place of the message's stored one. */
  rating?: { feedback: TFeedback | undefined };
  /** Controls this row leaves out whatever the message supports. Every control is offered when
   *  absent, as in LibreChat's own chat view. */
  withheld?: ReadonlySet<ToolbarAction>;
  /** A surface's own buttons, after the toolbar's. Keep the same element between renders. */
  extra?: ReactNode;
};

/** A toolbar control a surface can leave out of its rows. */
export type ToolbarAction = 'copy' | 'edit' | 'regenerate' | 'continue';

const noneWithheld: ReadonlySet<ToolbarAction> = new Set();

type HoverButtonProps = {
  id?: string;
  onClick: (e?: React.MouseEvent<HTMLButtonElement>) => void;
  title: string;
  icon: React.ReactNode;
  isActive?: boolean;
  isLast?: boolean;
  /** Fades the button in with its row; the latest message's toolbar stays visible. */
  reveal?: boolean;
  dataTestId?: string;
  disabled?: boolean;
  disabledReason?: string;
  /** Kept in the row but out of sight and out of reach: no ink, no focus, no click. Where the
   *  toolbar is centered the control also gives up its box, so the rest stay centered. */
  concealed?: boolean;
  /** The button element, for a dialog that returns focus to it. */
  buttonRef?: React.Ref<HTMLButtonElement>;
};

const noCompaction = () => false;

/**
 * Invisible rather than removed where the toolbar starts at the row's edge, so concealing the
 * trailing control moves nothing: a run starting or ending conceals one on every row of the
 * thread at once. Below `lg` the toolbar is centered and an invisible box would pull the others
 * off center, so there it leaves the flow.
 *
 * Visibility does the whole job: a hidden control takes no focus, no pointer and no place in
 * the accessibility tree. It is deliberately NOT also `disabled`. The stylesheet holds
 * `:has(:disabled)` rules and a message row is a `:has()` anchor, so a `disabled` flip inside a
 * row re-styles that row's entire subtree; flipped on every row at once that is the whole
 * transcript, 90 ms of it in a 250-message thread against 9 ms for the class alone. Mounting and
 * unmounting the button invalidates the same way.
 *
 * `data-concealed` is for the app's narrow-screen stylesheet, which forces every toolbar button
 * visible from outside any cascade layer and would otherwise outrank both utilities.
 */
const CONCEALED = 'max-lg:hidden lg:invisible';

export const HoverButton: NamedExoticComponent<HoverButtonProps> = memo(
  ({
    id,
    onClick,
    title,
    icon,
    isActive = false,
    isLast = false,
    reveal = !isLast,
    dataTestId,
    disabled = false,
    disabledReason,
    concealed = false,
    buttonRef,
  }: HoverButtonProps) => {
    return (
      <TooltipAnchor
        description={disabledReason ?? title}
        render={
          <Button
            ref={buttonRef}
            variant={reveal ? 'message-hover-reveal' : 'message-hover'}
            id={id}
            data-testid={dataTestId}
            data-hover-active={isActive || undefined}
            aria-label={title}
            aria-description={disabledReason}
            aria-hidden={concealed || undefined}
            data-concealed={concealed || undefined}
            aria-disabled={disabledReason ? true : undefined}
            onClick={concealed || disabledReason ? undefined : onClick}
            disabled={disabled}
            className={concealed ? CONCEALED : undefined}
          >
            {icon}
          </Button>
        }
      />
    );
  },
);

HoverButton.displayName = 'HoverButton';

type ToolbarIcons = Record<
  'copy' | 'copied' | 'edit' | 'regenerate' | 'regenerating' | 'continue' | 'delete',
  ReactNode
>;

/** The least time Regenerate stays turned and disabled after a click, so a fast start cannot be
 *  sent twice and the turn always completes. */
const REGENERATE_HOLD = 1000;

let toolbarIcons: ToolbarIcons | undefined;

/**
 * The toolbar's glyphs, one element each for every row. A send and its completion re-render the
 * toolbar of every row in the thread, and an element built in that render is a new `icon` prop:
 * `HoverButton`'s memo then fails for each button of each row, and the tooltip and button under
 * it render again for nothing. Built on first use, since this module must not read
 * `@librechat/client` while it loads.
 */
function getToolbarIcons(): ToolbarIcons {
  toolbarIcons ??= {
    delete: <MorphIcon icon={Trash2} size="1.125rem" />,
    copy: <MorphIcon icon={Copy} size="1.1875rem" />,
    copied: <MorphIcon icon={Check} size="1.1875rem" />,
    edit: <EditIcon size="19" />,
    regenerate: <RegenerateIcon size="19" />,
    /** One full turn: `animate-spin` turns once a second, the length of the hold. */
    regenerating: (
      <span className="flex animate-spin motion-reduce:animate-none">
        <RegenerateIcon size="19" />
      </span>
    ),
    continue: <ContinueIcon className="size-4.75" />,
  };
  return toolbarIcons;
}

/** What the toolbar takes from the pane's chat contract, beside what its row passes it. */
export type MessageToolbarProps = THoverButtons & { isSubmitting: boolean; readOnly: boolean };

const UsageMenu = memo(function UsageMenu(props: MessageUsageProps) {
  const [open, setOpen] = useState(false);
  return (
    <Options isLast={props.isLast} menuOpen={open} setMenuOpen={setOpen}>
      <MessageUsageSlot {...props} />
    </Options>
  );
}, isSameUsage);

const AvailableUsageMenu = memo(function AvailableUsageMenu(props: MessageUsageProps) {
  const { renderMessageUsage } = useMessagesHost();
  return renderMessageUsage?.({ ...props, children: <UsageMenu {...props} /> }) ?? null;
}, isSameUsage);

function ForkAvailable({ menu, fallback }: { menu: ReactNode; fallback: ReactNode }) {
  const fork = useMessagesHost().useForkConversation();
  return fork ? menu : fallback;
}

function OptionalMenu({
  canFork,
  forkMenu,
  message,
  conversationId,
  isLast,
}: {
  canFork: boolean;
  forkMenu: ReactNode;
  message: TMessage;
  conversationId?: string;
  isLast: boolean;
}) {
  const usage = !message.isCreatedByUser && (
    <AvailableUsageMenu message={message} conversationId={conversationId} isLast={isLast} />
  );
  return canFork ? <ForkAvailable menu={forkMenu} fallback={usage} /> : usage;
}

const Toolbar: NamedExoticComponent<MessageToolbarProps> = memo(function Toolbar({
  index,
  isEditing,
  enterEdit,
  copyToClipboard,
  getCanCopy,
  conversation,
  message,
  regenerate,
  handleContinue,
  latestMessageId,
  getLatestMessageId,
  isLast,
  handleFeedback,
  rating,
  isSubmitting,
  readOnly,
  withheld = noneWithheld,
  extra,
}: MessageToolbarProps): ReactNode {
  const localize = useLocalize();
  const [isCopied, setIsCopied] = useState(false);
  const {
    useGetMessages,
    useIsCompactionCovered = noCompaction,
    useHasPendingTurn,
    renderDeleteDialog,
  } = useMessagesHost();
  const renderPlaygroundGap = usePlaygroundGap();
  const editingPlayground = useContext(PlaygroundEditingContext);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const getMessages = useGetMessages();
  const hasPendingTurn = useHasPendingTurn(conversation?.conversationId ?? '');

  const retired =
    isRetiredEndpoint(conversation?.endpoint) ||
    isRetiredEndpoint(conversation?.endpointType) ||
    isRetiredEndpoint(message.endpoint);

  const eligible =
    renderDeleteDialog &&
    !retired &&
    !editingPlayground &&
    !readOnly &&
    !isSubmitting &&
    !hasPendingTurn;
  const covered = useIsCompactionCovered(
    eligible ? conversation?.conversationId : undefined,
    message.messageId,
  );

  React.useEffect(() => {
    if (
      confirmDelete &&
      (editingPlayground || isSubmitting || hasPendingTurn || readOnly || retired || covered)
    ) {
      setConfirmDelete(false);
    }
  }, [confirmDelete, editingPlayground, isSubmitting, hasPendingTurn, readOnly, retired, covered]);

  const endpoint = useMemo(() => {
    if (!conversation) {
      return '';
    }
    return conversation.endpointType ?? conversation.endpoint;
  }, [conversation]);

  /** The cache reader is stable across role corrections. Skip the indexed lookup
   *  while playground hides generation controls and read the corrected parent on exit.
   *  Search results can lack a thread, and imported replies can lack a parent. */
  const parentIsUserMessage = useMemo(() => {
    if (renderPlaygroundGap || message.isCreatedByUser === true) {
      return undefined;
    }
    const messages = getMessages();
    if (messages == null) {
      return undefined;
    }
    return findMessageById(messages, message.parentMessageId)?.isCreatedByUser === true;
  }, [getMessages, message.isCreatedByUser, message.parentMessageId, renderPlaygroundGap]);

  /** Resolved only if the row has nothing to replay, because the artifact check
   *  inside parses markdown. */
  const getHasEditablePart = useCallback(
    () => hasEditablePart({ content: withoutFilePlaceholders(message.content, message.files) }),
    [message],
  );

  /** A pending queued follow-up is a generation about to start: no rerun or
   *  continuation may race it, exactly as while a run is submitting. */
  const generationCapabilities = useGenerationsByLatest({
    isEditing,
    isSubmitting: isSubmitting || hasPendingTurn,
    error: message.error,
    endpoint: endpoint ?? '',
    messageId: message.messageId,
    searchResult: message.searchResult,
    finish_reason: message.finish_reason,
    isCreatedByUser: message.isCreatedByUser,
    getHasEditablePart,
    parentIsUserMessage,
    isUserInitiatedCompaction: isUserInitiatedCompaction(message),
    latestMessageId: latestMessageId,
    readOnly,
  });

  const {
    hideEditButton,
    regenerateOffered,
    regenerateEnabled,
    continueSupported,
    forkingSupported,
    isActiveStreamingMessage,
    isEditableEndpoint,
  } = generationCapabilities;

  const canCopy = useMemo(
    () => !isActiveStreamingMessage && getCanCopy(),
    [isActiveStreamingMessage, getCanCopy],
  );

  /** Stable for the same reason the icons are: a handler made in render is a new `onClick`. */
  const onEdit = useCallback(() => {
    if (isEditing) {
      return enterEdit(true);
    }
    enterEdit();
  }, [isEditing, enterEdit]);
  const handleCopy = useCallback(() => copyToClipboard(setIsCopied), [copyToClipboard]);
  const [regenerating, setRegenerating] = useState(false);
  const regenerateTimer = React.useRef<ReturnType<typeof setTimeout>>();
  React.useEffect(() => () => clearTimeout(regenerateTimer.current), []);
  const onRegenerate = useCallback(() => {
    if (regenerateTimer.current != null) {
      return;
    }
    if (regenerate() === false) {
      return;
    }
    setRegenerating(true);
    regenerateTimer.current = setTimeout(() => {
      regenerateTimer.current = undefined;
      setRegenerating(false);
    }, REGENERATE_HOLD);
  }, [regenerate]);
  const onContinue = useCallback(
    (e?: React.MouseEvent<HTMLButtonElement>) => e && handleContinue(e),
    [handleContinue],
  );

  if (!conversation) {
    return null;
  }

  const { isCreatedByUser, error } = message;
  const isSubagentThreadReadOnly = conversation.subagentThread != null;
  let deleteReason: string | undefined;
  if (isSubagentThreadReadOnly || conversation.messageDeletionLocked)
    deleteReason = localize('com_ui_delete_message_agent_thread');
  else if (covered) deleteReason = localize('com_ui_delete_message_compacted');
  const threadReadOnly = isSubagentThreadReadOnly || readOnly || retired;
  const icons = getToolbarIcons();
  const canFork =
    !retired &&
    !isActiveStreamingMessage &&
    !error &&
    forkingSupported &&
    Boolean(conversation.conversationId);
  const canRate = !isActiveStreamingMessage && !error && !isCreatedByUser && handleFeedback != null;
  const canDelete =
    renderDeleteDialog &&
    !editingPlayground &&
    conversation.conversationId &&
    !message.searchResult &&
    !retired &&
    (!readOnly || isSubagentThreadReadOnly) &&
    !isSubmitting &&
    !hasPendingTurn;

  const menu = (
    <Options isLast={isLast} triggerRef={triggerRef} menuOpen={menuOpen} setMenuOpen={setMenuOpen}>
      {canFork && (
        <Fork
          messageId={message.messageId}
          conversationId={conversation.conversationId}
          forkingSupported={forkingSupported}
          getLatestMessageId={getLatestMessageId ?? (() => latestMessageId)}
          isLast={isLast}
        />
      )}

      {canRate && (
        <Feedback
          handleFeedback={handleFeedback}
          feedback={rating ? rating.feedback : message.feedback}
          isLast={isLast}
        />
      )}

      {!isCreatedByUser && (
        <MessageUsageSlot
          message={message}
          conversationId={conversation.conversationId ?? undefined}
          isLast={isLast}
        />
      )}
      {canDelete && (
        <ActionButton
          aria-label={localize('com_ui_delete_message')}
          aria-description={deleteReason}
          aria-disabled={deleteReason ? true : undefined}
          plain
          className="mt-1.5"
          onClick={() => {
            if (deleteReason) return;
            setMenuOpen(false);
            setConfirmDelete(true);
          }}
        >
          {icons.delete}
        </ActionButton>
      )}
    </Options>
  );
  const speechText = getSpeechText(message);
  const playground = Boolean(renderPlaygroundGap);
  const revealOnHover = !isLast && !playground;

  return (
    <div className="group visible flex justify-center gap-0.5 self-end focus-within:outline-hidden lg:justify-start">
      {/* Text to Speech */}
      {!renderPlaygroundGap && !error && !isActiveStreamingMessage && speechText.length > 0 && (
        <MessageAudioSlot
          index={index}
          isLast={isLast}
          messageId={message.messageId}
          content={speechText}
          renderButton={(props) => (
            <HoverButton
              onClick={props.onClick}
              title={props.title}
              icon={props.icon}
              isActive={props.isActive}
              isLast={isLast}
              dataTestId={isLast && !isCreatedByUser ? 'read-aloud-button' : undefined}
            />
          )}
        />
      )}

      {/* Copy Button */}
      {!isActiveStreamingMessage && !withheld.has('copy') && (
        <HoverButton
          onClick={handleCopy}
          title={
            isCopied ? localize('com_ui_copied_to_clipboard') : localize('com_ui_copy_to_clipboard')
          }
          icon={isCopied ? icons.copied : icons.copy}
          isActive={isCopied}
          isLast={isLast}
          disabled={!canCopy}
          reveal={playground ? false : !isLast || (isSubmitting && isCreatedByUser)}
          dataTestId={!isCreatedByUser ? 'copy-response-button' : undefined}
        />
      )}

      {/* Edit Button */}
      {!threadReadOnly && isEditableEndpoint && !hideEditButton && !withheld.has('edit') && (
        <HoverButton
          id={`edit-${message.messageId}`}
          disabledReason={
            editingPlayground && !isEditing ? localize('com_ui_unsaved_changes') : undefined
          }
          onClick={onEdit}
          title={localize('com_ui_edit')}
          icon={icons.edit}
          isActive={isEditing}
          isLast={isLast}
          reveal={revealOnHover}
        />
      )}

      {/* Playground has no overflow menu: the delete action sits in the row, behind the same confirmation. */}
      {renderPlaygroundGap && canDelete && !deleteReason && (
        <HoverButton
          buttonRef={triggerRef}
          onClick={() => setConfirmDelete(true)}
          title={localize('com_ui_delete_message')}
          icon={icons.delete}
          isLast={isLast}
          reveal={false}
        />
      )}

      {/* Regenerate Button: mounted for as long as the row has a rerun to offer, and concealed
          while a run is in flight. Every row loses and regains its rerun together when a run
          starts and ends; unmounting and remounting a button on each of them is a layout of the
          whole thread at exactly the two moments the reader is waiting on. The reply being
          written is the one row that offers nothing at all, so it mounts none. */}
      {!renderPlaygroundGap &&
        !threadReadOnly &&
        regenerateOffered &&
        !isActiveStreamingMessage &&
        !withheld.has('regenerate') && (
          <HoverButton
            onClick={onRegenerate}
            title={localize('com_ui_regenerate')}
            icon={regenerating ? icons.regenerating : icons.regenerate}
            disabledReason={regenerating ? localize('com_ui_regenerating') : undefined}
            isLast={isLast}
            concealed={!regenerateEnabled}
            dataTestId={isLast ? 'regenerate-generation-button' : undefined}
          />
        )}

      {/* Continue Button */}
      {!renderPlaygroundGap &&
        !threadReadOnly &&
        continueSupported &&
        !withheld.has('continue') && (
          <HoverButton
            onClick={onContinue}
            title={localize('com_ui_continue')}
            icon={icons.continue}
            isLast={isLast}
            dataTestId={isLast ? 'continue-generation-button' : undefined}
          />
        )}
      {extra}
      {!renderPlaygroundGap &&
        (canRate || canDelete ? (
          menu
        ) : (
          <OptionalMenu
            canFork={canFork}
            forkMenu={menu}
            message={message}
            conversationId={conversation.conversationId ?? undefined}
            isLast={isLast}
          />
        ))}
      {confirmDelete &&
        canDelete &&
        !deleteReason &&
        renderDeleteDialog?.({
          conversation,
          messageId: message.messageId,
          triggerRef,
          onClose: () => setConfirmDelete(false),
        })}
    </div>
  );
});

/**
 * Reads the pane's chat contract here rather than have it passed down: a send toggles the rerun
 * controls on every row, and only the toolbar has to render for it.
 *
 * The contract is one object, replaced several times in a send as the tail moves, and the
 * toolbar reads two of its fields. This component renders for each replacement and hands those
 * two on; the toolbar under it, with its buttons and tooltips, renders when one of them changed.
 */
const HoverButtons = (props: THoverButtons): ReactNode => {
  const chat = useContext(ChatContext);
  return (
    <Toolbar
      {...props}
      isSubmitting={chat?.isSubmitting === true}
      readOnly={chat?.readOnly === true}
    />
  );
};

const MemoHoverButtons: NamedExoticComponent<THoverButtons> = memo(HoverButtons);

/**
 * The toolbar for a surface that serves no chat contract, such as an embedded chat: it is told
 * whether a run is in flight and whether the reader may take a turn, instead of reading them.
 */
export const MessageToolbar: NamedExoticComponent<MessageToolbarProps> = Toolbar;

export default MemoHoverButtons;
