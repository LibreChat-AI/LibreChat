import {
  memo,
  Suspense,
  useMemo,
  useRef,
  useState,
  useContext,
  useCallback,
  createContext,
  useLayoutEffect,
} from 'react';
import { useSetAtom } from 'jotai';
import { hasCoarsePointer, useLocalize } from '@librechat/client';
import {
  Constants,
  ContentTypes,
  getTagByKey,
  EModelEndpoint,
  toMinimalFeedback,
} from 'librechat-data-provider';
import type {
  TFeedback,
  TMessage,
  TConversation,
  StoredContentPart,
} from 'librechat-data-provider';
import type { Context, Dispatch, ReactElement, ReactNode, SetStateAction } from 'react';
import type { MessageAction, MessageActions, RowActions } from '../pane/actions';
import type { Disclosure } from '../../react/parts/disclosure';
import type { FeedbackHandler } from '../messages/Feedback';
import type { ClipboardSource } from '../../core/clipboard';
import type { ThreadRow } from '../../core/thread';
import type { TurnResult } from '../pane/send';
import {
  createUnsent,
  useRowActions,
  withheldControls,
  RowActionsProvider,
  resolveMessageActions,
} from '../pane/actions';
import ContentFilterNotice, { isContentFilteredMessage } from '../parts/ContentFilterNotice';
import PdfImageLimitNotice, { getPdfImageLimitFiles } from '../parts/PdfImageLimitNotice';
import { RowsContext, SpotContext, usePanel, useThread, useWithin } from './context';
import { SCROLLBAR_GUTTER_PROPERTY } from '../../react/messages/useScrollbarGutter';
import { getMessageClipboardSource, hasCopyableText } from '../../core/clipboard';
import { LiveAskPausesContext, useDrawnAskPauses } from '../../react/parts/ask';
import useMessageScrolling from '../../react/messages/useMessageScrolling';
import { shouldShowUnfinishedNotice } from '../../core/parts/unfinished';
import { DisclosureReportContext } from '../../react/parts/disclosure';
import { ConversationFilesProvider } from '../../react/parts/media';
import useClipboardCopy from '../../react/messages/clipboard';
import { UnfinishedMessage } from '../messages/MessageBody';
import { MessageToolbar } from '../messages/HoverButtons';
import useAttachments from '../messages/useAttachments';
import { useMessagePartsHost } from '../../react/host';
import { siblingIdxFamily } from '../../react/thread';
import { causeIn, erred, landed } from '../pane/send';
import { getPartKeyIndex } from '../../core/content';
import ScrollButton from '../messages/ScrollButton';
import { hasParallelLanes } from '../../core/lanes';
import { useChatInterface } from '../pane/config';
import { LoadingSpinner } from '../pane/ChatPane';
import { partKeys } from '../../core/parts/keys';
import { visualWords } from '../../core/visual';
import { useListedAgent } from '../pane/Agents';
import ContentRow from '../messages/ContentRow';
import { scroller } from '../messages/scroller';
import { toolNames } from '../pane/turns';
import { ForkProvider } from './Fork';
import { StoredFiles } from './Files';

export type ChatPanelMessagesProps = {
  /**
   * The actions each message offers, as LibreChat's chat view does: copy, edit and rerun a prompt,
   * regenerate, continue and rate a reply, and step between the branches a rerun made. Absent or
   * `true` offers them all; `false` draws read-only rows; `{ edit: false }` turns one off.
   */
  actions?: MessageActions;
  /** Shows the control that takes a reader who scrolled up back to the newest message. On by
   *  default. */
  scrollButton?: boolean;
  /** What each message's toolbar offers beside LibreChat's own actions: `ChatPanelAction` and
   *  `ChatPanelFork`. Drawn once for each message. */
  children?: ReactNode;
};

/** A scroll position among the messages that end with `tail`. */
type Place = { tail: string; top: number };

/** The host's own part of every toolbar. Read by it alone, so a host that renders again renders
 *  its buttons again and not the toolbars around them. */
const ExtraContext: Context<ReactNode> = createContext<ReactNode>(null);

