import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Spinner, useLocalize } from '@librechat/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Constants, EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import type { TAttachment, TMessage, TPayload } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatState } from '../../core/chat';
import type { Carried } from './rerun';
import { regeneration, continuation, replyAgent, replySender, carry } from './rerun';
import { mergeAttachments } from '../../core/attachments';
import { createEventApplier } from '../../core/apply';
import { Approvals } from './Approvals';
import { Chat } from '../../core/chat';
import { backendId } from './backend';

export type ChatTranscriptState = {
  messages: TMessage[];
  recovering: boolean;
  /** Whether a reply is running or paused. Unlike `recovering`, it stays `false` while the saved
   *  messages reload, so it turns `true` once per turn. */
  running: boolean;
  /**
   * Sends a turn under `parentMessageId`. A turn that replaces a prompt (an edit sent again)
   * passes that prompt as `source`, so the new one carries its files, skills and quotes.
   * Resolves `false` when the chat could not take a turn now.
   */
  send?: (text: string, parentMessageId: string, source?: Carried) => Promise<boolean>;
  /** Regenerates the reply `messageId` names, or the reply to the prompt it names, as a new
   *  branch beside it. Resolves `false` when the chat could not take a turn now. */
  regenerate?: (messageId: string) => Promise<boolean>;
  /** Continues the cut-off reply `messageId` names, as a new branch beside it. Resolves `false`
   *  when the chat could not take a turn now. */
  continue?: (messageId: string) => Promise<boolean>;
  /** Writes fields of a held message, as a saved edit or rating changes it. */
  update?: (messageId: string, fields: Partial<TMessage>) => Promise<void>;
  stop?: () => void;
};

export type ChatTranscriptProps = {
  backend: Pick<ChatBackend, 'loadMessages' | 'reconnectToStream'> &
    Partial<Pick<ChatBackend, 'sendMessages' | 'abort' | 'resume'>>;
  agentId?: string;
  /** Non-secret account or tenant session key. Rotate it on identity changes. */
  sessionKey: string;
  conversationId: string;
  children: (state: ChatTranscriptState) => ReactNode;
};

/** Loads the saved transcript and follows a generation that survived navigation. */
export function ChatTranscript(props: ChatTranscriptProps): ReactElement {
  const { backend, sessionKey, conversationId } = props;
  const key = [backendId(backend), sessionKey, conversationId];
  return <Transcript key={JSON.stringify(key)} {...props} />;
}

const empty: TMessage[] = [];

/** Writes a reply's streamed tokens once per frame, as LibreChat's chat view does. Where the page
 *  has no frames, as in a host's tests, every token writes at once. */
const onFrame =
  typeof requestAnimationFrame === 'undefined'
    ? undefined
    : (flush: () => void) => {
        const frame = requestAnimationFrame(flush);
        return () => cancelAnimationFrame(frame);
      };

function Transcript({
  backend,
  sessionKey,
  conversationId,
  agentId,
  children,
}: ChatTranscriptProps): ReactElement {
  const localize = useLocalize();
  const query = useQuery({
    queryKey: [QueryKeys.messages, backendId(backend), sessionKey, conversationId],
    queryFn: ({ signal }) => backend.loadMessages(conversationId, signal),
    enabled: conversationId !== Constants.NEW_CONVO,
    cacheTime: 0,
    staleTime: Infinity,
    refetchOnReconnect: false,
  });
  const initial = conversationId === Constants.NEW_CONVO ? empty : query.data;
  if (!initial && query.isError) {
    return (
      <Notice>
        <p role="alert">{localize('com_ui_conversation_load_error')}</p>
        <Button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </Notice>
    );
  }
  if (!initial) {
    return (
      <div className="text-text-primary flex min-h-0 flex-1 items-center justify-center p-6">
        <Spinner />
        <p role="status" className="sr-only">
          {localize('com_ui_loading')}
        </p>
      </div>
    );
  }
  return (
    <Recovery
      backend={backend}
      id={conversationId}
      initial={initial}
      refetch={query.refetch}
      agentId={agentId}
      sessionKey={sessionKey}
    >
      {children}
    </Recovery>
  );
}

