import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSetAtom } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { Button, NewChatIcon, TooltipAnchor, useLocalize } from '@librechat/client';
import {
  Constants,
  QueryKeys,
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
import type { Dispatch, ReactElement, SetStateAction } from 'react';
import type { ChatBackend, ChatBackendOptions } from '../../core/transport/backend';
import type { MessageAction, MessageActions, RowActions } from './actions';
import type { ChatController, ChatSnapshot, ChatView } from './controller';
import type { Route, Watcher, ChatTranscriptState } from './Transcript';
import type { ContentPartsSlots } from '../contentTypes';
import type { ThreadRow } from '../../core/thread';
import type { ChatPanelEvent } from './events';
import type { ChatRootProps } from './Root';
import type { ChatPicker } from './Agents';
import type { ChatTarget } from './target';
import {
  PromptEditor,
  useRowActions,
  useRowMessages,
  withheldControls,
  RowActionsProvider,
  resolveMessageActions,
} from './actions';
import {
  MediaBaseContext,
  ProtectedImageContext,
  ConversationFilesProvider,
} from '../../react/parts/media';
import { createMessagesHost, MessagesHostProvider } from '../../react/messages/host';
import { SCROLLBAR_GUTTER_PROPERTY } from '../../react/messages/useScrollbarGutter';
import { getMessageClipboardSource, hasCopyableText } from '../../core/clipboard';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { createChatBackend, replaceBackend } from '../../core/transport/backend';
import useMessageScrolling from '../../react/messages/useMessageScrolling';
import { AgentPicker, AgentsProvider, useListedAgent } from './Agents';
import { useStoredChat, useTargetCheck, useChatLink } from './chat';
import useClipboardCopy from '../../react/messages/clipboard';
import { MessageToolbar } from '../messages/HoverButtons';
import { contentPartsRenderer } from '../contentRenderer';
import { useChatInterface, useSpecLabel } from './config';
import { ChatComposer } from '../composer/ChatComposer';
import useAttachments from '../messages/useAttachments';
import { siblingIdxFamily } from '../../react/thread';
import useThreadRows from '../../react/messages/rows';
import ScrollButton from '../messages/ScrollButton';
import { hasParallelLanes } from '../../core/lanes';
import { createChatController } from './controller';
import { useFilesHost } from '../../react/files';
import ContentRow from '../messages/ContentRow';
import { RoutedTranscript } from './Transcript';
import MessageFiles from '../messages/Files';
import { ChatHistory } from './ChatHistory';
import { getChatPaneView } from './view';
import { Downloads } from './Downloads';
import { backendId } from './backend';
import { ChatRoot } from './Root';
import ChatPane from './ChatPane';

export type ChatPanelProps = ChatBackendOptions & {
  /** Non-secret account or tenant identity; change it on account switches, not token refresh. */
  sessionKey: string;
  theme?: ChatRootProps['theme'];
  /** The mode the chat draws in; `system` (the default) follows the OS. */
  mode?: ChatRootProps['mode'];
  slots?: ContentPartsSlots;
  enterToSend?: boolean;
  /**
   * The panel's chat, from `createChatController`: opens chats, chooses the target, and tells the
   * host which chat is on screen. Absent, the panel keeps its own and starts on a new chat.
   */
  chat?: ChatController;
  /**
   * Replaces calls of the panel's backend: gets the stock one and returns only the replacements.
   * Called once for each backend the panel creates, so a replacement that depends on changing
   * values reads them when it runs. `undefined` switches an optional call off.
   */
  extendBackend?: (backend: ChatBackend) => Partial<ChatBackend>;
  /** The host's own choices in the agent menu, such as a model spec. */
  picker?: ChatPicker;
  /** The panel's list of chats. `false` removes it, for a host that draws its own. */
  history?: boolean;
  /** Told what happens in the panel. It may be written inline. */
  onEvent?: (event: ChatPanelEvent) => void;
  /**
   * The actions each message offers, as LibreChat's chat view does: copy, edit and rerun a prompt,
   * regenerate, continue and rate a reply, and step between the branches a rerun made. Absent or
   * `true` offers them all; `false` draws read-only rows; `{ edit: false }` turns one off.
   */
  messageActions?: MessageActions;
  /**
   * Shows LibreChat's scroll-to-bottom control while the reader is scrolled up from the newest
   * message. On by default, as in LibreChat; `false` removes it.
   */
  showScrollButton?: boolean;
};

/**
 * An external chat surface with package-owned history, agent selection, transcript and composer,
 * laid out and drawn as LibreChat's chat view. It fills its container, which the host sizes.
 */
export function ChatPanel({
  baseUrl,
  headers,
  extendPayload,
  sessionKey,
  theme,
  mode,
  slots,
  enterToSend,
  chat,
  extendBackend,
  picker,
  history,
  onEvent,
  messageActions,
  showScrollButton,
}: ChatPanelProps): ReactElement {
  const hooks = useRef({ headers, extendPayload });
  useEffect(() => {
    hooks.current = { headers, extendPayload };
  }, [headers, extendPayload]);
  const create = () => {
    const stock = createChatBackend({
      baseUrl,
      headers: () => hooks.current.headers(),
      extendPayload: (payload) => hooks.current.extendPayload?.(payload) ?? {},
    });
    return { baseUrl, backend: replaceBackend(stock, extendBackend?.(stock)) };
  };
  const [made, setMade] = useState(create);
  let { backend } = made;
  if (made.baseUrl !== baseUrl) {
    const next = create();
    backend = next.backend;
    setMade(next);
  }
  const key = JSON.stringify([backendId(backend), sessionKey]);
  return (
    <ChatRoot key={key} backend={backend} theme={theme} mode={mode} sessionKey={sessionKey}>
      <MediaBaseContext.Provider value={baseUrl.replace(/\/+$/, '')}>
        <ProtectedImageContext.Provider value={backend.downloadImage ?? null}>
          <Downloads backend={backend}>
            <Panel
              backend={backend}
              sessionKey={sessionKey}
              slots={slots}
              enterToSend={enterToSend}
              chat={chat}
              picker={picker}
              history={history}
              onEvent={onEvent}
              messageActions={messageActions}
              showScrollButton={showScrollButton}
            />
          </Downloads>
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>
    </ChatRoot>
  );
}

const noSlots: ContentPartsSlots = {};

/** Where the transcript sends turns. A choice that is gone sends nothing. Any other target that
 *  cannot be used yet leaves a rerun to the agent that wrote the reply, and the server to answer. */
function routed({ snapshot, picked }: ChatView): ChatTarget | null | undefined {
  if (snapshot.targetStatus === 'ready') {
    return snapshot.target;
  }
  return picked && snapshot.targetStatus === 'unavailable' ? null : undefined;
}

/** A stored prompt's files, which download through the panel's authenticated backend; the
 *  thread the toolbar checks a rerun against; and the editor a prompt opens in. */
const messagesHost = createMessagesHost({
  renderFiles: (message) => <StoredFiles files={message.files} />,
  useGetMessages: useRowMessages,
  renderMessageEditor: (props) => <PromptEditor {...props} />,
});

function Panel({
  backend,
  sessionKey,
  slots = noSlots,
  enterToSend,
  chat,
  picker,
  history = true,
  onEvent,
  messageActions,
  showScrollButton = true,
}: Omit<
  ChatPanelProps,
  'baseUrl' | 'headers' | 'extendPayload' | 'extendBackend' | 'theme' | 'mode'
> & {
  backend: ChatBackend;
}): ReactElement {
  const localize = useLocalize();
  const client = useQueryClient();
  const parent = useMessagePartsHost();
  const [own] = useState(() => createChatController());
  const { link, view } = useChatLink(chat ?? own, sessionKey, onEvent);
  const { target, targetStatus, conversationId } = view.snapshot;
  const id = view.seat.id ?? Constants.NEW_CONVO;
  const scope = backendId(backend);
  const parts = useMemo(
    () => ({ ...parent, renderContentParts: contentPartsRenderer(slots) }),
    [parent, slots],
  );
  /** Read by value, so a host writing the prop inline does not rebuild every row's toolbar. */
  const enabled = messageActions !== false;
  const flags: Partial<Record<MessageAction, boolean>> =
    typeof messageActions === 'object' ? messageActions : {};
  const { copy, edit, regenerate, continue: proceed, feedback, siblings } = flags;
  const offered = useMemo(
    () =>
      resolveMessageActions(
        enabled && { copy, edit, regenerate, continue: proceed, feedback, siblings },
      ),
    [enabled, copy, edit, regenerate, proceed, feedback, siblings],
  );
  /** A turn the server took may have started a conversation or moved one to the top. */
  const refreshHistory = useCallback(
    () =>
      void client.invalidateQueries({
        queryKey: [QueryKeys.allConversations, scope, sessionKey],
      }),
    [client, scope, sessionKey],
  );
  const reader = { backend, sessionKey, link, view };
  useStoredChat({ ...reader, onTitle: refreshHistory });
  const { recheck } = useTargetCheck(reader);
  const name = useSpecLabel(backend, target?.spec);
  const route = useMemo(
    (): Route => ({
      target: routed(view),
      picked: view.picked,
      stored: view.stored,
      name: name ?? undefined,
    }),
    [view, name],
  );
  const watcher = useMemo(
    (): Watcher => ({ report: link.report, start: link.start, fail: recheck }),
    [link, recheck],
  );
  /** Ratings need the backend's feedback route and the deployment's leave. */
  const ratable = offered.has('feedback') && backend.updateFeedback != null;
  const ui = useChatInterface(backend, ratable);
  const rates = ratable && ui !== undefined && ui?.feedback !== false;
  const header = (
    /* A band of its own above the messages, not an overlay: scrolled rows never sit under it. */
    <header
      data-chat-panel-header=""
      className="bg-surface-canvas text-text-primary z-20 flex h-[3.25rem] w-full shrink-0 items-center gap-2 p-2 font-semibold"
    >
      <TooltipAnchor
        description={localize('com_ui_new_chat')}
        render={
          <Button
            type="button"
            size="icon"
            variant="header-action"
            className="size-9 shrink-0"
            aria-label={localize('com_ui_new_chat')}
            onClick={() => link.open(null)}
          >
            <NewChatIcon className="icon-md" aria-hidden="true" />
          </Button>
        }
      />
      <AgentPicker
        backend={backend}
        sessionKey={sessionKey}
        value={targetStatus === 'unavailable' ? null : target}
        options={picker?.options}
        onChange={link.select}
      />
    </header>
  );
  return (
    <div className="bg-surface-canvas text-text-primary flex h-full min-h-0 w-full flex-col">
      {/* Bounded, so a long history scrolls in its own band instead of crowding out the chat. */}
      {history && (
        <div className="max-h-[40%] shrink-0 overflow-y-auto">
          <ChatHistory
            backend={backend}
            sessionKey={sessionKey}
            conversationId={conversationId ?? undefined}
            onSelect={link.open}
          />
        </div>
      )}
      <main
        data-chat-panel=""
        className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <MessagePartsHostProvider host={parts}>
          <MessagesHostProvider host={messagesHost}>
            {header}
            {/* The rest of the panel's height, so the pane's full-height column ends at the bottom. */}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <AgentsProvider backend={backend} sessionKey={sessionKey}>
                <RoutedTranscript
                  key={view.seat.key}
                  backend={backend}
                  sessionKey={sessionKey}
                  conversationId={id}
                  route={route}
                  watcher={watcher}
                >
                  {(state) => (
                    <Conversation
                      state={state}
                      backend={backend}
                      conversationId={id}
                      agentId={target?.agentId}
                      targetStatus={targetStatus}
                      offered={offered}
                      rates={rates}
                      enterToSend={enterToSend}
                      showScrollButton={showScrollButton}
                      onSent={refreshHistory}
                    />
                  )}
                </RoutedTranscript>
              </AgentsProvider>
            </div>
          </MessagesHostProvider>
        </MessagePartsHostProvider>
      </main>
    </div>
  );
}

/**
 * One conversation in the pane: its thread, the branch the reader is on, and the composer, which
 * sends under the end of that branch.
 */
const noRatings: ReadonlyMap<string, { feedback: TFeedback | undefined }> = new Map();

function Conversation({
  state,
  backend,
  conversationId,
  agentId,
  targetStatus,
  offered,
  rates,
  enterToSend,
  showScrollButton,
  onSent,
}: {
  state: ChatTranscriptState;
  backend: ChatBackend;
  conversationId: string;
  agentId?: string;
  targetStatus: ChatSnapshot['targetStatus'];
  offered: ReadonlySet<MessageAction>;
  /** Whether replies can be rated: the action is on and the deployment allows ratings. */
  rates: boolean;
  enterToSend?: boolean;
  showScrollButton: boolean;
  onSent: () => void;
}): ReactElement {
  const localize = useLocalize();
  const { messages, recovering, running, send, regenerate, update, stop } = state;
  const proceed = state.continue;
  const [ratings, setRatings] = useState(noRatings);
  const rows = useThreadRows(messages, conversationId) ?? noRows;
  const tail = rows[rows.length - 1]?.message.messageId;
  const latest = useRef(messages);
  latest.current = messages;
  const getMessages = useCallback(() => latest.current, []);
  const owner = messages[0]?.conversationId ?? conversationId;
  const conversation = useMemo(
    (): TConversation => ({
      conversationId: owner,
      endpoint: EModelEndpoint.agents,
      agent_id: agentId,
      title: null,
      createdAt: '',
      updatedAt: '',
    }),
    [owner, agentId],
  );
  const withheld = useMemo(
    () => ({
      prompt: withheldControls(offered, send != null || backend.updateMessage != null),
      reply: withheldControls(offered, false),
    }),
    [offered, send, backend],
  );
  const actions = useMemo((): RowActions => {
    const updateMessage = backend.updateMessage?.bind(backend);
    const updateFeedback = backend.updateFeedback?.bind(backend);
    return {
      conversation,
      offered,
      withheld,
      busy: recovering,
      tail,
      getMessages,
      regenerate:
        regenerate && offered.has('regenerate')
          ? (messageId) => void regenerate(messageId).then((accepted) => accepted && onSent())
          : undefined,
      continue:
        proceed && offered.has('continue')
          ? (messageId) => void proceed(messageId).then((accepted) => accepted && onSent())
          : undefined,
      rerun:
        send && offered.has('edit')
          ? (text, parentMessageId, source) =>
              void send(text, parentMessageId, source).then((accepted) => accepted && onSent())
          : undefined,
      save:
        updateMessage && update && offered.has('edit')
          ? async (message, text) => {
              await updateMessage({
                conversationId: message.conversationId ?? owner,
                messageId: message.messageId,
                text,
              });
              await update(message.messageId, { text, privacyRevision: undefined });
            }
          : undefined,
      /* The rating the server stored is held for the row, as LibreChat's view keeps it, so the
         menu reopens on it; a failed write leaves the row on what it had. */
      rate:
        updateFeedback && rates
          ? (message, value) =>
              void updateFeedback(
                { conversationId: message.conversationId ?? owner, messageId: message.messageId },
                { feedback: value ? toMinimalFeedback(value) : undefined },
              )
                .then(({ feedback }) => {
                  const stored = feedback && {
                    rating: feedback.rating,
                    tag: getTagByKey(feedback.tag ?? undefined),
                    text: feedback.text,
                  };
                  setRatings((held) => new Map(held).set(message.messageId, { feedback: stored }));
                })
                .catch(() => undefined)
          : undefined,
      ratings,
    };
  }, [
    backend,
    conversation,
    offered,
    withheld,
    recovering,
    tail,
    getMessages,
    regenerate,
    proceed,
    send,
    update,
    rates,
    ratings,
    owner,
    onSent,
  ]);
  const view = getChatPaneView({
    conversationId,
    isLoading: false,
    empty: true,
    hasMessages: rows.length > 0,
  });
  return (
    <RowActionsProvider value={actions}>
      <ChatPane
        view={view}
        heading={localize('com_ui_new_chat')}
        messages={
          <Messages
            messages={messages}
            rows={rows}
            conversationId={owner}
            recovering={recovering}
            running={running}
            showScrollButton={showScrollButton}
          />
        }
        composer={
          <div className="mx-auto w-full px-3 pb-4 sm:max-w-[min(48rem,100cqw_-_2rem)] sm:px-2 xl:max-w-[min(56rem,100cqw_-_2rem)]">
            {targetStatus === 'unavailable' && (
              <p role="status" className="text-text-secondary px-3 pb-2 text-sm">
                {localize('com_ui_trace_agent_unavailable')}
              </p>
            )}
            <ChatComposer
              enterToSend={enterToSend}
              ready={!!send && targetStatus === 'ready' && !recovering}
              onStop={recovering ? stop : undefined}
              onSend={async (text) => {
                if (!send) return false;
                const accepted = await send(text, tail ?? Constants.NO_PARENT);
                if (accepted) onSent();
                return accepted;
              }}
            />
          </div>
        }
      />
    </RowActionsProvider>
  );
}

const noRows: ThreadRow[] = [];

/** The panel's rows never veto the scroll the way LibreChat's do, so there is nothing to lift. */
const noVeto = (): void => undefined;

/**
 * The scrolling message column of LibreChat's chat view: its rows, a reader at the end kept there
 * while a reply grows, and the control that takes one who scrolled up back down.
 */
function Messages({
  messages,
  rows,
  conversationId,
  recovering,
  running,
  showScrollButton,
}: {
  messages: TMessage[];
  rows: ThreadRow[];
  conversationId: string;
  recovering: boolean;
  running: boolean;
  showScrollButton: boolean;
}): ReactElement {
  const localize = useLocalize();
  /* The column mounts once per conversation and opens on its end below, so the list's own landing
     is off: it moves every container around the marker, and the host page is one of them. */
  const {
    contentRef,
    scrollableRef,
    messagesEndRef,
    followBottom,
    debouncedHandleScroll,
    handleNearBottomChange,
  } = useMessageScrolling({
    messagesTree: messages,
    conversationId,
    isSubmitting: running,
    abortScroll: false,
    setAbortScroll: noVeto,
    autoScroll: false,
    holdEnd: true,
  });
  const scrollToEnd = useCallback(() => followBottom('smooth'), [followBottom]);
  /** The one prompt open in the editor, as LibreChat's view keeps one at a time. */
  const [editing, setEditing] = useState<string | null>(null);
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
        ref={scrollableRef}
        className="h-full w-full scrollbar-gutter-stable overflow-y-auto"
        onScroll={debouncedHandleScroll}
      >
        <div ref={contentRef} className="flex flex-col pt-4 pb-9">
          {rows.length === 0 ? (
            <div className="text-text-secondary flex w-full items-center justify-center p-3 text-base">
              {localize('com_ui_nothing_found')}
            </div>
          ) : (
            <ConversationFilesProvider messages={messages}>
              {rows.map((row, index) => (
                <Row
                  key={row.message.messageId}
                  row={row}
                  isLast={index === last}
                  isSubmitting={recovering && index === last && !row.message.isCreatedByUser}
                  editing={editing === row.message.messageId}
                  setEditing={setEditing}
                />
              ))}
            </ConversationFilesProvider>
          )}
          <div ref={messagesEndRef} className="h-0 w-full shrink-0" />
        </div>
      </div>
      <ScrollButton
        conversationId={conversationId}
        enabled={showScrollButton}
        maximizeChatSpace={false}
        scrollableRef={scrollableRef}
        messagesEndRef={messagesEndRef}
        scrollHandler={scrollToEnd}
        onNearBottomChange={handleNearBottomChange}
      />
    </div>
  );
}