/** The chat's messages, each with its toolbar. Nothing while a new chat is empty. */
export function ChatPanelMessages({
  actions,
  scrollButton = true,
  children,
}: ChatPanelMessagesProps): ReactElement | null {
  const { landing } = useThread('ChatPanelMessages');
  if (landing) {
    return null;
  }
  return (
    /* The message list loads on demand, so the column shows the spinner until it arrives. */
    <Suspense fallback={<LoadingSpinner />}>
      <ExtraContext.Provider value={children}>
        <ForkProvider>
          <Actions actions={actions}>
            <Column scrollButton={scrollButton} extended={children != null} />
          </Actions>
        </ForkProvider>
      </ExtraContext.Provider>
    </Suspense>
  );
}

/** The tool behind a disclosure. A card is known by its call, a group by what it holds. */
function toolOf({ content }: TMessage, disclosure: Disclosure): string | undefined {
  if (disclosure.kind === 'reasoning') {
    return undefined;
  }
  if (disclosure.kind === 'group') {
    const names = toolNames(disclosure.parts);
    return names.length === 1 ? names[0] : undefined;
  }
  /* An id alone can name two calls, so the call is found by the key its card reports. */
  const keys = partKeys(content);
  const call = content?.find(
    (part, index) =>
      part?.type === ContentTypes.TOOL_CALL &&
      keys.get(getPartKeyIndex(part, index)) === disclosure.key,
  );
  return toolNames([call])[0];
}

const noRatings: ReadonlyMap<string, { feedback: TFeedback | undefined }> = new Map();

