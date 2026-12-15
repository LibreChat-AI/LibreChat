import { useEffect, useState, useSyncExternalStore } from 'react';
import { ChatPanel, createChatController } from '@librechat/chat/host';
import type { ChatBackend } from '@librechat/chat';
import type { ChatPanelEvent, ChatTarget } from '@librechat/chat/host';
import type { ReactElement } from 'react';

/** What a new chat runs on when the reader has chosen nothing. */
const general: ChatTarget = {
  endpoint: 'Workspace models',
  endpointType: 'custom',
  model: 'standard',
  spec: 'general',
};
const picker = { options: [{ target: general, label: 'General help' }] };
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
 * choice remembered by the page, a default target, and an event log.
 */
export function Embed(): ReactElement {
  const [chat] = useState(() =>
    createChatController({
      conversationId: localStorage.getItem(keys.chat),
      defaultTarget: general,
      target: remembered(),
    }),
  );
  const { conversationId, title, status, targetStatus } = useSyncExternalStore(
    chat.subscribe,
    chat.getSnapshot,
  );
  const [wide, setWide] = useState(false);
  const [events, setEvents] = useState<string[]>([]);
  useEffect(() => {
    if (conversationId) localStorage.setItem(keys.chat, conversationId);
    else localStorage.removeItem(keys.chat);
  }, [conversationId]);

  function onEvent(event: ChatPanelEvent) {
    if (event.type === 'target' && event.reason === 'user' && event.target) {
      localStorage.setItem(keys.target, JSON.stringify(event.target));
    }
    setEvents((current) => [...current, `${event.type}:${event.reason}`]);
  }

  const panel = (
    <ChatPanel
      baseUrl={`${location.origin}/deployment/embed`}
      sessionKey="fixture-reader"
      headers={() => ({ Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' })}
      chat={chat}
      extendBackend={extendBackend}
      picker={picker}
      onEvent={onEvent}
      mode="light"
    />
  );
  return (
    <>
      <header>
        <h1 data-testid="title">{title ?? 'New chat'}</h1>
        <output data-testid="chat-id">{conversationId ?? 'none'}</output>
        <output data-testid="status">{`${status} ${targetStatus}`}</output>
        <button type="button" onClick={() => chat.open(null)}>
          Start over
        </button>
        <button type="button" onClick={() => chat.open('embed-analysis')}>
          Open analysis
        </button>
        <button type="button" onClick={() => setWide(!wide)}>
          {wide ? 'Dock' : 'Expand'}
        </button>
        <output data-testid="events">{events.join(' ')}</output>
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
