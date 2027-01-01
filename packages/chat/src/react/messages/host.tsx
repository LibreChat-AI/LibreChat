import { memo, useRef, createContext, useContext } from 'react';
import type {
  Agent,
  Agents,
  AgentDisplay,
  TFile,
  TMessage,
  TAttachment,
  TConversation,
  SearchResultData,
  TEndpointsConfig,
  TForkConvoRequest,
  TAcceptRatingRequest,
  TUpdateFeedbackRequest,
  TUpdateFeedbackResponse,
} from 'librechat-data-provider';
import type {
  Context,
  Dispatch,
  Provider,
  ReactNode,
  MouseEvent,
  RefObject,
  SetStateAction,
  NamedExoticComponent,
} from 'react';
import type { WakeupDisplay } from '../../core/parts/wakeup';
import type { TAskFunction } from '../../core';

/** What a row's text body renders from. */
export type MessageBodySlotProps = {
  ask: TAskFunction;
  edit: boolean;
  isLast: boolean;
  text: string;
  message: TMessage;
  enterEdit: (cancel: boolean) => void;
  error: boolean;
  isSubmitting: boolean;
  isResuming?: boolean;
  unfinished: boolean;
  isCreatedByUser: boolean;
  siblingIdx: number;
  setSiblingIdx: (value: number) => void;
};

/** What the wake-up card renders from. */
export type WakeupSlotProps = {
  display: WakeupDisplay;
  conversationId?: string | null;
};

/** What the subscription line of an event turn renders from. */
export type EventSubscriptionSlotProps = {
  /** The subscription the turn ran under. */
  subscription: string;
  /** The conversation's agent, whose Events section holds the subscription. */
  agentId?: string | null;
};

/** What the notice under an event turn renders from. */
export type EventNoticeSlotProps = EventSubscriptionSlotProps & {
  /** The event turn itself, so a host can tell whether it is still the latest. */
  messageId: string;
};

/** What the notice under a scheduled turn renders from. */
export type ScheduleNoticeSlotProps = Pick<EventNoticeSlotProps, 'messageId'> & {
  /** The schedule the turn ran for. */
  schedule: string;
};

/** The message a row hands a slot that draws one piece of it. */
export type MessageSlotProps = {
  message: TMessage;
};

/** What the activity slot renders the background activity of a row from. */
export type ActivitySlotProps = {
  conversationId: string;
  /** The messages whose activity the group shows, in order. */
  parentMessageIds: string[];
  hasParallelContent: boolean;
};

/** Reports, from the end marker's visibility, that the reader has seen the conversation. */
export type ReportNearBottom = (isNearBottom: boolean) => void;

/** A conversation's newest reply, as the app's conversation store holds it. */
export type SeenReply = {
  /** When the newest reply landed; absent when the conversation has none. */
  lastResponseAt?: string;
  /** The reply that stamp belongs to; absent for a manual marker or a legacy stamp. */
  lastResponseMessageId?: string;
  /** Whether the stamp is a manual "mark as unread" marker rather than a real reply. */
  lastResponseIsManual?: boolean;
  /** Whether the reply landed after the viewer last caught up with the conversation. */
  unseen: boolean;
};

/** Where a message reply's proof of being on screen came from: a terminal stream event that
 *  committed it locally, or a messages fetch from the server. */
export type ReplyProofSource = 'local' | 'server';

/** The app's read-state storage and transport, which the list's seen reporting reads and
 *  writes. Its members keep their identity across renders. */
export type ConversationSeenSource = {
  /** Reads the conversation's newest reply from the app's conversation store. */
  readReply: (conversationId: string) => SeenReply | undefined;
  /** Whether the cached messages of the conversation are still the ones that proved the reply
   *  with this stamp, from the given source. */
  hasReplyProof: (
    conversationId: string,
    lastResponseAt: string,
    from: ReplyProofSource,
  ) => boolean;
  /** Acknowledges the reply with this stamp, and no newer one, on the server. */
  markSeen: (input: { conversationId: string; lastResponseAt: string }) => void;
  /** Takes the flag a notification click raises before it focuses the window, so that focus
   *  is not read as the viewer returning to the open conversation. */
  consumeFocusSuppression: () => boolean;
};