/** What the rows below act through. */
function Actions({
  actions: wanted,
  children,
}: {
  actions?: MessageActions;
  children: ReactNode;
}): ReactElement {
  const { backend, link, view, refresh } = usePanel('ChatPanelMessages');
  const thread = useThread('ChatPanelMessages');
  const { messages } = useWithin(RowsContext, 'ChatPanelMessages', 'ChatPanelThread');
  const { owner, tail, recovering, submit, regenerate, update } = thread;
  const proceed = thread.continue;
  const agentId = view.snapshot.target?.agentId;
  /** A chat that started here has its id before its messages do, and none until its first turn runs. */
  const chatId = view.snapshot.conversationId ?? (owner === Constants.NEW_CONVO ? null : owner);
  /** Read by value, so a host writing the prop inline does not rebuild every row's toolbar. */
  const enabled = wanted !== false;
  const flags: Partial<Record<MessageAction, boolean>> = typeof wanted === 'object' ? wanted : {};
  const { copy, edit, regenerate: rerun, continue: resume, feedback, siblings } = flags;
  const offered = useMemo(
    () =>
      resolveMessageActions(
        enabled && { copy, edit, regenerate: rerun, continue: resume, feedback, siblings },
      ),
    [enabled, copy, edit, rerun, resume, feedback, siblings],
  );
  /** Ratings need the backend's feedback route and the deployment's leave. */
  const ratable = offered.has('feedback') && backend.updateFeedback != null;
  const ui = useChatInterface(backend, ratable);
  const rates = ratable && ui !== undefined && ui?.feedback !== false;
  const [ratings, setRatings] = useState(noRatings);
  const writes = useRef(new Map<string, Promise<void>>());
  const [unsent] = useState(createUnsent);
  const latest = useRef(messages);
  latest.current = messages;
  const getMessages = useCallback(() => latest.current, []);
  const end = useRef(tail);
  end.current = tail;
  const getTail = useCallback(() => end.current, []);
  const conversation = useMemo(
    (): TConversation => ({
      conversationId: chatId,
      endpoint: EModelEndpoint.agents,
      agent_id: agentId,
      title: null,
      createdAt: '',
      updatedAt: '',
    }),
    [chatId, agentId],
  );
  const note = useCallback<RowActions['note']>(
    ({ messageId }, action, feedback) =>
      link.note({ type: 'action', action, messageId, conversationId: chatId, ...feedback }),
    [link, chatId],
  );
  const disclose = useCallback<RowActions['disclose']>(
    (message, disclosure) =>
      link.note({
        type: 'disclosure',
        kind: disclosure.kind,
        open: disclosure.open,
        tool: toolOf(message, disclosure),
        messageId: message.messageId,
        conversationId: chatId,
      }),
    [link, chatId],
  );
  const withheld = useMemo(
    () => ({
      prompt: withheldControls(offered, submit != null || backend.updateMessage != null),
      reply: withheldControls(offered, false),
    }),
    [offered, submit, backend],
  );
  const actions = useMemo((): RowActions => {
    const updateMessage = backend.updateMessage?.bind(backend);
    const updateFeedback = backend.updateFeedback?.bind(backend);
    return {
      conversation,
      offered,
      withheld,
      busy: recovering,
      getTail,
      getMessages,
      regenerate:
        regenerate && offered.has('regenerate')
          ? (messageId) => void regenerate(messageId).then((accepted) => accepted && refresh())
          : undefined,
      continue:
        proceed && offered.has('continue')
          ? (messageId) => void proceed(messageId).then((accepted) => accepted && refresh())
          : undefined,
      rerun:
        submit && offered.has('edit')
          ? (text, parentMessageId, source, back) => {
              let last: TurnResult | undefined;
              const told = (result: TurnResult) => {
                /* The same answer comes as soon as it is known, and again when the turn is over. */
                if (result === last) return;
                last = result;
                if (!landed(result)) back(!erred(result), causeIn(result));
              };
              void submit(text, parentMessageId, source, told).then(
                (result) => landed(result) && refresh(),
                () => back(false),
              );
            }
          : undefined,
      unsent,
      save:
        updateMessage && update && offered.has('edit')
          ? async (message, text) => {
              await updateMessage({
                conversationId: message.conversationId ?? owner,
                messageId: message.messageId,
                text,
              });
              await update(message.messageId, { text, privacyRevision: undefined });
              note(message, 'edit');
            }
          : undefined,
      /* The rating the server stored is held for the row, as LibreChat's view keeps it, so the
         menu reopens on it; a failed write leaves the row on what it had. */
      rate:
        updateFeedback && rates
          ? async (message, value) => {
              const { messageId } = message;
              const save = async () => {
                const { feedback } = await updateFeedback(
                  { conversationId: message.conversationId ?? owner, messageId },
                  { feedback: value ? toMinimalFeedback(value) : undefined },
                );
                const stored = feedback && {
                  rating: feedback.rating,
                  tag: getTagByKey(feedback.tag ?? undefined),
                  text: feedback.text,
                };
                setRatings((held) => new Map(held).set(messageId, { feedback: stored }));
                note(message, 'feedback', {
                  rating: feedback?.rating ?? null,
                  hasText: Boolean(feedback?.text?.trim()),
                });
              };
              /** Switching branches can unmount a row before its rating has settled. */
              const previous = writes.current.get(messageId);
              const pending = previous ? previous.then(save, save) : save();
              writes.current.set(messageId, pending);
              try {
                await pending;
                return true;
              } catch {
                return false;
              } finally {
                if (writes.current.get(messageId) === pending) {
                  writes.current.delete(messageId);
                }
              }
            }
          : undefined,
      ratings,
      note,
      disclose,
    };
  }, [
    backend,
    conversation,
    offered,
    withheld,
    recovering,
    getTail,
    getMessages,
    regenerate,
    proceed,
    submit,
    unsent,
    update,
    rates,
    ratings,
    owner,
    refresh,
    note,
    disclose,
  ]);
  return <RowActionsProvider value={actions}>{children}</RowActionsProvider>;
}

/** The panel's rows never veto the scroll the way LibreChat's do, so there is nothing to lift. */
const noVeto = (): void => undefined;

/**
 * The scrolling message column of LibreChat's chat view: its rows, a reader at the end kept there
 * while a reply grows, and the control that takes one who scrolled up back down.
 */
