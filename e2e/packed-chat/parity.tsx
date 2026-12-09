import { createEventApplier } from '@librechat/chat';
import { useEffect, useRef, useState } from 'react';
import {
  ComposerField,
  ContentParts,
  SendButton,
  extendPartRenderers,
} from '@librechat/chat/components';
import { EModelEndpoint } from '@librechat/chat/host';
import type { ChatBackend, TMessage } from '@librechat/chat';
import type { ContentPartsSlots } from '@librechat/chat/components';

const cards: ContentPartsSlots = {
  renderers: extendPartRenderers({
    tools: {
      fixture_summary: ({ toolCall }) => (
        <output data-testid="custom-result">{toolCall.output}</output>
      ),
    },
  }),
  renderApp: ({ resource }) =>
    resource.uri === 'ui://fixture/summary' ? (
      <section aria-label="MCP resource">{resource.name}</section>
    ) : null,
};

export function Parity({ backend }: { backend: ChatBackend }) {
  const [agents, setAgents] = useState<Awaited<ReturnType<ChatBackend['listAgents']>>['data']>([]);
  const [history, setHistory] = useState<
    Awaited<ReturnType<ChatBackend['listConversations']>>['conversations']
  >([]);
  const [messages, setMessages] = useState<TMessage[]>([]);
  const [agent, setAgent] = useState('');
  const [id, setId] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const active = useRef<AbortController>();

  useEffect(() => {
    const request = new AbortController();
    void Promise.all([
      backend.listAgents(undefined, request.signal),
      backend.listConversations(undefined, request.signal),
    ]).then(
      ([agents, history]) => {
        if (request.signal.aborted) return;
        setAgents(agents.data);
        setHistory(history.conversations);
      },
      () => {
        if (!request.signal.aborted) setError('Could not load chat');
      },
    );
    return () => {
      request.abort();
      active.current?.abort();
    };
  }, [backend]);

  function begin() {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setError('');
    return request;
  }

  async function open(conversationId: string) {
    const request = begin();
    setId('');
    setMessages([]);
    try {
      const rows = await backend.loadMessages(conversationId, request.signal);
      if (request.signal.aborted) return;
      setMessages(rows);
      setId(conversationId);
    } catch {
      if (!request.signal.aborted) setError('Could not load history');
    }
  }

  async function send() {
    if (!agent || !id || sending) return;
    const leaf = messages.at(-1);
    if (!leaf || leaf.conversationId !== id) return;
    const request = begin();
    const applier = createEventApplier();
    let rows = messages;
    const transcript = {
      get messages() {
        return rows;
      },
      write(next: TMessage[]) {
        rows = next;
        setMessages(next);
      },
    };
    setSending(true);
    try {
      const result = await backend.sendMessages({
        chatId: id,
        trigger: 'submit-message',
        abortSignal: request.signal,
        payload: {
          endpoint: EModelEndpoint.agents,
          agent_id: agent,
          conversationId: id,
          parentMessageId: leaf.messageId,
          text: draft,
          isContinued: false,
          isTemporary: false,
        },
      });
      if (result.status !== 'stream') throw new Error('Expected stream');
      setDraft('');
      try {
        for await (const event of result.stream) {
          if (request.signal.aborted) return;
          applier.applyEvent(event, transcript);
          if (event.type === 'error') throw new Error('Generation failed');
          if (event.type === 'final') {
            const rows = await backend.loadMessages(id, request.signal);
            if (!request.signal.aborted) {
              setMessages(rows);
            }
          }
        }
      } finally {
        applier.reset();
        result.stream.close();
      }
    } catch {
      if (!request.signal.aborted) setError('Could not send message');
    } finally {
      if (!request.signal.aborted) setSending(false);
    }
  }

  return (
    <>
      <label>
        Agent{' '}
        <select
          aria-label="Agent"
          value={agent}
          disabled={sending}
          onChange={(event) => setAgent(event.target.value)}
        >
          <option value="">Choose an agent</option>
          {agents.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {history.map(
        (item) =>
          item.conversationId && (
            <button
              key={item.conversationId}
              disabled={sending}
              onClick={() => item.conversationId && void open(item.conversationId)}
            >
              {item.title}
            </button>
          ),
      )}
      {messages.map((message, index) => (
        <ContentParts
          key={message.messageId}
          messageId={message.messageId}
          conversationId={message.conversationId}
          content={message.content}
          attachments={message.attachments}
          slots={cards}
          isCreatedByUser={message.isCreatedByUser}
          showThinking={false}
          isLast={index === messages.length - 1}
          isSubmitting={sending && index === messages.length - 1 && !message.isCreatedByUser}
        />
      ))}
      {error && <p role="alert">{error}</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <ComposerField
          textAreaRef={ref}
          ariaLabel="Message"
          value={draft}
          listening={false}
          dictationActive={false}
          locked={false}
          textareaProps={{ value: draft, onChange: (event) => setDraft(event.target.value) }}
        />
        <SendButton disabled={!agent || !id || messages.length === 0 || sending} text={draft} />
      </form>
    </>
  );
}
