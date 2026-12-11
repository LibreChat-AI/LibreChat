import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Spinner, useLocalize } from '@librechat/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Constants, EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import type { TAttachment, TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatState } from '../../core/chat';
import { mergeAttachments } from '../../core/attachments';
import { createEventApplier } from '../../core/apply';
import { Approvals } from './Approvals';
import { Chat } from '../../core/chat';
import { backendId } from './backend';

export type ChatTranscriptState = {
  messages: TMessage[];
  recovering: boolean;
  send?: (text: string, parentMessageId: string) => Promise<boolean>;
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
    });
    let refreshedWithoutStream = false;
    let mayBeUnsaved = false;
    let receivedTerminal = false;
    let followedReplacement = false;
    async function followReplacement() {
      // A successor can end before it saves a first turn. Probe even if its history is absent.
      if (!(await reconcile(true)) || disposed) return;
      await follow.resumeStream();
    }
    function retryReplacement() {
      followedReplacement = true;
      void followReplacement();
    }
    let turnAgent: string | undefined;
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
          return result;
        },
        abort(request) {
          if (!backend.abort)
            return Promise.reject(new Error('Transcript cannot stop a generation'));
          return backend.abort(request);
        },
      },
      prepareRequest({ chatId, input }) {
        if (!target.current || !input) throw new Error('No agent selected');
        turnAgent = target.current;
        return {
          payload: {
            endpoint: EModelEndpoint.agents,
            agent_id: turnAgent,
            conversationId: chatId === Constants.NEW_CONVO ? null : chatId,
            parentMessageId: input.metadata?.parentMessageId ?? Constants.NO_PARENT,
            text: input.parts.map((part) => part.text).join(''),
            isContinued: false,
            isTemporary: false,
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
  async function send(text: string, parentMessageId: string): Promise<boolean> {
    if (
      !chat ||
      !agentId ||
      refreshing ||
      chat.connection !== 'idle' ||
      chat.status === 'submitted' ||
      chat.pendingAction
    ) {
      return false;
    }
    accepted.current = false;
    await chat.sendMessage({ parts: [{ type: 'text', text }], metadata: { parentMessageId } });
    return accepted.current;
  }
  const stop = chat && backend.abort ? () => void chat.stop().catch(() => undefined) : undefined;
  return chat ? (
    <Live
      chat={chat}
      attachments={attachments}
      refreshing={refreshing}
      failed={failed}
      retry={retry}
      approvals={backend.resume != null}
      send={backend.sendMessages ? send : undefined}
      stop={stop}
    >
      {children}
    </Live>
  ) : (
    <>{children({ messages: initial, recovering: true })}</>
  );
}

function Live({
  chat,
  attachments,
  refreshing,
  failed,
  retry,
  send,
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
  const messages =
    attachments.size === 0
      ? chat.messages
      : chat.messages.map((message) => {
          const live = attachments.get(message.messageId);
          return live
            ? { ...message, attachments: mergeAttachments(message.attachments, live) }
            : message;
        });
  const content = children({ messages, recovering, send, stop });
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
