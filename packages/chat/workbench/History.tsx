import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { createChatBackend } from '@librechat/chat';
import {
  ChatPanelComposer,
  ChatPanelHeader,
  ChatPanelMain,
  ChatPanelMessages,
  ChatPanelPicker,
  ChatPanelRoot,
  ChatPanelThread,
  createChatController,
} from '@librechat/chat/host';
import type { ChatPanelEvent } from '@librechat/chat/host';
import type { ChatBackend } from '@librechat/chat';
import type { Chat } from './scenarios';
import type { View } from './view.mts';
import { ReplayShelf } from './replay/shelf';
import { listen } from './replay/wire';
import { agent } from './replay/parts';
import { catalog } from './scenarios';
import { themeOf } from './themes';
import { slots } from './slots';
import { live } from './live';
import { Bar } from './Bar';

const chatOf = (name: string, title: string): Chat[] => {
  const scenario = catalog[name];
  return 'draw' in scenario ? [] : [{ ...scenario, title }];
};
/** A new chat's reply, and the title it gets. */
const [fresh] = chatOf('streaming', 'Growth last quarter');
/** The newer of the two has a reply running when the page opens it. */
const chats = [...chatOf('short', 'Growth by region'), ...chatOf('reopened', 'Regional growth')];
const replayHeaders = () => ({ Authorization: 'Bearer replay' });

/** How a reply ends, also one the reader left for another chat. */
const ended = ['finished', 'failed', 'stopped'];

/** Something of the host's own that its list holds beside the chats. */
const note = { id: 'note', title: 'Planning notes' };

type Row = Pick<
  Awaited<ReturnType<ChatBackend['listConversations']>>['conversations'][number],
  'conversationId' | 'title'
>;

/** The reader's chats, read again whenever `reload` is called. */
function useChats(backend: ChatBackend) {
  const [rows, setRows] = useState<Row[]>([]);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    backend.listConversations(undefined, stop.signal).then(
      ({ conversations }) => {
        if (!stop.signal.aborted) setRows(conversations);
      },
      () => undefined,
    );
    return () => stop.abort();
  }, [backend, asked]);
  return { rows, reload: useCallback(() => setAsked((count) => count + 1), []) };
}

/**
 * A host that draws the history itself, outside the panel, with rows of its own between the chats.
 * Everything here is written from what the package exports, as that host would.
 */
export function History({ view }: { view: View }) {
  const { bar, mode, theme, speed } = view;
  const replayed = view.backend === 'replay';
  const [baseUrl] = useState(() =>
    replayed ? listen('history', new ReplayShelf(chats, fresh, speed)) : live.baseUrl,
  );
  const headers = replayed ? replayHeaders : live.headers;
  const [backend] = useState(() => createChatBackend({ baseUrl, headers }));
  const [chat] = useState(() =>
    createChatController(
      replayed ? { defaultTarget: { endpoint: 'agents', agentId: agent.id } } : undefined,
    ),
  );
  const [showsNote, setShowsNote] = useState(false);
  const { rows, reload } = useChats(backend);
  const [started, setStarted] = useState<Row[]>([]);

  /* A new chat gets its title some time after its first reply, and no event says so: the
     controller's snapshot does. */
  const { conversationId, title } = useSyncExternalStore(chat.subscribe, chat.getSnapshot);
  useEffect(reload, [reload, title]);
  const onEvent = useCallback(
    (event: ChatPanelEvent) => {
      if (event.type === 'conversation' && event.reason === 'created') {
        const { conversationId: id } = event;
        setStarted((held) => [{ conversationId: id, title: null }, ...held]);
      } else if (event.type === 'conversation' && event.reason === 'forked') {
        reload();
      } else if (event.type === 'turn' && ended.includes(event.phase)) {
        reload();
      }
    },
    [reload],
  );
  /* A new chat is created before the server has saved it, and it is listed only after that. */
  const unsaved = started.filter(
    (chat) => !rows.some((row) => row.conversationId === chat.conversationId),
  );
  const listed = [...unsaved, ...rows];

  const open = (id: string | null) => {
    setShowsNote(false);
    void chat.open(id);
  };
  return (
    <div className="host-page">
      {bar && <Bar view={view} />}
      <div className="host-body">
        <nav className="host-history" aria-label="Everything">
          <button type="button" onClick={() => open(null)}>
            New chat
          </button>
          <ul>
            <li>
              <button
                type="button"
                aria-current={showsNote ? 'page' : undefined}
                onClick={() => setShowsNote(true)}
              >
                {note.title}
              </button>
            </li>
            {listed.map((row) => (
              <li key={row.conversationId}>
                <button
                  type="button"
                  aria-current={
                    !showsNote && row.conversationId === conversationId ? 'page' : undefined
                  }
                  onClick={() => open(row.conversationId)}
                >
                  {row.title ?? 'New chat'}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        {showsNote && (
          <main className="host-article">
            <h1>{note.title}</h1>
            <p>This entry is the host page&apos;s own. The chat stays open behind it.</p>
          </main>
        )}
        <aside className="host-frame" data-frame="page" hidden={showsNote}>
          <ChatPanelRoot
            baseUrl={baseUrl}
            headers={headers}
            sessionKey={view.backend}
            chat={chat}
            onEvent={onEvent}
            mode={mode}
            theme={themeOf[theme]}
            slots={slots}
          >
            <ChatPanelMain>
              <ChatPanelHeader>
                <ChatPanelPicker />
              </ChatPanelHeader>
              <ChatPanelThread>
                <ChatPanelMessages />
                <ChatPanelComposer />
              </ChatPanelThread>
            </ChatPanelMain>
          </ChatPanelRoot>
        </aside>
      </div>
    </div>
  );
}