function Recovery({
  backend,
  id,
  initial,
  refetch,
  agentId,
  sessionKey,
  children,
}: Pick<ChatTranscriptProps, 'backend' | 'agentId' | 'sessionKey' | 'children'> & {
  id: string;
  initial: TMessage[];
  refetch: () => Promise<{ data?: TMessage[]; isError: boolean; error: unknown }>;
}): ReactElement {
  const client = useQueryClient();
  const [seed] = useState(initial);
  const target = useRef(agentId);
  useEffect(() => {
    target.current = agentId;
  }, [agentId]);
  const accepted = useRef(false);
  /** What the next turn carries over from the prompt it replaces, read when it is prepared. */
  const carried = useRef<Carried | undefined>(undefined);
  const [chat, setChat] = useState<Chat>();
  const [attachments, setAttachments] = useState<ReadonlyMap<string, TAttachment[]>>(
    () => new Map(),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState<() => void>(() => () => undefined);
  useEffect(() => {
    let messages = seed;
    let persisted = seed;
    let disposed = false;
    const lifetime = new AbortController();
    async function reconcile(probingReplacement = false) {
      if (disposed || follow.conversationId === Constants.NEW_CONVO) return;
      setRefreshing(true);
      setFailed(false);
      try {
        const conversation = follow.conversationId;
        const result = await (conversation === id
          ? refetch()
          : client
              .fetchQuery({
                queryKey: [QueryKeys.messages, backendId(backend), sessionKey, conversation],
                queryFn: () => backend.loadMessages(conversation, lifetime.signal),
                cacheTime: 0,
              })
              .then(
                (data) => ({ data, isError: false, error: undefined }),
                (error: unknown) => ({ data: undefined, isError: true, error }),
              ));
        if (disposed) return;
        if (result.isError || !result.data) {
          const { error } = result;
          const response = error instanceof Error && 'response' in error ? error.response : null;
          if (
            persisted.length === 0 &&
            response != null &&
            typeof response === 'object' &&
            'status' in response &&
            response.status === 404
          ) {
            if (probingReplacement) return true;
            if (mayBeUnsaved || refreshedWithoutStream) {
              await follow.setMessages(persisted);
              if (!disposed) follow.clearError();
              return !disposed;
            }
          }
          setFailed(true);
          return false;
        }
        persisted = result.data;
        await follow.setMessages(persisted);
        if (!disposed) follow.clearError();
        return !disposed;
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        if (!disposed) setRefreshing(false);
      }
    }
    const state: ChatState = {
      status: 'ready',
      connection: 'idle',
      error: undefined,
      get messages() {
        return messages;
      },
      replaceMessages(next) {
        messages = next;
      },
    };
    const applier = createEventApplier({
      schedule: onFrame,
      onAttachment({ data, submission }) {
        if (disposed) return;
        const id = data.messageId ?? submission.initialResponse.messageId;
        if (!id) return;
        setAttachments((current) => {
          const next = new Map(current);
          next.set(id, mergeAttachments(current.get(id), [data]));
          return next;
        });
      },
      /** Every turn here runs an agent: the one the stream names, else the one this turn was sent
       *  to. Its earlier replies carry the name the server will store with this one. */
      author(named) {
        const model = named ?? (foreign ? undefined : turnAgent);
        return {
          endpoint: EModelEndpoint.agents,
          model,
          sender: model ? replySender(messages, model) : undefined,
        };
      },
    });
    let refreshedWithoutStream = false;
    let mayBeUnsaved = false;
    let receivedTerminal = false;
    let followedReplacement = false;
    async function followReplacement() {
      // A successor can end before it saves a first turn. Probe even if its history is absent.
      if (!(await reconcile(true)) || disposed) return;
      foreign = true;
      await follow.resumeStream();
    }
    function retryReplacement() {
      followedReplacement = true;
      void followReplacement();
    }
    let turnAgent: string | undefined;
    /** Whether the generation followed is one another client started, which `turnAgent` is not. */
    let foreign = false;
    const follow: Chat = new Chat({
      id,
      state,
      transport: {
        resume: backend.resume?.bind(backend),
        async reconnectToStream(request) {
          applier.reset();
          mayBeUnsaved = false;
          receivedTerminal = false;
          refreshedWithoutStream = false;
          const stream = await backend.reconnectToStream(request);
          refreshedWithoutStream = !stream && !request.abortSignal?.aborted;
          if (refreshedWithoutStream) await reconcile();
          return stream;
        },
        async sendMessages(request) {
          if (!backend.sendMessages) throw new Error('Transcript cannot send messages');
          applier.reset();
          mayBeUnsaved = false;
          receivedTerminal = false;
          refreshedWithoutStream = false;
          const result = await backend.sendMessages(request);
          if (!disposed) accepted.current = result.status !== 'replaced';
          foreign =
            result.status === 'replaced' ||
            (result.status === 'stream' && result.stream.resumed === true);
          return result;
        },
        abort(request) {
          if (!backend.abort)
            return Promise.reject(new Error('Transcript cannot stop a generation'));
          return backend.abort(request);
        },
      },
      prepareRequest({ chatId, input, trigger, messageId, messages }) {
        const agent = target.current || replyAgent(messages, messageId);
        if (!agent) throw new Error('No agent selected');
        turnAgent = agent;
        foreign = false;
        const turn: TPayload = {
          endpoint: EModelEndpoint.agents,
          agent_id: turnAgent,
          conversationId: chatId === Constants.NEW_CONVO ? null : chatId,
          isContinued: false,
          isTemporary: false,
        };
        if (trigger !== 'submit-message') {
          const replay = trigger === 'continue-message' ? continuation : regeneration;
          const rerun = replay(messages, messageId);
          if (!rerun) throw new Error('No prompt to replay');
          return { payload: { ...turn, ...rerun } };
        }
        if (!input) throw new Error('No turn to send');
        const source = carried.current;
        carried.current = undefined;
        return {
          payload: {
            ...turn,
            ...(source && carry(source)),
            parentMessageId: input.metadata?.parentMessageId ?? Constants.NO_PARENT,
            text: input.parts.map((part) => part.text).join(''),
          },
        };
      },
      resumeSelection: () => ({
        endpoint: EModelEndpoint.agents,
        agent_id: follow.pendingAction?.resumeAgentId ?? turnAgent,
      }),
      applyEvent: applier.applyEvent,
      onEvent(event) {
        if (event.type === 'final') {
          receivedTerminal = true;
          mayBeUnsaved =
            event.data.earlyAbort === true ||
            (event.data.reconcile === true && event.data.reconcileReason !== 'generation_replaced');
        } else if (event.type === 'error' && event.status == null) {
          receivedTerminal = true;
          mayBeUnsaved = true;
        }
      },
      onFinish({ isSettled, isDisconnect, reconcileReason }) {
        /* A run can end with no last frame. Words still waiting on a page frame are drawn now, so
           they cannot land later on top of the saved reply. */
        applier.flush();
        if (reconcileReason === 'generation_replaced') {
          setRetry(() => retryReplacement);
          if (!followedReplacement) {
            followedReplacement = true;
            void followReplacement();
          } else {
            void reconcile().then(() => {
              if (!disposed) setFailed(true);
            });
          }
          return;
        }
        setRetry(() => () => void reconcile());
        if ((isSettled || (receivedTerminal && !isDisconnect)) && !refreshedWithoutStream) {
          void reconcile();
        }
      },
    });
    setChat(follow);
    setRetry(() => () => void reconcile());
    if (id !== Constants.NEW_CONVO) void follow.resumeStream();
    return () => {
      disposed = true;
      lifetime.abort();
      follow.dispose();
      applier.reset();
    };
  }, [backend, client, id, refetch, seed, sessionKey]);
  const reloading = useRef(refreshing);
  reloading.current = refreshing;
  /** The same functions for the life of the chat: every row reads them, so new ones would
   *  re-render the whole thread. */
  const controls = useMemo(() => {
    if (!chat) {
      return undefined;
    }
    /** A turn goes to the picked agent, or to the one the conversation's replies came from. */
    const idle = () =>
      !!(target.current || replyAgent(chat.messages)) &&
      !reloading.current &&
      chat.connection === 'idle' &&
      chat.status !== 'submitted' &&
      !chat.pendingAction;
    return {
      async send(text: string, parentMessageId: string, source?: Carried): Promise<boolean> {
        if (!idle()) {
          return false;
        }
        accepted.current = false;
        carried.current = source;
        await chat.sendMessage({ parts: [{ type: 'text', text }], metadata: { parentMessageId } });
        return accepted.current;
      },
      async regenerate(messageId: string): Promise<boolean> {
        if (!idle()) {
          return false;
        }
        accepted.current = false;
        await chat.regenerate({ messageId });
        return accepted.current;
      },
      async proceed(messageId: string): Promise<boolean> {
        if (!idle()) {
          return false;
        }
        accepted.current = false;
        await chat.continue({ messageId });
        return accepted.current;
      },
      update: (messageId: string, fields: Partial<TMessage>) =>
        chat.setMessages((current) =>
          current.map((message) =>
            message.messageId === messageId ? { ...message, ...fields } : message,
          ),
        ),
      stop: () => void chat.stop().catch(() => undefined),
    };
  }, [chat]);
  return chat && controls ? (
    <Live
      chat={chat}
      attachments={attachments}
      refreshing={refreshing}
      failed={failed}
      retry={retry}
      approvals={backend.resume != null}
      send={backend.sendMessages ? controls.send : undefined}
      regenerate={backend.sendMessages ? controls.regenerate : undefined}
      proceed={backend.sendMessages ? controls.proceed : undefined}
      update={controls.update}
      stop={backend.abort ? controls.stop : undefined}
    >
      {children}
    </Live>
  ) : (
    <>{children({ messages: initial, recovering: true, running: false })}</>
  );
}

/**
 * The messages with the files their replies have streamed so far. A message keeps its copy until
 * it or its files change, so a token re-renders the reply it belongs to and no other row.
 */
function useLiveMessages(
  messages: TMessage[],
  attachments: ReadonlyMap<string, TAttachment[]>,
): TMessage[] {
  const copies = useRef(new WeakMap<TMessage, { live: TAttachment[]; copy: TMessage }>());
  return useMemo(() => {
    if (attachments.size === 0) {
      return messages;
    }
    return messages.map((message) => {
      const live = attachments.get(message.messageId);
      if (!live) {
        return message;
      }
      const held = copies.current.get(message);
      if (held?.live === live) {
        return held.copy;
      }
      const copy = { ...message, attachments: mergeAttachments(message.attachments, live) };
      copies.current.set(message, { live, copy });
      return copy;
    });
  }, [messages, attachments]);
}

function Live({
  chat,
  attachments,
  refreshing,
  failed,
  retry,
  send,
  regenerate,
  proceed,
  update,
  approvals,
  stop,
  children,
}: {
  chat: Chat;
  attachments: ReadonlyMap<string, TAttachment[]>;
  refreshing: boolean;
  failed: boolean;
  retry: () => void;
  send?: ChatTranscriptState['send'];
  regenerate?: ChatTranscriptState['regenerate'];
  proceed?: ChatTranscriptState['continue'];
  update?: ChatTranscriptState['update'];
  approvals: boolean;
  stop?: ChatTranscriptState['stop'];
  children: ChatTranscriptProps['children'];
}): ReactElement {
  const localize = useLocalize();
  const subscribe = useCallback((listener: () => void) => chat.subscribe(listener), [chat]);
  useSyncExternalStore(
    subscribe,
    () => chat.version,
    () => chat.version,
  );
  const recovering =
    refreshing ||
    chat.connection !== 'idle' ||
    chat.status === 'submitted' ||
    chat.pendingAction != null;
  const running =
    chat.status === 'submitted' || chat.status === 'streaming' || chat.pendingAction != null;
  const messages = useLiveMessages(chat.messages, attachments);
  const content = children({
    messages,
    recovering,
    running,
    send,
    regenerate,
    continue: proceed,
    update,
    stop,
  });
  return (
    <>
      {approvals ? <Approvals chat={chat}>{content}</Approvals> : content}
      {(failed || chat.status === 'error') && (
        <Notice>
          <p role="alert">{localize('com_ui_conversation_load_error')}</p>
          <Button
            type="button"
            disabled={recovering}
            onClick={() => {
              if (failed) {
                retry();
                return;
              }
              chat.clearError();
              void chat.resumeStream();
            }}
          >
            {localize('com_ui_retry')}
          </Button>
        </Notice>
      )}
    </>
  );
}

/** A failure the reader can retry, in the column the conversation would fill. */
function Notice({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="text-text-primary mx-auto flex w-full max-w-3xl flex-col items-center gap-3 px-4 py-6 text-center text-sm">
      {children}
    </div>
  );
}