/** The viewer's fork defaults, kept across sessions. */
export type ForkPreferences = {
  /** The fork option used without asking, when `rememberOption` is set. */
  option: string;
  setOption: (option: string) => void;
  /** Whether a fork starts its branch at the target message. */
  splitAtTarget: boolean;
  setSplitAtTarget: (value: boolean) => void;
  /** Whether the fork button forks at once with `option` instead of opening the menu. */
  rememberOption: boolean;
  setRememberOption: (value: boolean) => void;
};

/** What a fork reports back. `onSuccess` runs once the app has opened the new conversation. */
export type ForkEvents = {
  onSuccess: () => void;
  onError: (error: unknown) => void;
};

/** Starts a fork of a conversation. */
export type ForkConversation = (request: TForkConvoRequest, events: ForkEvents) => void;

/** What a feedback write reports back. */
export type MessageFeedbackEvents = {
  onSuccess: (data: TUpdateFeedbackResponse) => void;
  onError: (error: unknown) => void;
};

/** Writes a message's feedback to the server. */
export type MessageFeedbackWrite = (
  payload: TUpdateFeedbackRequest,
  events: MessageFeedbackEvents,
) => void;

/** Saves that the reader finds the result of a rated tool call fine. */
export type RatingAccept = (call: TAcceptRatingRequest) => void;

/** The renderer a message is displayed with: `full` for model text, `lite` for user markdown. */
export type MarkdownVariant = 'full' | 'lite';

/** What a row asks the host to copy. */
export type MessageCopyInput = {
  message: TMessage | null | undefined;
  /** Search results the message cites, resolved into the copied text. */
  searchResults?: { [key: string]: SearchResultData };
  /** The renderer the row displayed the message with, when it is not the authorship default. */
  variant?: MarkdownVariant;
};

/** A row's copy action: `copyToClipboard` flips `setIsCopied` on while the copied state shows. */
export type MessageCopy = {
  copyToClipboard: (setIsCopied: Dispatch<SetStateAction<boolean>>) => void;
  canCopy: boolean;
};

/** What a message author's icon is drawn from: the endpoint and model, or the agent or
 *  assistant that wrote it. */
export type MessageIconData = { endpoint?: string | null; isCreatedByUser?: boolean } & Pick<
  TConversation,
  'modelLabel'
> &
  Pick<TMessage, 'model' | 'iconURL'>;

/** The props the app's message icon renders from. */
export type MessageIconProps = {
  iconData?: MessageIconData;
  agent?: AgentDisplay;
};

/** The button a read-aloud control draws, through the row's toolbar styling. */
export type MessageAudioButtonProps = {
  onClick: (e?: MouseEvent<HTMLButtonElement>) => void;
  title: string;
  icon: ReactNode;
  isActive?: boolean;
  isVisible?: boolean;
  isDisabled?: boolean;
  className?: string;
};

/** What a row hands the app's read-aloud control: the text to speak and how to draw its button. */
export type MessageAudioProps = {
  isLast?: boolean;
  index: number;
  messageId: string;
  content: string;
  className?: string;
  renderButton?: (props: MessageAudioButtonProps) => ReactNode;
};

/**
 * A model response's usage control, rendered with the host's config and accounting data.
 *
 * `message` names the response and carries the usage recorded for it. The control is rendered
 * again when either changes, not for each frame of the response's text, so the rest of the
 * object may be a frame behind.
 */
export type MessageUsageProps = {
  children?: ReactNode;
  message: TMessage;
  conversationId?: string;
  isLast?: boolean;
};

/** The answer so far of a run that this page did not start. `messageId` is the id it is stored
 *  under, and `startedAt` when the run began. */
export type LiveAnswer = Pick<TMessage, 'messageId' | 'content'> & {
  startedAt?: number;
  /** Set while the run waits for its owner, with the page where the owner answers it. */
  waiting?: AnswerWaiting;
  /** Stops the run, for one that can be stopped from here. */
  stop?: AnswerStop;
};

export type AnswerStop = {
  run: () => void;
  isPending: boolean;
  /** The last try failed, so the control offers another one. */
  isError: boolean;
};

export type AnswerWaiting = {
  /** What the run asks. */
  payload: Agents.HumanInterruptPayload;
  href: string;
};