const noActions: ReadonlySet<MessageAction> = new Set();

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
}: {
  row: ThreadRow;
  isLast: boolean;
  isSubmitting: boolean;
  editing: boolean;
  setEditing: Dispatch<SetStateAction<string | null>>;
}): ReactElement {
  const { message, siblingCount } = row;
  const localize = useLocalize();
  const actions = useRowActions();
  const offered = actions?.offered ?? noActions;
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
  const setSiblingIdx = useCallback(
    (value: number) => setReversed(siblingCount - value - 1),
    [siblingCount, setReversed],
  );
  const switches = offered.has('siblings');

  const messageId = message.messageId;
  const enterEdit = useCallback(
    (cancel?: boolean) => setEditing(cancel === true ? null : messageId),
    [messageId, setEditing],
  );
  const source = useMemo(() => getMessageClipboardSource(message), [message]);
  const copy = useClipboardCopy({ text: source.text, content: source.content, searchResults });
  const copyable = useMemo(
    () => hasCopyableText({ text: source.text, content: source.content, searchResults }),
    [source, searchResults],
  );
  const getCanCopy = useCallback(() => copyable, [copyable]);
  const regenerate = actions?.regenerate;
  const onRegenerate = useCallback(() => regenerate?.(messageId), [regenerate, messageId]);
  const proceed = actions?.continue;
  const onContinue = useCallback(() => proceed?.(messageId), [proceed, messageId]);
  const rate = actions?.rate;
  const onFeedback = useCallback(
    ({ feedback }: { feedback: TFeedback | undefined }) => rate?.(message, feedback),
    [rate, message],
  );

  /* As LibreChat's view names a reply: by its agent's record, else by the name stored with it. */
  const agent = useListedAgent(message.isCreatedByUser ? undefined : message.model);
  const label = message.isCreatedByUser
    ? localize('com_user_message')
    : agent?.name || message.sender || localize('com_ui_agent');
  const prompt = message.isCreatedByUser === true && message.content == null;
  const toolbar =
    actions == null || offered.size === 0 ? null : (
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
        latestMessageId={actions.tail}
        isLast={isLast}
        handleFeedback={rate ? onFeedback : undefined}
        rating={actions.ratings.get(messageId)}
        isSubmitting={actions.busy}
        readOnly={false}
        withheld={prompt ? actions.withheld.prompt : actions.withheld.reply}
      />
    );
  return (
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
      notice={
        /* The row draws a user's files above the prompt; a reply's stored files follow its body,
           whether that is text or content parts. */
        !message.isCreatedByUser && message.files?.length ? (
          <StoredFiles files={message.files} />
        ) : undefined
      }
    />
  );
});

function StoredFiles({ files }: { files: TMessage['files'] }): ReactElement {
  const { useAttachmentDownload } = useFilesHost();
  return (
    <>
      {files?.map((file, index) => (
        <StoredFile key={file.file_id ?? index} file={file} useDownload={useAttachmentDownload} />
      ))}
    </>
  );
}

function StoredFile({
  file,
  useDownload,
}: {
  file: NonNullable<TMessage['files']>[number];
  useDownload: ReturnType<typeof useFilesHost>['useAttachmentDownload'];
}): ReactElement {
  const download = useDownload({
    href: file.filepath ?? '',
    filename: file.filename ?? '',
    fileId: file.file_id,
    user: file.user,
    source: file.source,
  });
  return <MessageFiles files={[file]} onOpen={(_file, event) => download(event)} />;
}
