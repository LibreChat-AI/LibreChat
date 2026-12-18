import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  ChatPanelAction,
  ChatPanelComposer,
  ChatPanelFork,
  ChatPanelHeader,
  ChatPanelHistory,
  ChatPanelLanding,
  ChatPanelLink,
  ChatPanelMain,
  ChatPanelMessages,
  ChatPanelNew,
  ChatPanelPicker,
  ChatPanelRoot,
  ChatPanelThread,
  createChatController,
} from '@librechat/chat/host';
import type { ChatBackend } from '@librechat/chat';
import type { ChatMentionSource, ChatPanelEvent, ChatTarget } from '@librechat/chat/host';
import type { ReactElement } from 'react';

/** What a new chat runs on when the reader has chosen nothing. */
const general: ChatTarget = {
  endpoint: 'Workspace models',
  endpointType: 'custom',
  model: 'standard',
  spec: 'general',
};
const options = [{ target: general, label: 'General help' }];
/** What `@` offers: tables the page knows, and reports it asks for. */
const mentions: ChatMentionSource[] = [
  {
    id: 'tables',
    label: 'Tables',
    search: (query) =>
      ['orders', 'visits']
        .filter((name) => name.includes(query))
        .map((name) => ({ id: name, label: name })),
    pick: ({ id }) => ({ insert: `@table(${id})` }),
  },
  {
    id: 'reports',
    label: 'Reports',
    search: async (query) => {
      if (query === 'timestamp') return new Promise<never>(() => undefined);
      return 'weekly orders'.includes(query) ? [{ id: 'r1', label: 'Weekly orders' }] : [];
    },
    pick: ({ id }) => ({ insert: `@report(${id})` }),
  },
];
const keys = { chat: 'workspace:chat', target: 'workspace:target' };

const remembered = (): ChatTarget | undefined => {
  const stored = localStorage.getItem(keys.target);
  const target: ChatTarget | undefined = stored ? JSON.parse(stored) : undefined;
  return target;
};

/** Chats this host opened elsewhere are not the panel's to list. */
const extendBackend = (stock: ChatBackend): Partial<ChatBackend> => ({
  async listConversations(cursor, signal) {
    const page = await stock.listConversations(cursor, signal);
    return {
      ...page,
      conversations: page.conversations.filter(({ title }) => !title?.startsWith('Archived')),
    };
  },
});

/**
 * A whole embedding host: its own header and docked or full-size frame, the last chat and the last
 * choice remembered by the page, a default target, an event log, and the panel built from its parts
 * with rows of the host's own.
 */
export function Embed(): ReactElement {
  const [chat] = useState(() =>
    createChatController({
      conversationId: localStorage.getItem(keys.chat),
      defaultTarget: general,
      target: remembered(),
      drafts: sessionStorage,
    }),
  );
  const { conversationId, title, status, targetStatus } = useSyncExternalStore(
    chat.subscribe,
    chat.getSnapshot,
  );
  const [wide, setWide] = useState(false);
  const [events, setEvents] = useState<string[]>([]);
  const [turns, setTurns] = useState<string[]>([]);
  const [done, setDone] = useState<string[]>([]);
  const [opened, setOpened] = useState('');
  const [sent, setSent] = useState('');
  useEffect(() => {
    if (conversationId) localStorage.setItem(keys.chat, conversationId);
    else localStorage.removeItem(keys.chat);
  }, [conversationId]);

  function onEvent(event: ChatPanelEvent) {
    if (event.type === 'target' && event.reason === 'user' && event.target) {
      localStorage.setItem(keys.target, JSON.stringify(event.target));
    }
    if (event.type === 'turn') {
      const { phase, turnId = 'unnamed' } = event;
      const left = 'left' in event && event.left ? ' after leaving' : '';
      setTurns((current) => [...current, `${phase} ${turnId.split(':')[0]}${left}`]);
      return;
    }
    if (event.type === 'action' || event.type === 'disclosure') {
      const what = event.type === 'action' ? event.action : event.kind;
      setDone((current) => [...current, `${what} ${event.messageId}`]);
      return;
    }
    setEvents((current) => [...current, `${event.type}:${event.reason}`]);
  }

  const note = (text: string) => () => setEvents((current) => [...current, text]);
  const panel = (
    <ChatPanelRoot
      baseUrl={`${location.origin}/deployment/embed`}
      sessionKey="fixture-reader"
      headers={() => ({ Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' })}
      chat={chat}
      extendBackend={extendBackend}
      onEvent={onEvent}
      mode="light"
    >
      <ChatPanelHistory>
        <ChatPanelLink label="See all chats" onSelect={note('all')} />
      </ChatPanelHistory>
      <ChatPanelMain>
        <ChatPanelHeader>
          <ChatPanelNew />
          <ChatPanelPicker
            options={options}
            describe={({ description }) => ({ description: description ?? undefined })}
          >
            <ChatPanelLink label="Create an agent" onSelect={note('create')} />
          </ChatPanelPicker>
        </ChatPanelHeader>
        <ChatPanelThread>
          <ChatPanelLanding>
            <button type="button" onClick={() => chat.setDraft('pricing in May')}>
              Suggest pricing
            </button>
          </ChatPanelLanding>
          <ChatPanelMessages>
            <ChatPanelFork />
            <ChatPanelAction
              label="Open in report"
              icon={<svg viewBox="0 0 24 24" fill="currentColor" />}
              onSelect={({ message, conversationId: id }) =>
                setDone((current) => [...current, `report ${id} ${message.messageId}`])
              }
            />
          </ChatPanelMessages>
          <ChatPanelComposer mentions={mentions} placeholder="Ask anything, use @ for context" />
        </ChatPanelThread>
      </ChatPanelMain>
    </ChatPanelRoot>
  );
  return (
    <>
      <header>
        <h1 data-testid="title">{title ?? 'New chat'}</h1>
        <output data-testid="chat-id">{conversationId ?? 'none'}</output>
        <output data-testid="status">{`${status} ${targetStatus}`}</output>
        <button type="button" onClick={() => void chat.open(null)}>
          Start over
        </button>
        <button
          type="button"
          onClick={() =>
            void chat.open('embed-analysis').then(({ opened }) => setOpened(opened ? 'yes' : 'no'))
          }
        >
          Open analysis
        </button>
        <output data-testid="opened">{opened}</output>
        <button
          type="button"
          onClick={() =>
            void chat
              .send('follow-up', { conversationId: 'embed-analysis' })
              .then((result) => setSent(result.accepted ? result.conversationId : result.code))
          }
        >
          Ask in analysis
        </button>
        <output data-testid="sent">{sent}</output>
        <button type="button" onClick={() => setWide(!wide)}>
          {wide ? 'Dock' : 'Expand'}
        </button>
        <output data-testid="events">{events.join(' ')}</output>
        <output data-testid="done">{done.join(', ')}</output>
        <output data-testid="turns">{turns.join(', ')}</output>
      </header>
      {/* Two parents, so switching mounts another panel on the same chat. */}
      {wide ? (
        <section key="wide" aria-label="Full chat" style={{ height: 620 }}>
          {panel}
        </section>
      ) : (
        <aside key="docked" aria-label="Docked chat" style={{ height: 620, width: 420 }}>
          {panel}
        </aside>
      )}
    </>
  );
}