/**
 * Everything the message list reads from the app: viewer preferences, and render slots for the
 * pieces of a row that have not moved into this package yet. Members are hooks or slots, called
 * unconditionally, and a host stays the same object for the life of the tree it wraps.
 *
 * It is an interface so an app can declare members of rows it has not handed to this package
 * yet, by augmenting `@librechat/chat/react`.
 */
export interface MessagesHost {
  renderDeleteDialog?: (props: {
    conversation: TConversation;
    messageId: string;
    onClose: () => void;
    triggerRef: RefObject<HTMLButtonElement | null>;
  }) => ReactNode;
  /** The viewer's clock preference as `hour12`; `undefined` follows the locale's convention. */
  useHour12: () => boolean | undefined;
  /**
   * Renders the files attached to a user message, above its text, for a host with a renderer of
   * its own. Without it a row draws the package's `MessageFiles`: images inline, other files as
   * cards that open the parts host's `renderFilePreview`.
   */
  renderFiles?: (message: TMessage) => ReactNode;
  /** The viewer's fork defaults. */
  useForkPreferences: () => ForkPreferences;
  /** Forks a conversation and opens the copy; `null` where forking is unavailable. */
  useForkConversation: () => ForkConversation | null;
  /** Copies a message the way the app renders it; `canCopy` is `false` where copying is unavailable. */
  useMessageCopy: (input: MessageCopyInput) => MessageCopy;
  /** Reads the visible thread at call time; returns `undefined` outside a messages view. */
  useGetMessages: () => () => TMessage[] | undefined;
  /** Whether a queued follow-up is about to start in this conversation, so no rerun races it. */
  useHasPendingTurn: (conversationId: string) => boolean;
  /** Renders the app's read-aloud control, or `null` while read-aloud is off. */
  renderMessageAudio: (props: MessageAudioProps) => ReactNode;
  renderMessageUsage?: (props: MessageUsageProps) => ReactNode;
  /** The element the app's conversation screenshot captures; none outside a screenshot provider. */
  useScreenshotTarget: () => RefObject<HTMLDivElement> | undefined;
  /** Whether the viewer asked the thread to follow new content to the bottom. */
  useAutoScroll: () => boolean;
  /** Whether the viewer keeps the thread scrolling to new text while a response is written.
   *  A host without the preference follows. */
  useFollowResponse?: () => boolean;
  /** The read-state storage the list marks a conversation seen through. */
  useSeenSource: () => ConversationSeenSource;
  /** Whether a run writes an answer into the conversation that the page cannot follow, such as one
   *  started through the API. The list then shows a waiting row under the question. */
  useIsAnswering?: (conversationId: string | null | undefined) => boolean;
  /** The answer such a run has written so far to `question`, for a host that can follow its stream.
   *  Called only while the waiting row is shown, which then shows the answer. */
  useAnswer?: (question: TMessage) => LiveAnswer | undefined;
  /** The conversation's cached messages, refreshed as they stream when isStreaming is set; undefined until loaded or without a conversation. */
  useIsCompactionCovered?: (
    conversationId: string | null | undefined,
    messageId: string,
  ) => boolean;
  useConversationMessages: (
    conversationId: string | null | undefined,
    isStreaming: boolean,
  ) => TMessage[] | undefined;

  /**
   * Reads the second pane's conversation at call time, without subscribing to it, so a row does
   * not re-render when that conversation changes. `null` where there is no second pane.
   */
  useGetAddedConvo: () => () => TConversation | null;
  /** The attachments that arrived while a message streamed; `useStreamedAttachments` reads them. */
  useStreamedAttachments: (messageId: string) => TAttachment[] | undefined;
  /** Writes feedback on one message of a conversation. */
  useMessageFeedback: (conversationId: string, messageId: string) => MessageFeedbackWrite;
  /**
   * Keeps with a message that its reader finds a rated tool call fine. The host updates its
   * messages at once. Without it, the note of such a call has no control for that.
   */
  useAcceptRating?: (conversationId: string, messageId: string) => RatingAccept;