function Column({
  scrollButton,
  extended,
}: {
  scrollButton: boolean;
  /** Whether the host adds anything to the toolbars. */
  extended: boolean;
}): ReactElement {
  const localize = useLocalize();
  const { owner, running, focus } = useThread('ChatPanelMessages');
  const { messages, rows } = useWithin(RowsContext, 'ChatPanelMessages', 'ChatPanelThread');
  /* The column mounts once per conversation and opens on its end below, so the list's own landing
     is off: it moves every container around the marker, and the host page is one of them. */
  const {
    contentRef,
    scrollableRef,
    messagesEndRef,
    followBottom,
    cancelGlide,
    isGliding,
    returnTo,
    debouncedHandleScroll,
    handleNearBottomChange,
  } = useMessageScrolling({
    messagesTree: messages,
    conversationId: owner,
    isSubmitting: running,
    abortScroll: false,
    setAbortScroll: noVeto,
    autoScroll: false,
    holdEnd: true,
  });
  /** The questions that wait for an answer here. Each is drawn once, by the card that takes it. */
  const pauses = useDrawnAskPauses(messages);
  const scrollToEnd = useCallback(() => followBottom('smooth'), [followBottom]);
  const tail = rows[rows.length - 1]?.message.messageId;
  /** Where the reader last was while nothing ran, and where a turn that branched off took them from:
   *  each a place among the messages that end with `tail`. */
  const place = useRef<Place>();
  const left = useRef<Place>();
  const remember = () => {
    const node = scrollableRef.current;
    if (!running && node && tail !== undefined) place.current = { tail, top: node.scrollTop };
  };
  const act = () => {
    if (!running) left.current = undefined;
    remember();
  };
  useLayoutEffect(() => {
    const { current: from } = left;
    const { current: last } = place;
    if (from?.tail === tail) {
      /* Nothing came of the turn, and its messages are back. */
      left.current = undefined;
      if (from) returnTo(from.top);
    } else if (running && last && !rows.some(({ message }) => message.messageId === last.tail)) {
      left.current = last;
    }
  }, [tail, rows, running, returnTo]);
  /** On a touch screen the composer would bring up the keyboard, over what the reader came to see. */
  const passFocus = useCallback(() => {
    if (!hasCoarsePointer()) focus();
  }, [focus]);
  /** The one prompt open in the editor, as LibreChat's view keeps one at a time. */
  const [editing, setEditing] = useState<string | null>(null);
  /* Sending takes the reader to the end. An edit sent again and refused opens its editor while that
     trip is under way, and has to stay in view. */
  useLayoutEffect(() => {
    if (editing != null) cancelGlide();
  }, [editing, cancelGlide]);
  useLayoutEffect(() => {
    const node = scrollableRef.current;
    if (!node) return;
    followBottom();
    /* The band the column holds back for its scrollbar, which the composer band centres
       against. LibreChat's view publishes it on the document; an embedded chat keeps it on its
       own panel so the host page is never written to. */
    const panel = node.closest<HTMLElement>('[data-chat-panel]');
    const measure = () => {
      const gutter = Math.max(0, node.offsetWidth - node.clientWidth);
      panel?.style.setProperty(SCROLLBAR_GUTTER_PROPERTY, `${gutter}px`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [followBottom, scrollableRef]);
  const last = rows.length - 1;
  return (
    <div className="relative flex-1 overflow-hidden overflow-y-auto">
      <div
        {...scroller}
        ref={scrollableRef}
        onScroll={() => {
          debouncedHandleScroll();
          remember();
        }}
        onPointerDownCapture={act}
        onKeyDownCapture={act}
      >
        {/* Below `sm` the rows have no side padding of their own: this gives them the composer's.
            From `sm` up, cap to `100cqw - 2rem` so messages stay in line with `ChatPanelComposer`
            even when the panel itself is narrower than the window. */}
        <div
          ref={contentRef}
          className="mx-auto flex w-full flex-col px-3 pt-4 pb-9 sm:max-w-[calc(100cqw_-_2rem)] sm:px-0"
        >
          {rows.length === 0 ? (
            <div className="text-text-secondary flex w-full items-center justify-center p-3 text-base">
              {localize('com_ui_nothing_found')}
            </div>
          ) : (
            <LiveAskPausesContext.Provider value={pauses}>
              <ConversationFilesProvider messages={messages}>
                {rows.map((row, index) => (
                  <Row
                    key={row.message.messageId}
                    row={row}
                    isLast={index === last}
                    isSubmitting={running && index === last && !row.message.isCreatedByUser}
                    editing={editing === row.message.messageId}
                    setEditing={setEditing}
                    extended={extended}
                  />
                ))}
              </ConversationFilesProvider>
            </LiveAskPausesContext.Provider>
          )}
          <div ref={messagesEndRef} className="h-0 w-full shrink-0" />
        </div>
      </div>
      <ScrollButton
        conversationId={owner}
        enabled={scrollButton}
        maximizeChatSpace={false}
        scrollableRef={scrollableRef}
        messagesEndRef={messagesEndRef}
        scrollHandler={scrollToEnd}
        onNearBottomChange={handleNearBottomChange}
        isGliding={isGliding}
        onFocusLost={passFocus}
      />
    </div>
  );
}

const noActions: ReadonlySet<MessageAction> = new Set();

/** What a row above the newest is told in place of that one's id, which changes twice in each turn
 *  and would draw every saved row again. */
const elsewhere = '';

/** The host's part of one message's toolbar. */
function Extra({
  message,
  conversationId,
  isLast,
  live,
}: {
  message: TMessage;
  conversationId: string;
  isLast: boolean;
  live: boolean;
}): ReactElement {
  const extra = useContext(ExtraContext);
  const spot = useMemo(
    () => ({ message, conversationId, isLast, live }),
    [message, conversationId, isLast, live],
  );
  return <SpotContext.Provider value={spot}>{extra}</SpotContext.Provider>;
}

/**
 * One message as the row LibreChat's chat view draws: its toolbar, and the switch between the
 * branches a rerun made of it, as far as the host's `messageActions` allow.
 *
 * Memoized on its row, which keeps its identity until its message changes: the list renders on
 * every frame of a reply, and the settled rows above it are skipped.
 */
const Row = memo(function Row({
  row,
  isLast,
  isSubmitting,
  editing,
  setEditing,
  extended,
}: {
  row: ThreadRow;
  isLast: boolean;
  isSubmitting: boolean;
  editing: boolean;
  setEditing: Dispatch<SetStateAction<string | null>>;
  extended: boolean;
}): ReactElement {
  const { message, siblingCount } = row;
  const localize = useLocalize();
  const actions = useRowActions();
  const offered = actions?.offered ?? noActions;
  /** What the host is told is read when it is told. A callback that changed with the message would
   *  draw the toolbar and every card again for each token of a running reply. */
  const latest = useRef(message);
  latest.current = message;
  const { attachments, searchResults } = useAttachments({
    messageId: message.messageId,
    attachments: message.attachments,
  });
  const iconData = useMemo(
    () => ({
      endpoint: message.endpoint,
      model: message.model,
      iconURL: message.iconURL,
      isCreatedByUser: message.isCreatedByUser,
    }),
    [message.endpoint, message.model, message.iconURL, message.isCreatedByUser],
  );
  /* A saved reply with text alone draws as one text part, so its markdown resolves images
     against the reply's attachments the way the parts renderer does. */
  const shown = useMemo((): TMessage => {
    if (message.isCreatedByUser || message.content != null || message.error === true) {
      return message;
    }
    const text: StoredContentPart = { type: ContentTypes.TEXT, text: message.text ?? '' };
    return { ...message, content: [text] };
  }, [message]);

  /* The row and its selection atom hold the reversed index (0 is the newest); the switch
     counts from the oldest, as LibreChat's thread rows do. */
  const setReversed = useSetAtom(siblingIdxFamily(row.parentKey));
  const note = actions?.note;
  const setSiblingIdx = useCallback(
    (value: number) => {
      setReversed(siblingCount - value - 1);
      note?.(latest.current, 'siblings');
    },
    [siblingCount, setReversed, note],
  );
  const switches = offered.has('siblings');

  const messageId = message.messageId;
  const enterEdit = useCallback(
    /* `false` opens it again after a rerun the server did not run, unless the reader has opened
       another prompt since. */
    (cancel?: boolean) =>
      setEditing((open) => {
        if (cancel === true) return open === messageId ? null : open;
        return cancel === false ? (open ?? messageId) : messageId;
      }),
    [messageId, setEditing],
  );
  const source = useMemo((): ClipboardSource => {
    const words = visualWords(localize);
    const { text, content, variant, isCreatedByUser } = getMessageClipboardSource(message);
    /* A task's results are drawn without resources, so their markers are copied as shown. */
    const typed = variant === 'lite' || isCreatedByUser === true;
    return { text, content, searchResults, isCreatedByUser: typed, words };
  }, [message, searchResults, localize]);
  const write = useClipboardCopy(source);
  const copy = useCallback(
    (setIsCopied: Dispatch<SetStateAction<boolean>>) => {
      if (write(setIsCopied)) note?.(latest.current, 'copy');
    },
    [write, note],
  );
  /* What the host draws in place of a reply's markers is not text, so a reply of markers alone
     has nothing to copy. */
  const resources = useMessagePartsHost().renderContentParts?.drawsResources === true;
  const copyable = useMemo(() => hasCopyableText({ ...source, resources }), [source, resources]);
  const getCanCopy = useCallback(() => copyable, [copyable]);
  const regenerate = actions?.regenerate;
  const onRegenerate = useCallback(() => regenerate?.(messageId), [regenerate, messageId]);
  const proceed = actions?.continue;
  const onContinue = useCallback(() => proceed?.(messageId), [proceed, messageId]);
  const rate = actions?.rate;
  const onFeedback = useCallback<FeedbackHandler>(
    ({ feedback, onSettled }) => {
      void rate?.(message, feedback).then(onSettled);
    },
    [rate, message],
  );

  /* As LibreChat's view names a reply: by its agent's record, else by the name stored with it. */
  const agent = useListedAgent(message.isCreatedByUser ? undefined : message.model);
  const label = message.isCreatedByUser
    ? localize('com_user_message')
    : agent?.name || message.sender || localize('com_ui_agent');
  const prompt = message.isCreatedByUser === true && message.content == null;
  const disclose = actions?.disclose;
  const report = useCallback(
    (disclosure: Disclosure) => disclose?.(latest.current, disclosure),
    [disclose],
  );
  const chatId = actions?.conversation.conversationId;
  const extra = useMemo(
    () =>
      extended && chatId ? (
        <Extra message={message} conversationId={chatId} isLast={isLast} live={isSubmitting} />
      ) : undefined,
    [extended, message, chatId, isLast, isSubmitting],
  );
  const toolbar =
    actions == null || (offered.size === 0 && !extended) ? null : (
      <MessageToolbar
        index={0}
        message={message}
        isEditing={editing}
        enterEdit={enterEdit}
        copyToClipboard={copy}
        getCanCopy={getCanCopy}
        conversation={actions.conversation}
        regenerate={onRegenerate}
        handleContinue={onContinue}
        latestMessageId={isLast ? messageId : elsewhere}
        getLatestMessageId={actions.getTail}
        isLast={isLast}
        handleFeedback={rate ? onFeedback : undefined}
        rating={actions.ratings.get(messageId)}
        isSubmitting={actions.busy}
        readOnly={false}
        withheld={prompt ? actions.withheld.prompt : actions.withheld.reply}
        extra={extra}
      />
    );
  return (
    <DisclosureReportContext.Provider value={report}>
      <ContentRow
        message={shown}
        conversation={null}
        index={0}
        label={label}
        iconData={iconData}
        agent={agent}
        hasConfiguredSender={false}
        isLast={isLast}
        isLatestMessage={isLast}
        isSubmitting={isSubmitting}
        edit={editing && prompt}
        enterEdit={enterEdit}
        siblingIdx={switches ? siblingCount - row.siblingIdx - 1 : undefined}
        siblingCount={switches ? siblingCount : undefined}
        setSiblingIdx={switches ? setSiblingIdx : undefined}
        attachments={attachments}
        searchResults={searchResults}
        hasParallelContent={hasParallelLanes(shown.content)}
        fullWidth={false}
        toolbar={toolbar}
        notice={(() => {
          /* The row draws a user's files above the prompt; a reply's stored files follow its body,
             whether that is text or content parts. */
          const showFiles = !message.isCreatedByUser && Boolean(message.files?.length);
          const showPdfImageLimit =
            !message.isCreatedByUser && getPdfImageLimitFiles(shown).length > 0;
          const pending = isSubmitting || actions?.busy === true;
          const showUnfinished =
            shown.content != null && !editing && !pending && shouldShowUnfinishedNotice(shown);
          const showFiltered =
            shown.content != null && !pending && !showUnfinished && isContentFilteredMessage(shown);
          if (!showFiles && !showPdfImageLimit && !showUnfinished && !showFiltered) {
            return undefined;
          }
          return (
            <>
              {showFiles && message.files && <StoredFiles files={message.files} />}
              {showPdfImageLimit && <PdfImageLimitNotice message={shown} />}
              {showUnfinished && <UnfinishedMessage message={shown} />}
              {showFiltered && <ContentFilterNotice message={shown} />}
            </>
          );
        })()}
      />
    </DisclosureReportContext.Provider>
  );
});
