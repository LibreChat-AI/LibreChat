import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { ToastPosition } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend, ChatBackendOptions } from '../../core/transport/backend';
import type { MessageIconProps, MessagesHost } from '../../react/messages/host';
import type { ContentPartsSlots } from '../contentTypes';
import type { ChatController } from '../pane/controller';
import type { ChatPanelEvent } from '../pane/events';
import type { ChatRootProps } from '../pane/Root';
import type { PanelValue } from './context';
import { useStoredChat, useLeftTitles, useTargetCheck, useChatLink } from '../pane/chat';
import { createMessagesHost, MessagesHostProvider } from '../../react/messages/host';
import { MediaBaseContext, ProtectedImageContext } from '../../react/parts/media';
import { createChatBackend, replaceBackend } from '../../core/transport/backend';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import { PromptEditor, useRowMessages } from '../pane/actions';
import { contentPartsRenderer } from '../contentRenderer';
import { createChatController } from '../pane/controller';
import { renderMessageIcon } from '../icons/MessageIcon';
import { useFork, useForkChoices } from './Fork';
import { Downloads } from '../pane/Downloads';
import { backendId } from '../pane/backend';
import { NoticeProvider } from './Notices';
import { PanelContext } from './context';
import { ChatRoot } from '../pane/Root';
import { StoredFiles } from './Files';

export type ChatPanelRootProps = ChatBackendOptions & {
  /** Non-secret account or tenant identity; change it on account switches, not token refresh. */
  sessionKey: string;
  theme?: ChatRootProps['theme'];
  /** The mode the chat draws in; `system` (the default) follows the OS. */
  mode?: ChatRootProps['mode'];
  /** The host's own part bodies. Keep the same object between renders. */
  slots?: ContentPartsSlots;
  /**
   * Draws the icon beside a message's author, for a host with icons of its own. `undefined` leaves
   * a message the stock one, `null` draws none. Keep the same function between renders.
   */
  renderMessageIcon?: (props: MessageIconProps) => ReactNode;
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
  /** Told what happens in the panel. It may be written inline. */
  onEvent?: (event: ChatPanelEvent) => void;
  /** Where in the panel its notifications appear; at the bottom, above the message box. */
  notificationPosition?: ToastPosition;
  /** The panel's parts, and any of the host's own elements around and between them, in a column that
   *  fills its container. */
  children: ReactNode;
};

/**
 * What the parts of one chat panel share: the server connection, the open chat, the theme and the
 * translations. A part works anywhere below it.
 */
export function ChatPanelRoot({
  baseUrl,
  headers,
  extendPayload,
  sessionKey,
  theme,
  mode,
  slots,
  renderMessageIcon,
  chat,
  extendBackend,
  onEvent,
  notificationPosition,
  children,
}: ChatPanelRootProps): ReactElement {
  const hooks = useRef<{
    scope: object;
    headers: typeof headers;
    extendPayload: typeof extendPayload;
  } | null>(null);
  const create = () => {
    const scope = {};
    const readHooks = () => {
      const active = hooks.current;
      if (active?.scope !== scope) throw new Error('The chat connection has changed');
      return active;
    };
    const stock = createChatBackend({
      baseUrl,
      headers: async () => {
        const fields = await readHooks().headers();
        readHooks();
        return fields;
      },
      extendPayload: (payload) => readHooks().extendPayload?.(payload) ?? {},
    });
    return { baseUrl, sessionKey, scope, backend: replaceBackend(stock, extendBackend?.(stock)) };
  };
  const [made, setMade] = useState(create);
  let connection = made;
  if (made.baseUrl !== baseUrl || made.sessionKey !== sessionKey) {
    connection = create();
    setMade(connection);
  }
  const { backend, scope } = connection;
  useLayoutEffect(() => {
    hooks.current = { scope, headers, extendPayload };
    return () => {
      hooks.current = null;
    };
  }, [scope, headers, extendPayload]);
  const key = JSON.stringify([backendId(backend), sessionKey]);
  return (
    <ChatRoot key={key} backend={backend} theme={theme} mode={mode} sessionKey={sessionKey}>
      <MediaBaseContext.Provider value={baseUrl.replace(/\/+$/, '')}>
        <ProtectedImageContext.Provider value={backend.downloadImage ?? null}>
          <Downloads backend={backend}>
            <Shared
              backend={backend}
              sessionKey={sessionKey}
              slots={slots}
              renderMessageIcon={renderMessageIcon}
              chat={chat}
              onEvent={onEvent}
              notificationPosition={notificationPosition}
            >
              {children}
            </Shared>
          </Downloads>
        </ProtectedImageContext.Provider>
      </MediaBaseContext.Provider>
    </ChatRoot>
  );
}

const noSlots: ContentPartsSlots = {};

/** A stored prompt's files, which download through the panel's authenticated backend; the
 *  thread the toolbar checks a rerun against; the editor a prompt opens in; and forking, where a
 *  `ChatPanelFork` offers it. */
const panelHost: Partial<MessagesHost> = {
  renderFiles: (message) => <StoredFiles files={message.files} />,
  useGetMessages: useRowMessages,
  renderMessageEditor: (props) => <PromptEditor {...props} />,
  useForkConversation: useFork,
  useForkPreferences: useForkChoices,
};
const messagesHost = createMessagesHost(panelHost);

function Shared({
  backend,
  sessionKey,
  slots = noSlots,
  renderMessageIcon: renderIcon,
  chat,
  onEvent,
  notificationPosition,
  children,
}: Pick<
  ChatPanelRootProps,
  | 'sessionKey'
  | 'slots'
  | 'renderMessageIcon'
  | 'chat'
  | 'onEvent'
  | 'notificationPosition'
  | 'children'
> & {
  backend: ChatBackend;
}): ReactElement {
  const client = useQueryClient();
  const parent = useMessagePartsHost();
  const [own] = useState(() => createChatController());
  const { link, view } = useChatLink(
    chat ?? own,
    sessionKey,
    onEvent,
    backend.getStatus,
    backend.loadMessage,
  );
  const scope = backendId(backend);
  const parts = useMemo(
    () => ({ ...parent, renderContentParts: contentPartsRenderer(slots) }),
    [parent, slots],
  );
  const rows = useMemo(() => {
    if (!renderIcon) return messagesHost;
    return createMessagesHost({
      ...panelHost,
      renderMessageIcon: (props) => {
        const icon = renderIcon(props);
        return icon === undefined ? renderMessageIcon(props) : icon;
      },
    });
  }, [renderIcon]);
  const refresh = useCallback(
    () =>
      void client.invalidateQueries({
        queryKey: [QueryKeys.allConversations, scope, sessionKey],
      }),
    [client, scope, sessionKey],
  );
  const reader = { backend, sessionKey, link, view };
  useStoredChat({ ...reader, onTitle: refresh });
  useLeftTitles({ ...reader, onTitle: refresh });
  const { recheck } = useTargetCheck(reader);
  const value = useMemo(
    (): PanelValue => ({ backend, sessionKey, link, view, recheck, refresh }),
    [backend, sessionKey, link, view, recheck, refresh],
  );
  return (
    <PanelContext.Provider value={value}>
      <MessagePartsHostProvider host={parts}>
        <MessagesHostProvider host={rows}>
          <div className="bg-surface-canvas text-text-primary flex h-full min-h-0 w-full flex-col">
            <NoticeProvider position={notificationPosition}>{children}</NoticeProvider>
          </div>
        </MessagesHostProvider>
      </MessagePartsHostProvider>
    </PanelContext.Provider>
  );
}