  /**
   * Renders a message author's icon, for a host with icons of its own. Without it a row draws the
   * package's `MessageIcon`: the author's avatar, the endpoint's configured image, or the
   * provider's icon.
   */
  renderMessageIcon?: (props: MessageIconProps) => ReactNode;
  /**
   * The endpoints config, for the icons a deployment configured per endpoint (`iconURL`) and the
   * provider each custom endpoint names. Without it an icon comes from the message itself.
   */
  useEndpointsConfig?: () => TEndpointsConfig | null | undefined;
  /** Whether rows drop the reading-width cap and fill the pane. */
  useMaximizeChatSpace: () => boolean;
  /** Whether the thread renders as a flat row list. The flat renderer is the default;
   *  an app turns it off for the recursive tree. */
  useFlatThread: () => boolean;
  /** Whether a response by the agent the header's model selector shows drops its avatar and name
   *  (`interface.messageAuthor: whenDifferent`). */
  useHideSelectedAuthor: () => boolean;
  /** The sender a response sent now would be written with under the conversation's selection (its
   *  model spec's label, a configured name or the model's own), so a response from an earlier
   *  selection of the same model keeps its author. `undefined` when the app cannot name one. */
  useSelectedSender: (conversation: TConversation | null) => string | undefined;
  /** The agents the viewer can see by id, or `undefined` until they load. */
  useAgentsMap: () => Record<string, Agent | undefined> | undefined;
  /**
   * Renders a row's body when it has no content parts, for a host with a body of its own. Without
   * it a row draws the package's `MessageBody`.
   */
  renderMessageBody?: (props: MessageBodySlotProps) => ReactNode;
  /**
   * Renders the editor of a message being edited, in place of its body. Without it a message
   * asked to edit reads as it is.
   */
  renderMessageEditor?: (props: MessageBodySlotProps) => ReactNode;
  /**
   * Renders the card of a wake-up turn a background task or subagent posted, for a host with a
   * card of its own. Without it a row draws the package's `Wakeup`.
   */
  renderWakeup?: (props: WakeupSlotProps) => ReactNode;
  /** Renders the owner's original text of a message stored with a privacy revision. */
  renderPrivateText: (props: MessageSlotProps) => ReactNode;
  /**
   * Renders the way to the subscription an event turn ran under, such as a button that opens
   * it. A host without one shows the event alone.
   */
  renderEventSubscription?: (props: EventSubscriptionSlotProps) => ReactNode;
  /** Renders what an event turn calls for, such as allowing the tools it ran without. */
  renderEventNotice?: (props: EventNoticeSlotProps) => ReactNode;
  /** The same for a turn a schedule started. */
  renderScheduleNotice?: (props: ScheduleNoticeSlotProps) => ReactNode;
  /** Renders the background activity (subagent runs) launched from a row. */
  renderActivity: (props: ActivitySlotProps) => ReactNode;
  /** The conversation's files by id, which hydrate the files of a thread row. */
  useFileMap: () => Record<string, TFile> | undefined;
}

const noop = (): void => undefined;

const fallbackMessageCopy: MessageCopy = { copyToClipboard: noop, canCopy: false };

const fallbackForkPreferences: ForkPreferences = {
  option: '',
  setOption: noop,
  splitAtTarget: false,
  setSplitAtTarget: noop,
  rememberOption: false,
  setRememberOption: noop,
};

/** Read state with nothing behind it: no conversation is ever unseen, so nothing is written. */
/** A seen source that records nothing, for a list whose conversation has no read state. */
export const inertSeenSource: ConversationSeenSource = {
  readReply: () => undefined,
  hasReplyProof: () => false,
  markSeen: noop,
  consumeFocusSuppression: () => false,
};

const noAddedConvo = (): TConversation | null => null;

const noFeedback: MessageFeedbackWrite = noop;

const noMessages = (): TMessage[] | undefined => undefined;

/** The host rows read outside any provider before an app registers one: locale clock, no slots,
 *  no forking, no copying, no thread, no queued turn, no read-aloud, no read state. */
