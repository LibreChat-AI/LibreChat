import { useEffect, useState, useSyncExternalStore } from 'react';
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
  if (query.isError) {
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
    <Recovery backend={backend} id={conversationId} initial={query.data}>
      {children}
    </Recovery>
  );
}

function Recovery({
  backend,
  id,
  initial,
  children,
}: Pick<ChatTranscriptProps, 'backend' | 'children'> & {
  id: string;
  initial: TMessage[];
}): ReactElement {
  const [chat, setChat] = useState<Chat>();
  useEffect(() => {
    let messages = initial;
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
    const follow = new Chat({
      id,
      state,
      transport: {
        reconnectToStream(request) {
          applier.reset();
          return backend.reconnectToStream(request);
        },
        sendMessages: () => Promise.reject(new Error('Transcript cannot send messages')),
        abort: () => Promise.reject(new Error('Transcript cannot stop a generation')),
      },
      prepareRequest() {
        throw new Error('Transcript cannot prepare a turn');
      },
      applyEvent: applier.applyEvent,
    });
    setChat(follow);
    void follow.resumeStream();
    return () => {
      follow.dispose();
      applier.reset();
    };
  }, [backend, id, initial]);
  return chat ? (
    <Live chat={chat}>{children}</Live>
  ) : (
    <>{children({ messages: initial, recovering: true })}</>
  );
}

function Live({
  chat,
  children,
}: {
  chat: Chat;
  children: ChatTranscriptProps['children'];
}): ReactElement {
  const localize = useLocalize();
  const [subscribe] = useState(() => (listener: () => void) => chat.subscribe(listener));
  useSyncExternalStore(
    subscribe,
    () => chat.version,
    () => chat.version,
  );
  const recovering = chat.connection !== 'idle';
  return (
    <>
      {children({ messages: chat.messages, recovering })}
      {chat.status === 'error' && (
        <div className="text-text-primary">
          <p role="alert">{localize('com_ui_conversation_load_error')}</p>
          <Button
            type="button"
            disabled={recovering}
            onClick={() => {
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
