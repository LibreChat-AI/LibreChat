import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import type { Dispatch, ReactElement, ReactNode, SetStateAction } from 'react';
import type { ChatBackend, ChatBackendOptions } from '../../core/transport/backend';
import type { MessageAction, MessageActions, RowActions } from './actions';
import type { ContentPartsSlots } from '../contentTypes';
import type { ChatTranscriptState } from './Transcript';
import type { ThreadRow } from '../../core/thread';
import type { ChatRootProps } from './Root';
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
import { createChatBackend } from '../../core/transport/backend';
import useClipboardCopy from '../../react/messages/clipboard';
import { MessageToolbar } from '../messages/HoverButtons';
import { contentPartsRenderer } from '../contentRenderer';
import { ChatComposer } from '../composer/ChatComposer';
import useAttachments from '../messages/useAttachments';
import { siblingIdxFamily } from '../../react/thread';
import useThreadRows from '../../react/messages/rows';
import { hasParallelLanes } from '../../core/lanes';
import { useFilesHost } from '../../react/files';
import ContentRow from '../messages/ContentRow';
import { ChatTranscript } from './Transcript';
import MessageFiles from '../messages/Files';
import { ChatHistory } from './ChatHistory';
import { useChatInterface } from './config';
import { getChatPaneView } from './view';
import { Downloads } from './Downloads';
import { AgentPicker } from './Agents';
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
   * The actions each message offers, as LibreChat's chat view does: copy, edit and rerun a prompt,
   * regenerate, continue and rate a reply, and step between the branches a rerun made. Absent or
   * `true` offers them all; `false` draws read-only rows; `{ edit: false }` turns one off.
   */
  messageActions?: MessageActions;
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
  messageActions,
}: ChatPanelProps): ReactElement {
  const hooks = useRef({ headers, extendPayload });
  useEffect(() => {
    hooks.current = { headers, extendPayload };
  }, [headers, extendPayload]);
  const backend = useMemo(
    () =>
      createChatBackend({
        baseUrl,
        headers: () => hooks.current.headers(),
        extendPayload: (payload) => hooks.current.extendPayload?.(payload) ?? {},
      }),
    [baseUrl],
  );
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
              messageActions={messageActions}
            />
          </Downloads>
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>
    </ChatRoot>
  );
}

const noSlots: ContentPartsSlots = {};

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
  messageActions,
}: Pick<ChatPanelProps, 'sessionKey' | 'slots' | 'enterToSend' | 'messageActions'> & {
  backend: ChatBackend;
}): ReactElement {
  const localize = useLocalize();
  const client = useQueryClient();
  const parent = useMessagePartsHost();
  const [id, setId] = useState<string>(Constants.NEW_CONVO);
  const [revision, reset] = useState(0);
  const [agent, select] = useState('');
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
            onClick={() => {
              setId(Constants.NEW_CONVO);
              reset((value) => value + 1);
            }}
          >
            <NewChatIcon className="icon-md" aria-hidden="true" />
          </Button>
        }
      />
      <AgentPicker backend={backend} sessionKey={sessionKey} value={agent} onChange={select} />
    </header>
  );
  return (
    <div className="bg-surface-canvas text-text-primary flex h-full min-h-0 w-full flex-col">
      {/* Bounded, so a long history scrolls in its own band instead of crowding out the chat. */}
      <div className="max-h-[40%] shrink-0 overflow-y-auto">
        <ChatHistory
          backend={backend}
          sessionKey={sessionKey}
          conversationId={id}
          onSelect={setId}
        />
      </div>
      <main
        data-chat-panel=""
        className="@container relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <MessagePartsHostProvider host={parts}>
          <MessagesHostProvider host={messagesHost}>
            {header}
            {/* The rest of the panel's height, so the pane's full-height column ends at the bottom. */}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <ChatTranscript
                key={revision}
                backend={backend}
                sessionKey={sessionKey}
                conversationId={id}
                agentId={agent}
              >
                {(state) => (
                  <Conversation
                    state={state}
                    backend={backend}
                    conversationId={id}
                    agentId={agent}
                    offered={offered}
                    rates={rates}
                    enterToSend={enterToSend}
                    onSent={refreshHistory}
                  />
                )}
              </ChatTranscript>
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
  offered,
  rates,
  enterToSend,
  onSent,
}: {
  state: ChatTranscriptState;
  backend: ChatBackend;
  conversationId: string;
  agentId: string;
  offered: ReadonlySet<MessageAction>;
  /** Whether replies can be rated: the action is on and the deployment allows ratings. */
  rates: boolean;
  enterToSend?: boolean;
  onSent: () => void;
}): ReactElement {
  const localize = useLocalize();
  const { messages, recovering, send, regenerate, continue: proceed, update, stop } = state;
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
      agent_id: agentId || undefined,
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
        messages={<Messages messages={messages} rows={rows} recovering={recovering} />}
        composer={
          <div className="mx-auto w-full px-3 pb-4 sm:max-w-[min(48rem,100cqw_-_2rem)] sm:px-2 xl:max-w-[min(56rem,100cqw_-_2rem)]">
            <ChatComposer
              enterToSend={enterToSend}
              ready={!!send && !!agentId && !recovering}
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

/** How close to the end, in pixels, still counts as reading the end. */
const FOLLOW_SLACK = 32;

/**
 * The scrolling message column of LibreChat's chat view: its rows, and a reader at the end kept
 * there while a reply grows.
 */
function Messages({
  messages,
  rows,
  recovering,
}: {
  messages: TMessage[];
  rows: ThreadRow[];
  recovering: boolean;
}): ReactElement {
  const localize = useLocalize();
  const scrollable = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  /** The one prompt open in the editor, as LibreChat's view keeps one at a time. */
  const [editing, setEditing] = useState<string | null>(null);
  useLayoutEffect(() => {
    const node = scrollable.current;
    const inner = content.current;
    if (!node || !inner) return;
    /* The band the column holds back for its scrollbar, which the composer band centres
       against. LibreChat's view publishes it on the document; an embedded chat keeps it on its
       own panel so the host page is never written to. */
    const panel = node.closest<HTMLElement>('[data-chat-panel]');
    const measure = () => {
      const gutter = Math.max(0, node.offsetWidth - node.clientWidth);
      panel?.style.setProperty(SCROLLBAR_GUTTER_PROPERTY, `${gutter}px`);
      if (following.current) node.scrollTop = node.scrollHeight;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  const last = rows.length - 1;
  return (
    <div className="relative flex-1 overflow-hidden overflow-y-auto">
      <div
        ref={scrollable}
        className="h-full w-full scrollbar-gutter-stable overflow-y-auto"
        onScroll={(event) => {
          const node = event.currentTarget;
          following.current =
            node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_SLACK;
        }}
      >
        <div ref={content} className="flex flex-col pt-4 pb-9">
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
        </div>
      </div>
    </div>
  );
}

const noActions: ReadonlySet<MessageAction> = new Set();

/**
 * One message as the row LibreChat's chat view draws: its toolbar, and the switch between the
 * branches a rerun made of it, as far as the host's `messageActions` allow.
 */
function Row({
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
}): ReactNode {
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

  const label = message.isCreatedByUser
    ? localize('com_user_message')
    : message.sender || localize('com_ui_agent');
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
}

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