const fallbackHost: MessagesHost = {
  useHour12: () => undefined,
  useForkPreferences: () => fallbackForkPreferences,
  useForkConversation: () => null,
  useMessageCopy: () => fallbackMessageCopy,
  useGetMessages: () => noMessages,
  useHasPendingTurn: () => false,
  renderMessageAudio: () => null,
  useScreenshotTarget: () => useRef<HTMLDivElement>(null),
  useAutoScroll: () => false,
  useSeenSource: () => inertSeenSource,
  useIsCompactionCovered: () => false,
  useConversationMessages: () => undefined,
  useGetAddedConvo: () => noAddedConvo,
  useStreamedAttachments: () => undefined,
  useMessageFeedback: () => noFeedback,
  useMaximizeChatSpace: () => false,
  useFlatThread: () => true,
  useHideSelectedAuthor: () => false,
  useSelectedSender: () => undefined,
  useAgentsMap: () => undefined,
  renderPrivateText: () => null,
  renderActivity: () => null,
  useFileMap: () => undefined,
};

/**
 * A host from the members an app has something for; every other member is the fallback rows read
 * with no host at all. Build it once, outside render.
 */
export function createMessagesHost(overrides: Partial<MessagesHost> = {}): MessagesHost {
  const supplied = Object.entries(overrides).filter(([, member]) => member !== undefined);
  return { ...fallbackHost, ...Object.fromEntries(supplied) };
}

const MessagesHostContext = createContext<MessagesHost | null>(null);

let defaultMessageIcon: ((props: MessageIconProps) => ReactNode) | null = null;

/**
 * Registers the icon a row draws when its host names none. The package's `MessageIcon` registers
 * itself when the components entry loads, so this layer, which draws no UI of its own, can still
 * fall back to it.
 */
export function setDefaultMessageIcon(render: (props: MessageIconProps) => ReactNode): void {
  defaultMessageIcon = render;
}

export const PlaygroundEditingContext: Context<boolean> = createContext(false);
type PlaygroundGap = (message: TMessage) => ReactNode;
const PlaygroundContext = createContext<PlaygroundGap | undefined>(undefined);
export const PlaygroundGapProvider: Provider<PlaygroundGap | undefined> =
  PlaygroundContext.Provider;
export function usePlaygroundGap(): PlaygroundGap | undefined {
  return useContext(PlaygroundContext);
}

let defaultHost: MessagesHost = fallbackHost;

/**
 * Registers the host that rows rendered outside any `MessagesHostProvider` read. An app registers
 * its own once, when the module that builds it loads; a provider always wins over it.
 */
export function setDefaultMessagesHost(host: MessagesHost): void {
  defaultHost = host;
}

/** Supplies the host the message list reads from. */
export function MessagesHostProvider({
  host,
  children,
}: {
  host: MessagesHost;
  children: ReactNode;
}): ReactNode {
  return <MessagesHostContext.Provider value={host}>{children}</MessagesHostContext.Provider>;
}

/** The host of the nearest provider, else the registered default, else the fallback. */
export function useMessagesHost(): MessagesHost {
  return useContext(MessagesHostContext) ?? defaultHost;
}

/** A row's read-aloud control, drawn by the host's slot. */
export function MessageAudioSlot(props: MessageAudioProps): ReactNode {
  return useMessagesHost().renderMessageAudio(props);
}

/** Whether two renders of the usage control are for the same response with the same usage. */
export function isSameUsage(prev: MessageUsageProps, next: MessageUsageProps): boolean {
  return (
    prev.children === next.children &&
    prev.isLast === next.isLast &&
    prev.conversationId === next.conversationId &&
    prev.message.messageId === next.message.messageId &&
    prev.message.conversationId === next.message.conversationId &&
    prev.message.metadata?.usage === next.message.metadata?.usage
  );
}

/**
 * A response's token details, when the host enables usage reporting.
 *
 * The toolbar this sits in renders on every streamed frame of its response, each time with a new
 * message object. The control shows nothing of the text, so it waits for the response or its
 * usage to change: left to follow the toolbar, it rendered its popover again on every frame.
 */
export const MessageUsageSlot: NamedExoticComponent<MessageUsageProps> = memo(
  function MessageUsageSlot(props: MessageUsageProps): ReactNode {
    return useMessagesHost().renderMessageUsage?.(props) ?? null;
  },
  isSameUsage,
);

/** A message author's icon: the host's own, or the package's registered `MessageIcon`. */
export function MessageIconSlot(props: MessageIconProps): ReactNode {
  const render = useMessagesHost().renderMessageIcon ?? defaultMessageIcon;
  return render == null ? null : render(props);
}
