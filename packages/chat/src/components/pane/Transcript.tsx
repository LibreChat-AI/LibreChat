import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { Button, useLocalize } from '@librechat/client';
import type { TMessage } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ChatBackend } from '../../core/transport/backend';
import type { ChatState } from '../../core/chat';
import { createEventApplier } from '../../core/apply';
import { Chat } from '../../core/chat';
import { backendId } from './backend';

export type ChatTranscriptState = {
  messages: TMessage[];
  recovering: boolean;
};

export type ChatTranscriptProps = {
  backend: Pick<ChatBackend, 'loadMessages' | 'reconnectToStream'>;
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

function Transcript({
  backend,
  sessionKey,
  conversationId,
  children,
}: ChatTranscriptProps): ReactElement {
  const localize = useLocalize();
  const query = useQuery({
    queryKey: [QueryKeys.messages, backendId(backend), sessionKey, conversationId],
    queryFn: ({ signal }) => backend.loadMessages(conversationId, signal),
    cacheTime: 0,
    staleTime: Infinity,
    refetchOnReconnect: false,
  });
  if (!query.data && query.isError) {
    return (
      <div className="text-text-primary">
        <p role="alert">{localize('com_ui_conversation_load_error')}</p>
        <Button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {localize('com_ui_retry')}
        </Button>
      </div>
    );
  }
  if (!query.data) {
    return <p role="status">{localize('com_ui_loading')}</p>;
  }
  return (
    <Recovery backend={backend} id={conversationId} initial={query.data} refetch={query.refetch}>
      {children}
    </Recovery>
  );
}

function Recovery({
  backend,
  id,
  initial,
  refetch,
  children,
}: Pick<ChatTranscriptProps, 'backend' | 'children'> & {
  id: string;
  initial: TMessage[];
  refetch: () => Promise<{ data?: TMessage[]; isError: boolean; error: unknown }>;
}): ReactElement {
  const [seed] = useState(initial);
  const [chat, setChat] = useState<Chat>();
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState<() => void>(() => () => undefined);
  useEffect(() => {
    let messages = seed;
    let persisted = seed;
    let disposed = false;
    async function reconcile(probingReplacement = false) {
      if (disposed) return;
      setRefreshing(true);
      setFailed(false);
      try {
        const result = await refetch();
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
    const applier = createEventApplier();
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
    const follow = new Chat({
      id,
      state,
      transport: {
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
        sendMessages: () => Promise.reject(new Error('Transcript cannot send messages')),
        abort: () => Promise.reject(new Error('Transcript cannot stop a generation')),
      },
      prepareRequest() {
        throw new Error('Transcript cannot prepare a turn');
      },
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
    void follow.resumeStream();
    return () => {
      disposed = true;
      follow.dispose();
      applier.reset();
    };
  }, [backend, id, refetch, seed]);
  return chat ? (
    <Live chat={chat} refreshing={refreshing} failed={failed} retry={retry}>
      {children}
    </Live>
  ) : (
    <>{children({ messages: initial, recovering: true })}</>
  );
}

function Live({
  chat,
  refreshing,
  failed,
  retry,
  children,
}: {
  chat: Chat;
  refreshing: boolean;
  failed: boolean;
  retry: () => void;
  children: ChatTranscriptProps['children'];
}): ReactElement {
  const localize = useLocalize();
  const subscribe = useCallback((listener: () => void) => chat.subscribe(listener), [chat]);
  useSyncExternalStore(
    subscribe,
    () => chat.version,
    () => chat.version,
  );
  const recovering = refreshing || chat.connection !== 'idle';
  return (
    <>
      {children({ messages: chat.messages, recovering })}
      {(failed || chat.status === 'error') && (
        <div className="text-text-primary">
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
        </div>
      )}
    </>
  );
}
