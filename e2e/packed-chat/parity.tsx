import { createEventApplier } from '@librechat/chat';
import { Fragment, useEffect, useRef, useState } from 'react';
import { ContentParts, MessageFiles, extendPartRenderers } from '@librechat/chat/components';
import { ChatComposer, ChatHistory, EModelEndpoint } from '@librechat/chat/host';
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
  const [messages, setMessages] = useState<TMessage[]>([]);
  const [agent, setAgent] = useState('');
  const [id, setId] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController>();

  useEffect(() => {
    const request = new AbortController();
    void backend.listAgents(undefined, request.signal).then(
      (agents) => {
        if (!request.signal.aborted) setAgents(agents.data);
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
      const rows = await backend.loadMessages(conversationId, request.signal, {
        toolPreviews: true,
      });
      if (request.signal.aborted) return;
      setMessages(rows);
      setId(conversationId);
    } catch {
      if (!request.signal.aborted) setError('Could not load history');
    }
  }

  const leaf = messages.at(-1);
  const ready = !!agent && !!id && leaf?.conversationId === id && !sending;

  async function send(text: string): Promise<boolean> {
    if (!ready || !leaf) return false;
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
    let accepted = false;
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
          text,
          isContinued: false,
          isTemporary: false,
        },
      });
      if (result.status !== 'stream') throw new Error('Expected stream');
      accepted = true;
      try {
        for await (const event of result.stream) {
          if (request.signal.aborted) break;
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
      if (accepted && !request.signal.aborted) setError('Could not complete generation');
    } finally {
      if (!request.signal.aborted) setSending(false);
    }
    return accepted;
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
      <ChatHistory
        backend={backend}
        sessionKey="fixture-session"
        conversationId={id}
        disabled={sending}
        onSelect={(id) => void open(id)}
      />
      {messages.map((message, index) => (
        <Fragment key={message.messageId}>
          <MessageFiles files={message.files} />
          <ContentParts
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
        </Fragment>
      ))}
      {error && <p role="alert">{error}</p>}
      <ChatComposer ready={ready} onSend={send} />
    </>
  );
}
