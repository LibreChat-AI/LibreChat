import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Constants, QueryKeys, ContentTypes } from 'librechat-data-provider';
import { Button, NewChatIcon, TooltipAnchor, useLocalize } from '@librechat/client';
import type { StoredContentPart, TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend, ChatBackendOptions } from '../../core/transport/backend';
import type { ContentPartsSlots } from '../contentTypes';
import type { ChatRootProps } from './Root';
import {
  MediaBaseContext,
  ProtectedImageContext,
  ConversationFilesProvider,
} from '../../react/parts/media';
import { createMessagesHost, MessagesHostProvider } from '../../react/messages/host';
import { SCROLLBAR_GUTTER_PROPERTY } from '../../react/messages/useScrollbarGutter';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { createChatBackend } from '../../core/transport/backend';
import { contentPartsRenderer } from '../contentRenderer';
import { ChatComposer } from '../composer/ChatComposer';
import useAttachments from '../messages/useAttachments';
import { hasParallelLanes } from '../../core/lanes';
import { useFilesHost } from '../../react/files';
import ContentRow from '../messages/ContentRow';
import { ChatTranscript } from './Transcript';
import MessageFiles from '../messages/Files';
import { ChatHistory } from './ChatHistory';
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
            />
          </Downloads>
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>
    </ChatRoot>
  );
}

const noSlots: ContentPartsSlots = {};

/** A stored prompt's files, which download through the panel's authenticated backend. */
const messagesHost = createMessagesHost({
  renderFiles: (message) => <StoredFiles files={message.files} />,
});

function Panel({
  backend,
  sessionKey,
  slots = noSlots,
  enterToSend,
}: Pick<ChatPanelProps, 'sessionKey' | 'slots' | 'enterToSend'> & {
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
                {({ messages, recovering, send, stop }) => {
                  const rows = branch(messages);
                  const view = getChatPaneView({
                    conversationId: id,
                    isLoading: false,
                    empty: true,
                    hasMessages: rows.length > 0,
                  });
                  return (
                    <ChatPane
                      view={view}
                      heading={localize('com_ui_new_chat')}
                      messages={
                        <Messages messages={messages} rows={rows} recovering={recovering} />
                      }
                      composer={
                        <div className="mx-auto w-full px-3 pb-4 sm:max-w-[min(48rem,100cqw_-_2rem)] sm:px-2 xl:max-w-[min(56rem,100cqw_-_2rem)]">
                          <ChatComposer
                            enterToSend={enterToSend}
                            ready={!!send && !!agent && !recovering}
                            onStop={recovering ? stop : undefined}
                            onSend={async (text) => {
                              if (!send) return false;
                              const accepted = await send(
                                text,
                                rows[rows.length - 1]?.messageId ?? Constants.NO_PARENT,
                              );
                              if (accepted)
                                void client.invalidateQueries({
                                  queryKey: [QueryKeys.allConversations, scope, sessionKey],
                                });
                              return accepted;
                            }}
                          />
                        </div>
                      }
                    />
                  );
                }}
              </ChatTranscript>
            </div>
          </MessagesHostProvider>
        </MessagePartsHostProvider>
      </main>
    </div>
  );
}

/** The visible branch: the last message and its ancestors, oldest first. */
function branch(messages: TMessage[]): TMessage[] {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const rows: TMessage[] = [];
  let row: TMessage | undefined = messages[messages.length - 1];
  while (row) {
    rows.push(row);
    byId.delete(row.messageId);
    row = byId.get(row.parentMessageId ?? '');
  }
  return rows.reverse();
}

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
  rows: TMessage[];
  recovering: boolean;
}): ReactElement {
  const localize = useLocalize();
  const scrollable = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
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
              {rows.map((message, index) => (
                <Row
                  key={message.messageId}
                  message={message}
                  isLast={index === last}
                  isSubmitting={recovering && index === last && !message.isCreatedByUser}
                />
              ))}
            </ConversationFilesProvider>
          )}
        </div>
      </div>
    </div>
  );
}

const noEdit = (): void => undefined;

/** One message as the row LibreChat's chat view draws, read-only: no toolbar or siblings. */
function Row({
  message,
  isLast,
  isSubmitting,
}: {
  message: TMessage;
  isLast: boolean;
  isSubmitting: boolean;
}): ReactNode {
  const localize = useLocalize();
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
  const label = message.isCreatedByUser
    ? localize('com_user_message')
    : message.sender || localize('com_ui_agent');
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
      edit={false}
      enterEdit={noEdit}
      attachments={attachments}
      searchResults={searchResults}
      hasParallelContent={hasParallelLanes(shown.content)}
      fullWidth={false}
      toolbar={null}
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
